"""Comprehensive tests for Institutes, Courses, CSV/XLSX Fee Import, CRM UI, and Interested Call Dropdowns."""

from decimal import Decimal
import io
import uuid
import zipfile

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.calls.models import Call, CallOutcome
from apps.institutes.imports import FEE_STRUCTURE_TEMPLATE_CSV, import_fee_structure_upload
from apps.institutes.models import Institute, InstituteCourse
from apps.leads.imports import ImportFileError
from apps.leads.models import Lead


def _build_minimal_xlsx(rows: list[list[str]]) -> bytes:
    """Construct a valid, minimal single-sheet .xlsx workbook using Python stdlib."""
    def _col_letter(idx: int) -> str:
        res = ""
        n = idx + 1
        while n > 0:
            n, rem = divmod(n - 1, 26)
            res = chr(65 + rem) + res
        return res

    def _xml_escape(text: str) -> str:
        return (
            text.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace('"', "&quot;")
        )

    sheet_rows = []
    for r_idx, row in enumerate(rows, start=1):
        cells = []
        for c_idx, val in enumerate(row):
            ref = f"{_col_letter(c_idx)}{r_idx}"
            cells.append(
                f'<c r="{ref}" t="inlineStr"><is><t>{_xml_escape(str(val))}</t></is></c>'
            )
        sheet_rows.append(f'<row r="{r_idx}">{"".join(cells)}</row>')

    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<sheetData>{"".join(sheet_rows)}</sheetData>'
        "</worksheet>"
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="FeeStructure" sheetId="1" r:id="rId1"/></sheets>'
        "</workbook>"
    )
    workbook_rels = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
        'Target="worksheets/sheet1.xml"/>'
        "</Relationships>"
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        "</Types>"
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", workbook_rels)
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)
    return buf.getvalue()


