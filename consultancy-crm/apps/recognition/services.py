"""Domain services for awarding, revoking, and summarizing employee stars and points."""

from datetime import datetime
from zoneinfo import ZoneInfo

from django.db import transaction
from django.db.models import Count, Q, Sum
from django.db.models.functions import Coalesce
from django.utils import timezone
from rest_framework import status as http_status
from rest_framework.exceptions import APIException, PermissionDenied, ValidationError

from apps.accounts.models import User

from .models import (
    EmployeeReward,
    MAX_POINTS_PER_ENTRY,
    MAX_STARS_PER_ENTRY,
    MIN_POINTS_PER_ENTRY,
    MIN_STARS_PER_ENTRY,
)

KOLKATA_TZ = ZoneInfo("Asia/Kolkata")


class RecognitionConflictError(APIException):
    """Raised when a recognition state transition conflicts (e.g. already revoked)."""

    status_code = http_status.HTTP_409_CONFLICT
    default_detail = "Recognition conflict."
    default_code = "recognition_conflict"


def _display_name(user: User) -> str:
    return (user.get_full_name() or "").strip() or user.username


def _validate_admin_actor(actor: User) -> User:
    if actor is None or not getattr(actor, "is_authenticated", False):
        raise PermissionDenied("Authentication is required.")
    if not actor.is_active or not actor.is_admin:
        raise PermissionDenied("Only active administrators can manage employee stars and points.")
    return actor


def _validate_target_employee(employee: User | int | None) -> User:
    if employee is None:
        raise ValidationError({"employee": "Please select a caller."})
    emp_pk = employee.pk if isinstance(employee, User) else int(employee)
    locked_emp = (
        User.objects.select_for_update()
        .filter(
            pk=emp_pk,
            role__in=User.CALLER_ROLES,
            is_active=True,
            is_superuser=False,
        )
        .first()
    )
    if locked_emp is None:
        raise ValidationError(
            {"employee": "Stars and points can only be awarded to active, non-superuser employees or managers."}
        )
    return locked_emp


def _parse_int(value, *, field_name: str, minimum: int, maximum: int) -> int:
    if value is None or (isinstance(value, str) and not value.strip()):
        return 0
    if isinstance(value, bool):
        raise ValidationError({field_name: "Enter a whole number."})
    try:
        parsed = int(str(value).strip())
    except (ValueError, TypeError):
        raise ValidationError({field_name: "Enter a whole number."}) from None
    if parsed < minimum or parsed > maximum:
        raise ValidationError(
            {field_name: f"Value must be between {minimum} and {maximum}."}
        )
    return parsed


@transaction.atomic
def grant_employee_reward(
    *,
    actor: User,
    employee: User | int,
    stars: int = 0,
    points: int = 0,
    category: str = EmployeeReward.Category.PERFORMANCE,
    title: str = "",
    reason: str = "",
    admin_notes: str = "",
) -> EmployeeReward:
    """Award stars and/or points to an active employee inside an atomic row lock."""
    _validate_admin_actor(actor)
    locked_emp = _validate_target_employee(employee)

    clean_stars = _parse_int(
        stars,
        field_name="stars",
        minimum=MIN_STARS_PER_ENTRY,
        maximum=MAX_STARS_PER_ENTRY,
    )
    clean_points = _parse_int(
        points,
        field_name="points",
        minimum=MIN_POINTS_PER_ENTRY,
        maximum=MAX_POINTS_PER_ENTRY,
    )
    if clean_stars == 0 and clean_points == 0:
        raise ValidationError(
            {"non_field_errors": ["Provide at least 1 star or non-zero points to award."]}
        )

    clean_category = (category or EmployeeReward.Category.PERFORMANCE).strip().upper()
    valid_categories = {choice for choice, _ in EmployeeReward.Category.choices}
    if clean_category not in valid_categories:
        raise ValidationError({"category": "Select a valid recognition category."})

    # Safeguard: ensure negative adjustments never push total active stars/points below 0
    if clean_stars < 0 or clean_points < 0:
        current = EmployeeReward.objects.filter(
            employee=locked_emp,
            is_revoked=False,
        ).aggregate(
            cur_stars=Coalesce(Sum("stars"), 0),
            cur_points=Coalesce(Sum("points"), 0),
        )
        if clean_stars < 0 and (int(current["cur_stars"] or 0) + clean_stars) < 0:
            raise ValidationError(
                {"stars": f"Cannot deduct {abs(clean_stars)} stars; employee currently has {int(current['cur_stars'] or 0)} stars."}
            )
        if clean_points < 0 and (int(current["cur_points"] or 0) + clean_points) < 0:
            raise ValidationError(
                {"points": f"Cannot deduct {abs(clean_points)} points; employee currently has {int(current['cur_points'] or 0)} points."}
            )

    clean_title = (title or "").strip()
    clean_reason = (reason or "").strip()
    clean_admin_notes = (admin_notes or "").strip()

    if len(clean_title) > 120:
        raise ValidationError({"title": "Title must be 120 characters or fewer."})
    if len(clean_reason) > 2000:
        raise ValidationError({"reason": "Reason must be 2000 characters or fewer."})
    if len(clean_admin_notes) > 2000:
        raise ValidationError({"admin_notes": "Admin notes must be 2000 characters or fewer."})

    reward = EmployeeReward(
        employee=locked_emp,
        employee_username_snapshot=locked_emp.username,
        employee_name_snapshot=_display_name(locked_emp),
        award_type=EmployeeReward.derive_award_type(clean_stars, clean_points),
        category=clean_category,
        stars=clean_stars,
        points=clean_points,
        title=clean_title,
        reason=clean_reason,
        admin_notes=clean_admin_notes,
        awarded_by=actor,
        awarded_by_username_snapshot=actor.username,
        awarded_by_name_snapshot=_display_name(actor),
    )
    reward.save()
    return reward


