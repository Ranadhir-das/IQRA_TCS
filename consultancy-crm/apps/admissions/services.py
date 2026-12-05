"""Domain services for recording, updating, settling, cancelling, and summarizing admissions."""

from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from zoneinfo import ZoneInfo

from django.db import IntegrityError, transaction
from django.db.models import Count, DecimalField, Q, Sum, Value
from django.db.models.functions import Coalesce
from django.utils import timezone
from rest_framework import status as http_status
from rest_framework.exceptions import APIException, PermissionDenied, ValidationError

from apps.accounts.models import User
from apps.leads.models import Lead

from .models import Admission, AdmissionEvent

KOLKATA_TZ = ZoneInfo("Asia/Kolkata")
TWO_PLACES = Decimal("0.01")
MAX_CURRENCY_AMOUNT = Decimal("100000000.00")  # ₹10 Crore upper sanity bound
PHONE_DIGITS_RE = re.compile(r"\D+")


class AdmissionConflictError(APIException):
    """Raised when an admission state transition or uniqueness invariant conflicts."""

    status_code = http_status.HTTP_409_CONFLICT
    default_detail = "Admission conflict."
    default_code = "admission_conflict"


def today_kolkata() -> date:
    """Return the current calendar date in Asia/Kolkata (IST)."""
    return timezone.now().astimezone(KOLKATA_TZ).date()


def _display_name(user: User) -> str:
    return (user.get_full_name() or "").strip() or user.username


def _quantize_money(value, *, field_name: str, allow_none: bool = False) -> Decimal | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        if allow_none:
            return None
        raise ValidationError({field_name: "This field is required."})
    if isinstance(value, bool):
        raise ValidationError({field_name: "Enter a valid numeric amount."})
    try:
        dec = Decimal(str(value).strip())
    except (InvalidOperation, ValueError, TypeError):
        raise ValidationError({field_name: "Enter a valid numeric amount."}) from None
    if not dec.is_finite():
        raise ValidationError({field_name: "Enter a valid finite amount."})
    if dec < Decimal("0.00"):
        raise ValidationError({field_name: "Amount cannot be negative."})
    if dec > MAX_CURRENCY_AMOUNT:
        raise ValidationError({field_name: "Amount exceeds the maximum allowed limit."})
    return dec.quantize(TWO_PLACES, rounding=ROUND_HALF_UP)


def _validate_admin_actor(actor: User) -> User:
    if actor is None or not getattr(actor, "is_authenticated", False):
        raise PermissionDenied("Authentication is required.")
    if not actor.is_active or not actor.is_admin:
        raise PermissionDenied("Only active administrators can manage admissions.")
    return actor


def _validate_active_caller(caller: User | int | None) -> User:
    if caller is None:
        raise ValidationError({"caller": "Please select the credited caller."})
    caller_pk = caller.pk if isinstance(caller, User) else caller
    locked_caller = (
        User.objects.select_for_update()
        .filter(
            pk=caller_pk,
            role__in=User.CALLER_ROLES,
            is_active=True,
            is_superuser=False,
        )
        .first()
    )
    if locked_caller is None:
        raise ValidationError(
            {"caller": "Credited caller must be an active, non-superuser employee or manager."}
        )
    return locked_caller


def _validate_phone(phone: str, *, field_name: str = "student_phone") -> str:
    cleaned = (phone or "").strip()
    digits = PHONE_DIGITS_RE.sub("", cleaned)
    if len(digits) < 7 or len(cleaned) > 32:
        raise ValidationError(
            {field_name: "Enter a valid phone number with at least 7 digits."}
        )
    return cleaned


def _format_money_str(value: Decimal | None) -> str:
    if value is None:
        return "0.00"
    return f"{Decimal(value).quantize(TWO_PLACES, rounding=ROUND_HALF_UP):.2f}"


