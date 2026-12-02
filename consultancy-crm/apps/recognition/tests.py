"""Comprehensive tests for Employee Stars & Points Recognition (models, services, API, Web CRM)."""

import csv
import io

from django.core.exceptions import ValidationError as DjangoValidationError
from django.test import Client, TestCase
from django.urls import reverse
from rest_framework import status
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.recognition.models import EmployeeReward
from apps.recognition.services import (
    RecognitionConflictError,
    build_employee_recognition_summary,
    grant_employee_reward,
    revoke_employee_reward,
)


class RecognitionBaseTestCase(TestCase):
    """Shared fixtures for recognition tests."""

    @classmethod
    def setUpTestData(cls):
        cls.admin = User.objects.create_user(
            username="recog_admin",
            password="AdminPassword123!",
            role=User.Role.ADMIN,
            first_name="Nadia",
            last_name="Admin",
            is_active=True,
        )
        cls.emp_a = User.objects.create_user(
            username="emp_star_a",
            password="EmpPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Ananya",
            last_name="Bose",
            designation="Senior Telecaller",
            is_active=True,
        )
        cls.emp_b = User.objects.create_user(
            username="emp_star_b",
            password="EmpPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Rohan",
            last_name="Mehta",
            designation="Admission Executive",
            is_active=True,
        )
        cls.emp_inactive = User.objects.create_user(
            username="emp_star_inactive",
            password="EmpPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Inactive",
            last_name="User",
            is_active=False,
        )


class RecognitionServiceAndModelTests(RecognitionBaseTestCase):
    """Service invariants, negative balance guards, tiering, and hard-delete protection."""

    def test_grant_stars_points_and_both_with_summary_and_tier(self):
        r1 = grant_employee_reward(
            actor=self.admin,
            employee=self.emp_a,
            stars=5,
            points=0,
            title="Weekly Star",
            reason="Zero missed follow-ups all week!",
            admin_notes="Internal HR note.",
        )
        r2 = grant_employee_reward(
            actor=self.admin,
            employee=self.emp_a,
            stars=0,
            points=250,
            category=EmployeeReward.Category.ADMISSION_BONUS,
            reason="Closed 3 MBBS admissions.",
        )
        r3 = grant_employee_reward(
            actor=self.admin,
            employee=self.emp_a,
            stars=3,
            points=500,
            title="Monthly Top Performer",
        )

        self.assertEqual(r1.award_type, EmployeeReward.AwardType.STARS)
        self.assertEqual(r2.award_type, EmployeeReward.AwardType.POINTS)
        self.assertEqual(r3.award_type, EmployeeReward.AwardType.BOTH)

        summary = build_employee_recognition_summary(employee=self.emp_a)
        self.assertEqual(summary["total_stars"], 8)
        self.assertEqual(summary["total_points"], 750)
        self.assertEqual(summary["awards_count"], 3)
        # score = 8*50 + 750 = 1150 -> Gold Star
        self.assertEqual(summary["badge_tier"], "Gold Star")

    def test_zero_award_inactive_target_and_underflow_deduction_rejected(self):
        with self.assertRaises(DRFValidationError):
            grant_employee_reward(actor=self.admin, employee=self.emp_a, stars=0, points=0)

        with self.assertRaises(DRFValidationError):
            grant_employee_reward(actor=self.admin, employee=self.emp_inactive, stars=2)

        with self.assertRaises(DRFValidationError):
            grant_employee_reward(actor=self.admin, employee=self.admin, stars=2)

        # Cannot deduct below 0
        with self.assertRaises(DRFValidationError):
            grant_employee_reward(actor=self.admin, employee=self.emp_a, stars=-1)
        with self.assertRaises(DRFValidationError):
            grant_employee_reward(actor=self.admin, employee=self.emp_a, points=-50)

    def test_revoke_excludes_from_totals_and_hard_delete_is_blocked(self):
        reward = grant_employee_reward(
            actor=self.admin,
            employee=self.emp_a,
            stars=4,
            points=200,
        )
        with self.assertRaises(DjangoValidationError):
            reward.delete()
        with self.assertRaises(DjangoValidationError):
            EmployeeReward.objects.filter(pk=reward.pk).delete()

        revoked = revoke_employee_reward(
            reward_id=reward.pk,
            actor=self.admin,
            reason="Entered on wrong employee",
        )
        self.assertTrue(revoked.is_revoked)
        self.assertIsNotNone(revoked.revoked_at)

        # Double revoke raises 409 conflict
        with self.assertRaises(RecognitionConflictError):
            revoke_employee_reward(reward_id=reward.pk, actor=self.admin)

        summary = build_employee_recognition_summary(employee=self.emp_a)
        self.assertEqual(summary["total_stars"], 0)
        self.assertEqual(summary["total_points"], 0)
        self.assertEqual(summary["awards_count"], 0)
        self.assertEqual(summary["revoked_count"], 1)


