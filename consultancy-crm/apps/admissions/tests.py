"""Comprehensive tests for IQRA TCS Admissions & Caller Incentives (models, services, REST API, Web CRM)."""

import csv
from datetime import timedelta
from decimal import Decimal
import io

from django.core.exceptions import ValidationError as DjangoValidationError
from django.test import Client, TestCase
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.admissions.models import Admission, AdmissionEvent
from apps.admissions.services import (
    AdmissionConflictError,
    build_admissions_summary,
    cancel_admission,
    create_admission,
    mark_admission_payout_paid,
    today_kolkata,
    update_admission,
)
from apps.leads.models import Lead


class AdmissionsBaseTestCase(TestCase):
    """Shared fixtures for admissions backend, API, and Web CRM tests."""

    @classmethod
    def setUpTestData(cls):
        cls.admin = User.objects.create_user(
            username="adm_admin",
            password="AdminPassword123!",
            role=User.Role.ADMIN,
            first_name="Amina",
            last_name="Admin",
            email="admin@iqracentral.com",
            is_active=True,
        )
        cls.caller_a = User.objects.create_user(
            username="caller_alpha",
            password="EmpPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Riya",
            last_name="Sen",
            email="riya@iqracentral.com",
            designation="Senior Counsellor",
            is_active=True,
        )
        cls.caller_b = User.objects.create_user(
            username="caller_beta",
            password="EmpPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Kabir",
            last_name="Khan",
            email="kabir@iqracentral.com",
            designation="Admission Counsellor",
            is_active=True,
        )
        cls.caller_inactive = User.objects.create_user(
            username="caller_inactive",
            password="EmpPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Former",
            last_name="Caller",
            is_active=False,
        )
        cls.superuser_emp = User.objects.create_user(
            username="super_emp_adm",
            password="SuperPassword123!",
            role=User.Role.EMPLOYEE,
            is_superuser=True,
            is_staff=True,
            is_active=True,
        )

    def _create_lead(
        self,
        *,
        name="Aarav Roy",
        phone="+919830011223",
        email="aarav@example.com",
        course_interest="MBBS Abroad",
        assigned_to=None,
        status_val=Lead.Status.INTERESTED,
        is_archived=False,
    ) -> Lead:
        return Lead.objects.create(
            name=name,
            phone=phone,
            email=email,
            course_interest=course_interest,
            assigned_to=assigned_to,
            status=status_val,
            is_archived=is_archived,
            created_by=self.admin,
        )