@transaction.atomic
def revoke_employee_reward(
    *,
    reward_id: int,
    actor: User,
    reason: str = "",
) -> EmployeeReward:
    """Soft-revoke a previously granted star/point award while preserving audit history."""
    _validate_admin_actor(actor)
    reward = (
        EmployeeReward.objects.select_for_update(of=("self",))
        .filter(pk=reward_id)
        .first()
    )
    if reward is None:
        raise ValidationError({"detail": "Recognition record not found."})
    if reward.is_revoked:
        raise RecognitionConflictError({"detail": "This recognition award is already revoked."})

    clean_reason = (reason or "").strip()
    if len(clean_reason) > 1000:
        raise ValidationError({"reason": "Revocation reason must be 1000 characters or fewer."})

    reward.is_revoked = True
    reward.revoked_at = timezone.now()
    reward.revoked_by = actor
    reward.revoked_by_username_snapshot = actor.username
    reward.revocation_reason = clean_reason
    reward.save()
    return reward


def _month_start_kolkata() -> datetime:
    now_ist = timezone.now().astimezone(KOLKATA_TZ)
    return datetime(now_ist.year, now_ist.month, 1, 0, 0, 0, tzinfo=KOLKATA_TZ)


def compute_recognition_tier(total_stars: int, total_points: int) -> str:
    """Derive a clean server-computed recognition badge tier from total stars and points."""
    score = max(0, total_stars) * 50 + max(0, total_points)
    if score >= 5000:
        return "Diamond Star"
    if score >= 2500:
        return "Platinum Star"
    if score >= 1000:
        return "Gold Star"
    if score >= 350:
        return "Silver Star"
    if score > 0:
        return "Rising Star"
    return "New Member"


def build_employee_recognition_summary(*, employee: User | None = None, queryset=None) -> dict:
    """Compute authoritative PostgreSQL star & point totals (IST month window)."""
    qs = queryset if queryset is not None else EmployeeReward.objects.all()
    if employee is not None:
        qs = qs.filter(employee=employee)

    month_start = _month_start_kolkata()
    active_q = Q(is_revoked=False)
    month_q = active_q & Q(created_at__gte=month_start)

    agg = qs.aggregate(
        total_stars=Coalesce(Sum("stars", filter=active_q), 0),
        total_points=Coalesce(Sum("points", filter=active_q), 0),
        this_month_stars=Coalesce(Sum("stars", filter=month_q), 0),
        this_month_points=Coalesce(Sum("points", filter=month_q), 0),
        awards_count=Count("id", filter=active_q),
        revoked_count=Count("id", filter=Q(is_revoked=True)),
        employees_recognized=Count("employee_id", filter=active_q, distinct=True),
    )

    total_stars = max(0, int(agg["total_stars"] or 0))
    total_points = max(0, int(agg["total_points"] or 0))
    this_month_stars = int(agg["this_month_stars"] or 0)
    this_month_points = int(agg["this_month_points"] or 0)

    return {
        "timezone": "Asia/Kolkata",
        "total_stars": total_stars,
        "total_points": total_points,
        "this_month_stars": this_month_stars,
        "this_month_points": this_month_points,
        "awards_count": int(agg["awards_count"] or 0),
        "revoked_count": int(agg["revoked_count"] or 0),
        "employees_recognized": int(agg["employees_recognized"] or 0),
        "badge_tier": compute_recognition_tier(total_stars, total_points),
    }


def build_employee_recognition_map(employee_ids: list[int]) -> dict[int, tuple[int, int, int]]:
    """Return {employee_id: (total_stars, total_points, awards_count)} for roster listings."""
    if not employee_ids:
        return {}
    rows = (
        EmployeeReward.objects.filter(employee_id__in=employee_ids, is_revoked=False)
        .values("employee_id")
        .annotate(
            total_stars=Coalesce(Sum("stars"), 0),
            total_points=Coalesce(Sum("points"), 0),
            awards_count=Count("id"),
        )
    )
    return {
        row["employee_id"]: (
            max(0, int(row["total_stars"] or 0)),
            max(0, int(row["total_points"] or 0)),
            int(row["awards_count"] or 0),
        )
        for row in rows
    }


def build_recognition_leaderboard(queryset=None) -> list[dict]:
    """Return per-employee active star & point totals sorted by stars and points."""
    qs = queryset if queryset is not None else EmployeeReward.objects.all()
    rows = (
        qs.filter(is_revoked=False)
        .values("employee_id", "employee_username_snapshot", "employee_name_snapshot")
        .annotate(
            total_stars=Coalesce(Sum("stars"), 0),
            total_points=Coalesce(Sum("points"), 0),
            awards_count=Count("id"),
        )
        .order_by("-total_stars", "-total_points", "employee_name_snapshot", "employee_id")
    )
    return [
        {
            "employee_id": row["employee_id"],
            "employee_username": row["employee_username_snapshot"],
            "employee_name": row["employee_name_snapshot"],
            "total_stars": max(0, int(row["total_stars"] or 0)),
            "total_points": max(0, int(row["total_points"] or 0)),
            "awards_count": int(row["awards_count"] or 0),
            "badge_tier": compute_recognition_tier(
                max(0, int(row["total_stars"] or 0)),
                max(0, int(row["total_points"] or 0)),
            ),
        }
        for row in rows
    ]