@transaction.atomic
def create_admission(
    *,
    actor: User,
    source_type: str,
    caller: User | int,
    caller_amount,
    course_name: str = "",
    lead: Lead | int | None = None,
    student_name: str = "",
    student_phone: str = "",
    student_email: str = "",
    institute_name: str = "",
    admission_date: date | None = None,
    student_fee=None,
    notes: str = "",
    admin_notes: str = "",
    mark_as_paid: bool = False,
    payout_reference: str = "",
) -> Admission:
    """Create a confirmed admission, award caller amount, convert CRM lead, and write audit event."""
    _validate_admin_actor(actor)
    locked_caller = _validate_active_caller(caller)

    normalized_source = (source_type or Admission.SourceType.LEAD).strip().upper()
    if normalized_source not in (Admission.SourceType.LEAD, Admission.SourceType.EXTERNAL):
        raise ValidationError({"source_type": "Choose either LEAD or EXTERNAL."})

    clean_caller_amount = _quantize_money(caller_amount, field_name="caller_amount", allow_none=False)
    clean_student_fee = _quantize_money(student_fee, field_name="student_fee", allow_none=True)
    clean_admission_date = admission_date or today_kolkata()
    clean_institute = (institute_name or "").strip()
    clean_notes = (notes or "").strip()
    clean_admin_notes = (admin_notes or "").strip()
    clean_payout_ref = (payout_reference or "").strip()

    locked_lead: Lead | None = None
    if normalized_source == Admission.SourceType.LEAD:
        if lead is None:
            raise ValidationError(
                {"lead": "Please select an existing CRM lead for a CRM Lead admission."}
            )
        lead_pk = lead.pk if isinstance(lead, Lead) else lead
        locked_lead = Lead.objects.select_for_update().filter(pk=lead_pk).first()
        if locked_lead is None:
            raise ValidationError({"lead": "Selected CRM lead does not exist."})
        if locked_lead.is_archived:
            raise ValidationError({"lead": "Archived leads cannot be converted into admissions."})
        if Admission.objects.filter(
            lead=locked_lead, status=Admission.Status.CONFIRMED
        ).exists():
            raise AdmissionConflictError(
                {"lead": "A confirmed admission already exists for this lead."}
            )

        clean_name = (student_name or "").strip() or locked_lead.name.strip()
        clean_phone = _validate_phone(
            (student_phone or "").strip() or locked_lead.phone.strip(),
            field_name="student_phone",
        )
        clean_email = (student_email or "").strip() or (locked_lead.email or "").strip()
        clean_course = (course_name or "").strip() or (locked_lead.course_interest or "").strip()
        if not clean_course:
            raise ValidationError({"course_name": "Please enter the admitted course name."})
    else:
        # Strict isolation: external admission NEVER links or mutates a CRM lead
        locked_lead = None
        clean_name = (student_name or "").strip()
        if not clean_name:
            raise ValidationError(
                {"student_name": "Student full name is required for direct/external admissions."}
            )
        clean_phone = _validate_phone(student_phone, field_name="student_phone")
        clean_email = (student_email or "").strip()
        clean_course = (course_name or "").strip()
        if not clean_course:
            raise ValidationError({"course_name": "Please enter the admitted course name."})

    payout_status = Admission.PayoutStatus.PAID if mark_as_paid else Admission.PayoutStatus.PENDING
    now_ts = timezone.now() if mark_as_paid else None

    admission = Admission(
        source_type=normalized_source,
        lead=locked_lead,
        caller=locked_caller,
        caller_username_snapshot=locked_caller.username,
        caller_name_snapshot=_display_name(locked_caller),
        student_name=clean_name,
        student_phone=clean_phone,
        student_email=clean_email,
        course_name=clean_course,
        institute_name=clean_institute,
        admission_date=clean_admission_date,
        student_fee=clean_student_fee,
        caller_amount=clean_caller_amount,
        status=Admission.Status.CONFIRMED,
        payout_status=payout_status,
        paid_at=now_ts,
        paid_by=actor if mark_as_paid else None,
        paid_by_username_snapshot=actor.username if mark_as_paid else "",
        payout_reference=clean_payout_ref if mark_as_paid else "",
        notes=clean_notes,
        admin_notes=clean_admin_notes,
        created_by=actor,
        created_by_username_snapshot=actor.username,
        created_by_name_snapshot=_display_name(actor),
    )

    try:
        admission.save()
    except IntegrityError as exc:
        raise AdmissionConflictError(
            {"lead": "A confirmed admission already exists for this lead."}
        ) from exc

    if locked_lead is not None and locked_lead.status != Lead.Status.CONVERTED:
        locked_lead.status = Lead.Status.CONVERTED
        locked_lead.save(update_fields=["status", "updated_at"])

    AdmissionEvent.objects.create(
        admission=admission,
        event_type=AdmissionEvent.EventType.CREATED,
        actor=actor,
        caller_amount_snapshot=admission.caller_amount,
        payout_status_snapshot=admission.payout_status,
        note=(
            f"Recorded admission for {admission.student_name} ({admission.course_name}); "
            f"credited {admission.caller_name_snapshot} (@{admission.caller_username_snapshot}) "
            f"with INR {admission.caller_amount:.2f}."
        ),
    )

    if mark_as_paid:
        ref_note = f" Ref: {clean_payout_ref}" if clean_payout_ref else ""
        AdmissionEvent.objects.create(
            admission=admission,
            event_type=AdmissionEvent.EventType.PAYOUT_MARKED_PAID,
            actor=actor,
            caller_amount_snapshot=admission.caller_amount,
            payout_status_snapshot=Admission.PayoutStatus.PAID,
            note=f"Marked caller payout INR {admission.caller_amount:.2f} as paid on creation.{ref_note}",
        )

    return admission


