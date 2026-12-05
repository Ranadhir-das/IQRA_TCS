"""Business logic for monthly employee-to-employee peer appreciation."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from django.db import IntegrityError, transaction
from django.db.models import Avg, Count
from django.utils import timezone
from rest_framework.exceptions import APIException, PermissionDenied, ValidationError

from apps.accounts.models import User

from .models import PeerAppreciation


KOLKATA_TZ = ZoneInfo("Asia/Kolkata")


class PeerAppreciationConflict(APIException):
    status_code = 409
    default_detail = (
        "A peer appreciation rating for this colleague has already been submitted "
        "for the current review month and cannot be modified."
    )
    default_code = "peer_appreciation_conflict"


def get_current_appreciation_month(now: datetime | None = None) -> str:
    """Return the previous completed calendar month (YYYY-MM) in Asia/Kolkata."""
    reference = now if now is not None else timezone.now()
    if timezone.is_naive(reference):
        reference = timezone.make_aware(reference, KOLKATA_TZ)
    kolkata_now = timezone.localtime(reference, KOLKATA_TZ)
    first_of_current_month = kolkata_now.date().replace(day=1)
    last_of_previous_month = first_of_current_month - timedelta(days=1)
    return last_of_previous_month.strftime("%Y-%m")


def format_appreciation_month_label(month_str: str) -> str:
    """Return a human-readable month label such as 'October 2026'."""
    try:
        parsed = datetime.strptime(month_str, "%Y-%m")
        return parsed.strftime("%B %Y")
    except ValueError:
        return month_str


def is_eligible_appreciation_user(user) -> bool:
    """Return True for active, non-superuser calling accounts (EMPLOYEE or MANAGER)."""
    return bool(
        user
        and getattr(user, "is_authenticated", False)
        and getattr(user, "is_active", False)
        and getattr(user, "role", None) in User.CALLER_ROLES
        and not getattr(user, "is_superuser", False)
    )


def get_eligible_peer_queryset(reviewer: User):
    """Return active non-superuser caller peers excluding the reviewer in stable order."""
    return (
        User.objects.filter(
            role__in=User.CALLER_ROLES,
            is_active=True,
            is_superuser=False,
        )
        .exclude(pk=reviewer.pk)
        .order_by("first_name", "last_name", "username", "id")
    )


def serialize_safe_colleague(user: User) -> dict:
    """Serialize only safe colleague fields allowed for employee endpoints."""
    full_name = (user.get_full_name() or "").strip() or user.username
    return {
        "id": user.pk,
        "username": user.username,
        "full_name": full_name,
        "designation": user.designation or "",
    }


def get_employee_received_aggregate(*, employee_id: int, month: str) -> dict:
    """Return aggregate-only received appreciation metrics for an employee and month."""
    agg = PeerAppreciation.objects.filter(
        employee_id=employee_id,
        month=month,
    ).aggregate(
        average_score=Avg("score"),
        review_count=Count("id"),
    )
    review_count = int(agg["review_count"] or 0)
    avg_raw = agg["average_score"]
    average_score = round(float(avg_raw), 2) if review_count > 0 and avg_raw is not None else None
    return {
        "month": month,
        "average_score": average_score,
        "review_count": review_count,
    }


def get_employee_appreciation_status(*, reviewer: User, now: datetime | None = None) -> dict:
    """Build the employee's current monthly peer appreciation status payload."""
    if not is_eligible_appreciation_user(reviewer):
        raise PermissionDenied("Peer appreciation requires an active employee account.")

    month = get_current_appreciation_month(now=now)
    eligible_peers = list(get_eligible_peer_queryset(reviewer))
    given_records = list(
        PeerAppreciation.objects.filter(
            reviewer_id=reviewer.pk,
            month=month,
        ).order_by("created_at", "id")
    )
    rated_employee_ids = {record.employee_id for record in given_records}
    pending_peers = [
        serialize_safe_colleague(peer)
        for peer in eligible_peers
        if peer.pk not in rated_employee_ids
    ]

    completed_count = len(given_records)
    remaining_count = len(pending_peers)
    total_eligible_peers = completed_count + remaining_count
    is_completed = remaining_count == 0
    has_pending = remaining_count > 0

    given_reviews = [
        {
            "id": record.pk,
            "employee_id": record.employee_id,
            "employee_username": record.employee_username_snapshot,
            "employee_full_name": record.employee_name_snapshot,
            "month": record.month,
            "score": record.score,
            "created_at": record.created_at.isoformat(),
        }
        for record in given_records
    ]

    received_appreciation = get_employee_received_aggregate(
        employee_id=reviewer.pk,
        month=month,
    )

    return {
        "month": month,
        "month_label": format_appreciation_month_label(month),
        "is_eligible": True,
        "is_completed": is_completed,
        "has_pending": has_pending,
        "total_eligible_peers": total_eligible_peers,
        "completed_count": completed_count,
        "remaining_count": remaining_count,
        "pending_peers": pending_peers,
        "given_reviews": given_reviews,
        "received_appreciation": received_appreciation,
    }


