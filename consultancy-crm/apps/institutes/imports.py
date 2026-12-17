"""Hardened CSV / XLSX fee structure importer for Institutes and Courses."""

from __future__ import annotations

import io
import posixpath
import re
import zipfile
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
import xml.etree.ElementTree as ET

from django.conf import settings
from django.db import transaction

from apps.leads.imports import (
    ImportFileError,
    MAX_XLSX_MEMBERS,
    MAX_XLSX_RATIO,
    MAX_XLSX_UNCOMPRESSED,
    _read_csv,
    _read_shared_strings,
    _read_worksheet,
    _read_xml_part,
)

from .models import Institute, InstituteCourse


HEADER_ALIASES = {
    "institute": {
        "institute",
        "institute_name",
        "institutename",
        "college",
        "college_name",
        "collegename",
        "university",
        "university_name",
        "institution",
        "institution_name",
        "campus_name",
    },
    "code": {
        "code",
        "institute_code",
        "college_code",
    },
    "location": {
        "location",
        "city",
        "campus",
        "state",
        "address",
        "institute_location",
        "place",
    },
    "course": {
        "course",
        "course_name",
        "coursename",
        "program",
        "program_name",
        "programme",
        "degree",
        "branch",
        "specialization",
    },
    "stream": {
        "stream",
        "eligible_stream",
        "department",
        "faculty",
        "discipline",
    },
    "duration": {
        "duration",
        "course_duration",
        "years",
        "period",
        "semesters",
    },
    "total_fee": {
        "total_fee",
        "total_fees",
        "totalfee",
        "totalfees",
        "fees",
        "fee",
        "course_fee",
        "course_fees",
        "total_package",
        "total_amount",
        "package_fee",
    },
    "tuition_fee": {
        "tuition_fee",
        "tuition_fees",
        "tuition",
        "academic_fee",
        "academic_fees",
        "semester_fee",
        "yearly_fee",
        "annual_fee",
    },
    "admission_fee": {
        "admission_fee",
        "admission_fees",
        "registration_fee",
        "registration_fees",
        "enrollment_fee",
        "seat_booking_fee",
    },
    "hostel_fee": {
        "hostel_fee",
        "hostel_fees",
        "hostel",
        "accommodation_fee",
        "lodging_fee",
    },
    "other_fee": {
        "other_fee",
        "other_fees",
        "exam_fee",
        "misc_fee",
        "miscellaneous_fee",
        "security_deposit",
        "development_fee",
    },
    "fee_structure_details": {
        "fee_structure",
        "fee_structure_details",
        "fee_details",
        "fee_breakdown",
        "fees_breakdown",
        "installment",
        "installments",
        "payment_schedule",
        "scholarship",
        "remarks",
        "notes",
        "details",
    },
    "eligibility": {
        "eligibility",
        "criteria",
        "qualification",
        "min_marks",
        "minimum_marks",
        "requirement",
    },
    "is_active": {
        "is_active",
        "active",
        "status",
    },
}

FEE_STRUCTURE_TEMPLATE_CSV = (
    "Institute Name,Location,Course Name,Stream,Duration,Total Fee,Tuition Fee,Admission Fee,Hostel Fee,Other Fee,Fee Structure Details,Eligibility\n"
    "IQRA Institute of Technology,Kolkata,B.Tech Computer Science,Science (Pure Science),4 Years,360000,320000,25000,60000,15000,45000 per semester; scholarship available for 80%+ in 12th,12th PCM with min 50%\n"
    "IQRA Institute of Medical Sciences,Kolkata,B.Sc Nursing,Science (Bioscience),4 Years,280000,240000,20000,48000,20000,30000 per semester + uniform & lab included,12th PCB with min 45%\n"
    "IQRA School of Management,Bengaluru,BBA,Commerce / Arts / Science,3 Years,180000,150000,15000,54000,15000,25000 per semester; 0% EMI option,12th Pass any stream\n"
)


@dataclass
class FeeImportSummary:
    rows_processed: int = 0
    institutes_created: int = 0
    institutes_updated: int = 0
    courses_created: int = 0
    courses_updated: int = 0
    skipped_rows: int = 0
    row_errors: list[str] = field(default_factory=list)


