"""Transactional call submission and canonical idempotency handling."""

import hashlib
import hmac
import json
import logging
from datetime import timedelta, timezone as datetime_timezone

from django.db import IntegrityError, transaction
from django.utils import timezone
from rest_framework.exceptions import APIException, NotFound, PermissionDenied, ValidationError

from apps.accounts.models import User
from apps.institutes.models import Institute, InstituteCourse
from apps.leads.models import Lead

from .models import Call, CallOutcome, CallRecording

logger = logging.getLogger(__name__)


MAX_CALL_DURATION = timedelta(seconds=86400)
MAX_FUTURE_SKEW = timedelta(minutes=5)


class CallEventConflict(APIException):
    status_code = 409
    default_detail = "This client event ID was already used with a different call payload."
    default_code = "call_event_conflict"


def normalize_employee_notes(value):
    if value is None:
        return ""
    return value.replace("\r\n", "\n").replace("\r", "\n").strip()


def resolve_lead_status_for_call_outcome(current_status: str, outcome_code: str) -> str:
    """Derive the next Lead.Status when a caller logs a call outcome.

    - Never downgrades a CONVERTED lead.
    - Explicit INTERESTED / NOT_INTERESTED / CONVERTED outcomes set that status directly.
    - Attempt or callback outcomes (NO_ANSWER, CALLBACK_REQUESTED, INVALID_NUMBER, etc.)
      advance NEW -> CONTACTED while preserving an already-qualified INTERESTED status.
    """
    if current_status == Lead.Status.CONVERTED:
        return Lead.Status.CONVERTED

    normalized = (outcome_code or "").strip().upper()
    if not normalized:
        return (
            Lead.Status.CONTACTED
            if current_status == Lead.Status.NEW
            else current_status
        )

    if normalized in {"CONVERTED", "ADMITTED", "ADMISSION_CONFIRMED"}:
        return Lead.Status.CONVERTED

    if (
        normalized == "NOT_INTERESTED"
        or "NOT_INTERESTED" in normalized
        or "UNINTERESTED" in normalized
    ):
        return Lead.Status.NOT_INTERESTED

    if normalized == "INTERESTED" or "INTERESTED" in normalized:
        return Lead.Status.INTERESTED

    if current_status == Lead.Status.NEW:
        return Lead.Status.CONTACTED
    return current_status


def canonical_timestamp(value):
    return (
        value.astimezone(datetime_timezone.utc)
        .isoformat(timespec="microseconds")
        .replace("+00:00", "Z")
    )


def _dedupe_int_ids(values) -> list[int]:
    if not values:
        return []
    seen: set[int] = set()
    ordered: list[int] = []
    for raw in values:
        val = int(raw)
        if val not in seen:
            seen.add(val)
            ordered.append(val)
    return ordered


def canonical_call_fingerprint(
    *,
    caller_id,
    client_event_id,
    lead_id,
    outcome_code,
    started_at,
    ended_at,
    employee_notes,
    interested_stream="",
    interested_sub_stream="",
    interested_institute_ids=None,
    interested_course_ids=None,
):
    payload = {
        "schema_version": 1,
        "caller_id": int(caller_id),
        "client_event_id": str(client_event_id).lower(),
        "lead_id": int(lead_id),
        "outcome_code": outcome_code,
        "started_at": canonical_timestamp(started_at),
        "ended_at": canonical_timestamp(ended_at),
        "employee_notes": normalize_employee_notes(employee_notes),
    }
    norm_stream = (interested_stream or "").strip().upper()
    norm_sub_stream = (interested_sub_stream or "").strip().upper()
    norm_inst_ids = sorted(_dedupe_int_ids(interested_institute_ids))
    norm_course_ids = sorted(_dedupe_int_ids(interested_course_ids))
    if norm_stream or norm_sub_stream or norm_inst_ids or norm_course_ids:
        payload["interested_stream"] = norm_stream
        payload["interested_sub_stream"] = norm_sub_stream
        payload["interested_institute_ids"] = norm_inst_ids
        payload["interested_course_ids"] = norm_course_ids
    encoded = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _return_existing_or_conflict(call, fingerprint):
    if hmac.compare_digest(call.request_fingerprint, fingerprint):
        return call, False
    raise CallEventConflict()


