"""Comprehensive tests for the IQRA TCS Web CRM MANAGER role, team scoping, and permission boundaries."""

from datetime import date, timedelta
from decimal import Decimal
import tempfile
import uuid

from django.core.exceptions import ValidationError
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from rest_framework_simplejwt.tokens import RefreshToken

from apps.accounts.models import User
from apps.admissions.models import Admission
from apps.calls.models import Call, CallOutcome, CallRecording
from apps.calls.recording_storage import call_recording_storage
from apps.followups.models import FollowUp
from apps.followups.services import create_follow_up
from apps.leads.models import Lead
from apps.recognition.models import EmployeeReward
from apps.webcrm.forms import AdminWebLoginForm


@override_settings(
    PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"]
)
class ManagerRoleSecurityTestCase(TestCase):
    """End-to-end verification of MANAGER role creation, strict caller scoping, and forbidden actions."""

    def setUp(self):
        self._tmp_recordings = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp_recordings.cleanup)
        self._storage_override = override_settings(
            CALL_RECORDINGS_ROOT=self._tmp_recordings.name
        )
        self._storage_override.enable()
        self.addCleanup(self._storage_override.disable)

        self.password = "StrongPass!2026"
        self.admin = User.objects.create_user(
            username="crm_admin",
            password=self.password,
            role=User.Role.ADMIN,
            first_name="Main",
            last_name="Admin",
            is_active=True,
        )
        self.manager_a = User.objects.create_user(
            username="mgr_alpha",
            password=self.password,
            role=User.Role.MANAGER,
            first_name="Alpha",
            last_name="Manager",
            designation="Team Lead A",
            is_active=True,
        )
        self.manager_b = User.objects.create_user(
            username="mgr_beta",
            password=self.password,
            role=User.Role.MANAGER,
            first_name="Beta",
            last_name="Manager",
            is_active=True,
        )
        self.manager_empty = User.objects.create_user(
            username="mgr_empty",
            password=self.password,
            role=User.Role.MANAGER,
            first_name="Empty",
            last_name="Manager",
            is_active=True,
        )
        self.inactive_manager = User.objects.create_user(
            username="mgr_inactive",
            password=self.password,
            role=User.Role.MANAGER,
            is_active=False,
        )

        self.caller1 = User.objects.create_user(
            username="caller_one",
            password=self.password,
            role=User.Role.EMPLOYEE,
            first_name="Caller",
            last_name="One",
            manager=self.manager_a,
            is_active=True,
        )
        self.caller2 = User.objects.create_user(
            username="caller_two",
            password=self.password,
            role=User.Role.EMPLOYEE,
            first_name="Caller",
            last_name="Two",
            manager=self.manager_b,
            is_active=True,
        )
        self.caller3_unmanaged = User.objects.create_user(
            username="caller_three",
            password=self.password,
            role=User.Role.EMPLOYEE,
            first_name="Caller",
            last_name="Three",
            manager=None,
            is_active=True,
        )

        self.lead1 = Lead.objects.create(
            name="Student Alpha",
            phone="9830010001",
            course_interest="MBBS",
            status=Lead.Status.INTERESTED,
            assigned_to=self.caller1,
            internal_notes="TOP-SECRET-ADMIN-NOTE-ALPHA",
            created_by=self.admin,
        )
        self.lead2 = Lead.objects.create(
            name="Student Beta",
            phone="9830010002",
            course_interest="B.Tech",
            status=Lead.Status.CONTACTED,
            assigned_to=self.caller2,
            internal_notes="TOP-SECRET-ADMIN-NOTE-BETA",
            created_by=self.admin,
        )
        self.lead3 = Lead.objects.create(
            name="Student Gamma",
            phone="9830010003",
            status=Lead.Status.NEW,
            assigned_to=self.caller3_unmanaged,
            created_by=self.admin,
        )
        self.unassigned_lead = Lead.objects.create(
            name="Student Unassigned",
            phone="9830010004",
            status=Lead.Status.NEW,
            assigned_to=None,
            created_by=self.admin,
        )

        self.outcome = CallOutcome.objects.create(
            code="INTERESTED_MGR_TEST",
            label="Interested Test",
            display_order=1,
            is_active=True,
        )
        now = timezone.now()
        self.call1 = Call.objects.create(
            client_event_id=uuid.uuid4(),
            request_fingerprint="1" * 64,
            lead=self.lead1,
            caller=self.caller1,
            outcome=self.outcome,
            started_at=now - timedelta(minutes=20),
            ended_at=now - timedelta(minutes=18),
            duration_seconds=120,
            employee_notes="Alpha caller call note",
        )
        self.call2 = Call.objects.create(
            client_event_id=uuid.uuid4(),
            request_fingerprint="2" * 64,
            lead=self.lead2,
            caller=self.caller2,
            outcome=self.outcome,
            started_at=now - timedelta(minutes=15),
            ended_at=now - timedelta(minutes=13),
            duration_seconds=90,
            employee_notes="Beta caller call note",
        )

        storage = call_recording_storage
        audio1_name = storage.save(
            "2026/12/alpha_call.m4a",
            SimpleUploadedFile("alpha.m4a", b"ALPHA-AUDIO-DATA-BYTES", content_type="audio/mp4"),
        )
        audio2_name = storage.save(
            "2026/12/beta_call.m4a",
            SimpleUploadedFile("beta.m4a", b"BETA-AUDIO-DATA-BYTES", content_type="audio/mp4"),
        )
        self.rec1 = CallRecording.objects.create(
            call=self.call1,
            audio_file=audio1_name,
            original_filename="alpha.m4a",
            original_format="m4a",
            content_type="audio/mp4",
            uploaded_file_size=22,
            file_size=22,
            duration_seconds=120,
            source_sha256="a" * 64,
            sha256="a" * 64,
            uploaded_by=self.caller1,
        )
        self.rec2 = CallRecording.objects.create(
            call=self.call2,
            audio_file=audio2_name,
            original_filename="beta.m4a",
            original_format="m4a",
            content_type="audio/mp4",
            uploaded_file_size=21,
            file_size=21,
            duration_seconds=90,
            source_sha256="b" * 64,
            sha256="b" * 64,
            uploaded_by=self.caller2,
        )

        self.fu1 = create_follow_up(
            actor=self.caller1,
            lead_id=self.lead1.id,
            call_id=self.call1.id,
            scheduled_at=now + timedelta(hours=3),
            notes="Callback Student Alpha",
        )
        self.fu2 = create_follow_up(
            actor=self.caller2,
            lead_id=self.lead2.id,
            call_id=self.call2.id,
            scheduled_at=now + timedelta(hours=4),
            notes="Callback Student Beta",
        )

        self.adm1 = Admission.objects.create(
            source_type=Admission.SourceType.LEAD,
            lead=self.lead1,
            caller=self.caller1,
            caller_amount=Decimal("2500.00"),
            student_name=self.lead1.name,
            student_phone=self.lead1.phone,
            course_name="MBBS",
            admission_date=date.today(),
            notes="Visible caller admission note",
            admin_notes="SECRET-ADMISSION-ADMIN-NOTE-1",
            created_by=self.admin,
        )
        self.adm2 = Admission.objects.create(
            source_type=Admission.SourceType.LEAD,
            lead=self.lead2,
            caller=self.caller2,
            caller_amount=Decimal("3000.00"),
            student_name=self.lead2.name,
            student_phone=self.lead2.phone,
            course_name="B.Tech",
            admission_date=date.today(),
            admin_notes="SECRET-ADMISSION-ADMIN-NOTE-2",
            created_by=self.admin,
        )

        self.reward1 = EmployeeReward.objects.create(
            employee=self.caller1,
            award_type=EmployeeReward.AwardType.BOTH,
            stars=3,
            points=150,
            category=EmployeeReward.Category.PERFORMANCE,
            title="Great Week",
            reason="Consistent calling",
            awarded_by=self.admin,
        )

    def _login_web(self, username: str) -> Client:
        client = Client()
        resp = client.post(
            reverse("webcrm:login"),
            {"username": username, "password": self.password},
        )
        self.assertEqual(resp.status_code, 302)
        return client

    # ── 1. Model & Role Properties ────────────────────────────────────────────

    def test_user_role_properties_and_clean_validation(self):
        self.assertTrue(self.admin.is_admin)
        self.assertFalse(self.admin.is_manager)
        self.assertTrue(self.admin.can_access_webcrm)

        self.assertTrue(self.manager_a.is_manager)
        self.assertFalse(self.manager_a.is_admin)
        self.assertFalse(self.manager_a.is_employee)
        self.assertTrue(self.manager_a.can_access_webcrm)

        self.assertTrue(self.caller1.is_employee)
        self.assertFalse(self.caller1.is_manager)
        self.assertFalse(self.caller1.can_access_webcrm)

        # Cannot assign a manager to a non-employee
        self.manager_b.manager = self.manager_a
        with self.assertRaises(ValidationError):
            self.manager_b.clean()
        self.manager_b.manager = None

        # Cannot assign an EMPLOYEE or ADMIN as a caller's manager
        self.caller1.manager = self.admin
        with self.assertRaises(ValidationError):
            self.caller1.clean()
        self.caller1.manager = self.caller2
        with self.assertRaises(ValidationError):
            self.caller1.clean()
        self.caller1.manager = self.manager_a
        self.caller1.clean()

    # ── 2. Authentication & DRF Cross-Surface Isolation ───────────────────────

    def test_manager_web_login_and_inactive_rejection(self):
        # Active manager logs in cleanly
        client = self._login_web(self.manager_a.username)
        dash = client.get(reverse("webcrm:dashboard"))
        self.assertEqual(dash.status_code, 200)
        self.assertContains(dash, "MANAGER")

        # Inactive manager rejected with generic error
        bad_client = Client()
        resp = bad_client.post(
            reverse("webcrm:login"),
            {"username": self.inactive_manager.username, "password": self.password},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertContains(resp, AdminWebLoginForm.GENERIC_AUTH_ERROR)

        # Deactivating manager mid-session revokes access immediately (redirect to login or 403)
        self.manager_a.is_active = False
        self.manager_a.save(update_fields=["is_active"])
        revoked_resp = client.get(reverse("webcrm:dashboard"))
        self.assertIn(revoked_resp.status_code, (302, 403))
        if revoked_resp.status_code == 302:
            self.assertIn(reverse("webcrm:login"), revoked_resp["Location"])

    def test_manager_blocked_from_admin_rest_apis_but_can_act_as_mobile_caller(self):
        api_client = Client()

        # 1. Manager logs into the mobile caller API with the exact same CRM username & password
        login_resp = api_client.post(
            "/api/v1/auth/login/",
            {"username": self.manager_a.username, "password": self.password},
            content_type="application/json",
        )
        self.assertEqual(login_resp.status_code, 200)
        login_data = login_resp.json()
        self.assertEqual(login_data["user"]["role"], User.Role.MANAGER)
        token = login_data["access"]
        auth = {"HTTP_AUTHORIZATION": f"Bearer {token}"}

        # 2. Still strictly blocked (403/405) on ALL Admin-only REST APIs
        admin_blocked_urls = [
            "/api/v1/auth/employees/",
            f"/api/v1/auth/employees/{self.caller1.id}/reset-password/",
            "/api/v1/reports/dashboard/",
            "/api/v1/reports/employees/",
            "/api/v1/reports/export/?report_type=calls",
            "/api/v1/peer-appreciation/",
        ]
        for url in admin_blocked_urls:
            resp = api_client.get(url, **auth)
            self.assertIn(
                resp.status_code,
                (403, 405),
                f"Expected 403/405 for MANAGER on admin API {url}, got {resp.status_code}",
            )

        # Admin-only POST mutations -> 403
        self.assertEqual(
            api_client.post(
                "/api/v1/leads/",
                {"name": "Blocked Lead", "phone": "+919000099999"},
                content_type="application/json",
                **auth,
            ).status_code,
            403,
        )
        self.assertEqual(
            api_client.post(
                "/api/v1/admissions/",
                {
                    "source_type": "EXTERNAL",
                    "caller_id": self.caller1.id,
                    "caller_amount": "500.00",
                    "student_name": "Blocked",
                    "student_phone": "+919000088888",
                    "course_name": "BBA",
                },
                content_type="application/json",
                **auth,
            ).status_code,
            403,
        )

        # Explicitly POST reset-password and recognition award via API -> 403
        self.assertEqual(
            api_client.post(
                f"/api/v1/auth/employees/{self.caller1.id}/reset-password/",
                {"new_password": "NewStrongPassword!99"},
                content_type="application/json",
                **auth,
            ).status_code,
            403,
        )
        self.assertEqual(
            api_client.post(
                "/api/v1/recognition/",
                {"employee_id": self.caller1.id, "stars": 5, "points": 100},
                content_type="application/json",
                **auth,
            ).status_code,
            403,
        )

    # ── 3. Strict Team Scoping (Requirement #2) ───────────────────────────────

    def test_manager_sees_only_assigned_callers_across_all_views(self):
        client = self._login_web(self.manager_a.username)

        # Dashboard: scoped counts only, never leaks caller2 / caller3 / unassigned
        dash = client.get(reverse("webcrm:dashboard"))
        self.assertEqual(dash.status_code, 200)
        summary = dash.context["summary"]
        self.assertEqual(summary["leads"]["total_active"], 1)
        self.assertEqual(summary["leads"]["unassigned_active"], 0)
        self.assertEqual(summary["calls"]["total_calls"], 1)
        self.assertEqual(summary["follow_ups"]["pending_total"], 1)
        self.assertEqual(summary["workload"]["total_employees"], 1)
        self.assertContains(dash, self.caller1.username)
        self.assertNotContains(dash, self.caller2.username)
        self.assertNotContains(dash, self.caller3_unmanaged.username)
        self.assertNotContains(dash, self.lead2.name)
        self.assertNotContains(dash, self.unassigned_lead.name)

        # Filtering dashboard by out-of-team employee_id -> 403
        self.assertEqual(
            client.get(
                f"{reverse('webcrm:dashboard')}?employee_id={self.caller2.id}"
            ).status_code,
            403,
        )

        # Employees list & detail
        emp_list = client.get(reverse("webcrm:employee-list"))
        self.assertEqual(emp_list.status_code, 200)
        self.assertContains(emp_list, self.caller1.username)
        self.assertNotContains(emp_list, self.caller2.username)
        self.assertNotContains(emp_list, self.caller3_unmanaged.username)
        self.assertNotContains(emp_list, self.manager_b.username)

        self.assertEqual(
            client.get(reverse("webcrm:employee-detail", args=[self.caller1.id])).status_code,
            200,
        )
        self.assertEqual(
            client.get(reverse("webcrm:employee-detail", args=[self.caller2.id])).status_code,
            404,
        )
        self.assertEqual(
            client.get(reverse("webcrm:employee-detail", args=[self.caller3_unmanaged.id])).status_code,
            404,
        )

        # Leads list & detail
        leads_list = client.get(reverse("webcrm:lead-list"))
        self.assertEqual(leads_list.status_code, 200)
        self.assertContains(leads_list, self.lead1.name)
        self.assertNotContains(leads_list, self.lead2.name)
        self.assertNotContains(leads_list, self.lead3.name)
        self.assertNotContains(leads_list, self.unassigned_lead.name)

        lead1_detail = client.get(reverse("webcrm:lead-detail", args=[self.lead1.id]))
        self.assertEqual(lead1_detail.status_code, 200)
        self.assertContains(lead1_detail, self.lead1.name)
        self.assertNotContains(lead1_detail, "TOP-SECRET-ADMIN-NOTE-ALPHA")
        self.assertNotContains(lead1_detail, reverse("webcrm:lead-edit", args=[self.lead1.id]))
        self.assertNotContains(lead1_detail, reverse("webcrm:lead-assign", args=[self.lead1.id]))

        self.assertEqual(
            client.get(reverse("webcrm:lead-detail", args=[self.lead2.id])).status_code,
            404,
        )
        self.assertEqual(
            client.get(reverse("webcrm:lead-detail", args=[self.unassigned_lead.id])).status_code,
            404,
        )

        # Calls & Recordings (including stream endpoint + today_count isolation)
        calls_list = client.get(reverse("webcrm:call-list"))
        self.assertEqual(calls_list.status_code, 200)
        self.assertContains(calls_list, "Alpha caller call note")
        self.assertNotContains(calls_list, "Beta caller call note")

        self.assertEqual(
            client.get(reverse("webcrm:call-detail", args=[self.call1.id])).status_code,
            200,
        )
        self.assertEqual(
            client.get(reverse("webcrm:call-detail", args=[self.call2.id])).status_code,
            404,
        )

        rec_list = client.get(reverse("webcrm:recording-list"))
        self.assertEqual(rec_list.status_code, 200)
        self.assertEqual(rec_list.context["summary"]["total_count"], 1)
        self.assertEqual(rec_list.context["summary"]["today_count"], 1)
        self.assertContains(rec_list, self.lead1.name)
        self.assertNotContains(rec_list, self.lead2.name)

        # Can stream own caller's recording, 404 on another caller's recording
        rec1_stream = client.get(
            reverse("webcrm:call-recording-stream", args=[self.call1.id])
        )
        self.assertEqual(rec1_stream.status_code, 200)
        self.assertEqual(b"".join(rec1_stream.streaming_content), b"ALPHA-AUDIO-DATA-BYTES")
        self.assertEqual(
            client.get(
                reverse("webcrm:call-recording-stream", args=[self.call2.id])
            ).status_code,
            404,
        )

        # Follow-ups
        fu_list = client.get(reverse("webcrm:followup-list"))
        self.assertEqual(fu_list.status_code, 200)
        self.assertContains(fu_list, "Callback Student Alpha")
        self.assertNotContains(fu_list, "Callback Student Beta")
        self.assertEqual(
            client.get(reverse("webcrm:followup-detail", args=[self.fu1.id])).status_code,
            200,
        )
        self.assertEqual(
            client.get(reverse("webcrm:followup-detail", args=[self.fu2.id])).status_code,
            404,
        )

        # Admissions (read-only scoped)
        adm_list = client.get(reverse("webcrm:admission-list"))
        self.assertEqual(adm_list.status_code, 200)
        self.assertContains(adm_list, self.lead1.name)
        self.assertNotContains(adm_list, self.lead2.name)
        adm1_detail = client.get(reverse("webcrm:admission-detail", args=[self.adm1.id]))
        self.assertEqual(adm1_detail.status_code, 200)
        self.assertNotContains(adm1_detail, "SECRET-ADMISSION-ADMIN-NOTE-1")
        self.assertNotContains(adm1_detail, reverse("webcrm:admission-mark-paid", args=[self.adm1.id]))
        self.assertEqual(
            client.get(reverse("webcrm:admission-detail", args=[self.adm2.id])).status_code,
            404,
        )

        # Reports & Exports
        for rtype in ("employee_performance", "calls", "leads", "followups"):
            exp = client.get(
                f"{reverse('webcrm:reports-export')}?report_type={rtype}&export_format=csv"
            )
            self.assertEqual(exp.status_code, 200)
            body = exp.content.decode("utf-8")
            self.assertNotIn(self.caller2.username, body)
            self.assertNotIn(self.lead2.name, body)
            self.assertNotIn(self.unassigned_lead.name, body)

        # Exporting with out-of-team employee_id -> 403
        self.assertEqual(
            client.get(
                f"{reverse('webcrm:reports-export')}?report_type=calls&employee_id={self.caller2.id}"
            ).status_code,
            403,
        )

    def test_manager_with_zero_assigned_callers_has_zero_data_leakage(self):
        client = self._login_web(self.manager_empty.username)
        dash = client.get(reverse("webcrm:dashboard"))
        self.assertEqual(dash.status_code, 200)
        summary = dash.context["summary"]
        self.assertEqual(summary["leads"]["total_active"], 0)
        self.assertEqual(summary["leads"]["unassigned_active"], 0)
        self.assertEqual(summary["calls"]["total_calls"], 0)
        self.assertEqual(summary["follow_ups"]["pending_total"], 0)
        self.assertEqual(summary["workload"]["total_employees"], 0)

        for url_name in (
            "webcrm:lead-list",
            "webcrm:employee-list",
            "webcrm:call-list",
            "webcrm:recording-list",
            "webcrm:followup-list",
            "webcrm:admission-list",
        ):
            resp = client.get(reverse(url_name))
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.context["page_obj"].paginator.count, 0)

    # ── 4. Strictly Blocked Actions (Requirements #1 & #3) ────────────────────

    def test_manager_cannot_change_password_or_give_stars_points_or_admin_mutate(self):
        client = self._login_web(self.manager_a.username)

        # Requirement #3a: CANNOT reset caller password (even for own assigned caller)
        reset_resp = client.post(
            reverse("webcrm:employee-reset-password", args=[self.caller1.id]),
            {
                "new_password": "HackedPassword!2026",
                "confirm_password": "HackedPassword!2026",
            },
        )
        self.assertEqual(reset_resp.status_code, 403)
        self.caller1.refresh_from_db()
        self.assertTrue(self.caller1.check_password(self.password))
        self.assertFalse(self.caller1.check_password("HackedPassword!2026"))

        # Requirement #3b: CANNOT view stars-points hub, award stars/points, or revoke rewards
        self.assertEqual(client.get(reverse("webcrm:recognition-list")).status_code, 403)
        award_resp = client.post(
            reverse("webcrm:recognition-award"),
            {
                "employee": self.caller1.id,
                "stars": 5,
                "points": 500,
                "category": "PERFORMANCE",
                "title": "Unauthorized",
            },
        )
        self.assertEqual(award_resp.status_code, 403)
        self.assertEqual(EmployeeReward.objects.filter(employee=self.caller1).count(), 1)

        revoke_resp = client.post(
            reverse("webcrm:recognition-revoke", args=[self.reward1.id]),
            {"reason": "Unauthorized revoke"},
        )
        self.assertEqual(revoke_resp.status_code, 403)
        self.reward1.refresh_from_db()
        self.assertFalse(self.reward1.is_revoked)
        self.assertEqual(client.get(reverse("webcrm:recognition-export")).status_code, 403)

        # Requirement #1: Limited permissions — blocked on all other Admin mutations & config
        forbidden_gets = [
            reverse("webcrm:employee-create"),
            reverse("webcrm:manager-list"),
            reverse("webcrm:manager-create"),
            reverse("webcrm:manager-detail", args=[self.manager_a.id]),
            reverse("webcrm:lead-create"),
            reverse("webcrm:lead-edit", args=[self.lead1.id]),
            reverse("webcrm:lead-import"),
            reverse("webcrm:call-outcome-list"),
            reverse("webcrm:peer-appreciation-list"),
            reverse("webcrm:app-release-list"),
            reverse("webcrm:admission-create"),
            reverse("webcrm:admission-edit", args=[self.adm1.id]),
            reverse("webcrm:admission-export"),
        ]
        for url in forbidden_gets:
            self.assertEqual(
                client.get(url).status_code,
                403,
                f"Expected 403 on GET {url} for MANAGER",
            )

        forbidden_posts = [
            reverse("webcrm:employee-edit", args=[self.caller1.id]),
            reverse("webcrm:employee-toggle-active", args=[self.caller1.id]),
            reverse("webcrm:manager-assign-callers", args=[self.manager_a.id]),
            reverse("webcrm:lead-assign", args=[self.lead1.id]),
            reverse("webcrm:lead-bulk-assign"),
            reverse("webcrm:lead-archive-toggle", args=[self.lead1.id]),
            reverse("webcrm:call-delete", args=[self.call1.id]),
            reverse("webcrm:call-recording-delete", args=[self.call1.id]),
            reverse("webcrm:followup-cancel", args=[self.fu1.id]),
            reverse("webcrm:admission-mark-paid", args=[self.adm1.id]),
            reverse("webcrm:admission-cancel", args=[self.adm1.id]),
        ]
        for url in forbidden_posts:
            self.assertEqual(
                client.post(url, {}).status_code,
                403,
                f"Expected 403 on POST {url} for MANAGER",
            )

        # Call/recording pages must hide Admin-only delete controls from Manager
        call_del_url = reverse("webcrm:call-delete", args=[self.call1.id])
        rec_del_url = reverse("webcrm:call-recording-delete", args=[self.call1.id])
        self.assertNotContains(client.get(reverse("webcrm:call-list")), call_del_url)
        call_detail_resp = client.get(reverse("webcrm:call-detail", args=[self.call1.id]))
        self.assertNotContains(call_detail_resp, call_del_url)
        self.assertNotContains(call_detail_resp, rec_del_url)
        self.assertNotContains(client.get(reverse("webcrm:recording-list")), rec_del_url)

        # Template check: employee detail page hides password reset, award form, revoke, edit, deactivate
        emp_detail = client.get(reverse("webcrm:employee-detail", args=[self.caller1.id]))
        self.assertEqual(emp_detail.status_code, 200)
        self.assertNotContains(emp_detail, "Reset caller password")
        self.assertNotContains(emp_detail, reverse("webcrm:employee-reset-password", args=[self.caller1.id]))
        self.assertNotContains(emp_detail, reverse("webcrm:recognition-award"))
        self.assertNotContains(emp_detail, reverse("webcrm:recognition-revoke", args=[self.reward1.id]))
        self.assertNotContains(emp_detail, "Deactivate employee")
        self.assertNotContains(emp_detail, "Save profile changes")
        # Sidebar hides admin-only destinations
        self.assertNotContains(emp_detail, reverse("webcrm:manager-list"))
        self.assertNotContains(emp_detail, reverse("webcrm:recognition-list"))
        self.assertNotContains(emp_detail, reverse("webcrm:peer-appreciation-list"))
        self.assertNotContains(emp_detail, reverse("webcrm:app-release-list"))
        self.assertNotContains(emp_detail, reverse("webcrm:call-outcome-list"))

    # ── 5. Admin Manager Management CRUD & Caller Reassignment ────────────────

    def test_admin_can_create_manage_and_assign_callers_to_manager(self):
        admin_client = self._login_web(self.admin.username)

        # Admin creates a new manager with caller3 assigned immediately
        create_resp = admin_client.post(
            reverse("webcrm:manager-create"),
            {
                "username": "mgr_new",
                "first_name": "Neha",
                "last_name": "Lead",
                "email": "neha.mgr@iqracentral.com",
                "phone": "+919830099999",
                "designation": "Senior Team Lead",
                "password": "ManagerPass!2026",
                "caller_ids": [str(self.caller3_unmanaged.id)],
            },
        )
        self.assertEqual(create_resp.status_code, 302)
        new_mgr = User.objects.get(username="mgr_new")
        self.assertEqual(new_mgr.role, User.Role.MANAGER)
        self.assertTrue(new_mgr.is_manager)
        self.caller3_unmanaged.refresh_from_db()
        self.assertEqual(self.caller3_unmanaged.manager_id, new_mgr.pk)

        # Manager never leaks into employee list
        emp_list = admin_client.get(reverse("webcrm:employee-list"))
        self.assertContains(emp_list, self.caller3_unmanaged.username)
        self.assertNotContains(emp_list, f'href="{reverse("webcrm:employee-detail", args=[new_mgr.id])}"')

        # Admin reassigns callers atomically via manager-assign-callers
        assign_resp = admin_client.post(
            reverse("webcrm:manager-assign-callers", args=[new_mgr.id]),
            {"caller_ids": [str(self.caller1.id), str(self.caller3_unmanaged.id)]},
        )
        self.assertEqual(assign_resp.status_code, 302)
        self.caller1.refresh_from_db()
        self.caller3_unmanaged.refresh_from_db()
        self.assertEqual(self.caller1.manager_id, new_mgr.pk)
        self.assertEqual(self.caller3_unmanaged.manager_id, new_mgr.pk)

        # Now manager_a sees 0 callers (caller1 was moved), while new_mgr sees 2 callers
        mgr_a_client = self._login_web(self.manager_a.username)
        self.assertEqual(
            mgr_a_client.get(reverse("webcrm:employee-list")).context["page_obj"].paginator.count,
            0,
        )

        # Admin can also assign/clear a caller's manager from employee-edit
        edit_emp_resp = admin_client.post(
            reverse("webcrm:employee-edit", args=[self.caller1.id]),
            {
                "first_name": self.caller1.first_name,
                "last_name": self.caller1.last_name,
                "email": self.caller1.email,
                "phone": self.caller1.phone,
                "designation": self.caller1.designation,
                "manager_id": str(self.manager_a.id),
            },
        )
        self.assertEqual(edit_emp_resp.status_code, 302)
        self.caller1.refresh_from_db()
        self.assertEqual(self.caller1.manager_id, self.manager_a.pk)

        # Admin resets manager password & deactivates manager
        reset_resp = admin_client.post(
            reverse("webcrm:manager-reset-password", args=[new_mgr.id]),
            {
                "new_password": "ResetMgrPass!2026",
                "confirm_password": "ResetMgrPass!2026",
            },
        )
        self.assertEqual(reset_resp.status_code, 302)
        new_mgr.refresh_from_db()
        self.assertTrue(new_mgr.check_password("ResetMgrPass!2026"))

        deact_resp = admin_client.post(
            reverse("webcrm:manager-toggle-active", args=[new_mgr.id]),
            {"action": "deactivate"},
        )
        self.assertEqual(deact_resp.status_code, 302)
        new_mgr.refresh_from_db()
        self.assertFalse(new_mgr.is_active)

    def test_manager_full_mobile_caller_workflow_and_isolation(self):
        """A manager assigned leads can call, update status, log calls, schedule follow-ups,
        and inspect own admissions/recognition via mobile API while remaining isolated from other callers."""
        from apps.admissions.services import create_admission
        from apps.leads.services import set_lead_assignment
        from apps.recognition.services import grant_employee_reward

        mgr_lead = Lead.objects.create(
            name="Manager Direct Lead",
            phone="+919777700001",
            course_interest="MBBS",
            created_by=self.admin,
        )
        mgr_lead, changed = set_lead_assignment(mgr_lead, self.manager_a, self.admin, "Assign to manager")
        self.assertTrue(changed)
        self.assertEqual(mgr_lead.assigned_to_id, self.manager_a.pk)

        api_client = Client()
        login_resp = api_client.post(
            "/api/v1/auth/login/",
            {"username": self.manager_a.username, "password": self.password},
            content_type="application/json",
        )
        self.assertEqual(login_resp.status_code, 200)
        auth = {"HTTP_AUTHORIZATION": f"Bearer {login_resp.json()['access']}"}

        # Mobile leads list shows ONLY manager's own assigned lead (not even caller1's lead!)
        leads_resp = api_client.get("/api/v1/leads/", **auth)
        self.assertEqual(leads_resp.status_code, 200)
        lead_ids = [item["id"] for item in leads_resp.json()["results"]]
        self.assertEqual(lead_ids, [mgr_lead.id])
        self.assertEqual(api_client.get(f"/api/v1/leads/{self.lead1.id}/", **auth).status_code, 404)
        self.assertEqual(api_client.get(f"/api/v1/leads/{self.lead2.id}/", **auth).status_code, 404)

        # Update own lead status
        status_resp = api_client.post(
            f"/api/v1/leads/{mgr_lead.id}/status/",
            {"status": Lead.Status.INTERESTED},
            content_type="application/json",
            **auth,
        )
        self.assertEqual(status_resp.status_code, 200)
        mgr_lead.refresh_from_db()
        self.assertEqual(mgr_lead.status, Lead.Status.INTERESTED)

        # Submit an outgoing call for own lead
        now = timezone.now()
        call_resp = api_client.post(
            "/api/v1/calls/",
            {
                "lead_id": mgr_lead.id,
                "client_event_id": str(uuid.uuid4()),
                "outcome_code": self.outcome.code,
                "started_at": (now - timedelta(minutes=2)).isoformat(),
                "ended_at": (now - timedelta(minutes=1)).isoformat(),
                "employee_notes": "Manager called student directly",
            },
            content_type="application/json",
            **auth,
        )
        self.assertEqual(call_resp.status_code, 201)
        mgr_call_id = call_resp.json()["id"]

        # Schedule a follow-up for own lead
        fu_resp = api_client.post(
            "/api/v1/follow-ups/",
            {
                "lead_id": mgr_lead.id,
                "call_id": mgr_call_id,
                "scheduled_at": (now + timedelta(days=2)).isoformat(),
                "notes": "Manager callback",
            },
            content_type="application/json",
            HTTP_IDEMPOTENCY_KEY=str(uuid.uuid4()),
            **auth,
        )
        self.assertEqual(fu_resp.status_code, 201)

        # Mobile workspace, admissions, recognition, and peer-appreciation endpoints all work for Manager
        self.assertEqual(api_client.get("/api/v1/reports/employee-summary/", **auth).status_code, 200)
        self.assertEqual(api_client.get("/api/v1/admissions/", **auth).status_code, 200)
        self.assertEqual(api_client.get("/api/v1/admissions/summary/", **auth).status_code, 200)
        self.assertEqual(api_client.get("/api/v1/recognition/", **auth).status_code, 200)
        self.assertEqual(api_client.get("/api/v1/recognition/summary/", **auth).status_code, 200)
        self.assertEqual(api_client.get("/api/v1/peer-appreciation/status/", **auth).status_code, 200)

        # Admin can credit an admission and award stars/points to the calling Manager
        mgr_adm = create_admission(
            actor=self.admin,
            source_type=Admission.SourceType.LEAD,
            lead=mgr_lead,
            caller=self.manager_a,
            caller_amount="3500.00",
            course_name="MBBS",
        )
        grant_employee_reward(
            actor=self.admin,
            employee=self.manager_a,
            stars=2,
            points=150,
            title="Manager Top Closer",
        )
        self.assertEqual(
            api_client.get("/api/v1/admissions/summary/", **auth).json()["total_admissions"],
            1,
        )
        self.assertEqual(
            api_client.get("/api/v1/recognition/summary/", **auth).json()["total_stars"],
            2,
        )

        # On Web CRM, Manager sees assigned callers' leads + own direct lead, NEVER caller2's lead
        web_client = self._login_web(self.manager_a.username)
        web_leads = web_client.get(reverse("webcrm:lead-list"))
        self.assertContains(web_leads, "Manager Direct Lead")
        self.assertContains(web_leads, self.lead1.name)
        self.assertNotContains(web_leads, self.lead2.name)
        self.assertEqual(
            web_client.get(reverse("webcrm:admission-detail", args=[mgr_adm.id])).status_code,
            200,
        )
        self.assertEqual(
            web_client.get(reverse("webcrm:admission-detail", args=[self.adm2.id])).status_code,
            404,
        )

    def test_manager_blocked_from_lead_import_batches(self):
        from apps.leads.models import LeadImportBatch

        batch = LeadImportBatch.objects.create(
            name="Admin Only Batch",
            original_filename="admin_batch.csv",
            uploaded_by=self.admin,
            total_rows=1,
            created_count=1,
        )
        web_client = self._login_web(self.manager_a.username)
        self.assertEqual(web_client.get(reverse("webcrm:lead-batch-list")).status_code, 403)
        self.assertEqual(
            web_client.get(reverse("webcrm:lead-batch-detail", args=[batch.pk])).status_code,
            403,
        )
        self.assertEqual(
            web_client.post(
                reverse("webcrm:lead-batch-assign", args=[batch.pk]),
                {"scope": "unassigned", "caller_ids": [str(self.caller1.pk)]},
            ).status_code,
            403,
        )