def _normalize_header(raw_header) -> str:
    text = str(raw_header or "").strip().lower()
    text = re.sub(r"[^a-z0-9]+", "_", text).strip("_")
    return text


def _map_headers(header_row: list) -> dict[str, int]:
    """Map canonical fee-import field names to 0-based column indices."""
    mapped: dict[str, int] = {}
    for index, raw_header in enumerate(header_row):
        normalized = _normalize_header(raw_header)
        if not normalized:
            continue
        for canonical, aliases in HEADER_ALIASES.items():
            if normalized in aliases and canonical not in mapped:
                mapped[canonical] = index
                break
    return mapped


def _read_xlsx_first_sheet(data: bytes) -> list[list]:
    """Safely read the first worksheet of an XLSX workbook with zip-bomb and XXE defenses."""
    if not zipfile.is_zipfile(io.BytesIO(data)):
        raise ImportFileError("File contents do not match an XLSX workbook.")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos = archive.infolist()
            if (
                len(infos) > MAX_XLSX_MEMBERS
                or sum(item.file_size for item in infos) > MAX_XLSX_UNCOMPRESSED
            ):
                raise ImportFileError("The workbook expands beyond the supported size.")
            if any(
                item.file_size > max(item.compress_size, 1) * MAX_XLSX_RATIO
                for item in infos
            ):
                raise ImportFileError("The workbook compression ratio is not supported.")
            names = set(archive.namelist())
            if "[Content_Types].xml" not in names or "xl/workbook.xml" not in names:
                raise ImportFileError("The file is not a valid XLSX workbook.")
            if any(
                "vbaproject" in name.lower() or "xl/externallinks/" in name.lower()
                for name in names
            ):
                raise ImportFileError(
                    "Macro-enabled or externally linked workbooks are not supported."
                )
            xml_parts = [name for name in names if name.endswith((".xml", ".rels"))]
            metadata_parts = {"[Content_Types].xml", "xl/workbook.xml"}
            metadata_parts.update(name for name in xml_parts if name.endswith(".rels"))
            if any(archive.getinfo(name).file_size > 1024 * 1024 for name in metadata_parts):
                raise ImportFileError("The workbook metadata exceeds the supported size.")
            xml_text = {name: _read_xml_part(archive, name) for name in xml_parts}
            content_types = xml_text["[Content_Types].xml"].lower()
            if "macroenabled" in content_types:
                raise ImportFileError("Macro-enabled workbooks are not supported.")

            for name, text in xml_text.items():
                if name.endswith(".rels"):
                    rel_root = ET.fromstring(text)
                    if any(
                        rel.attrib.get("TargetMode", "").lower() == "external"
                        for rel in rel_root
                    ):
                        raise ImportFileError("External workbook relationships are not supported.")

            ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
            shared_strings = (
                _read_shared_strings(xml_text["xl/sharedStrings.xml"])
                if "xl/sharedStrings.xml" in names
                else []
            )
            workbook = ET.fromstring(xml_text["xl/workbook.xml"])
            sheets = workbook.findall("m:sheets/m:sheet", ns)
            if not sheets:
                raise ImportFileError("The XLSX workbook contains no worksheets.")
            relationship_id = sheets[0].attrib.get(
                "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
            )
            rel_root = ET.fromstring(xml_text["xl/_rels/workbook.xml.rels"])
            relationship = next(
                (rel for rel in rel_root if rel.attrib.get("Id") == relationship_id),
                None,
            )
            if relationship is None or relationship.attrib.get("TargetMode") == "External":
                raise ImportFileError("The XLSX worksheet relationship is invalid.")
            target = relationship.attrib.get("Target", "")
            if ".." in target.replace("\\", "/").split("/"):
                raise ImportFileError("The XLSX worksheet path is invalid.")
            worksheet_path = posixpath.normpath(
                target.lstrip("/") if target.startswith("/") else posixpath.join("xl", target)
            )
            if (
                not worksheet_path.startswith("xl/worksheets/")
                or worksheet_path.startswith("../")
                or worksheet_path not in names
            ):
                raise ImportFileError("The XLSX worksheet path is invalid.")
            return _read_worksheet(xml_text[worksheet_path], shared_strings)
    except ImportFileError:
        raise
    except Exception:
        raise ImportFileError("The XLSX workbook is malformed or unsupported.") from None