def _validate_call_times(*, started_at, ended_at, now):
    if timezone.is_naive(started_at) or timezone.is_naive(ended_at):
        raise ValidationError({"started_at": "Timestamps must include an explicit timezone offset."})
    if ended_at < started_at:
        raise ValidationError({"ended_at": "End time must not be before start time."})

    elapsed = ended_at - started_at
    if elapsed > MAX_CALL_DURATION:
        raise ValidationError({"ended_at": "Call duration cannot exceed 24 hours."})

    latest_allowed = now + MAX_FUTURE_SKEW
    if started_at > latest_allowed or ended_at > latest_allowed:
        raise ValidationError({"ended_at": "Call timestamps cannot be more than five minutes in the future."})

    # The interval was checked before flooring, so a fractional interval above
    # 24 hours cannot pass after conversion to whole seconds.
    return int(elapsed.total_seconds())


def _resolve_interested_snapshots(
    *,
    interested_stream: str,
    interested_sub_stream: str,
    interested_institute_ids: list[int],
    interested_course_ids: list[int],
) -> tuple[str, str, list[dict], list[dict]]:
    norm_stream = (interested_stream or "").strip().upper()
    norm_sub_stream = (interested_sub_stream or "").strip().upper()
    valid_streams = {choice for choice, _ in Call.InterestedStream.choices}
    valid_sub_streams = {choice for choice, _ in Call.InterestedSubStream.choices}

    if norm_stream and norm_stream not in valid_streams:
        raise ValidationError({"interested_stream": "Invalid stream selection."})
    if norm_sub_stream:
        if norm_stream != Call.InterestedStream.SCIENCE:
            raise ValidationError(
                {
                    "interested_sub_stream": (
                        "Sub-stream is only applicable when Science stream is selected."
                    )
                }
            )
        if norm_sub_stream not in valid_sub_streams:
            raise ValidationError({"interested_sub_stream": "Invalid Science sub-stream selection."})

    inst_ids = _dedupe_int_ids(interested_institute_ids)
    course_ids = _dedupe_int_ids(interested_course_ids)

    institutes_snapshot: list[dict] = []
    selected_inst_id_set: set[int] = set()
    if inst_ids:
        institutes_by_id = {
            inst.pk: inst
            for inst in Institute.objects.filter(pk__in=inst_ids, is_active=True)
        }
        missing = [pk for pk in inst_ids if pk not in institutes_by_id]
        if missing:
            raise ValidationError(
                {"interested_institute_ids": "One or more selected institutes are unavailable."}
            )
        for pk in inst_ids:
            inst = institutes_by_id[pk]
            selected_inst_id_set.add(pk)
            institutes_snapshot.append(
                {
                    "id": inst.pk,
                    "name": inst.name,
                    "location": inst.location,
                }
            )

    courses_snapshot: list[dict] = []
    if course_ids:
        if not selected_inst_id_set:
            raise ValidationError(
                {
                    "interested_course_ids": (
                        "Select at least one institute before selecting courses."
                    )
                }
            )
        courses_by_id = {
            course.pk: course
            for course in InstituteCourse.objects.select_related("institute").filter(
                pk__in=course_ids,
                is_active=True,
                institute__is_active=True,
            )
        }
        missing_courses = [pk for pk in course_ids if pk not in courses_by_id]
        if missing_courses:
            raise ValidationError(
                {"interested_course_ids": "One or more selected courses are unavailable."}
            )
        for pk in course_ids:
            course = courses_by_id[pk]
            if course.institute_id not in selected_inst_id_set:
                raise ValidationError(
                    {
                        "interested_course_ids": (
                            "Selected courses must belong to the selected institutes."
                        )
                    }
                )
            eff_fee = course.effective_total_fee
            courses_snapshot.append(
                {
                    "id": course.pk,
                    "institute_id": course.institute_id,
                    "institute_name": course.institute.name,
                    "name": course.name,
                    "total_fee": f"{eff_fee:.2f}" if eff_fee is not None else None,
                }
            )

    return norm_stream, norm_sub_stream, institutes_snapshot, courses_snapshot