class RecognitionAPITests(RecognitionBaseTestCase):
    """REST API RBAC, strict employee isolation, and admin workflows."""

    LIST_URL = "/api/v1/recognition/"
    SUMMARY_URL = "/api/v1/recognition/summary/"

    def setUp(self):
        self.client = APIClient()

    def test_unauthenticated_rejected_401(self):
        self.assertEqual(self.client.get(self.LIST_URL).status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(self.client.get(self.SUMMARY_URL).status_code, status.HTTP_401_UNAUTHORIZED)

    def test_admin_awards_and_employee_profile_isolation(self):
        self.client.force_authenticate(user=self.admin)
        res_a = self.client.post(
            self.LIST_URL,
            {
                "employee_id": self.emp_a.pk,
                "stars": 5,
                "points": 300,
                "category": "PERFORMANCE",
                "title": "Five-Star Counsellor",
                "reason": "Consistent daily follow-up completion.",
                "admin_notes": "SECRET_RECOGNITION_NOTE",
            },
            format="json",
        )
        self.assertEqual(res_a.status_code, status.HTTP_201_CREATED)
        rw_a_id = res_a.data["id"]

        res_b = self.client.post(
            self.LIST_URL,
            {
                "employee_id": self.emp_b.pk,
                "stars": 2,
                "points": 100,
                "title": "Team Helper",
            },
            format="json",
        )
        self.assertEqual(res_b.status_code, status.HTTP_201_CREATED)
        rw_b_id = res_b.data["id"]

        # Employee A views summary & list -> ONLY own rewards, ZERO admin_notes
        self.client.force_authenticate(user=self.emp_a)
        summary_a = self.client.get(self.SUMMARY_URL)
        self.assertEqual(summary_a.status_code, status.HTTP_200_OK)
        self.assertEqual(summary_a.data["total_stars"], 5)
        self.assertEqual(summary_a.data["total_points"], 300)
        self.assertEqual(summary_a.data["awards_count"], 1)
        self.assertEqual(len(summary_a.data["recent_awards"]), 1)
        self.assertNotIn("admin_notes", summary_a.data["recent_awards"][0])

        list_a = self.client.get(self.LIST_URL)
        self.assertEqual(list_a.status_code, status.HTTP_200_OK)
        self.assertEqual(list_a.data["count"], 1)
        self.assertEqual(list_a.data["results"][0]["id"], rw_a_id)
        self.assertNotIn("admin_notes", list_a.data["results"][0])

        # Anti-IDOR checks
        self.assertEqual(
            self.client.get(self.LIST_URL, {"employee_id": self.emp_b.pk}).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.get(self.SUMMARY_URL, {"employee_id": self.emp_b.pk}).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.get(f"{self.LIST_URL}{rw_b_id}/").status_code,
            status.HTTP_404_NOT_FOUND,
        )

        # Employee cannot grant or revoke (403)
        self.assertEqual(
            self.client.post(
                self.LIST_URL,
                {"employee_id": self.emp_a.pk, "stars": 10},
                format="json",
            ).status_code,
            status.HTTP_403_FORBIDDEN,
        )
        self.assertEqual(
            self.client.post(f"{self.LIST_URL}{rw_a_id}/revoke/", {}, format="json").status_code,
            status.HTTP_403_FORBIDDEN,
        )

        # Admin revokes Employee A's award -> disappears from Employee A's profile totals & detail
        self.client.force_authenticate(user=self.admin)
        rev_res = self.client.post(
            f"{self.LIST_URL}{rw_a_id}/revoke/",
            {"reason": "Test revoke"},
            format="json",
        )
        self.assertEqual(rev_res.status_code, status.HTTP_200_OK)
        self.assertTrue(rev_res.data["is_revoked"])

        self.client.force_authenticate(user=self.emp_a)
        summary_after = self.client.get(self.SUMMARY_URL)
        self.assertEqual(summary_after.data["total_stars"], 0)
        self.assertEqual(summary_after.data["total_points"], 0)
        self.assertEqual(
            self.client.get(f"{self.LIST_URL}{rw_a_id}/").status_code,
            status.HTTP_404_NOT_FOUND,
        )


class RecognitionWebCRMTests(RecognitionBaseTestCase):
    """Admin Web CRM views for granting/revoking stars & points on employee profile & hub."""

    def setUp(self):
        self.web_client = Client()

    def test_employee_cannot_access_webcrm_recognition(self):
        self.web_client.force_login(self.emp_a)
        self.assertEqual(
            self.web_client.get(reverse("webcrm:recognition-list")).status_code,
            403,
        )

    def test_admin_gives_stars_and_points_from_employee_profile_and_exports(self):
        self.web_client.force_login(self.admin)

        # Inline award posted from individual employee profile page
        profile_url = reverse("webcrm:employee-detail", args=[self.emp_a.pk])
        post_res = self.web_client.post(
            reverse("webcrm:recognition-award"),
            {
                "employee": self.emp_a.pk,
                "stars": 4,
                "points": 200,
                "category": "PERFORMANCE",
                "title": "Top Counsellor",
                "reason": "Amazing effort this week!",
                "next": profile_url,
            },
        )
        self.assertRedirects(post_res, profile_url)

        # Employee profile displays stars, points, and badge
        profile_res = self.web_client.get(profile_url)
        self.assertEqual(profile_res.status_code, 200)
        self.assertContains(profile_res, "4 Stars")
        self.assertContains(profile_res, "200 pts")
        self.assertContains(profile_res, "Top Counsellor")

        # Team roster shows Stars & Points column values
        roster_res = self.web_client.get(reverse("webcrm:employee-list"))
        self.assertEqual(roster_res.status_code, 200)
        self.assertContains(roster_res, "200 pts")

        # Hub page displays leaderboard and ledger
        hub_res = self.web_client.get(reverse("webcrm:recognition-list"))
        self.assertEqual(hub_res.status_code, 200)
        self.assertContains(hub_res, "Ananya Bose")
        self.assertContains(hub_res, "200 pts")

        # CSV & XLSX export
        csv_res = self.web_client.get(reverse("webcrm:recognition-export") + "?export_format=csv")
        self.assertEqual(csv_res.status_code, 200)
        rows = list(csv.reader(io.StringIO(csv_res.content.decode("utf-8"))))
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][5], "4")
        self.assertEqual(rows[1][6], "200")

        xlsx_res = self.web_client.get(reverse("webcrm:recognition-export") + "?export_format=xlsx")
        self.assertEqual(xlsx_res.status_code, 200)
        self.assertTrue(xlsx_res.content.startswith(b"PK"))