def read_fee_spreadsheet_rows(upload) -> list[list]:
    """Read rows from an uploaded `.csv` or `.xlsx` fee-structure file."""
    size_limit = getattr(settings, "LEAD_IMPORT_MAX_FILE_SIZE", 5 * 1024 * 1024)
    if getattr(upload, "size", 0) > size_limit:
        raise ImportFileError("File size exceeds the configured limit.")
    filename = getattr(upload, "name", "") or ""
    extension = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if extension not in {"csv", "xlsx"}:
        raise ImportFileError("Only .csv and .xlsx files are supported.")
    try:
        data = upload.read(size_limit + 1)
    except Exception:
        raise ImportFileError("The uploaded file could not be read.") from None
    if len(data) > size_limit:
        raise ImportFileError("File size exceeds the configured limit.")
    if not data:
        raise ImportFileError("The uploaded file is empty.")
    if extension == "csv":
        if data.startswith(b"PK"):
            raise ImportFileError("File extension does not match its contents.")
        rows = _read_csv(data)
    else:
        if not data.startswith(b"PK"):
            raise ImportFileError("File extension does not match its contents.")
        rows = _read_xlsx_first_sheet(data)
    return rows


def parse_fee_decimal(raw_value) -> tuple[Decimal | None, str | None]:
    """Parse an INR/numeric fee string into Decimal; return fallback text if non-numeric."""
    if raw_value is None:
        return None, None
    text = str(raw_value).strip()
    if not text or text.lower() in {"-", "—", "n/a", "na", "nil", "none"}:
        return None, None
    cleaned = re.sub(r"(?i)(?:rs\.?|inr|₹)", "", text)
    cleaned = cleaned.replace(",", "").replace("/-", "").strip()
    try:
        amount = Decimal(cleaned)
    except InvalidOperation:
        return None, text
    if amount.is_nan() or amount.is_infinite() or amount < Decimal("0"):
        return None, text
    return amount.quantize(Decimal("0.01")), None


def _parse_active_flag(raw_value) -> bool | None:
    if raw_value is None:
        return None
    text = str(raw_value).strip().lower()
    if not text:
        return None
    if text in {"1", "true", "yes", "active", "enabled"}:
        return True
    if text in {"0", "false", "no", "inactive", "disabled"}:
        return False
    return None


def _cell(row: list, column_map: dict[str, int], field_name: str) -> str:
    idx = column_map.get(field_name)
    if idx is None or idx >= len(row):
        return ""
    value = row[idx]
    if value is None:
        return ""
    return str(value).strip()