def submit_call(
    *,
    caller,
    lead_id,
    client_event_id,
    outcome_code,
    started_at,
    ended_at,
    employee_notes="",
    interested_stream="",
    interested_sub_stream="",
    interested_institute_ids=None,
    interested_course_ids=None,
):
    """Create one call or return the existing call for an identical retry.

    Lock order for new writes is Lead, caller User, then CallOutcome. The Lead
    lock matches assignment, archive, and bulk-assignment code paths.
    """
    normalized_notes = normalize_employee_notes(employee_notes)
    norm_stream = (interested_stream or "").strip().upper()
    norm_sub_stream = (interested_sub_stream or "").strip().upper()
    norm_inst_ids = _dedupe_int_ids(interested_institute_ids)
    norm_course_ids = _dedupe_int_ids(interested_course_ids)

    fingerprint = canonical_call_fingerprint(
        caller_id=caller.pk,
        client_event_id=client_event_id,
        lead_id=lead_id,
        outcome_code=outcome_code,
        started_at=started_at,
        ended_at=ended_at,
        employee_notes=normalized_notes,
        interested_stream=norm_stream,
        interested_sub_stream=norm_sub_stream,
        interested_institute_ids=norm_inst_ids,
        interested_course_ids=norm_course_ids,
    )

    existing = Call.objects.filter(
        caller_id=caller.pk,
        client_event_id=client_event_id,
    ).first()
    if existing is not None:
        return _return_existing_or_conflict(existing, fingerprint)

    with transaction.atomic():
        try:
            lead = Lead.objects.select_for_update().get(pk=lead_id)
        except Lead.DoesNotExist:
            existing = Call.objects.filter(
                caller_id=caller.pk,
                client_event_id=client_event_id,
            ).first()
            if existing is not None:
                return _return_existing_or_conflict(existing, fingerprint)
            raise NotFound("Lead is not available for this call.") from None

        # A concurrent request with this event may have committed while this
        # request waited for the Lead row lock. Resolve it before eligibility
        # checks so retries survive later reassignment or archiving.
        existing = Call.objects.filter(
            caller_id=caller.pk,
            client_event_id=client_event_id,
        ).first()
        if existing is not None:
            return _return_existing_or_conflict(existing, fingerprint)

        if lead.is_archived or lead.assigned_to_id != caller.pk:
            raise NotFound("Lead is not available for this call.")

        try:
            locked_caller = User.objects.select_for_update().get(pk=caller.pk)
        except User.DoesNotExist:
            raise PermissionDenied("An active employee account is required.") from None
        if not locked_caller.is_active or not locked_caller.is_caller:
            raise PermissionDenied("An active caller account is required.")

        outcome = (
            CallOutcome.objects.select_for_update()
            .filter(code=outcome_code)
            .first()
        )
        if outcome is None or not outcome.is_active:
            raise ValidationError({"outcome_code": "This call outcome is not available."})

        duration_seconds = _validate_call_times(
            started_at=started_at,
            ended_at=ended_at,
            now=timezone.now(),
        )
        (
            validated_stream,
            validated_sub_stream,
            institutes_snapshot,
            courses_snapshot,
        ) = _resolve_interested_snapshots(
            interested_stream=norm_stream,
            interested_sub_stream=norm_sub_stream,
            interested_institute_ids=norm_inst_ids,
            interested_course_ids=norm_course_ids,
        )
        # Recompute after locking the outcome so the inserted fingerprint is
        # bound to the stable code read from the locked database row.
        fingerprint = canonical_call_fingerprint(
            caller_id=locked_caller.pk,
            client_event_id=client_event_id,
            lead_id=lead.pk,
            outcome_code=outcome.code,
            started_at=started_at,
            ended_at=ended_at,
            employee_notes=normalized_notes,
            interested_stream=validated_stream,
            interested_sub_stream=validated_sub_stream,
            interested_institute_ids=norm_inst_ids,
            interested_course_ids=norm_course_ids,
        )

        try:
            # The savepoint keeps the outer transaction usable after a unique
            # constraint violation, allowing the winning event to be queried.
            with transaction.atomic():
                call = Call.objects.create(
                    lead=lead,
                    caller=locked_caller,
                    client_event_id=client_event_id,
                    outcome=outcome,
                    started_at=started_at,
                    ended_at=ended_at,
                    duration_seconds=duration_seconds,
                    request_fingerprint=fingerprint,
                    employee_notes=normalized_notes,
                    interested_stream=validated_stream,
                    interested_sub_stream=validated_sub_stream,
                    interested_institutes_snapshot=institutes_snapshot,
                    interested_courses_snapshot=courses_snapshot,
                )
        except IntegrityError:
            existing = Call.objects.filter(
                caller_id=locked_caller.pk,
                client_event_id=client_event_id,
            ).first()
            if existing is None:
                raise
            return _return_existing_or_conflict(existing, fingerprint)

        lead_update_fields: list[str] = []
        next_lead_status = resolve_lead_status_for_call_outcome(
            lead.status,
            outcome.code,
        )
        if next_lead_status != lead.status:
            lead.status = next_lead_status
            lead_update_fields.append("status")

        if validated_stream and not (lead.stream_12th or "").strip():
            lead.stream_12th = call.interested_stream_display[:120]
            lead_update_fields.append("stream_12th")

        if courses_snapshot and not (lead.course_interest or "").strip():
            course_labels = list(dict.fromkeys(c["name"] for c in courses_snapshot if c.get("name")))
            lead.course_interest = ", ".join(course_labels)[:200]
            lead_update_fields.append("course_interest")

        if lead_update_fields:
            lead.save(update_fields=[*lead_update_fields, "updated_at"])

        return call, True