class InstitutesAndInterestedCallsTests(TestCase):
    def setUp(self):
        self.admin = User.objects.create_user(
            username="inst_admin",
            password="AdminPassword#2026",
            role=User.Role.ADMIN,
            is_active=True,
        )
        self.manager = User.objects.create_user(
            username="inst_manager",
            password="ManagerPassword#2026",
            role=User.Role.MANAGER,
            is_active=True,
        )
        self.employee = User.objects.create_user(
            username="inst_caller",
            password="CallerPassword#2026",
            role=User.Role.EMPLOYEE,
            is_active=True,
        )
        self.inst_tech = Institute.objects.create(
            name="IQRA Institute of Technology",
            code="IQRA-TECH",
            location="Kolkata",
            is_active=True,
            created_by=self.admin,
        )
        self.inst_med = Institute.objects.create(
            name="IQRA Medical College",
            code="IQRA-MED",
            location="Howrah",
            is_active=True,
            created_by=self.admin,
        )
        self.inst_inactive = Institute.objects.create(
            name="Archived College",
            is_active=False,
            created_by=self.admin,
        )
        self.course_btech = InstituteCourse.objects.create(
            institute=self.inst_tech,
            name="B.Tech CSE",
            stream="Science (Pure Science)",
            duration="4 Years",
            total_fee=Decimal("360000.00"),
            tuition_fee=Decimal("320000.00"),
            admission_fee=Decimal("25000.00"),
            hostel_fee=Decimal("60000.00"),
            fee_structure_details="45000 per semester",
            eligibility="12th PCM 50%",
            is_active=True,
        )
        self.course_bca = InstituteCourse.objects.create(
            institute=self.inst_tech,
            name="BCA",
            stream="All Streams",
            duration="3 Years",
            tuition_fee=Decimal("150000.00"),
            admission_fee=Decimal("15000.00"),
            is_active=True,
        )
        self.course_nursing = InstituteCourse.objects.create(
            institute=self.inst_med,
            name="B.Sc Nursing",
            stream="Science (Bioscience)",
            duration="4 Years",
            total_fee=Decimal("280000.00"),
            is_active=True,
        )
        self.course_hidden = InstituteCourse.objects.create(
            institute=self.inst_med,
            name="Old Diploma",
            is_active=False,
        )
        self.outcome_interested, _ = CallOutcome.objects.get_or_create(
            code="INTERESTED",
            defaults={"label": "Interested", "display_order": 1, "is_active": True},
        )
        self.outcome_no_answer, _ = CallOutcome.objects.get_or_create(
            code="NO_ANSWER",
            defaults={"label": "No Answer", "display_order": 2, "is_active": True},
        )
        self.lead = Lead.objects.create(
            name="Ananya Roy",
            phone="9876543210",
            assigned_to=self.employee,
            status=Lead.Status.NEW,
            created_by=self.admin,
        )

    def test_effective_total_fee_computes_sum_when_total_fee_blank(self):
        self.assertEqual(self.course_btech.effective_total_fee, Decimal("360000.00"))
        self.assertEqual(self.course_bca.effective_total_fee, Decimal("165000.00"))

    def test_csv_fee_structure_import_creates_and_upserts(self):
        upload = SimpleUploadedFile(
            "fees.csv",
            FEE_STRUCTURE_TEMPLATE_CSV.encode("utf-8"),
            content_type="text/csv",
        )
        summary = import_fee_structure_upload(upload, actor=self.admin)
        self.assertEqual(summary.rows_processed, 3)
        self.assertEqual(summary.skipped_rows, 0)
        # IQRA Institute of Technology already existed -> 2 new institutes
        self.assertEqual(summary.institutes_created, 2)
        self.assertEqual(summary.courses_created, 3)

        # Re-upload with modified fee -> updates cleanly without creating duplicates
        updated_csv = (
            "Institute Name,Location,Course Name,Stream,Duration,Total Fee,Fee Structure Details\n"
            'IQRA Institute of Technology,Kolkata,B.Tech Computer Science,Science (Pure Science),4 Years,"₹3,80,000/-",Updated 2026 fee\n'
        )
        upload2 = SimpleUploadedFile(
            "fees_v2.csv",
            updated_csv.encode("utf-8"),
            content_type="text/csv",
        )
        summary2 = import_fee_structure_upload(upload2, actor=self.admin)
        self.assertEqual(summary2.courses_created, 0)
        self.assertEqual(summary2.courses_updated, 1)
        course = InstituteCourse.objects.get(
            institute=self.inst_tech, name__iexact="B.Tech Computer Science"
        )
        self.assertEqual(course.total_fee, Decimal("380000.00"))
        self.assertIn("Updated 2026 fee", course.fee_structure_details)

    def test_xlsx_fee_structure_import_works(self):
        xlsx_bytes = _build_minimal_xlsx(
            [
                ["College", "City", "Program", "Stream", "Duration", "Total Fee", "Hostel Fee", "Remarks"],
                ["IQRA Pharmacy College", "Siliguri", "B.Pharm", "Science (Bioscience)", "4 Years", "₹4,10,000", "55000", "PCI approved"],
            ]
        )
        upload = SimpleUploadedFile(
            "pharmacy_fees.xlsx",
            xlsx_bytes,
            content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
        summary = import_fee_structure_upload(upload, actor=self.admin)
        self.assertEqual(summary.institutes_created, 1)
        self.assertEqual(summary.courses_created, 1)
        inst = Institute.objects.get(name="IQRA Pharmacy College")
        self.assertEqual(inst.location, "Siliguri")
        course = inst.courses.get(name="B.Pharm")
        self.assertEqual(course.total_fee, Decimal("410000.00"))
        self.assertEqual(course.hostel_fee, Decimal("55000.00"))

    def test_import_rejects_missing_course_column(self):
        bad_csv = SimpleUploadedFile("bad.csv", b"Institute,Fee\nABC,1000\n", content_type="text/csv")
        with self.assertRaises(ImportFileError):
            import_fee_structure_upload(bad_csv, actor=self.admin)

    def test_institutes_api_permissions_and_filtering(self):
        client = APIClient()
        client.force_authenticate(user=self.employee)

        res = client.get("/api/v1/institutes/")
        self.assertEqual(res.status_code, 200)
        names = [item["name"] for item in res.data["results"]]
        self.assertIn("IQRA Institute of Technology", names)
        self.assertIn("IQRA Medical College", names)
        self.assertNotIn("Archived College", names)

        med_item = next(i for i in res.data["results"] if i["id"] == self.inst_med.pk)
        course_names = [c["name"] for c in med_item["courses"]]
        self.assertEqual(course_names, ["B.Sc Nursing"])

        # Caller cannot create an institute
        create_res = client.post("/api/v1/institutes/", {"name": "Unauthorized Inst"}, format="json")
        self.assertEqual(create_res.status_code, 403)

        # Admin can create institute and course
        client.force_authenticate(user=self.admin)
        admin_create = client.post(
            "/api/v1/institutes/",
            {"name": "IQRA Arts College", "location": "Durgapur"},
            format="json",
        )
        self.assertEqual(admin_create.status_code, 201)
        new_id = admin_create.data["id"]

        course_res = client.post(
            f"/api/v1/institutes/{new_id}/courses/",
            {"name": "BA English", "stream": "Arts", "total_fee": "95000.00"},
            format="json",
        )
        self.assertEqual(course_res.status_code, 201)
        self.assertEqual(course_res.data["total_fee"], "95000.00")

    def test_interested_call_submission_with_science_substream_and_multi_selects(self):
        client = APIClient()
        client.force_authenticate(user=self.employee)

        now = timezone.now()
        event_id = str(uuid.uuid4())
        payload = {
            "lead_id": self.lead.pk,
            "client_event_id": event_id,
            "outcome_code": "INTERESTED",
            "started_at": (now - timezone.timedelta(minutes=2)).isoformat(),
            "ended_at": now.isoformat(),
            "employee_notes": "Student interested in nursing and CSE.",
            "interested_stream": "SCIENCE",
            "interested_sub_stream": "BIOSCIENCE",
            "interested_institute_ids": [self.inst_tech.pk, self.inst_med.pk],
            "interested_course_ids": [self.course_btech.pk, self.course_nursing.pk],
        }
        res = client.post("/api/v1/calls/", payload, format="json")
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data["interested_stream"], "SCIENCE")
        self.assertEqual(res.data["interested_sub_stream"], "BIOSCIENCE")
        self.assertEqual(len(res.data["interested_institutes"]), 2)
        self.assertEqual(len(res.data["interested_courses"]), 2)

        # Exact idempotent retry returns 200
        retry = client.post("/api/v1/calls/", payload, format="json")
        self.assertEqual(retry.status_code, 200)
        self.assertEqual(retry.data["id"], res.data["id"])

        # Same client_event_id with changed sub-stream returns 409 Conflict
        conflict_payload = {**payload, "interested_sub_stream": "PURE_SCIENCE"}
        conflict = client.post("/api/v1/calls/", conflict_payload, format="json")
        self.assertEqual(conflict.status_code, 409)

        # Lead auto-syncs status + blank stream & course interest
        self.lead.refresh_from_db()
        self.assertEqual(self.lead.status, Lead.Status.INTERESTED)
        self.assertEqual(self.lead.stream_12th, "Science — Bioscience")
        self.assertIn("B.Tech CSE", self.lead.course_interest)
        self.assertIn("B.Sc Nursing", self.lead.course_interest)

    def test_interested_call_validation_rules(self):
        client = APIClient()
        client.force_authenticate(user=self.employee)
        now = timezone.now()
        base = {
            "lead_id": self.lead.pk,
            "outcome_code": "INTERESTED",
            "started_at": (now - timezone.timedelta(seconds=30)).isoformat(),
            "ended_at": now.isoformat(),
            "employee_notes": "",
        }

        # Sub-stream rejected when stream is ARTS
        res_bad_sub = client.post(
            "/api/v1/calls/",
            {
                **base,
                "client_event_id": str(uuid.uuid4()),
                "interested_stream": "ARTS",
                "interested_sub_stream": "BIOSCIENCE",
            },
            format="json",
        )
        self.assertEqual(res_bad_sub.status_code, 400)
        self.assertIn("interested_sub_stream", res_bad_sub.data)

        # Course belonging to unselected institute rejected
        res_mismatch = client.post(
            "/api/v1/calls/",
            {
                **base,
                "client_event_id": str(uuid.uuid4()),
                "interested_stream": "SCIENCE",
                "interested_sub_stream": "PURE_SCIENCE",
                "interested_institute_ids": [self.inst_tech.pk],
                "interested_course_ids": [self.course_nursing.pk],
            },
            format="json",
        )
        self.assertEqual(res_mismatch.status_code, 400)
        self.assertIn("interested_course_ids", res_mismatch.data)

        # Inactive institute rejected
        res_inactive = client.post(
            "/api/v1/calls/",
            {
                **base,
                "client_event_id": str(uuid.uuid4()),
                "interested_stream": "COMMERCE",
                "interested_institute_ids": [self.inst_inactive.pk],
            },
            format="json",
        )
        self.assertEqual(res_inactive.status_code, 400)
        self.assertIn("interested_institute_ids", res_inactive.data)

    def test_webcrm_institutes_and_call_detail_views(self):
        # Manager can view list/detail but cannot create or import
        self.client.force_login(self.manager)
        self.assertEqual(self.client.get(reverse("webcrm:institute-list")).status_code, 200)
        self.assertEqual(
            self.client.get(
                reverse("webcrm:institute-detail", kwargs={"pk": self.inst_tech.pk})
            ).status_code,
            200,
        )
        self.assertEqual(self.client.get(reverse("webcrm:institute-create")).status_code, 403)
        self.assertEqual(self.client.get(reverse("webcrm:institute-fee-import")).status_code, 403)

        # Admin can create, add course, download template, import CSV, and inspect call
        self.client.force_login(self.admin)
        create_resp = self.client.post(
            reverse("webcrm:institute-create"),
            {
                "name": "IQRA Law Academy",
                "location": "Salt Lake",
                "display_order": 5,
                "is_active": True,
            },
        )
        self.assertEqual(create_resp.status_code, 302)
        law_inst = Institute.objects.get(name="IQRA Law Academy")

        add_course_resp = self.client.post(
            reverse("webcrm:institute-course-create", kwargs={"pk": law_inst.pk}),
            {
                "name": "BA LLB",
                "stream": "Arts",
                "duration": "5 Years",
                "total_fee": "425000.00",
                "is_active": True,
            },
        )
        self.assertEqual(add_course_resp.status_code, 302)
        self.assertTrue(law_inst.courses.filter(name="BA LLB").exists())

        tpl_resp = self.client.get(reverse("webcrm:institute-fee-import-template"))
        self.assertEqual(tpl_resp.status_code, 200)
        self.assertIn("Institute Name,Location,Course Name", tpl_resp.content.decode("utf-8-sig"))

        # Log an interested call via API and check it renders on CRM Call Detail page
        api_client = APIClient()
        api_client.force_authenticate(user=self.employee)
        now = timezone.now()
        call_res = api_client.post(
            "/api/v1/calls/",
            {
                "lead_id": self.lead.pk,
                "client_event_id": str(uuid.uuid4()),
                "outcome_code": "INTERESTED",
                "started_at": (now - timezone.timedelta(seconds=45)).isoformat(),
                "ended_at": now.isoformat(),
                "employee_notes": "Wants Pure Science options.",
                "interested_stream": "SCIENCE",
                "interested_sub_stream": "PURE_SCIENCE",
                "interested_institute_ids": [self.inst_tech.pk],
                "interested_course_ids": [self.course_btech.pk],
            },
            format="json",
        )
        self.assertEqual(call_res.status_code, 201)
        detail_resp = self.client.get(
            reverse("webcrm:call-detail", kwargs={"pk": call_res.data["id"]})
        )
        self.assertEqual(detail_resp.status_code, 200)
        html = detail_resp.content.decode("utf-8")
        self.assertIn("Science — Pure Science", html)
        self.assertIn("IQRA Institute of Technology", html)
        self.assertIn("B.Tech CSE", html)