@transaction.atomic
def update_admission(
    *,
    admission_id: int,
    actor: User,
    caller: User | int | None = None,
    caller_amount=None,
    student_name: str | None = None,
    student_phone: str | None = None,
    student_email: str | None = None,
    course_name: str | None = None,
    institute_name: str | None = None,
    admission_date: date | None = None,
    student_fee=...,  # Sentinel so None can explicitly clear optional student_fee
    notes: str | None = None,
    admin_notes: str | None = None,
) -> Admission:
    """Update an existing confirmed admission while safeguarding settled payouts."""
    _validate_admin_actor(actor)

    admission = (
        Admission.objects.select_for_update(of=("self",))
        .select_related("caller", "created_by")
        .filter(pk=admission_id)
        .first()
    )
    if admission is None:
        raise ValidationError({"detail": "Admission not found."})
    if admission.status != Admission.Status.CONFIRMED:
        raise AdmissionConflictError(
            {"detail": "Cancelled admissions cannot be modified."}
        )

    changes: list[str] = []

    if caller is not None:
        caller_pk = caller.pk if isinstance(caller, User) else int(caller)
        if caller_pk != admission.caller_id:
            if admission.payout_status == Admission.PayoutStatus.PAID:
                raise AdmissionConflictError(
                    {"caller": "Cannot reassign caller after payout has already been marked as paid."}
                )
            new_caller = _validate_active_caller(caller_pk)
            old_caller_label = f"@{admission.caller_username_snapshot}"
            admission.caller = new_caller
            admission.caller_username_snapshot = new_caller.username
            admission.caller_name_snapshot = _display_name(new_caller)
            changes.append(f"caller: {old_caller_label} -> @{new_caller.username}")

    if caller_amount is not None:
        new_amount = _quantize_money(caller_amount, field_name="caller_amount", allow_none=False)
        if new_amount != admission.caller_amount:
            if admission.payout_status == Admission.PayoutStatus.PAID:
                raise AdmissionConflictError(
                    {"caller_amount": "Cannot change caller amount after payout has already been marked as paid."}
                )
            old_amount = admission.caller_amount
            admission.caller_amount = new_amount
            changes.append(f"caller_amount: INR {old_amount:.2f} -> INR {new_amount:.2f}")

    if student_name is not None:
        clean_name = student_name.strip()
        if not clean_name:
            raise ValidationError({"student_name": "Student name cannot be blank."})
        if clean_name != admission.student_name:
            admission.student_name = clean_name
            changes.append("student_name updated")

    if student_phone is not None:
        clean_phone = _validate_phone(student_phone, field_name="student_phone")
        if clean_phone != admission.student_phone:
            admission.student_phone = clean_phone
            changes.append("student_phone updated")

    if student_email is not None:
        clean_email = student_email.strip()
        if clean_email != admission.student_email:
            admission.student_email = clean_email
            changes.append("student_email updated")

    if course_name is not None:
        clean_course = course_name.strip()
        if not clean_course:
            raise ValidationError({"course_name": "Course name cannot be blank."})
        if clean_course != admission.course_name:
            admission.course_name = clean_course
            changes.append(f"course: {clean_course}")

    if institute_name is not None:
        clean_inst = institute_name.strip()
        if clean_inst != admission.institute_name:
            admission.institute_name = clean_inst
            changes.append("institute updated")

    if admission_date is not None and admission_date != admission.admission_date:
        admission.admission_date = admission_date
        changes.append(f"admission_date: {admission_date.isoformat()}")

    if student_fee is not ...:
        new_fee = _quantize_money(student_fee, field_name="student_fee", allow_none=True)
        if new_fee != admission.student_fee:
            admission.student_fee = new_fee
            changes.append("student_fee updated")

    if notes is not None:
        clean_notes = notes.strip()
        if clean_notes != admission.notes:
            admission.notes = clean_notes
            changes.append("notes updated")

    if admin_notes is not None:
        clean_admin_notes = admin_notes.strip()
        if clean_admin_notes != admission.admin_notes:
            admission.admin_notes = clean_admin_notes
            changes.append("admin_notes updated")

    if changes:
        admission.save()
        AdmissionEvent.objects.create(
            admission=admission,
            event_type=AdmissionEvent.EventType.UPDATED,
            actor=actor,
            caller_amount_snapshot=admission.caller_amount,
            payout_status_snapshot=admission.payout_status,
            note="Updated: " + "; ".join(changes) + ".",
        )

    return admission