def _assert_active_admin(actor) -> User:
    if (
        actor is None
        or not getattr(actor, "is_authenticated", False)
        or not getattr(actor, "is_active", False)
        or not getattr(actor, "is_admin", False)
    ):
        raise PermissionDenied("Only active administrators can delete call records.")
    return actor


def _schedule_recording_file_cleanup(storage, file_name: str | None) -> None:
    if not file_name:
        return

    def _delete_file() -> None:
        try:
            storage.delete(file_name)
        except Exception:
            logger.warning(
                "Failed to remove deleted call recording audio file '%s' from storage.",
                file_name,
                exc_info=True,
            )

    transaction.on_commit(_delete_file)


@transaction.atomic
def delete_call_recording(*, call_id: int, actor: User) -> dict:
    """Permanently delete a CallRecording and remove its audio file from server storage (Admin only)."""
    admin_actor = _assert_active_admin(actor)

    recording = (
        CallRecording.objects.select_for_update(of=("self",))
        .select_related("call", "call__lead")
        .filter(call_id=call_id)
        .first()
    )
    if recording is None:
        raise NotFound("Call recording not found.")

    audio_name = recording.audio_file.name if recording.audio_file else ""
    storage = CallRecording._meta.get_field("audio_file").storage
    file_size = int(recording.file_size or 0)
    lead_name = recording.call.lead.name if recording.call and recording.call.lead_id else ""

    recording.delete()
    _schedule_recording_file_cleanup(storage, audio_name)

    logger.info(
        "Admin pk=%s ('%s') deleted call recording for call pk=%s (%s bytes).",
        admin_actor.pk,
        admin_actor.username,
        call_id,
        file_size,
    )
    return {
        "call_id": call_id,
        "lead_name": lead_name,
        "freed_bytes": file_size,
    }


@transaction.atomic
def delete_call_record(*, call_id: int, actor: User) -> dict:
    """Permanently delete a Call record, any attached CallRecording + audio file, and unlink follow-ups (Admin only)."""
    admin_actor = _assert_active_admin(actor)

    call = (
        Call.objects.select_for_update(of=("self",))
        .select_related("lead")
        .filter(pk=call_id)
        .first()
    )
    if call is None:
        raise NotFound("Call record not found.")

    lead_name = call.lead.name if call.lead_id else ""
    caller_username = call.caller_username_snapshot

    had_recording = False
    freed_bytes = 0
    recording = (
        CallRecording.objects.select_for_update(of=("self",))
        .filter(call_id=call.pk)
        .first()
    )
    if recording is not None:
        had_recording = True
        freed_bytes = int(recording.file_size or 0)
        audio_name = recording.audio_file.name if recording.audio_file else ""
        storage = CallRecording._meta.get_field("audio_file").storage
        recording.delete()
        _schedule_recording_file_cleanup(storage, audio_name)

    unlinked_followups = call.follow_ups.count()
    call.delete()

    logger.info(
        "Admin pk=%s ('%s') deleted call pk=%s (lead='%s', caller='%s', had_recording=%s, unlinked_followups=%s).",
        admin_actor.pk,
        admin_actor.username,
        call_id,
        lead_name,
        caller_username,
        had_recording,
        unlinked_followups,
    )
    return {
        "call_id": call_id,
        "lead_name": lead_name,
        "caller_username": caller_username,
        "had_recording": had_recording,
        "freed_bytes": freed_bytes,
        "unlinked_followups": unlinked_followups,
    }