class AdmissionServiceAndModelTests(AdmissionsBaseTestCase):
    """Domain service invariants, financial accuracy, and audit immutability."""

    def test_create_lead_admission_converts_lead_and_records_audit_event(self):
        lead = self._create_lead(assigned_to=self.caller_a)
        initial_lead_count = Lead.objects.count()

        admission = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.LEAD,
            lead=lead,
            caller=self.caller_a,
            caller_amount=Decimal("2500.50"),
            institute_name="IQRA Medical Partner",
            student_fee=Decimal("120000.00"),
            notes="Verified enrollment receipt.",
            admin_notes="Internal finance batch #12.",
        )

        self.assertEqual(Lead.objects.count(), initial_lead_count)
        lead.refresh_from_db()
        self.assertEqual(lead.status, Lead.Status.CONVERTED)

        self.assertEqual(admission.student_name, "Aarav Roy")
        self.assertEqual(admission.student_phone, "+919830011223")
        self.assertEqual(admission.course_name, "MBBS Abroad")
        self.assertEqual(admission.caller_amount, Decimal("2500.50"))
        self.assertEqual(admission.status, Admission.Status.CONFIRMED)
        self.assertEqual(admission.payout_status, Admission.PayoutStatus.PENDING)
        self.assertEqual(admission.caller_username_snapshot, "caller_alpha")
        self.assertEqual(admission.caller_name_snapshot, "Riya Sen")

        events = list(admission.events.all())
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].event_type, AdmissionEvent.EventType.CREATED)
        self.assertEqual(events[0].caller_amount_snapshot, Decimal("2500.50"))

    def test_duplicate_confirmed_admission_for_same_lead_blocked_until_cancelled(self):
        lead = self._create_lead(assigned_to=self.caller_a)
        first = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.LEAD,
            lead=lead,
            caller=self.caller_a,
            caller_amount="1500",
        )

        with self.assertRaises(AdmissionConflictError):
            create_admission(
                actor=self.admin,
                source_type=Admission.SourceType.LEAD,
                lead=lead,
                caller=self.caller_b,
                caller_amount="2000",
            )

        # After soft-cancelling first admission, lead can have a new confirmed admission
        cancel_admission(admission_id=first.pk, actor=self.admin, reason="Duplicate entry error")
        second = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.LEAD,
            lead=lead,
            caller=self.caller_b,
            caller_amount="2000",
        )
        self.assertEqual(second.caller_id, self.caller_b.pk)
        self.assertEqual(second.status, Admission.Status.CONFIRMED)

    def test_external_admission_never_creates_or_mutates_leads(self):
        existing_lead = self._create_lead(assigned_to=self.caller_a, status_val=Lead.Status.NEW)
        before_count = Lead.objects.count()

        adm = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.EXTERNAL,
            lead=existing_lead,  # Must be ignored/nulled for EXTERNAL
            caller=self.caller_b,
            caller_amount="3000.00",
            student_name="Neha Chatterjee",
            student_phone="+91 98310 55667",
            course_name="B.Tech CSE",
            mark_as_paid=True,
            payout_reference="UPI-99887766",
        )

        self.assertEqual(Lead.objects.count(), before_count)
        self.assertIsNone(adm.lead)
        existing_lead.refresh_from_db()
        self.assertEqual(existing_lead.status, Lead.Status.NEW)
        self.assertEqual(adm.payout_status, Admission.PayoutStatus.PAID)
        self.assertEqual(adm.payout_reference, "UPI-99887766")
        self.assertIsNotNone(adm.paid_at)
        self.assertEqual(adm.events.count(), 2)

    def test_hard_delete_and_audit_event_mutation_are_blocked(self):
        adm = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.EXTERNAL,
            caller=self.caller_a,
            caller_amount="1200",
            student_name="Zoya Ali",
            student_phone="9876543210",
            course_name="MBA",
        )

        with self.assertRaises(DjangoValidationError):
            adm.delete()
        with self.assertRaises(DjangoValidationError):
            Admission.objects.filter(pk=adm.pk).delete()

        event = adm.events.first()
        with self.assertRaises(DjangoValidationError):
            event.note = "Tampered"
            event.save()
        with self.assertRaises(DjangoValidationError):
            event.delete()
        with self.assertRaises(DjangoValidationError):
            AdmissionEvent.objects.filter(pk=event.pk).update(note="Tampered")

    def test_payout_settlement_locks_caller_and_amount_from_post_settlement_edits(self):
        adm = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.EXTERNAL,
            caller=self.caller_a,
            caller_amount="1800",
            student_name="Vikram Das",
            student_phone="9876501234",
            course_name="BBA",
        )

        # Before settlement, admin can adjust caller and amount
        adm = update_admission(
            admission_id=adm.pk,
            actor=self.admin,
            caller=self.caller_b,
            caller_amount="2200.00",
        )
        self.assertEqual(adm.caller_id, self.caller_b.pk)
        self.assertEqual(adm.caller_amount, Decimal("2200.00"))

        # Mark as paid
        adm = mark_admission_payout_paid(
            admission_id=adm.pk,
            actor=self.admin,
            payout_reference="UTR-1001",
        )
        self.assertEqual(adm.payout_status, Admission.PayoutStatus.PAID)

        # Double-pay blocked
        with self.assertRaises(AdmissionConflictError):
            mark_admission_payout_paid(admission_id=adm.pk, actor=self.admin)

        # Changing caller_amount or caller after PAID is blocked
        with self.assertRaises(AdmissionConflictError):
            update_admission(admission_id=adm.pk, actor=self.admin, caller_amount="5000")
        with self.assertRaises(AdmissionConflictError):
            update_admission(admission_id=adm.pk, actor=self.admin, caller=self.caller_a)

        # Updating non-financial metadata like notes is still permitted
        adm = update_admission(
            admission_id=adm.pk,
            actor=self.admin,
            notes="Updated batch timing",
        )
        self.assertEqual(adm.notes, "Updated batch timing")

    def test_summary_aggregates_exclude_cancelled_admissions(self):
        today = today_kolkata()
        prev_month = today.replace(day=1) - timedelta(days=5)

        a1 = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.EXTERNAL,
            caller=self.caller_a,
            caller_amount="2000.00",
            student_name="Student One",
            student_phone="9000000001",
            course_name="MBBS",
            admission_date=today,
            mark_as_paid=True,
        )
        create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.EXTERNAL,
            caller=self.caller_a,
            caller_amount="1500.50",
            student_name="Student Two",
            student_phone="9000000002",
            course_name="BDS",
            admission_date=prev_month,
        )
        cancelled = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.EXTERNAL,
            caller=self.caller_a,
            caller_amount="9999.00",
            student_name="Cancelled Student",
            student_phone="9000000003",
            course_name="B.Pharm",
            admission_date=today,
        )
        cancel_admission(admission_id=cancelled.pk, actor=self.admin, reason="Withdrawn")

        summary = build_admissions_summary(caller=self.caller_a)
        self.assertEqual(a1.payout_status, Admission.PayoutStatus.PAID)
        self.assertEqual(summary["total_admissions"], 2)
        self.assertEqual(summary["cancelled_admissions"], 1)
        self.assertEqual(summary["paid_count"], 1)
        self.assertEqual(summary["pending_count"], 1)
        self.assertEqual(summary["total_caller_amount"], "3500.50")
        self.assertEqual(summary["paid_caller_amount"], "2000.00")
        self.assertEqual(summary["pending_caller_amount"], "1500.50")
        self.assertEqual(summary["today_admissions"], 1)
        self.assertEqual(summary["today_caller_amount"], "2000.00")