@transaction.atomic
def mark_admission_payout_paid(
    *,
    admission_id: int,
    actor: User,
    payout_reference: str = "",
) -> Admission:
    """Mark a confirmed admission's caller reward amount as paid."""
    _validate_admin_actor(actor)

    admission = Admission.objects.select_for_update().filter(pk=admission_id).first()
    if admission is None:
        raise ValidationError({"detail": "Admission not found."})
    if admission.status != Admission.Status.CONFIRMED:
        raise AdmissionConflictError(
            {"detail": "Cannot settle payout for a cancelled admission."}
        )
    if admission.payout_status == Admission.PayoutStatus.PAID:
        raise AdmissionConflictError(
            {"detail": "Caller payout for this admission is already marked as paid."}
        )

    clean_ref = (payout_reference or "").strip()
    if len(clean_ref) > 120:
        raise ValidationError({"payout_reference": "Payout reference must be 120 characters or fewer."})

    admission.payout_status = Admission.PayoutStatus.PAID
    admission.paid_at = timezone.now()
    admission.paid_by = actor
    admission.paid_by_username_snapshot = actor.username
    admission.payout_reference = clean_ref
    admission.save()

    ref_part = f" Reference: {clean_ref}." if clean_ref else ""
    AdmissionEvent.objects.create(
        admission=admission,
        event_type=AdmissionEvent.EventType.PAYOUT_MARKED_PAID,
        actor=actor,
        caller_amount_snapshot=admission.caller_amount,
        payout_status_snapshot=Admission.PayoutStatus.PAID,
        note=(
            f"Marked INR {admission.caller_amount:.2f} payout as paid to "
            f"{admission.caller_name_snapshot} (@{admission.caller_username_snapshot}).{ref_part}"
        ),
    )
    return admission


@transaction.atomic
def cancel_admission(
    *,
    admission_id: int,
    actor: User,
    reason: str = "",
) -> Admission:
    """Soft-cancel an admission while preserving its immutable audit trail."""
    _validate_admin_actor(actor)

    admission = Admission.objects.select_for_update().filter(pk=admission_id).first()
    if admission is None:
        raise ValidationError({"detail": "Admission not found."})
    if admission.status == Admission.Status.CANCELLED:
        raise AdmissionConflictError({"detail": "This admission is already cancelled."})

    clean_reason = (reason or "").strip()
    if len(clean_reason) > 1000:
        raise ValidationError({"reason": "Cancellation reason must be 1000 characters or fewer."})

    admission.status = Admission.Status.CANCELLED
    admission.payout_status = Admission.PayoutStatus.CANCELLED
    admission.cancelled_at = timezone.now()
    admission.cancelled_by = actor
    admission.cancelled_by_username_snapshot = actor.username
    admission.cancellation_reason = clean_reason
    admission.save()

    reason_suffix = f" Reason: {clean_reason}" if clean_reason else ""
    AdmissionEvent.objects.create(
        admission=admission,
        event_type=AdmissionEvent.EventType.CANCELLED,
        actor=actor,
        caller_amount_snapshot=admission.caller_amount,
        payout_status_snapshot=Admission.PayoutStatus.CANCELLED,
        note=f"Admission cancelled.{reason_suffix}",
    )
    return admission


