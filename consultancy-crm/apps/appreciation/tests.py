"""Tests for monthly employee-to-employee peer appreciation (Phase A)."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone as dt_timezone
from unittest.mock import patch
from uuid import uuid4

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import IntegrityError, connection, transaction
from django.test import TestCase, TransactionTestCase
from rest_framework import status
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.appreciation.models import PeerAppreciation
from apps.appreciation.services import (
    get_current_appreciation_month,
    submit_peer_appreciation,
)


class PeerAppreciationMonthBoundaryTests(TestCase):
    """Verify previous completed calendar month calculation in Asia/Kolkata."""

    def test_november_2026_returns_october_2026(self):
        ref = datetime(2026, 11, 17, 12, 0, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(get_current_appreciation_month(now=ref), "2026-10")

    def test_december_2026_returns_november_2026(self):
        ref = datetime(2026, 12, 5, 9, 0, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(get_current_appreciation_month(now=ref), "2026-11")

    def test_january_year_boundary_returns_december_previous_year(self):
        # 2027-01-01 00:15 IST is 2026-12-31 18:45 UTC
        ref = datetime(2026, 12, 31, 18, 45, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(get_current_appreciation_month(now=ref), "2026-12")

    def test_just_before_ist_month_rollover_stays_in_previous_review_cycle(self):
        # 2026-12-31 23:45 IST is 2026-12-31 18:15 UTC -> still December in IST -> reviews November
        ref = datetime(2026, 12, 31, 18, 15, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(get_current_appreciation_month(now=ref), "2026-11")


class PeerAppreciationModelConstraintTests(TestCase):
    """Verify database constraints, snapshots, immutability, and deletion protection."""

    def setUp(self):
        self.emp1 = User.objects.create_user(
            username="emp1",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Aarav",
            last_name="Sen",
            designation="Senior Counselor",
        )
        self.emp2 = User.objects.create_user(
            username="emp2",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Meera",
            last_name="Nair",
            designation="Academic Advisor",
        )

    def test_snapshots_populated_and_record_cannot_be_updated_or_deleted(self):
        record = PeerAppreciation.objects.create(
            reviewer=self.emp1,
            employee=self.emp2,
            month="2026-10",
            score=9,
            client_event_id=uuid4(),
        )
        self.assertEqual(record.reviewer_username_snapshot, "emp1")
        self.assertEqual(record.reviewer_name_snapshot, "Aarav Sen")
        self.assertEqual(record.employee_username_snapshot, "emp2")
        self.assertEqual(record.employee_name_snapshot, "Meera Nair")

        # Attempting to modify an existing rating raises ValidationError
        record.score = 5
        with self.assertRaises(DjangoValidationError):
            record.save()

        # Attempting to delete raises ValidationError
        with self.assertRaises(DjangoValidationError):
            record.delete()

        with self.assertRaises(DjangoValidationError):
            PeerAppreciation.objects.filter(pk=record.pk).delete()

    def test_db_constraints_reject_invalid_score_and_self_rating_at_sql_level(self):
        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                with connection.cursor() as cursor:
                    cursor.execute(
                        """
                        INSERT INTO appreciation_peerappreciation
                        (reviewer_id, employee_id, reviewer_username_snapshot, reviewer_name_snapshot,
                         employee_username_snapshot, employee_name_snapshot, month, score, created_at)
                        VALUES (%s, %s, 'emp1', 'Aarav Sen', 'emp2', 'Meera Nair', '2026-10', 11, NOW())
                        """,
                        [self.emp1.pk, self.emp2.pk],
                    )

        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                with connection.cursor() as cursor:
                    cursor.execute(
                        """
                        INSERT INTO appreciation_peerappreciation
                        (reviewer_id, employee_id, reviewer_username_snapshot, reviewer_name_snapshot,
                         employee_username_snapshot, employee_name_snapshot, month, score, created_at)
                        VALUES (%s, %s, 'emp1', 'Aarav Sen', 'emp1', 'Aarav Sen', '2026-10', 8, NOW())
                        """,
                        [self.emp1.pk, self.emp1.pk],
                    )


class PeerAppreciationAPITests(TestCase):
    """Verify employee status, rating submission, privacy guarantees, and admin audit API."""

    def setUp(self):
        self.client = APIClient()
        self.emp1 = User.objects.create_user(
            username="emp_alpha",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Alpha",
            last_name="One",
            email="alpha@example.com",
            phone="9876543210",
            designation="Counselor",
        )
        self.emp2 = User.objects.create_user(
            username="emp_beta",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Beta",
            last_name="Two",
            email="beta@example.com",
            phone="9876543211",
            designation="Senior Counselor",
        )
        self.emp3 = User.objects.create_user(
            username="emp_gamma",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Gamma",
            last_name="Three",
            email="gamma@example.com",
            phone="9876543212",
            designation="Associate Counselor",
        )
        self.inactive_emp = User.objects.create_user(
            username="emp_inactive",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Inactive",
            last_name="User",
            is_active=False,
        )
        self.admin_user = User.objects.create_user(
            username="crm_admin",
            password="StrongPassword123!",
            role=User.Role.ADMIN,
            first_name="Admin",
            last_name="Boss",
        )
        self.superuser = User.objects.create_superuser(
            username="root_super",
            email="root@example.com",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
        )
        self.status_url = "/api/v1/peer-appreciation/status/"
        self.collection_url = "/api/v1/peer-appreciation/"

    def test_eligible_employee_can_submit_boundary_scores_1_and_10(self):
        self.client.force_authenticate(user=self.emp1)

        resp1 = self.client.post(
            self.collection_url,
            {"employee_id": self.emp2.pk, "score": 1},
            format="json",
        )
        self.assertEqual(resp1.status_code, status.HTTP_201_CREATED)
        self.assertEqual(resp1.data["score"], 1)
        self.assertEqual(resp1.data["month"], get_current_appreciation_month())

        resp10 = self.client.post(
            self.collection_url,
            {"employee_id": self.emp3.pk, "score": 10},
            format="json",
        )
        self.assertEqual(resp10.status_code, status.HTTP_201_CREATED)
        self.assertEqual(resp10.data["score"], 10)

    def test_invalid_scores_0_11_decimal_and_non_integer_rejected(self):
        self.client.force_authenticate(user=self.emp1)
        for bad_score in [0, 11, -3, 7.5, "7.5", "eight", True, False, None]:
            resp = self.client.post(
                self.collection_url,
                {"employee_id": self.emp2.pk, "score": bad_score},
                format="json",
            )
            self.assertEqual(
                resp.status_code,
                status.HTTP_400_BAD_REQUEST,
                msg=f"Expected 400 for score={bad_score!r}, got {resp.status_code}",
            )

    def test_self_inactive_admin_and_superuser_targets_rejected(self):
        self.client.force_authenticate(user=self.emp1)
        for invalid_target in [self.emp1, self.inactive_emp, self.admin_user, self.superuser]:
            resp = self.client.post(
                self.collection_url,
                {"employee_id": invalid_target.pk, "score": 8},
                format="json",
            )
            self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)

    def test_inactive_admin_and_superuser_reviewers_blocked_from_employee_endpoints(self):
        for non_eligible_reviewer in [self.inactive_emp, self.admin_user, self.superuser]:
            self.client.force_authenticate(user=non_eligible_reviewer)
            status_resp = self.client.get(self.status_url)
            self.assertEqual(status_resp.status_code, status.HTTP_403_FORBIDDEN)
            post_resp = self.client.post(
                self.collection_url,
                {"employee_id": self.emp2.pk, "score": 8},
                format="json",
            )
            self.assertEqual(post_resp.status_code, status.HTTP_403_FORBIDDEN)

    def test_client_supplied_arbitrary_month_or_unknown_fields_rejected(self):
        self.client.force_authenticate(user=self.emp1)
        resp_month = self.client.post(
            self.collection_url,
            {"employee_id": self.emp2.pk, "score": 8, "month": "2020-01"},
            format="json",
        )
        self.assertEqual(resp_month.status_code, status.HTTP_400_BAD_REQUEST)

        resp_comment = self.client.post(
            self.collection_url,
            {"employee_id": self.emp2.pk, "score": 8, "comment": "Great work"},
            format="json",
        )
        self.assertEqual(resp_comment.status_code, status.HTTP_400_BAD_REQUEST)

    def test_exact_duplicate_retry_is_idempotent_and_different_score_conflicts(self):
        self.client.force_authenticate(user=self.emp1)
        event_id = str(uuid4())

        first = self.client.post(
            self.collection_url,
            {"employee_id": self.emp2.pk, "score": 8, "client_event_id": event_id},
            format="json",
        )
        self.assertEqual(first.status_code, status.HTTP_201_CREATED)

        # Exact retry with same score and event_id returns 200 OK without creating duplicate row
        retry = self.client.post(
            self.collection_url,
            {"employee_id": self.emp2.pk, "score": 8, "client_event_id": event_id},
            format="json",
        )
        self.assertEqual(retry.status_code, status.HTTP_200_OK)
        self.assertEqual(retry.data["id"], first.data["id"])
        self.assertEqual(PeerAppreciation.objects.count(), 1)

        # Attempting to submit a different score for the same colleague in the same month returns 409
        conflict = self.client.post(
            self.collection_url,
            {"employee_id": self.emp2.pk, "score": 9},
            format="json",
        )
        self.assertEqual(conflict.status_code, status.HTTP_409_CONFLICT)

        # Reusing the same client_event_id for a different colleague also returns 409
        event_conflict = self.client.post(
            self.collection_url,
            {"employee_id": self.emp3.pk, "score": 8, "client_event_id": event_id},
            format="json",
        )
        self.assertEqual(event_conflict.status_code, status.HTTP_409_CONFLICT)

    def test_status_endpoint_privacy_safe_colleague_fields_and_aggregate_only_received(self):
        # emp2 and emp3 both rate emp1
        self.client.force_authenticate(user=self.emp2)
        self.client.post(self.collection_url, {"employee_id": self.emp1.pk, "score": 7}, format="json")
        self.client.force_authenticate(user=self.emp3)
        self.client.post(self.collection_url, {"employee_id": self.emp1.pk, "score": 10}, format="json")

        # Now emp1 fetches status
        self.client.force_authenticate(user=self.emp1)
        resp = self.client.get(self.status_url)
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        data = resp.data

        self.assertEqual(data["total_eligible_peers"], 2)
        self.assertEqual(data["completed_count"], 0)
        self.assertEqual(data["remaining_count"], 2)
        self.assertTrue(data["has_pending"])
        self.assertFalse(data["is_completed"])

        # Pending peers contain ONLY safe fields (id, username, full_name, designation)
        for peer in data["pending_peers"]:
            self.assertEqual(
                set(peer.keys()),
                {"id", "username", "full_name", "designation"},
            )
            self.assertNotIn("email", peer)
            self.assertNotIn("phone", peer)

        # Received appreciation contains ONLY month, average_score, review_count
        received = data["received_appreciation"]
        self.assertEqual(set(received.keys()), {"month", "average_score", "review_count"})
        self.assertEqual(received["review_count"], 2)
        self.assertEqual(received["average_score"], 8.5)

        # Ensure reviewer identities (emp_beta, emp_gamma) do NOT appear in received_appreciation
        raw_received_str = str(received)
        self.assertNotIn("emp_beta", raw_received_str)
        self.assertNotIn("emp_gamma", raw_received_str)

    def test_historical_records_survive_employee_deactivation(self):
        self.client.force_authenticate(user=self.emp1)
        self.client.post(self.collection_url, {"employee_id": self.emp2.pk, "score": 9}, format="json")

        # Deactivate emp2 mid-cycle
        self.emp2.is_active = False
        self.emp2.save(update_fields=["is_active"])

        # Historical record still exists and is included in emp1's given_reviews
        self.assertEqual(PeerAppreciation.objects.count(), 1)
        status_resp = self.client.get(self.status_url)
        self.assertEqual(status_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(status_resp.data["completed_count"], 1)
        self.assertEqual(status_resp.data["remaining_count"], 1)  # only emp3 remains active
        self.assertEqual(status_resp.data["total_eligible_peers"], 2)

    def test_admin_can_audit_and_filter_individual_submissions_while_employees_forbidden(self):
        self.client.force_authenticate(user=self.emp1)
        self.client.post(self.collection_url, {"employee_id": self.emp2.pk, "score": 9}, format="json")
        self.client.post(self.collection_url, {"employee_id": self.emp3.pk, "score": 7}, format="json")

        # Employee cannot GET /api/v1/peer-appreciation/
        emp_audit_resp = self.client.get(self.collection_url)
        self.assertEqual(emp_audit_resp.status_code, status.HTTP_403_FORBIDDEN)

        # Admin can GET and filter
        self.client.force_authenticate(user=self.admin_user)
        admin_resp = self.client.get(self.collection_url)
        self.assertEqual(admin_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(admin_resp.data["count"], 2)
        self.assertEqual(admin_resp.data["summary"]["total_submissions"], 2)
        self.assertEqual(admin_resp.data["summary"]["overall_average_score"], 8.0)

        # Filter by employee_id
        emp2_resp = self.client.get(self.collection_url, {"employee_id": self.emp2.pk})
        self.assertEqual(emp2_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(emp2_resp.data["count"], 1)
        self.assertEqual(emp2_resp.data["results"][0]["employee_username"], "emp_beta")
        self.assertEqual(emp2_resp.data["results"][0]["reviewer_username"], "emp_alpha")
        self.assertEqual(emp2_resp.data["results"][0]["score"], 9)

        # Filter by reviewer_id and month
        current_month = get_current_appreciation_month()
        rev_resp = self.client.get(
            self.collection_url,
            {"reviewer_id": self.emp1.pk, "month": current_month},
        )
        self.assertEqual(rev_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(rev_resp.data["count"], 2)


class PeerAppreciationConcurrencyTests(TransactionTestCase):
    """Verify concurrent duplicate submissions are handled safely without 500 errors."""

    def setUp(self):
        self.emp1 = User.objects.create_user(
            username="conc_emp1",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Conc",
            last_name="One",
        )
        self.emp2 = User.objects.create_user(
            username="conc_emp2",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Conc",
            last_name="Two",
        )

    def test_concurrent_identical_submissions_produce_single_row(self):
        shared_event_id = uuid4()

        def worker():
            try:
                rec, created = submit_peer_appreciation(
                    reviewer=self.emp1,
                    employee_id=self.emp2.pk,
                    score=8,
                    client_event_id=shared_event_id,
                )
                return rec.pk, created
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=4) as executor:
            futures = [executor.submit(worker) for _ in range(4)]
            results = [f.result() for f in futures]

        self.assertEqual(PeerAppreciation.objects.count(), 1)
        created_flags = [flag for _, flag in results]
        self.assertEqual(created_flags.count(True), 1)
        self.assertEqual(created_flags.count(False), 3)


class WebCRMPeerAppreciationAdminTests(TestCase):
    """Verify Admin Web CRM /crm/peer-appreciation/ section and employee list/detail integration."""

    def setUp(self):
        self.password = "StrongPassword123!"
        self.admin_user = User.objects.create_user(
            username="web_appr_admin",
            password=self.password,
            role=User.Role.ADMIN,
            first_name="Web",
            last_name="Admin",
            is_active=True,
        )
        self.emp1 = User.objects.create_user(
            username="web_appr_emp1",
            password=self.password,
            role=User.Role.EMPLOYEE,
            first_name="Rohan",
            last_name="Das",
            is_active=True,
        )
        self.emp2 = User.objects.create_user(
            username="web_appr_emp2",
            password=self.password,
            role=User.Role.EMPLOYEE,
            first_name="Sneha",
            last_name="Roy",
            is_active=True,
        )
        self.current_month = get_current_appreciation_month()
        PeerAppreciation.objects.create(
            reviewer=self.emp1,
            employee=self.emp2,
            month=self.current_month,
            score=9,
        )

    def test_webcrm_peer_appreciation_requires_active_admin(self):
        # Unauthenticated redirects to login
        anon_resp = self.client.get("/crm/peer-appreciation/")
        self.assertEqual(anon_resp.status_code, 302)

        # Employee role is forbidden (403)
        self.client.force_login(self.emp1)
        emp_resp = self.client.get("/crm/peer-appreciation/")
        self.assertEqual(emp_resp.status_code, 403)

    def test_webcrm_peer_appreciation_renders_summary_filters_and_audit_table(self):
        self.client.force_login(self.admin_user)
        resp = self.client.get("/crm/peer-appreciation/")
        self.assertEqual(resp.status_code, 200)
        self.assertContains(resp, "Monthly Peer Appreciation")
        self.assertContains(resp, "Rohan Das")
        self.assertContains(resp, "Sneha Roy")
        self.assertContains(resp, "9 / 10")
        self.assertEqual(resp.context["summary"]["total_submissions"], 1)
        self.assertEqual(resp.context["summary"]["overall_average_score"], 9.0)

        # Filter by employee_id and month
        filtered = self.client.get(
            "/crm/peer-appreciation/",
            {"employee_id": self.emp2.pk, "month": self.current_month},
        )
        self.assertEqual(filtered.status_code, 200)
        self.assertEqual(filtered.context["summary"]["total_submissions"], 1)

        # Invalid month returns 400
        bad_month = self.client.get("/crm/peer-appreciation/", {"month": "2026-13"})
        self.assertEqual(bad_month.status_code, 400)

    def test_employee_list_and_detail_display_separate_peer_rating_metrics(self):
        self.client.force_login(self.admin_user)
        list_resp = self.client.get("/crm/employees/")
        self.assertEqual(list_resp.status_code, 200)
        self.assertContains(list_resp, f"Peer rating ({self.current_month})")
        self.assertContains(list_resp, "9.0 / 10")

        detail_resp = self.client.get(f"/crm/employees/{self.emp2.pk}/")
        self.assertEqual(detail_resp.status_code, 200)
        self.assertContains(detail_resp, "Monthly Peer Appreciation (Collaboration &amp; Support)")
        self.assertContains(detail_resp, "9.00 / 10")