class AdmissionAPITests(AdmissionsBaseTestCase):
    """REST API RBAC, strict caller isolation, anti-IDOR, and admin workflows."""

    LIST_URL = "/api/v1/admissions/"
    SUMMARY_URL = "/api/v1/admissions/summary/"

    def setUp(self):
        self.client = APIClient()

    def test_unauthenticated_requests_rejected_401(self):
        self.assertEqual(self.client.get(self.LIST_URL).status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(self.client.get(self.SUMMARY_URL).status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(self.client.post(self.LIST_URL, {}).status_code, status.HTTP_401_UNAUTHORIZED)

    def test_admin_full_lifecycle_and_strict_employee_isolation(self):
        lead_a = self._create_lead(name="Priya Das", assigned_to=self.caller_a)

        # Admin creates admission via API for Caller A
        self.client.force_authenticate(user=self.admin)
        create_res = self.client.post(
            self.LIST_URL,
            {
                "source_type": "LEAD",
                "lead_id": lead_a.pk,
                "caller_id": self.caller_a.pk,
                "caller_amount": "2750.00",
                "course_name": "MBBS Abroad",
                "institute_name": "Tbilisi Medical",
                "student_fee": "450000.00",
                "notes": "Congrats on closing!",
                "admin_notes": "SECRET_ADMIN_ACCOUNTING_NOTE",
            },
            format="json",
        )
        self.assertEqual(create_res.status_code, status.HTTP_201_CREATED)
        adm_a_id = create_res.data["id"]
        self.assertEqual(create_res.data["caller_amount"], "2750.00")
        self.assertEqual(create_res.data["admin_notes"], "SECRET_ADMIN_ACCOUNTING_NOTE")

        # Admin creates external admission for Caller B
        create_b = self.client.post(
            self.LIST_URL,
            {
                "source_type": "EXTERNAL",
                "caller_id": self.caller_b.pk,
                "caller_amount": "1250.00",
                "student_name": "Sohan Pal",
                "student_phone": "9830012345",
                "course_name": "B.Tech",
                "admin_notes": "CALLER_B_SECRET",
            },
            format="json",
        )
        self.assertEqual(create_b.status_code, status.HTTP_201_CREATED)
        adm_b_id = create_b.data["id"]

        # Caller A can list ONLY their own admissions & sees zero admin_notes
        self.client.force_authenticate(user=self.caller_a)
        list_a = self.client.get(self.LIST_URL)
        self.assertEqual(list_a.status_code, status.HTTP_200_OK)
        self.assertEqual(list_a.data["count"], 1)
        row_a = list_a.data["results"][0]
        self.assertEqual(row_a["id"], adm_a_id)
        self.assertEqual(row_a["caller_amount"], "2750.00")
        self.assertEqual(row_a["notes"], "Congrats on closing!")
        self.assertNotIn("admin_notes", row_a)
        self.assertNotIn("paid_by_id", row_a)
        self.assertNotIn("cancelled_by_id", row_a)

        # Caller A cannot probe Caller B via ?caller_id= (400) or detail endpoint (404)
        self.assertEqual(
            self.client.get(self.LIST_URL, {"caller_id": self.caller_b.pk}).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.get(self.SUMMARY_URL, {"caller_id": self.caller_b.pk}).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.get(f"{self.LIST_URL}{adm_b_id}/").status_code,
            status.HTTP_404_NOT_FOUND,
        )

        # Caller A CAN read own detail (without admin_notes)
        detail_a = self.client.get(f"{self.LIST_URL}{adm_a_id}/")
        self.assertEqual(detail_a.status_code, status.HTTP_200_OK)
        self.assertNotIn("admin_notes", detail_a.data)

        # Caller A summary shows strictly own amounts
        summary_a = self.client.get(self.SUMMARY_URL)
        self.assertEqual(summary_a.status_code, status.HTTP_200_OK)
        self.assertEqual(summary_a.data["total_admissions"], 1)
        self.assertEqual(summary_a.data["total_caller_amount"], "2750.00")
        self.assertEqual(summary_a.data["pending_caller_amount"], "2750.00")
        self.assertEqual(summary_a.data["paid_caller_amount"], "0.00")

        # Caller A CANNOT create, patch, mark-paid, or cancel (all 403)
        self.assertEqual(
            self.client.post(
                self.LIST_URL,
                {
                    "source_type": "EXTERNAL",
                    "caller_id": self.caller_a.pk,
                    "caller_amount": "5000",
                    "student_name": "Hack",
                    "student_phone": "9999999999",
                    "course_name": "MBBS",
                },
                format="json",
            ).status_code,
            status.HTTP_403_FORBIDDEN,
        )
        self.assertEqual(
            self.client.patch(f"{self.LIST_URL}{adm_a_id}/", {"caller_amount": "9999"}, format="json").status_code,
            status.HTTP_403_FORBIDDEN,
        )
        self.assertEqual(
            self.client.post(f"{self.LIST_URL}{adm_a_id}/mark-paid/", {}, format="json").status_code,
            status.HTTP_403_FORBIDDEN,
        )
        self.assertEqual(
            self.client.post(f"{self.LIST_URL}{adm_a_id}/cancel/", {}, format="json").status_code,
            status.HTTP_403_FORBIDDEN,
        )

        # Admin marks Caller A's payout as PAID
        self.client.force_authenticate(user=self.admin)
        paid_res = self.client.post(
            f"{self.LIST_URL}{adm_a_id}/mark-paid/",
            {"payout_reference": "UTR-ABC-123"},
            format="json",
        )
        self.assertEqual(paid_res.status_code, status.HTTP_200_OK)
        self.assertEqual(paid_res.data["payout_status"], "PAID")
        self.assertEqual(paid_res.data["payout_reference"], "UTR-ABC-123")

        # Caller A summary immediately reflects paid status
        self.client.force_authenticate(user=self.caller_a)
        summary_a2 = self.client.get(self.SUMMARY_URL)
        self.assertEqual(summary_a2.data["paid_caller_amount"], "2750.00")
        self.assertEqual(summary_a2.data["pending_caller_amount"], "0.00")

        # Inactive employee rejected
        self.client.force_authenticate(user=self.caller_inactive)
        self.assertEqual(self.client.get(self.LIST_URL).status_code, status.HTTP_403_FORBIDDEN)


class AdmissionWebCRMTests(AdmissionsBaseTestCase):
    """Admin Web CRM (/crm/admissions/) views, forms, payout actions, exports, and cross-links."""

    def setUp(self):
        self.web_client = Client()

    def test_employee_and_anonymous_blocked_from_webcrm_admissions(self):
        anon_res = self.web_client.get(reverse("webcrm:admission-list"))
        self.assertEqual(anon_res.status_code, 302)
        self.assertIn("/crm/login/", anon_res["Location"])

        self.web_client.force_login(self.caller_a)
        emp_res = self.web_client.get(reverse("webcrm:admission-list"))
        self.assertEqual(emp_res.status_code, 403)

    def test_admin_webcrm_admission_workflow_and_exports(self):
        lead = self._create_lead(name="Meera Ghosh", phone="9830198301", assigned_to=self.caller_a)
        self.web_client.force_login(self.admin)

        # Lead detail displays Record Admission CTA
        lead_detail = self.web_client.get(reverse("webcrm:lead-detail", args=[lead.pk]))
        self.assertEqual(lead_detail.status_code, 200)
        self.assertContains(lead_detail, "Record admission")

        # Create page with ?lead_id prefills lead & assigned caller
        create_get = self.web_client.get(reverse("webcrm:admission-create") + f"?lead_id={lead.pk}")
        self.assertEqual(create_get.status_code, 200)
        self.assertContains(create_get, "Meera Ghosh")

        # Submit Lead admission via Web CRM
        post_res = self.web_client.post(
            reverse("webcrm:admission-create"),
            {
                "source_type": "LEAD",
                "lead": lead.pk,
                "caller": self.caller_a.pk,
                "caller_amount": "3500.00",
                "student_name": "Meera Ghosh",
                "student_phone": "9830198301",
                "course_name": "MBBS Abroad",
                "institute_name": "Kazakh National",
                "admission_date": today_kolkata().isoformat(),
                "student_fee": "350000.00",
                "notes": "First installment cleared.",
                "admin_notes": "=cmd|'/C calc'!A0",  # Also exercises formula-safe CSV export
            },
        )
        self.assertEqual(post_res.status_code, 302)
        adm = Admission.objects.get(lead=lead)
        self.assertRedirects(post_res, reverse("webcrm:admission-detail", args=[adm.pk]))

        # Lead is now CONVERTED and lead detail shows Admission badge
        lead.refresh_from_db()
        self.assertEqual(lead.status, Lead.Status.CONVERTED)
        lead_detail_after = self.web_client.get(reverse("webcrm:lead-detail", args=[lead.pk]))
        self.assertContains(lead_detail_after, f"Admission #{adm.pk}")

        # Employee detail displays Admissions & Caller Incentives summary
        emp_detail = self.web_client.get(reverse("webcrm:employee-detail", args=[self.caller_a.pk]))
        self.assertEqual(emp_detail.status_code, 200)
        self.assertContains(emp_detail, "Admissions &amp; Caller Incentives")
        self.assertContains(emp_detail, "3500.00")

        # Admissions list displays KPIs, caller breakdown, and row
        list_res = self.web_client.get(reverse("webcrm:admission-list"))
        self.assertEqual(list_res.status_code, 200)
        self.assertContains(list_res, "Meera Ghosh")
        self.assertContains(list_res, "3500.00")

        # Mark payout as PAID via Web CRM
        paid_res = self.web_client.post(
            reverse("webcrm:admission-mark-paid", args=[adm.pk]),
            {"payout_reference": "UPI-WEB-7788"},
        )
        self.assertEqual(paid_res.status_code, 302)
        adm.refresh_from_db()
        self.assertEqual(adm.payout_status, Admission.PayoutStatus.PAID)
        self.assertEqual(adm.payout_reference, "UPI-WEB-7788")

        # CSV export succeeds and includes row
        csv_res = self.web_client.get(reverse("webcrm:admission-export") + "?export_format=csv")
        self.assertEqual(csv_res.status_code, 200)
        self.assertIn("text/csv", csv_res["Content-Type"])
        rows = list(csv.reader(io.StringIO(csv_res.content.decode("utf-8"))))
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][4], "Meera Ghosh")
        self.assertEqual(rows[1][12], "3500.00")
        self.assertEqual(rows[1][14], "Paid")

        # XLSX export succeeds
        xlsx_res = self.web_client.get(reverse("webcrm:admission-export") + "?export_format=xlsx")
        self.assertEqual(xlsx_res.status_code, 200)
        self.assertIn("spreadsheetml", xlsx_res["Content-Type"])
        self.assertTrue(xlsx_res.content.startswith(b"PK"))