def build_admissions_summary(*, queryset=None, caller: User | None = None) -> dict:
    """Compute authoritative PostgreSQL admission counts and INR payout totals in Asia/Kolkata."""
    qs = queryset if queryset is not None else Admission.objects.all()
    if caller is not None:
        qs = qs.filter(caller=caller)

    today = today_kolkata()
    month_start = today.replace(day=1)
    zero = Value(Decimal("0.00"), output_field=DecimalField(max_digits=14, decimal_places=2))

    confirmed_q = Q(status=Admission.Status.CONFIRMED)
    cancelled_q = Q(status=Admission.Status.CANCELLED)
    paid_q = confirmed_q & Q(payout_status=Admission.PayoutStatus.PAID)
    pending_q = confirmed_q & Q(payout_status=Admission.PayoutStatus.PENDING)
    this_month_q = confirmed_q & Q(admission_date__gte=month_start, admission_date__lte=today)
    today_q = confirmed_q & Q(admission_date=today)

    agg = qs.aggregate(
        total_admissions=Count("id", filter=confirmed_q),
        cancelled_admissions=Count("id", filter=cancelled_q),
        lead_admissions=Count("id", filter=confirmed_q & Q(source_type=Admission.SourceType.LEAD)),
        external_admissions=Count("id", filter=confirmed_q & Q(source_type=Admission.SourceType.EXTERNAL)),
        paid_count=Count("id", filter=paid_q),
        pending_count=Count("id", filter=pending_q),
        this_month_admissions=Count("id", filter=this_month_q),
        today_admissions=Count("id", filter=today_q),
        total_caller_amount=Coalesce(Sum("caller_amount", filter=confirmed_q), zero),
        paid_caller_amount=Coalesce(Sum("caller_amount", filter=paid_q), zero),
        pending_caller_amount=Coalesce(Sum("caller_amount", filter=pending_q), zero),
        this_month_caller_amount=Coalesce(Sum("caller_amount", filter=this_month_q), zero),
        today_caller_amount=Coalesce(Sum("caller_amount", filter=today_q), zero),
    )

    return {
        "timezone": "Asia/Kolkata",
        "server_date": today.isoformat(),
        "currency": "INR",
        "total_admissions": int(agg["total_admissions"] or 0),
        "cancelled_admissions": int(agg["cancelled_admissions"] or 0),
        "lead_admissions": int(agg["lead_admissions"] or 0),
        "external_admissions": int(agg["external_admissions"] or 0),
        "paid_count": int(agg["paid_count"] or 0),
        "pending_count": int(agg["pending_count"] or 0),
        "this_month_admissions": int(agg["this_month_admissions"] or 0),
        "today_admissions": int(agg["today_admissions"] or 0),
        "total_caller_amount": _format_money_str(agg["total_caller_amount"]),
        "paid_caller_amount": _format_money_str(agg["paid_caller_amount"]),
        "pending_caller_amount": _format_money_str(agg["pending_caller_amount"]),
        "this_month_caller_amount": _format_money_str(agg["this_month_caller_amount"]),
        "today_caller_amount": _format_money_str(agg["today_caller_amount"]),
    }


def build_caller_payout_breakdown(queryset) -> list[dict]:
    """Return per-caller confirmed admissions and INR payout totals for admin audit tables."""
    zero = Value(Decimal("0.00"), output_field=DecimalField(max_digits=14, decimal_places=2))
    confirmed_qs = queryset.filter(status=Admission.Status.CONFIRMED)
    rows = (
        confirmed_qs.values(
            "caller_id",
            "caller_username_snapshot",
            "caller_name_snapshot",
        )
        .annotate(
            confirmed_count=Count("id"),
            paid_count=Count("id", filter=Q(payout_status=Admission.PayoutStatus.PAID)),
            pending_count=Count("id", filter=Q(payout_status=Admission.PayoutStatus.PENDING)),
            total_amount=Coalesce(Sum("caller_amount"), zero),
            paid_amount=Coalesce(
                Sum("caller_amount", filter=Q(payout_status=Admission.PayoutStatus.PAID)),
                zero,
            ),
            pending_amount=Coalesce(
                Sum("caller_amount", filter=Q(payout_status=Admission.PayoutStatus.PENDING)),
                zero,
            ),
        )
        .order_by("-total_amount", "-confirmed_count", "caller_name_snapshot", "caller_id")
    )
    return [
        {
            "caller_id": row["caller_id"],
            "caller_username": row["caller_username_snapshot"],
            "caller_name": row["caller_name_snapshot"],
            "confirmed_count": int(row["confirmed_count"] or 0),
            "paid_count": int(row["paid_count"] or 0),
            "pending_count": int(row["pending_count"] or 0),
            "total_amount": _format_money_str(row["total_amount"]),
            "paid_amount": _format_money_str(row["paid_amount"]),
            "pending_amount": _format_money_str(row["pending_amount"]),
        }
        for row in rows
    ]