def _resolve_existing_appreciation(
    *,
    existing_by_peer: PeerAppreciation | None,
    existing_by_event: PeerAppreciation | None,
    employee_id: int,
    month: str,
    score: int,
    client_event_id,
) -> tuple[PeerAppreciation, bool] | None:
    if existing_by_event is not None:
        if (
            existing_by_event.employee_id != employee_id
            or existing_by_event.month != month
            or existing_by_event.score != score
        ):
            raise PeerAppreciationConflict(
                "This client_event_id was already used with a different peer appreciation payload."
            )
        return existing_by_event, False

    if existing_by_peer is not None:
        if existing_by_peer.score != score:
            raise PeerAppreciationConflict(
                "A rating for this colleague has already been submitted for this month with a different score."
            )
        if (
            client_event_id is not None
            and existing_by_peer.client_event_id is not None
            and existing_by_peer.client_event_id != client_event_id
        ):
            raise PeerAppreciationConflict(
                "A rating for this colleague has already been submitted for this month."
            )
        return existing_by_peer, False

    return None


def submit_peer_appreciation(
    *,
    reviewer: User,
    employee_id: int,
    score: int,
    client_event_id=None,
    now: datetime | None = None,
) -> tuple[PeerAppreciation, bool]:
    """Submit a monthly 1–10 peer rating or safely return an identical retry."""
    if not is_eligible_appreciation_user(reviewer):
        raise PermissionDenied("Peer appreciation requires an active employee account.")

    if isinstance(score, bool) or not isinstance(score, int) or score < 1 or score > 10:
        raise ValidationError({"score": "Score must be an integer between 1 and 10."})

    if reviewer.pk == employee_id:
        raise ValidationError({"employee_id": "Employees cannot rate themselves."})

    month = get_current_appreciation_month(now=now)

    with transaction.atomic():
        lock_user_ids = sorted({reviewer.pk, int(employee_id)})
        locked_users = {
            u.pk: u
            for u in User.objects.select_for_update().filter(pk__in=lock_user_ids)
        }

        locked_reviewer = locked_users.get(reviewer.pk)
        if not is_eligible_appreciation_user(locked_reviewer):
            raise PermissionDenied("Peer appreciation requires an active employee account.")

        existing_by_peer = PeerAppreciation.objects.filter(
            reviewer_id=locked_reviewer.pk,
            employee_id=employee_id,
            month=month,
        ).first()
        existing_by_event = (
            PeerAppreciation.objects.filter(
                reviewer_id=locked_reviewer.pk,
                client_event_id=client_event_id,
            ).first()
            if client_event_id is not None
            else None
        )

        resolved = _resolve_existing_appreciation(
            existing_by_peer=existing_by_peer,
            existing_by_event=existing_by_event,
            employee_id=employee_id,
            month=month,
            score=score,
            client_event_id=client_event_id,
        )
        if resolved is not None:
            return resolved

        target_employee = locked_users.get(int(employee_id))
        if target_employee is None or not is_eligible_appreciation_user(target_employee):
            raise ValidationError(
                {"employee_id": "Selected colleague is not an eligible active employee."}
            )

        try:
            with transaction.atomic():
                appreciation = PeerAppreciation.objects.create(
                    reviewer=locked_reviewer,
                    employee=target_employee,
                    month=month,
                    score=score,
                    client_event_id=client_event_id,
                )
        except IntegrityError:
            existing_by_peer = PeerAppreciation.objects.filter(
                reviewer_id=locked_reviewer.pk,
                employee_id=employee_id,
                month=month,
            ).first()
            existing_by_event = (
                PeerAppreciation.objects.filter(
                    reviewer_id=locked_reviewer.pk,
                    client_event_id=client_event_id,
                ).first()
                if client_event_id is not None
                else None
            )
            resolved = _resolve_existing_appreciation(
                existing_by_peer=existing_by_peer,
                existing_by_event=existing_by_event,
                employee_id=employee_id,
                month=month,
                score=score,
                client_event_id=client_event_id,
            )
            if resolved is not None:
                return resolved
            raise

        return appreciation, True