def import_fee_structure_upload(
    upload,
    *,
    actor=None,
    default_institute: Institute | None = None,
) -> FeeImportSummary:
    """Import or update Institutes, Courses, and Fee Structures from CSV / Excel."""
    rows = read_fee_spreadsheet_rows(upload)
    if not rows or len(rows) < 2:
        raise ImportFileError("The file must contain a header row and at least one data row.")

    max_rows = getattr(settings, "LEAD_IMPORT_MAX_ROWS", 5000)
    if len(rows) - 1 > max_rows:
        raise ImportFileError(f"The file exceeds the {max_rows} data-row limit.")

    column_map = _map_headers(rows[0])
    if "course" not in column_map:
        raise ImportFileError(
            "Missing required column: 'Course Name' (accepted headers: course, course_name, program, degree)."
        )
    if "institute" not in column_map and default_institute is None:
        raise ImportFileError(
            "Missing required column: 'Institute Name' (accepted headers: institute, institute_name, college, university)."
        )

    summary = FeeImportSummary()
    touched_institutes_created: set[int] = set()
    touched_institutes_updated: set[int] = set()

    with transaction.atomic():
        for row_number, row in enumerate(rows[1:], start=2):
            if not any(str(val or "").strip() for val in row):
                continue
            summary.rows_processed += 1

            course_name = _cell(row, column_map, "course")[:200]
            if not course_name:
                summary.skipped_rows += 1
                if len(summary.row_errors) < 25:
                    summary.row_errors.append(f"Row {row_number}: Missing course name.")
                continue

            institute_name = _cell(row, column_map, "institute")[:200]
            location = _cell(row, column_map, "location")[:200]
            code = _cell(row, column_map, "code")[:50]

            if institute_name:
                institute = Institute.objects.filter(name__iexact=institute_name).first()
                if institute is None:
                    institute = Institute.objects.create(
                        name=institute_name,
                        code=code,
                        location=location,
                        is_active=True,
                        created_by=actor if getattr(actor, "is_authenticated", False) else None,
                    )
                    touched_institutes_created.add(institute.pk)
                else:
                    changed_fields: list[str] = []
                    if location and institute.location != location:
                        institute.location = location
                        changed_fields.append("location")
                    if code and institute.code != code:
                        institute.code = code
                        changed_fields.append("code")
                    if changed_fields:
                        institute.save(update_fields=[*changed_fields, "updated_at"])
                        if institute.pk not in touched_institutes_created:
                            touched_institutes_updated.add(institute.pk)
            elif default_institute is not None:
                institute = default_institute
            else:
                summary.skipped_rows += 1
                if len(summary.row_errors) < 25:
                    summary.row_errors.append(f"Row {row_number}: Missing institute name.")
                continue

            stream = _cell(row, column_map, "stream")[:80]
            duration = _cell(row, column_map, "duration")[:100]
            eligibility = _cell(row, column_map, "eligibility")[:255]
            details_parts: list[str] = []
            raw_details = _cell(row, column_map, "fee_structure_details")
            if raw_details:
                details_parts.append(raw_details)

            total_fee, total_fee_note = parse_fee_decimal(_cell(row, column_map, "total_fee"))
            tuition_fee, tuition_fee_note = parse_fee_decimal(_cell(row, column_map, "tuition_fee"))
            admission_fee, admission_fee_note = parse_fee_decimal(
                _cell(row, column_map, "admission_fee")
            )
            hostel_fee, hostel_fee_note = parse_fee_decimal(_cell(row, column_map, "hostel_fee"))
            other_fee, other_fee_note = parse_fee_decimal(_cell(row, column_map, "other_fee"))

            for label, note in (
                ("Total Fee", total_fee_note),
                ("Tuition Fee", tuition_fee_note),
                ("Admission Fee", admission_fee_note),
                ("Hostel Fee", hostel_fee_note),
                ("Other Fee", other_fee_note),
            ):
                if note:
                    details_parts.append(f"{label}: {note}")

            combined_details = " | ".join(details_parts)
            active_override = _parse_active_flag(_cell(row, column_map, "is_active"))

            existing_course = InstituteCourse.objects.filter(
                institute=institute,
                name__iexact=course_name,
            ).first()

            if existing_course is None:
                InstituteCourse.objects.create(
                    institute=institute,
                    name=course_name,
                    stream=stream,
                    duration=duration,
                    total_fee=total_fee,
                    tuition_fee=tuition_fee,
                    admission_fee=admission_fee,
                    hostel_fee=hostel_fee,
                    other_fee=other_fee,
                    fee_structure_details=combined_details,
                    eligibility=eligibility,
                    is_active=True if active_override is None else active_override,
                )
                summary.courses_created += 1
            else:
                if stream:
                    existing_course.stream = stream
                if duration:
                    existing_course.duration = duration
                if total_fee is not None:
                    existing_course.total_fee = total_fee
                if tuition_fee is not None:
                    existing_course.tuition_fee = tuition_fee
                if admission_fee is not None:
                    existing_course.admission_fee = admission_fee
                if hostel_fee is not None:
                    existing_course.hostel_fee = hostel_fee
                if other_fee is not None:
                    existing_course.other_fee = other_fee
                if combined_details:
                    existing_course.fee_structure_details = combined_details
                if eligibility:
                    existing_course.eligibility = eligibility
                if active_override is not None:
                    existing_course.is_active = active_override
                existing_course.save()
                summary.courses_updated += 1

    summary.institutes_created = len(touched_institutes_created)
    summary.institutes_updated = len(touched_institutes_updated)
    return summary
