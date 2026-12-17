"""Views for the IQRA TCS Admin Web CRM (/crm/)."""

from datetime import timedelta
import hashlib
import ipaddress
import math

from django.conf import settings
from django.contrib import messages
from django.contrib.auth import login, logout
from django.core.cache import cache
from django.core.exceptions import PermissionDenied as DjangoPermissionDenied
from django.core.paginator import Paginator
from django.db import IntegrityError, transaction
from django.db.models import Count, Q, Sum
from django.http import Http404, HttpResponse, HttpResponseBadRequest
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import reverse
from django.utils import timezone
from django.utils.http import url_has_allowed_host_and_scheme
from rest_framework.exceptions import (
    APIException,
    NotFound,
    PermissionDenied as DRFPermissionDenied,
    ValidationError as DRFValidationError,
)

from apps.accounts.api.serializers import (
    AdminEmployeePasswordResetSerializer,
    EmployeeCreateSerializer,
    EmployeeUpdateSerializer,
)
from apps.accounts.api.views import _employee_queryset, revoke_user_refresh_tokens
from apps.accounts.models import User
from apps.calls.api.serializers import (
    CallOutcomeCreateSerializer,
    CallOutcomeUpdateSerializer,
)
from apps.calls.models import Call, CallOutcome, CallRecording
from apps.calls.recordings import build_recording_stream_response
from apps.calls.services import delete_call_record, delete_call_recording
from apps.followups.models import FollowUp, FollowUpEvent
from apps.followups.services import (
    FollowUpConflict,
    cancel_follow_up,
)
from apps.leads.api.serializers import (
    AdminLeadSerializer,
    BulkLeadAssignmentSerializer,
    LeadImportCommitSerializer,
    LeadImportPreviewSerializer,
)
from apps.leads.import_services import (
    assign_import_batch_leads,
    cancel_staged_import,
    cleanup_expired_imports,
    commit_staged_import,
    compute_caller_split_preview,
    create_staged_import,
    resolve_and_validate_callers,
)
from apps.leads.imports import ImportFileError, preview_upload
from apps.leads.models import (
    Lead,
    LeadAssignmentHistory,
    LeadImportBatch,
    StagedLeadImport,
)
from apps.leads.services import (
    set_lead_assignment,
    validate_assignment_actor,
    validate_assignment_target,
)
from apps.reports.api.serializers import (
    DashboardFilterSerializer,
    EmployeePerformanceFilterSerializer,
    ReportExportFilterSerializer,
)
from apps.reports.exporters import (
    CSV_CONTENT_TYPE,
    XLSX_CONTENT_TYPE,
    render_csv_bytes,
    render_xlsx_bytes,
    sanitize_filename,
)
from apps.reports.services import (
    build_dashboard_summary,
    build_employee_performance_queryset,
    build_export_dataset,
    resolve_kolkata_period,
)

from apps.institutes.imports import (
    FEE_STRUCTURE_TEMPLATE_CSV,
    import_fee_structure_upload,
)
from apps.institutes.models import Institute, InstituteCourse

from .forms import (
    AdminWebLoginForm,
    AdmissionForm,
    AppReleaseUploadForm,
    EmployeeRewardForm,
    InstituteCourseForm,
    InstituteFeeImportForm,
    InstituteForm,
    LeadForm,
    LeadImportUploadForm,
    ManagerCreateForm,
    ManagerUpdateForm,
)
from .permissions import (
    crm_admin_required,
    crm_staff_required,
    is_authorized_crm_admin,
    is_authorized_crm_staff,
    require_GET_or_HEAD,
    require_POST_only,
)
from .rate_limit import (
    LoginRateLimiter,
    RateLimitStorageUnavailableError,
    resolve_client_ip,
)


def _format_drf_error(exc: Exception) -> str:
    """Flatten a DRF ValidationError / APIException detail into readable text."""
    detail = getattr(exc, "detail", str(exc))
    if isinstance(detail, dict):
        parts = []
        for key, val in detail.items():
            if isinstance(val, list):
                joined = " ".join(str(item) for item in val)
            else:
                joined = str(val)
            if key in {"detail", "non_field_errors"}:
                parts.append(joined)
            else:
                parts.append(f"{key}: {joined}")
        return " | ".join(parts)
    if isinstance(detail, list):
        return " ".join(str(item) for item in detail)
    return str(detail)


def _active_employees():
    """Return active non-superuser EMPLOYEE accounts ordered by username."""
    return User.objects.filter(
        role=User.Role.EMPLOYEE,
        is_active=True,
        is_superuser=False,
    ).order_by("username")


def _active_callers():
    """Return active non-superuser caller accounts (EMPLOYEE and MANAGER) ordered by role/username."""
    return User.objects.filter(
        role__in=User.CALLER_ROLES,
        is_active=True,
        is_superuser=False,
    ).order_by("role", "username")


def _all_employees():
    """Return all non-superuser EMPLOYEE accounts ordered by active status then username."""
    return User.objects.filter(
        role=User.Role.EMPLOYEE,
        is_superuser=False,
    ).order_by("-is_active", "username", "id")


def _all_callers():
    """Return all non-superuser caller accounts (EMPLOYEE and MANAGER)."""
    return User.objects.filter(
        role__in=User.CALLER_ROLES,
        is_superuser=False,
    ).order_by("-is_active", "role", "username", "id")


def _active_managers():
    """Return active non-superuser MANAGER accounts ordered by username."""
    return User.objects.filter(
        role=User.Role.MANAGER,
        is_active=True,
        is_superuser=False,
    ).order_by("username")


def _all_managers():
    """Return all non-superuser MANAGER accounts ordered by active status then username."""
    return User.objects.filter(
        role=User.Role.MANAGER,
        is_superuser=False,
    ).order_by("-is_active", "username", "id")


def _scoped_employee_ids(user) -> list[int] | None:
    """Return None for unrestricted ADMIN access, or assigned caller IDs for MANAGER.

    Every ``@crm_staff_required`` view MUST call this helper and apply the
    returned ID list to every queryset and object lookup when it is not None.
    """
    if user.is_admin:
        return None
    if user.is_manager:
        return list(
            User.objects.filter(
                role=User.Role.EMPLOYEE,
                is_superuser=False,
                manager_id=user.pk,
            ).values_list("id", flat=True)
        )
    return []


def _scoped_employees(user):
    """Return all calling employees for ADMIN, or strictly assigned callers for MANAGER."""
    scoped_ids = _scoped_employee_ids(user)
    qs = _all_employees()
    if scoped_ids is not None:
        qs = qs.filter(pk__in=scoped_ids)
    return qs


def _scoped_activity_ids(user) -> list[int] | None:
    """Return None for unrestricted ADMIN, or assigned callers + the manager themselves.

    Managers can also act as callers via the mobile app, so lead/call/recording/
    follow-up/admission activity views include both their assigned callers and
    their own calling activity (never other teams or unassigned leads).
    """
    scoped_ids = _scoped_employee_ids(user)
    if scoped_ids is None:
        return None
    if user.is_manager:
        return [*scoped_ids, user.pk]
    return scoped_ids


def _scoped_activity_callers(user):
    """Return caller dropdown options for activity filters (Admin: all callers; Manager: team + self)."""
    activity_ids = _scoped_activity_ids(user)
    qs = _all_callers()
    if activity_ids is not None:
        qs = qs.filter(pk__in=activity_ids)
    return qs


def _resolve_manager_from_post(raw_manager_id: str) -> tuple[User | None, str | None]:
    """Validate optional ``manager_id`` POST input for assigning a caller's manager."""
    cleaned = (raw_manager_id or "").strip()
    if not cleaned:
        return None, None
    if not cleaned.isdigit():
        return None, "Invalid manager selection."
    manager = User.objects.filter(
        pk=int(cleaned),
        role=User.Role.MANAGER,
        is_superuser=False,
    ).first()
    if manager is None:
        return None, "Selected manager account does not exist."
    return manager, None


def _paginate(request, queryset, per_page: int = 20):
    paginator = Paginator(queryset, per_page)
    page_number = request.GET.get("page") or 1
    return paginator.get_page(page_number)


def _safe_next_url(request, default_name: str = "webcrm:dashboard") -> str:
    candidate = (
        request.POST.get("next")
        or request.GET.get("next")
        or ""
    ).strip()
    if candidate and url_has_allowed_host_and_scheme(
        url=candidate,
        allowed_hosts={request.get_host()},
        require_https=request.is_secure(),
    ):
        return candidate
    return reverse(default_name)


# ─── 1. Authentication Views ──────────────────────────────────────────────────

RATE_LIMIT_ERROR_MESSAGE = "Too many sign-in attempts. Please wait a minute and try again."
RATE_LIMIT_STORAGE_ERROR_MESSAGE = (
    "Sign-in is temporarily unavailable. Please try again shortly."
)


def _get_client_ip(request) -> str:
    """Resolve client IP safely using explicit trusted-proxy verification."""
    return resolve_client_ip(request)


def _login_rate_limit_keys(client_ip: str, normalized_username: str) -> tuple[str, str]:
    return LoginRateLimiter.build_keys(client_ip, normalized_username)


def _get_login_rate_limiter() -> LoginRateLimiter:
    return LoginRateLimiter()


def _is_login_rate_limited(client_ip: str, normalized_username: str) -> bool:
    return _get_login_rate_limiter().is_rate_limited(client_ip, normalized_username)


def _record_failed_login_attempt(
    client_ip: str, normalized_username: str
) -> tuple[int, int]:
    return _get_login_rate_limiter().record_failed_attempt(
        client_ip, normalized_username
    )


def _clear_login_attempts(client_ip: str, normalized_username: str) -> None:
    _get_login_rate_limiter().clear_attempts(client_ip, normalized_username)


def _render_login_error(
    request,
    *,
    next_url: str,
    message: str,
    status_code: int,
):
    from django.forms.utils import ErrorDict

    form = AdminWebLoginForm()
    form._errors = ErrorDict()
    form.cleaned_data = {}
    form.add_error(None, message)
    return render(
        request,
        "webcrm/login.html",
        {
            "form": form,
            "next": next_url,
        },
        status=status_code,
    )


def login_view(request):
    """GET/POST /crm/login/ — Session login for active ADMIN, superuser, and MANAGER accounts."""
    if is_authorized_crm_staff(getattr(request, "user", None)):
        return redirect(_safe_next_url(request))

    next_url = request.GET.get("next", "")
    if request.method == "POST":
        next_url = request.POST.get("next", "")
        client_ip = _get_client_ip(request)
        raw_username = request.POST.get("username") or ""

        try:
            limiter = _get_login_rate_limiter()
            reservation = limiter.admit_attempt(client_ip, raw_username)
        except RateLimitStorageUnavailableError:
            return _render_login_error(
                request,
                next_url=next_url,
                message=RATE_LIMIT_STORAGE_ERROR_MESSAGE,
                status_code=503,
            )

        if not reservation.admitted:
            return _render_login_error(
                request,
                next_url=next_url,
                message=RATE_LIMIT_ERROR_MESSAGE,
                status_code=429,
            )

        form = AdminWebLoginForm(request.POST)
        if form.is_valid():
            try:
                allowed = limiter.reconcile_successful_attempt(reservation)
            except RateLimitStorageUnavailableError:
                return _render_login_error(
                    request,
                    next_url=next_url,
                    message=RATE_LIMIT_STORAGE_ERROR_MESSAGE,
                    status_code=503,
                )
            if not allowed:
                return _render_login_error(
                    request,
                    next_url=next_url,
                    message=RATE_LIMIT_ERROR_MESSAGE,
                    status_code=429,
                )
            login(request, form.authenticated_user)
            return redirect(_safe_next_url(request))
    else:
        form = AdminWebLoginForm()

    return render(
        request,
        "webcrm/login.html",
        {
            "form": form,
            "next": next_url,
        },
    )


@require_POST_only
def logout_view(request):
    """POST /crm/logout/ — Terminate the admin web session."""
    logout(request)
    messages.info(request, "You have been signed out.")
    return redirect("webcrm:login")


# ─── 2. Admin Dashboard ───────────────────────────────────────────────────────

LEAD_STATUS_CHART_PALETTE = {
    "NEW": {"label": "New", "color": "#2563eb", "soft": "#dbeafe"},
    "CONTACTED": {"label": "Contacted", "color": "#0ea5e9", "soft": "#e0f2fe"},
    "INTERESTED": {"label": "Interested", "color": "#0d9488", "soft": "#ccfbf1"},
    "CONVERTED": {"label": "Converted", "color": "#16a34a", "soft": "#dcfce7"},
    "NOT_INTERESTED": {"label": "Not interested", "color": "#f43f5e", "soft": "#ffe4e6"},
}

OUTCOME_PIE_COLORS = (
    "#0ea5e9",  # Ocean Blue
    "#10b981",  # Emerald
    "#f59e0b",  # Amber Gold
    "#6366f1",  # Indigo
    "#ec4899",  # Rose Pink
    "#14b8a6",  # Teal
    "#f97316",  # Vivid Orange
    "#8b5cf6",  # Violet
)


def _build_svg_donut_segments(items: list[dict], total: int, radius: float = 74.0) -> list[dict]:
    """Compute stroke-dasharray / stroke-dashoffset segments for an SVG donut chart."""
    circumference = 2.0 * math.pi * radius
    cumulative_length = 0.0
    enriched = []
    for item in items:
        count = int(item.get("count") or 0)
        pct = round((count / total) * 100.0, 1) if total > 0 else 0.0
        seg_len = (count / total) * circumference if total > 0 and count > 0 else 0.0
        dash_offset = (circumference * 0.25) - cumulative_length
        cumulative_length += seg_len
        enriched.append(
            {
                **item,
                "count": count,
                "pct": pct,
                "dash_array": f"{seg_len:.2f} {max(0.0, circumference - seg_len):.2f}",
                "dash_offset": f"{dash_offset:.2f}",
            }
        )
    return enriched


def _build_svg_pie_slices(
    items: list[dict],
    total: int,
    cx: float = 100.0,
    cy: float = 100.0,
    radius: float = 86.0,
) -> list[dict]:
    """Compute SVG wedge path strings (or full circle flag) for a true SVG pie chart."""
    current_angle = -math.pi / 2.0
    slices = []
    non_zero_count = sum(1 for item in items if int(item.get("count") or 0) > 0)
    for item in items:
        count = int(item.get("count") or 0)
        pct = round((count / total) * 100.0, 1) if total > 0 else 0.0
        if total <= 0 or count <= 0:
            slices.append({**item, "count": count, "pct": 0.0, "path_d": "", "is_full_circle": False})
            continue
        fraction = count / total
        if non_zero_count == 1 or fraction >= 0.9999:
            slices.append({**item, "count": count, "pct": 100.0, "path_d": "", "is_full_circle": True})
            continue
        angle_span = fraction * 2.0 * math.pi
        end_angle = current_angle + angle_span
        x1 = cx + radius * math.cos(current_angle)
        y1 = cy + radius * math.sin(current_angle)
        x2 = cx + radius * math.cos(end_angle)
        y2 = cy + radius * math.sin(end_angle)
        large_arc = 1 if fraction > 0.5 else 0
        path_d = (
            f"M {cx:.2f} {cy:.2f} "
            f"L {x1:.2f} {y1:.2f} "
            f"A {radius:.2f} {radius:.2f} 0 {large_arc} 1 {x2:.2f} {y2:.2f} Z"
        )
        current_angle = end_angle
        slices.append(
            {
                **item,
                "count": count,
                "pct": pct,
                "path_d": path_d,
                "is_full_circle": False,
            }
        )
    return slices


def _format_duration_human(total_seconds: int | float) -> str:
    seconds = max(0, int(round(total_seconds or 0)))
    if seconds < 60:
        return f"{seconds}s"
    minutes, rem_sec = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes}m {rem_sec}s"
    hours, rem_min = divmod(minutes, 60)
    return f"{hours}h {rem_min}m"


def _build_dashboard_analytics(
    *,
    summary: dict,
    employee_performance: list,
    period: dict,
    selected_date_from: str,
    selected_date_to: str,
) -> dict:
    """Build rich visual analytics models (donut, pie, bar charts, KPI rates, date presets)."""
    today_date = period["today_midnight"].date()
    presets = [
        {
            "key": "today",
            "label": "Today",
            "date_from": today_date.isoformat(),
            "date_to": today_date.isoformat(),
        },
        {
            "key": "7d",
            "label": "Last 7 days",
            "date_from": (today_date - timedelta(days=6)).isoformat(),
            "date_to": today_date.isoformat(),
        },
        {
            "key": "14d",
            "label": "Last 14 days",
            "date_from": (today_date - timedelta(days=13)).isoformat(),
            "date_to": today_date.isoformat(),
        },
        {
            "key": "30d",
            "label": "Last 30 days",
            "date_from": (today_date - timedelta(days=29)).isoformat(),
            "date_to": today_date.isoformat(),
        },
        {
            "key": "month",
            "label": "This month",
            "date_from": today_date.replace(day=1).isoformat(),
            "date_to": today_date.isoformat(),
        },
        {
            "key": "90d",
            "label": "Last 90 days",
            "date_from": (today_date - timedelta(days=89)).isoformat(),
            "date_to": today_date.isoformat(),
        },
    ]
    for preset in presets:
        preset["is_active"] = (
            preset["date_from"] == selected_date_from
            and preset["date_to"] == selected_date_to
        )

    # 1. Lead Pipeline Donut Chart
    filtered_emp = summary["leads"].get("filtered_employee_leads")
    if filtered_emp:
        status_map = filtered_emp["current_active_by_status"]
        lead_total = int(filtered_emp["assigned_active"] or 0)
    else:
        status_map = summary["leads"]["current_active_by_status"]
        lead_total = int(summary["leads"]["total_active"] or 0)

    lead_items = []
    for code, count in status_map.items():
        meta = LEAD_STATUS_CHART_PALETTE.get(
            code, {"label": code.title(), "color": "#64748b", "soft": "#f1f5f9"}
        )
        lead_items.append(
            {
                "code": code,
                "code_lower": code.lower(),
                "label": meta["label"],
                "color": meta["color"],
                "soft": meta["soft"],
                "count": int(count or 0),
            }
        )
    lead_donut_segments = _build_svg_donut_segments(lead_items, lead_total)
    converted_count = int(status_map.get("CONVERTED") or 0)
    interested_count = int(status_map.get("INTERESTED") or 0)
    contacted_count = int(status_map.get("CONTACTED") or 0)
    conversion_rate_pct = (
        round((converted_count / lead_total) * 100.0, 1) if lead_total > 0 else 0.0
    )
    engaged_rate_pct = (
        round(((converted_count + interested_count + contacted_count) / lead_total) * 100.0, 1)
        if lead_total > 0
        else 0.0
    )

    # 2. Call Outcomes Pie Chart
    raw_outcomes = summary["calls"].get("by_outcome") or []
    total_calls = int(summary["calls"].get("total_calls") or 0)
    outcome_items = []
    for idx, row in enumerate(raw_outcomes):
        color = OUTCOME_PIE_COLORS[idx % len(OUTCOME_PIE_COLORS)]
        outcome_items.append(
            {
                "code": row["outcome_code"],
                "label": row["outcome_label"],
                "count": int(row["count"] or 0),
                "color": color,
            }
        )
    outcome_pie_slices = _build_svg_pie_slices(outcome_items, total_calls)

    # 3. Follow-Up Health Donut Chart
    fu = summary["follow_ups"]
    fu_items = [
        {"code": "OVERDUE", "label": "Overdue", "count": int(fu["overdue"] or 0), "color": "#ef4444"},
        {"code": "TODAY", "label": "Due today", "count": int(fu["due_today"] or 0), "color": "#f59e0b"},
        {"code": "UPCOMING", "label": "Upcoming", "count": int(fu["upcoming"] or 0), "color": "#3b82f6"},
        {
            "code": "COMPLETED",
            "label": "Completed (period)",
            "count": int(fu["completed_in_period"] or 0),
            "color": "#10b981",
        },
    ]
    fu_chart_total = sum(item["count"] for item in fu_items)
    fu_donut_segments = _build_svg_donut_segments(fu_items, fu_chart_total)
    fu_resolution_denom = int(fu["completed_in_period"] or 0) + int(fu["pending_total"] or 0)
    fu_completion_rate_pct = (
        round((int(fu["completed_in_period"] or 0) / fu_resolution_denom) * 100.0, 1)
        if fu_resolution_denom > 0
        else 0.0
    )

    # 4. Daily Call Volume & Unique Leads Vertical Column Bar Chart
    daily_trends = summary["calls"].get("daily_trends") or []
    max_calls = max((int(d["total_calls"] or 0) for d in daily_trends), default=0)
    peak_day = max(daily_trends, key=lambda d: int(d["total_calls"] or 0), default=None)
    avg_daily_calls = (
        round(total_calls / len(daily_trends), 1) if daily_trends else 0.0
    )
    daily_bars = []
    for day in daily_trends:
        c_val = int(day["total_calls"] or 0)
        u_val = int(day["unique_leads_called"] or 0)
        dur_val = int(day["total_duration_seconds"] or 0)
        short_date = day["date"][5:] if len(day["date"]) >= 10 else day["date"]
        daily_bars.append(
            {
                "date": day["date"],
                "short_date": short_date,
                "total_calls": c_val,
                "unique_leads_called": u_val,
                "duration_human": _format_duration_human(dur_val),
                "calls_height_pct": max(6, round((c_val / max_calls) * 100)) if max_calls > 0 and c_val > 0 else 0,
                "unique_height_pct": max(6, round((u_val / max_calls) * 100)) if max_calls > 0 and u_val > 0 else 0,
                "is_peak": bool(peak_day and day["date"] == peak_day["date"] and c_val > 0),
            }
        )

    # 5. Employee Multi-Metric Comparison Horizontal Bar Chart
    max_emp_metric = max(
        (
            max(
                int(getattr(emp, "calls_count", 0) or 0),
                int(getattr(emp, "assigned_active_leads_count", 0) or 0),
                int(getattr(emp, "converted_active_leads_count", 0) or 0),
            )
            for emp in employee_performance
        ),
        default=0,
    )
    team_bars = []
    for emp in employee_performance[:8]:
        calls_c = int(getattr(emp, "calls_count", 0) or 0)
        leads_c = int(getattr(emp, "assigned_active_leads_count", 0) or 0)
        conv_c = int(getattr(emp, "converted_active_leads_count", 0) or 0)
        dur_c = int(getattr(emp, "total_call_duration_seconds", 0) or 0)
        team_bars.append(
            {
                "id": emp.id,
                "username": emp.username,
                "full_name": emp.get_full_name() or emp.username,
                "is_active": emp.is_active,
                "calls_count": calls_c,
                "assigned_leads": leads_c,
                "converted_leads": conv_c,
                "talk_time_human": _format_duration_human(dur_c),
                "calls_width_pct": round((calls_c / max_emp_metric) * 100) if max_emp_metric > 0 else 0,
                "leads_width_pct": round((leads_c / max_emp_metric) * 100) if max_emp_metric > 0 else 0,
                "conv_width_pct": round((conv_c / max_emp_metric) * 100) if max_emp_metric > 0 else 0,
            }
        )

    return {
        "presets": presets,
        "lead_donut": {
            "total": lead_total,
            "segments": lead_donut_segments,
            "conversion_rate_pct": conversion_rate_pct,
            "engaged_rate_pct": engaged_rate_pct,
            "converted_count": converted_count,
            "interested_count": interested_count,
        },
        "outcome_pie": {
            "total": total_calls,
            "slices": outcome_pie_slices,
            "talk_time_human": _format_duration_human(
                summary["calls"].get("total_duration_seconds") or 0
            ),
            "avg_duration_human": _format_duration_human(
                summary["calls"].get("average_duration_seconds") or 0
            ),
        },
        "followup_donut": {
            "total": fu_chart_total,
            "pending_total": int(fu["pending_total"] or 0),
            "segments": fu_donut_segments,
            "completion_rate_pct": fu_completion_rate_pct,
        },
        "daily_bar_chart": {
            "bars": daily_bars,
            "max_calls": max_calls,
            "peak_day": peak_day,
            "avg_daily_calls": avg_daily_calls,
            "active_days_count": len(daily_trends),
        },
        "team_bar_chart": {
            "rows": team_bars,
            "max_metric": max_emp_metric,
        },
    }


@crm_staff_required
def dashboard_view(request):
    """GET /crm/ — Organization-wide (Admin) or team-scoped (Manager) CRM analytics dashboard."""
    scoped_ids = _scoped_activity_ids(request.user)
    raw_filters = {}
    for key in ("date_from", "date_to", "employee_id"):
        val = (request.GET.get(key) or "").strip()
        if val:
            raw_filters[key] = val

    filter_errors = None
    serializer = DashboardFilterSerializer(data=raw_filters)
    if serializer.is_valid():
        validated = serializer.validated_data
    else:
        filter_errors = _format_drf_error(DRFValidationError(serializer.errors))
        validated = {}

    if (
        scoped_ids is not None
        and validated.get("employee_id") is not None
        and validated["employee_id"] not in scoped_ids
    ):
        raise DjangoPermissionDenied(
            "You can only inspect callers assigned to your team."
        )

    period = resolve_kolkata_period(
        date_from=validated.get("date_from"),
        date_to=validated.get("date_to"),
    )
    summary = build_dashboard_summary(
        **validated,
        period=period,
        allowed_employee_ids=scoped_ids,
    )
    employee_performance = list(
        build_employee_performance_queryset(
            start_dt=period["start_dt"],
            end_exclusive_dt=period["end_exclusive_dt"],
            today_midnight=period["today_midnight"],
            employee_id=validated.get("employee_id"),
            allowed_employee_ids=scoped_ids,
        )[:10]
    )
    for emp in employee_performance:
        emp.average_call_duration_seconds = (
            round(emp.total_call_duration_seconds / emp.calls_count, 2)
            if emp.calls_count > 0
            else 0.0
        )

    max_daily_calls = max(
        (row["total_calls"] for row in summary["calls"]["daily_trends"]),
        default=1,
    ) or 1

    recent_calls_qs = Call.objects.select_related("lead").order_by("-started_at", "-id")
    recent_leads_qs = (
        Lead.objects.select_related("assigned_to")
        .filter(is_archived=False)
        .order_by("-created_at", "-id")
    )
    if scoped_ids is not None:
        recent_calls_qs = recent_calls_qs.filter(caller_id__in=scoped_ids)
        recent_leads_qs = recent_leads_qs.filter(assigned_to_id__in=scoped_ids)
    if validated.get("employee_id"):
        recent_calls_qs = recent_calls_qs.filter(caller_id=validated["employee_id"])
        recent_leads_qs = recent_leads_qs.filter(assigned_to_id=validated["employee_id"])

    total_leads_all = (
        summary["leads"]["total_active"] + summary["leads"]["total_archived"]
    )
    filtered_emp_leads = summary["leads"].get("filtered_employee_leads")
    employee_total_leads = (
        filtered_emp_leads["assigned_active"] + filtered_emp_leads["assigned_archived"]
        if filtered_emp_leads is not None
        else None
    )

    analytics = _build_dashboard_analytics(
        summary=summary,
        employee_performance=employee_performance,
        period=period,
        selected_date_from=summary["period"]["date_from"],
        selected_date_to=summary["period"]["date_to"],
    )

    context = {
        "active_nav": "dashboard",
        "summary": summary,
        "analytics": analytics,
        "total_leads_all": total_leads_all,
        "employee_total_leads": employee_total_leads,
        "employee_performance": employee_performance,
        "recent_calls": list(recent_calls_qs[:6]),
        "recent_leads": list(recent_leads_qs[:6]),
        "employees": _scoped_employees(request.user),
        "scoped_employee_ids": set(scoped_ids) if scoped_ids is not None else None,
        "selected_date_from": summary["period"]["date_from"],
        "selected_date_to": summary["period"]["date_to"],
        "selected_employee_id": validated.get("employee_id"),
        "filter_errors": filter_errors,
        "max_daily_calls": max_daily_calls,
    }
    if request.headers.get("HX-Request") == "true" and request.headers.get("HX-Target") == "dashboard-content":
        return render(request, "webcrm/partials/dashboard_content.html", context)
    return render(request, "webcrm/dashboard.html", context)


# ─── 3. Lead Management Views ─────────────────────────────────────────────────

@crm_staff_required
def lead_list_view(request):
    """GET /crm/leads/ — Search, filter, paginate (Admin: all + bulk-assign; Manager: assigned callers + self)."""
    scoped_ids = _scoped_activity_ids(request.user)
    qs = Lead.objects.select_related("assigned_to", "created_by", "import_batch")
    if scoped_ids is not None:
        qs = qs.filter(assigned_to_id__in=scoped_ids)

    archived = (request.GET.get("archived") or "false").strip().lower()
    if archived not in {"true", "false", "all"}:
        archived = "false"
    if archived == "true":
        qs = qs.filter(is_archived=True)
    elif archived == "false":
        qs = qs.filter(is_archived=False)

    status_filter = (request.GET.get("status") or "").strip()
    if status_filter in Lead.Status.values:
        qs = qs.filter(status=status_filter)
    else:
        status_filter = ""

    source_filter = (request.GET.get("source") or "").strip().upper()
    if source_filter in Lead.Source.values:
        qs = qs.filter(source=source_filter)
    else:
        source_filter = ""

    batch_raw = (request.GET.get("batch") or "").strip()
    selected_batch_id = None
    if request.user.is_admin and batch_raw.isdigit() and int(batch_raw) >= 1:
        selected_batch_id = int(batch_raw)
        qs = qs.filter(import_batch_id=selected_batch_id)

    unassigned = (request.GET.get("unassigned") or "").strip().lower()
    if scoped_ids is not None:
        unassigned = ""
    elif unassigned == "true":
        qs = qs.filter(assigned_to__isnull=True)
    elif unassigned == "false":
        qs = qs.filter(assigned_to__isnull=False)
    else:
        unassigned = ""

    assigned_to_raw = (request.GET.get("assigned_to") or "").strip()
    selected_assigned_to = None
    if assigned_to_raw.isdigit() and int(assigned_to_raw) >= 1:
        selected_assigned_to = int(assigned_to_raw)
        if scoped_ids is not None and selected_assigned_to not in scoped_ids:
            qs = qs.none()
        else:
            qs = qs.filter(assigned_to_id=selected_assigned_to)

    search_term = (request.GET.get("search") or "").strip()
    if search_term:
        qs = qs.filter(
            Q(name__icontains=search_term)
            | Q(phone__icontains=search_term)
            | Q(alternate_phone__icontains=search_term)
            | Q(email__icontains=search_term)
            | Q(father_name__icontains=search_term)
            | Q(mother_name__icontains=search_term)
            | Q(school__icontains=search_term)
            | Q(stream_12th__icontains=search_term)
            | Q(subjects_12th__icontains=search_term)
            | Q(course_interest__icontains=search_term)
            | Q(address__icontains=search_term)
        )

    qs = qs.order_by("-created_at", "-id")
    page_obj = _paginate(request, qs, per_page=20)

    context = {
        "active_nav": "leads",
        "page_obj": page_obj,
        "lead_statuses": Lead.Status.choices,
        "lead_sources": Lead.Source.choices,
        "import_batches": (
            list(LeadImportBatch.objects.order_by("-created_at", "-id")[:50])
            if request.user.is_admin
            else []
        ),
        "employees": _scoped_activity_callers(request.user),
        "active_employees": _active_callers() if request.user.is_admin else User.objects.none(),
        "filters": {
            "search": search_term,
            "status": status_filter,
            "source": source_filter,
            "batch": selected_batch_id,
            "assigned_to": selected_assigned_to,
            "unassigned": unassigned,
            "archived": archived,
        },
    }
    if request.headers.get("HX-Request") == "true" and request.headers.get("HX-Target") == "leads-table-container":
        return render(request, "webcrm/partials/leads_table.html", context)
    return render(request, "webcrm/leads/list.html", context)


@crm_admin_required
def lead_create_view(request):
    """GET/POST /crm/leads/create/ — Create a new lead using AdminLeadSerializer."""
    if request.method == "POST":
        form = LeadForm(request.POST)
        payload = {
            "name": request.POST.get("name", ""),
            "phone": request.POST.get("phone", ""),
            "alternate_phone": request.POST.get("alternate_phone", ""),
            "email": request.POST.get("email", ""),
            "father_name": request.POST.get("father_name", ""),
            "mother_name": request.POST.get("mother_name", ""),
            "gender": request.POST.get("gender", ""),
            "school": request.POST.get("school", ""),
            "stream_12th": request.POST.get("stream_12th", ""),
            "subjects_12th": request.POST.get("subjects_12th", ""),
            "course_interest": request.POST.get("course_interest", ""),
            "address": request.POST.get("address", ""),
            "enquiry_details": request.POST.get("enquiry_details", ""),
            "status": request.POST.get("status") or Lead.Status.NEW,
            "internal_notes": request.POST.get("internal_notes", ""),
            "is_archived": bool(request.POST.get("is_archived")),
        }
        assigned_raw = (request.POST.get("assigned_to") or "").strip()
        if assigned_raw:
            payload["assigned_to"] = int(assigned_raw) if assigned_raw.isdigit() else assigned_raw
            reason_raw = (request.POST.get("assignment_reason") or "").strip()
            if reason_raw:
                payload["assignment_reason"] = reason_raw

        serializer = AdminLeadSerializer(data=payload, context={"request": request})
        if serializer.is_valid():
            lead = serializer.save(created_by=request.user)
            messages.success(request, f"Lead '{lead.name}' created successfully.")
            return redirect("webcrm:lead-detail", pk=lead.pk)

        for field, errors in serializer.errors.items():
            msg = " ".join(str(e) for e in (errors if isinstance(errors, list) else [errors]))
            if field in form.fields:
                form.add_error(field, msg)
            else:
                form.add_error(None, msg)
    else:
        form = LeadForm()

    return render(
        request,
        "webcrm/leads/form.html",
        {
            "active_nav": "leads",
            "form": form,
            "is_edit": False,
        },
    )


@crm_staff_required
def lead_detail_view(request, pk: int):
    """GET /crm/leads/<pk>/ — Lead detail, call & follow-up history (Admin: all + mutations; Manager: team-scoped read-only)."""
    from apps.admissions.models import Admission

    scoped_ids = _scoped_activity_ids(request.user)
    lead_qs = Lead.objects.select_related("assigned_to", "created_by", "import_batch")
    if scoped_ids is not None:
        lead_qs = lead_qs.filter(assigned_to_id__in=scoped_ids)
    lead = get_object_or_404(lead_qs, pk=pk)

    assignment_history = list(
        LeadAssignmentHistory.objects.filter(lead=lead)
        .select_related("previous_employee", "new_employee", "changed_by")
        .order_by("-changed_at", "-id")[:50]
    )
    calls_qs = Call.objects.filter(lead=lead)
    followups_qs = FollowUp.objects.filter(lead=lead).select_related("owner")
    admissions_qs = Admission.objects.filter(
        lead=lead, status=Admission.Status.CONFIRMED
    ).select_related("caller")
    if scoped_ids is not None:
        calls_qs = calls_qs.filter(caller_id__in=scoped_ids)
        followups_qs = followups_qs.filter(owner_id__in=scoped_ids)
        admissions_qs = admissions_qs.filter(caller_id__in=scoped_ids)

    calls = list(calls_qs.order_by("-started_at", "-id")[:50])
    follow_ups = list(followups_qs.order_by("scheduled_at", "id")[:50])
    active_admission = admissions_qs.first()

    return render(
        request,
        "webcrm/leads/detail.html",
        {
            "active_nav": "leads",
            "lead": lead,
            "active_employees": _active_callers() if request.user.is_admin else User.objects.none(),
            "assignment_history": assignment_history,
            "calls": calls,
            "follow_ups": follow_ups,
            "active_admission": active_admission,
        },
    )


@crm_admin_required
def lead_edit_view(request, pk: int):
    """GET/POST /crm/leads/<pk>/edit/ — Edit non-assignment lead fields via AdminLeadSerializer."""
    lead = get_object_or_404(
        Lead.objects.select_related("assigned_to", "created_by"),
        pk=pk,
    )
    if request.method == "POST":
        form = LeadForm(request.POST, is_edit=True)
        payload = {
            "name": request.POST.get("name", ""),
            "phone": request.POST.get("phone", ""),
            "alternate_phone": request.POST.get("alternate_phone", ""),
            "email": request.POST.get("email", ""),
            "father_name": request.POST.get("father_name", ""),
            "mother_name": request.POST.get("mother_name", ""),
            "gender": request.POST.get("gender", ""),
            "school": request.POST.get("school", ""),
            "stream_12th": request.POST.get("stream_12th", ""),
            "subjects_12th": request.POST.get("subjects_12th", ""),
            "course_interest": request.POST.get("course_interest", ""),
            "address": request.POST.get("address", ""),
            "enquiry_details": request.POST.get("enquiry_details", ""),
            "status": request.POST.get("status") or lead.status,
            "internal_notes": request.POST.get("internal_notes", ""),
            "is_archived": bool(request.POST.get("is_archived")),
        }
        serializer = AdminLeadSerializer(
            lead,
            data=payload,
            partial=True,
            context={"request": request},
        )
        if serializer.is_valid():
            updated = serializer.save()
            messages.success(request, f"Lead '{updated.name}' updated successfully.")
            return redirect("webcrm:lead-detail", pk=updated.pk)

        for field, errors in serializer.errors.items():
            msg = " ".join(str(e) for e in (errors if isinstance(errors, list) else [errors]))
            if field in form.fields:
                form.add_error(field, msg)
            else:
                form.add_error(None, msg)
    else:
        form = LeadForm(
            is_edit=True,
            initial={
                "name": lead.name,
                "phone": lead.phone,
                "alternate_phone": lead.alternate_phone,
                "email": lead.email,
                "father_name": lead.father_name,
                "mother_name": lead.mother_name,
                "gender": lead.gender,
                "school": lead.school,
                "stream_12th": lead.stream_12th,
                "subjects_12th": lead.subjects_12th,
                "course_interest": lead.course_interest,
                "address": lead.address,
                "enquiry_details": lead.enquiry_details,
                "status": lead.status,
                "internal_notes": lead.internal_notes,
                "is_archived": lead.is_archived,
            },
        )

    return render(
        request,
        "webcrm/leads/form.html",
        {
            "active_nav": "leads",
            "form": form,
            "lead": lead,
            "is_edit": True,
        },
    )


@crm_admin_required
@require_POST_only
def lead_assign_view(request, pk: int):
    """POST /crm/leads/<pk>/assign/ — Assign, reassign, or unassign a single lead."""
    lead = get_object_or_404(Lead, pk=pk)
    assigned_raw = (request.POST.get("assigned_to") or "").strip()
    reason = (request.POST.get("reason") or "").strip()

    if assigned_raw == "":
        assigned_val = None
    elif assigned_raw.isdigit():
        assigned_val = int(assigned_raw)
    else:
        assigned_val = assigned_raw

    serializer = AdminLeadSerializer(
        lead,
        data={"assigned_to": assigned_val, "assignment_reason": reason},
        partial=True,
        context={"request": request},
    )
    if not serializer.is_valid():
        messages.error(request, _format_drf_error(DRFValidationError(serializer.errors)))
        return HttpResponse(
            render(
                request,
                "webcrm/leads/detail.html",
                {
                    "active_nav": "leads",
                    "lead": Lead.objects.select_related("assigned_to", "created_by").get(pk=lead.pk),
                    "active_employees": _active_callers(),
                    "assignment_history": list(
                        LeadAssignmentHistory.objects.filter(lead=lead)
                        .select_related("previous_employee", "new_employee", "changed_by")
                        .order_by("-changed_at", "-id")[:50]
                    ),
                    "calls": list(Call.objects.filter(lead=lead).order_by("-started_at", "-id")[:50]),
                    "follow_ups": list(FollowUp.objects.filter(lead=lead).select_related("owner").order_by("scheduled_at", "id")[:50]),
                },
            ).content,
            status=400,
        )

    try:
        serializer.save()
    except DRFValidationError as exc:
        messages.error(request, _format_drf_error(exc))
        return HttpResponseBadRequest(_format_drf_error(exc))

    messages.success(request, "Lead assignment updated.")
    return redirect("webcrm:lead-detail", pk=lead.pk)


@crm_admin_required
@require_POST_only
def lead_archive_toggle_view(request, pk: int):
    """POST /crm/leads/<pk>/archive/ — Archive or unarchive a lead."""
    lead = get_object_or_404(Lead, pk=pk)
    action = (request.POST.get("action") or "").strip().lower()
    if action == "archive":
        target_archived = True
    elif action == "unarchive":
        target_archived = False
    else:
        target_archived = not lead.is_archived

    serializer = AdminLeadSerializer(
        lead,
        data={"is_archived": target_archived},
        partial=True,
        context={"request": request},
    )
    if serializer.is_valid():
        serializer.save()
        state_word = "archived" if target_archived else "unarchived"
        messages.success(request, f"Lead '{lead.name}' has been {state_word}.")
    else:
        messages.error(request, _format_drf_error(DRFValidationError(serializer.errors)))

    return redirect("webcrm:lead-detail", pk=lead.pk)


@crm_admin_required
@require_POST_only
def lead_bulk_assign_view(request):
    """POST /crm/leads/bulk-assign/ — Atomic bulk assignment reusing BulkLeadAssignmentSerializer."""
    raw_lead_ids = request.POST.getlist("lead_ids")
    parsed_lead_ids = []
    for raw_id in raw_lead_ids:
        raw_id_str = str(raw_id).strip()
        if raw_id_str.isdigit():
            parsed_lead_ids.append(int(raw_id_str))
        elif raw_id_str:
            parsed_lead_ids.append(raw_id_str)

    emp_raw = (request.POST.get("employee_id") or "").strip()
    if emp_raw == "" or emp_raw.lower() == "unassign":
        emp_val = None
    elif emp_raw.isdigit():
        emp_val = int(emp_raw)
    else:
        emp_val = emp_raw

    reason = (request.POST.get("reason") or "").strip()

    serializer = BulkLeadAssignmentSerializer(
        data={
            "lead_ids": parsed_lead_ids,
            "employee_id": emp_val,
            "reason": reason,
        }
    )
    if not serializer.is_valid():
        err_msg = _format_drf_error(DRFValidationError(serializer.errors))
        messages.error(request, err_msg)
        return redirect("webcrm:lead-list")

    lead_ids = serializer.validated_data["lead_ids"]
    employee = serializer.validated_data["employee_id"]
    clean_reason = serializer.validated_data.get("reason", "")

    try:
        with transaction.atomic():
            leads = list(
                Lead.objects.select_for_update()
                .filter(pk__in=lead_ids)
                .order_by("pk")
            )
            found_ids = {lead.pk for lead in leads}
            missing_ids = sorted(set(lead_ids) - found_ids)
            if missing_ids:
                raise DRFValidationError({"lead_ids": f"Unknown lead IDs: {missing_ids}."})

            archived_ids = [lead.pk for lead in leads if lead.is_archived]
            if archived_ids:
                raise DRFValidationError(
                    {"lead_ids": f"Archived leads cannot be assigned: {archived_ids}."}
                )

            actor = validate_assignment_actor(request.user, lock=True)
            target_emp = validate_assignment_target(employee, lock=True)

            changed = 0
            unchanged = 0
            for lead in leads:
                _, did_change = set_lead_assignment(lead, target_emp, actor, clean_reason)
                if did_change:
                    changed += 1
                else:
                    unchanged += 1
    except DRFValidationError as exc:
        messages.error(request, _format_drf_error(exc))
        return redirect("webcrm:lead-list")

    messages.success(
        request,
        f"Bulk assignment complete: {changed} updated, {unchanged} unchanged (of {len(lead_ids)} selected).",
    )
    return redirect("webcrm:lead-list")


def _import_caller_choices():
    """Return active callers annotated with active lead queue counts for upload assignment UI."""
    return list(
        _active_callers()
        .annotate(
            active_lead_count=Count(
                "assigned_iqra_leads",
                filter=Q(assigned_iqra_leads__is_archived=False),
            )
        )
        .order_by("role", "first_name", "username")
    )


def _annotated_batches_queryset():
    """Return LeadImportBatch queryset annotated with live lead counts by status."""
    return LeadImportBatch.objects.select_related("uploaded_by").annotate(
        live_total=Count("leads", filter=Q(leads__is_archived=False)),
        unassigned_count=Count(
            "leads",
            filter=Q(leads__is_archived=False, leads__assigned_to__isnull=True),
        ),
        new_count=Count(
            "leads",
            filter=Q(leads__is_archived=False, leads__status=Lead.Status.NEW),
        ),
        contacted_count=Count(
            "leads",
            filter=Q(leads__is_archived=False, leads__status=Lead.Status.CONTACTED),
        ),
        interested_count=Count(
            "leads",
            filter=Q(leads__is_archived=False, leads__status=Lead.Status.INTERESTED),
        ),
        converted_count=Count(
            "leads",
            filter=Q(leads__is_archived=False, leads__status=Lead.Status.CONVERTED),
        ),
        not_interested_count=Count(
            "leads",
            filter=Q(leads__is_archived=False, leads__status=Lead.Status.NOT_INTERESTED),
        ),
    )


def _parse_caller_ids_from_post(request) -> tuple[list[int], str | None]:
    raw_values = request.POST.getlist("caller_ids")
    parsed: list[int] = []
    seen: set[int] = set()
    for raw in raw_values:
        val = str(raw).strip()
        if not val:
            continue
        if not val.isdigit() or int(val) < 1:
            return [], "Invalid caller selection provided."
        cid = int(val)
        if cid not in seen:
            seen.add(cid)
            parsed.append(cid)
    return parsed, None


@crm_admin_required
def lead_import_view(request):
    """GET /crm/leads/import/ — Render the CSV/XLSX batch upload screen with caller selector."""
    cleanup_expired_imports()
    form = LeadImportUploadForm()
    return render(
        request,
        "webcrm/leads/import.html",
        {
            "active_nav": "leads",
            "form": form,
            "active_callers": _import_caller_choices(),
            "selected_caller_ids": [],
            "recent_batches": list(_annotated_batches_queryset()[:8]),
        },
    )


@crm_admin_required
@require_GET_or_HEAD
def lead_import_template_view(request):
    """GET /crm/leads/import/template/ — Download sample CSV template with all supported columns."""
    from apps.leads.imports import LEAD_IMPORT_TEMPLATE_HEADERS

    sample_rows = [
        [
            "Aarav Roy",
            "9830011223",
            "9830011224",
            "aarav.roy@example.com",
            "Rajesh Roy",
            "Sunita Roy",
            "Male",
            "Delhi Public School",
            "Science (PCB)",
            "Physics, Chemistry, Biology, English",
            "MBBS Abroad",
            "12 Park Street, Kolkata, West Bengal 700016",
        ]
    ]
    content = render_csv_bytes(LEAD_IMPORT_TEMPLATE_HEADERS, sample_rows)
    response = HttpResponse(content, content_type=CSV_CONTENT_TYPE)
    response["Content-Disposition"] = (
        'attachment; filename="iqra_tcs_leads_import_template.csv"'
    )
    return response


@crm_admin_required
@require_POST_only
def lead_import_preview_view(request):
    """POST /crm/leads/import/preview/ — Stage & preview CSV/XLSX batch upload + caller assignment."""
    cleanup_expired_imports()
    form = LeadImportUploadForm(request.POST, request.FILES)
    active_callers = _import_caller_choices()
    recent_batches = list(_annotated_batches_queryset()[:8])

    caller_ids, caller_parse_err = _parse_caller_ids_from_post(request)
    if caller_parse_err:
        form.add_error(None, caller_parse_err)
        return render(
            request,
            "webcrm/leads/import.html",
            {
                "active_nav": "leads",
                "form": form,
                "active_callers": active_callers,
                "selected_caller_ids": [],
                "recent_batches": recent_batches,
            },
            status=400,
        )

    data = {}
    if "file" in request.FILES:
        data["file"] = request.FILES["file"]
    if "duplicate_policy" in request.POST:
        data["duplicate_policy"] = request.POST["duplicate_policy"]
    if "batch_name" in request.POST:
        data["batch_name"] = request.POST["batch_name"]
    if caller_ids:
        data["caller_ids"] = caller_ids

    serializer = LeadImportPreviewSerializer(data=data)
    if not serializer.is_valid():
        err_text = _format_drf_error(DRFValidationError(serializer.errors))
        form.add_error(None, err_text)
        return render(
            request,
            "webcrm/leads/import.html",
            {
                "active_nav": "leads",
                "form": form,
                "active_callers": active_callers,
                "selected_caller_ids": caller_ids,
                "recent_batches": recent_batches,
            },
            status=400,
        )

    try:
        selected_callers = resolve_and_validate_callers(
            serializer.validated_data.get("caller_ids"), lock=False
        )
    except DRFValidationError as exc:
        form.add_error(None, _format_drf_error(exc))
        return render(
            request,
            "webcrm/leads/import.html",
            {
                "active_nav": "leads",
                "form": form,
                "active_callers": active_callers,
                "selected_caller_ids": caller_ids,
                "recent_batches": recent_batches,
            },
            status=400,
        )

    upload = serializer.validated_data["file"]
    policy = serializer.validated_data["duplicate_policy"]
    batch_name_input = serializer.validated_data.get("batch_name", "")
    try:
        preview = preview_upload(upload, duplicate_policy=policy)
    except ImportFileError as exc:
        form.add_error("file", str(exc))
        return render(
            request,
            "webcrm/leads/import.html",
            {
                "active_nav": "leads",
                "form": form,
                "active_callers": active_callers,
                "selected_caller_ids": [c.pk for c in selected_callers],
                "recent_batches": recent_batches,
            },
            status=400,
        )

    staged, token = create_staged_import(
        owner=request.user,
        preview=preview,
        duplicate_policy=policy,
        original_filename=getattr(upload, "name", "") or "",
        batch_name=batch_name_input,
        caller_ids=[c.pk for c in selected_callers],
    )

    row_data_by_num = {
        row["row_number"]: row["data"] for row in staged.staged_rows
    }
    enriched_preview_rows = []
    for row in preview["row_results"][:200]:
        rdata = row_data_by_num.get(row["row_number"], {})
        enriched_preview_rows.append(
            {
                **row,
                "student_name": rdata.get("name", ""),
                "student_phone": rdata.get("phone", ""),
                "course_interest": rdata.get("course_interest", ""),
            }
        )

    split_preview = compute_caller_split_preview(
        preview["summary"]["importable"], selected_callers
    )
    return render(
        request,
        "webcrm/leads/import.html",
        {
            "active_nav": "leads",
            "form": LeadImportUploadForm(initial={"duplicate_policy": policy}),
            "active_callers": active_callers,
            "selected_caller_ids": [c.pk for c in selected_callers],
            "staged": staged,
            "commit_token": token,
            "header_mapping": preview["mapping"],
            "summary": preview["summary"],
            "split_preview": split_preview,
            "preview_rows": enriched_preview_rows,
            "total_preview_rows": len(preview["row_results"]),
            "recent_batches": recent_batches,
        },
    )


@crm_admin_required
@require_POST_only
def lead_import_commit_view(request):
    """POST /crm/leads/import/commit/ — Commit a staged batch and assign leads to selected callers."""
    cleanup_expired_imports()
    if request.POST.get("confirm_commit") != "yes":
        messages.error(
            request,
            "Explicit confirmation is required before committing a staged import.",
        )
        return redirect("webcrm:lead-import")

    active_callers = _import_caller_choices()
    recent_batches = list(_annotated_batches_queryset()[:8])

    raw_id = (request.POST.get("staged_import_id") or "").strip()
    payload = {
        "staged_import_id": int(raw_id) if raw_id.isdigit() else raw_id,
        "commit_token": request.POST.get("commit_token", ""),
    }
    if "batch_name" in request.POST:
        payload["batch_name"] = request.POST.get("batch_name", "")

    caller_selection_submitted = request.POST.get("caller_selection_submitted") == "1"
    if caller_selection_submitted or "caller_ids" in request.POST:
        caller_ids, caller_err = _parse_caller_ids_from_post(request)
        if caller_err:
            messages.error(request, caller_err)
            return render(
                request,
                "webcrm/leads/import.html",
                {
                    "active_nav": "leads",
                    "form": LeadImportUploadForm(),
                    "active_callers": active_callers,
                    "selected_caller_ids": [],
                    "recent_batches": recent_batches,
                    "commit_error": caller_err,
                },
                status=400,
            )
        payload["caller_ids"] = caller_ids

    serializer = LeadImportCommitSerializer(data=payload)
    if not serializer.is_valid():
        err_text = _format_drf_error(DRFValidationError(serializer.errors))
        messages.error(request, err_text)
        return render(
            request,
            "webcrm/leads/import.html",
            {
                "active_nav": "leads",
                "form": LeadImportUploadForm(),
                "active_callers": active_callers,
                "selected_caller_ids": [],
                "recent_batches": recent_batches,
                "commit_error": err_text,
            },
            status=400,
        )

    commit_kwargs = {
        "staged_id": serializer.validated_data["staged_import_id"],
        "token": serializer.validated_data["commit_token"],
        "owner": request.user,
        "include_batch_details": True,
    }
    if "caller_ids" in serializer.validated_data:
        commit_kwargs["caller_ids"] = serializer.validated_data["caller_ids"]
    if "batch_name" in serializer.validated_data:
        commit_kwargs["batch_name"] = serializer.validated_data["batch_name"]

    try:
        result = commit_staged_import(**commit_kwargs)
    except DRFValidationError as exc:
        err_text = _format_drf_error(exc)
        messages.error(request, err_text)
        return render(
            request,
            "webcrm/leads/import.html",
            {
                "active_nav": "leads",
                "form": LeadImportUploadForm(),
                "active_callers": active_callers,
                "selected_caller_ids": [],
                "recent_batches": recent_batches,
                "commit_error": err_text,
            },
            status=400,
        )

    result["staged_import_id"] = serializer.validated_data["staged_import_id"]
    assigned_callers_count = len(result.get("assignment_summary") or [])
    if assigned_callers_count == 1:
        caller_label = result["assignment_summary"][0]["username"]
        assign_note = f" and assigned to {caller_label}"
    elif assigned_callers_count > 1:
        assign_note = f" and split evenly across {assigned_callers_count} callers"
    else:
        assign_note = " (unassigned)"

    messages.success(
        request,
        f"Batch '{result.get('batch_name', '')}' committed: {result['created']} created{assign_note}, "
        f"{result['skipped']} skipped, {result['failed']} failed.",
    )
    committed_batch = (
        LeadImportBatch.objects.filter(pk=result.get("batch_id")).first()
        if result.get("batch_id")
        else None
    )
    return render(
        request,
        "webcrm/leads/import.html",
        {
            "active_nav": "leads",
            "form": LeadImportUploadForm(),
            "active_callers": _import_caller_choices(),
            "selected_caller_ids": [],
            "commit_result": result,
            "committed_batch": committed_batch,
            "recent_batches": list(_annotated_batches_queryset()[:8]),
        },
    )


@crm_admin_required
@require_POST_only
def lead_import_cancel_view(request, pk: int):
    """POST /crm/leads/import/<pk>/cancel/ — Cancel a staged import owned by request.user."""
    try:
        cancel_staged_import(staged_id=pk, owner=request.user)
    except DRFValidationError as exc:
        err_text = _format_drf_error(exc)
        messages.error(request, err_text)
        return render(
            request,
            "webcrm/leads/import.html",
            {
                "active_nav": "leads",
                "form": LeadImportUploadForm(),
                "active_callers": _import_caller_choices(),
                "selected_caller_ids": [],
                "recent_batches": list(_annotated_batches_queryset()[:8]),
                "commit_error": err_text,
            },
            status=400,
        )

    messages.info(request, "Staged import has been cancelled and discarded.")
    return redirect("webcrm:lead-import")


@crm_admin_required
@require_GET_or_HEAD
def lead_batch_list_view(request):
    """GET /crm/leads/batches/ — Directory of all CSV/XLSX uploaded lead batches."""
    qs = _annotated_batches_queryset()
    search_term = (request.GET.get("search") or "").strip()
    if search_term:
        qs = qs.filter(
            Q(name__icontains=search_term)
            | Q(original_filename__icontains=search_term)
        )
    mode_filter = (request.GET.get("mode") or "").strip().upper()
    if mode_filter in LeadImportBatch.DistributionMode.values:
        qs = qs.filter(distribution_mode=mode_filter)
    else:
        mode_filter = ""

    qs = qs.order_by("-created_at", "-id")
    page_obj = _paginate(request, qs, per_page=20)
    return render(
        request,
        "webcrm/leads/batches.html",
        {
            "active_nav": "leads",
            "page_obj": page_obj,
            "distribution_modes": LeadImportBatch.DistributionMode.choices,
            "filters": {
                "search": search_term,
                "mode": mode_filter,
            },
        },
    )


@crm_admin_required
@require_GET_or_HEAD
def lead_batch_detail_view(request, pk: int):
    """GET /crm/leads/batches/<pk>/ — Detailed batch progress, per-caller breakdown & distribution controls."""
    batch = get_object_or_404(_annotated_batches_queryset(), pk=pk)

    leads_qs = (
        Lead.objects.filter(import_batch=batch, is_archived=False)
        .select_related("assigned_to", "created_by")
        .order_by("-created_at", "-id")
    )
    status_filter = (request.GET.get("status") or "").strip()
    if status_filter in Lead.Status.values:
        leads_qs = leads_qs.filter(status=status_filter)
    else:
        status_filter = ""

    caller_raw = (request.GET.get("caller") or "").strip()
    selected_caller_filter = ""
    if caller_raw == "unassigned":
        leads_qs = leads_qs.filter(assigned_to__isnull=True)
        selected_caller_filter = "unassigned"
    elif caller_raw.isdigit() and int(caller_raw) >= 1:
        selected_caller_filter = caller_raw
        leads_qs = leads_qs.filter(assigned_to_id=int(caller_raw))

    page_obj = _paginate(request, leads_qs, per_page=25)

    # Per-caller breakdown within this batch
    caller_breakdown = list(
        Lead.objects.filter(import_batch=batch, is_archived=False, assigned_to__isnull=False)
        .values(
            "assigned_to_id",
            "assigned_to__username",
            "assigned_to__first_name",
            "assigned_to__last_name",
            "assigned_to__role",
            "assigned_to__designation",
        )
        .annotate(
            total=Count("id"),
            new_count=Count("id", filter=Q(status=Lead.Status.NEW)),
            contacted_count=Count("id", filter=Q(status=Lead.Status.CONTACTED)),
            interested_count=Count("id", filter=Q(status=Lead.Status.INTERESTED)),
            converted_count=Count("id", filter=Q(status=Lead.Status.CONVERTED)),
            not_interested_count=Count("id", filter=Q(status=Lead.Status.NOT_INTERESTED)),
        )
        .order_by("-total", "assigned_to__username")
    )
    for row in caller_breakdown:
        full = f"{row['assigned_to__first_name'] or ''} {row['assigned_to__last_name'] or ''}".strip()
        row["full_name"] = full or row["assigned_to__username"]

    return render(
        request,
        "webcrm/leads/batch_detail.html",
        {
            "active_nav": "leads",
            "batch": batch,
            "page_obj": page_obj,
            "caller_breakdown": caller_breakdown,
            "active_callers": _import_caller_choices(),
            "lead_statuses": Lead.Status.choices,
            "filters": {
                "status": status_filter,
                "caller": selected_caller_filter,
            },
        },
    )


@crm_admin_required
@require_POST_only
def lead_batch_assign_view(request, pk: int):
    """POST /crm/leads/batches/<pk>/assign/ — Evenly distribute or reassign leads in a batch across selected callers."""
    batch = get_object_or_404(LeadImportBatch, pk=pk)
    scope = (request.POST.get("scope") or "unassigned").strip()
    reason = (request.POST.get("reason") or "").strip()
    caller_ids, parse_err = _parse_caller_ids_from_post(request)
    if parse_err:
        messages.error(request, parse_err)
        return redirect("webcrm:lead-batch-detail", pk=batch.pk)

    try:
        result = assign_import_batch_leads(
            batch_id=batch.pk,
            actor=request.user,
            caller_ids=caller_ids,
            scope=scope,
            reason=reason,
        )
    except DRFValidationError as exc:
        messages.error(request, _format_drf_error(exc))
        return redirect("webcrm:lead-batch-detail", pk=batch.pk)

    if result["targeted"] == 0:
        messages.info(request, "No active leads matched the selected batch scope.")
    elif not caller_ids:
        messages.success(
            request,
            f"Unassigned {result['changed']} active lead(s) in batch '{batch.name}'.",
        )
    else:
        messages.success(
            request,
            f"Batch '{batch.name}' updated: {result['changed']} lead(s) assigned across "
            f"{len(caller_ids)} caller(s) ({result['unchanged']} unchanged).",
        )
    return redirect("webcrm:lead-batch-detail", pk=batch.pk)


# ─── 4. Employee Management Views ─────────────────────────────────────────────

def _get_non_superuser_employee_or_404(pk: int) -> User:
    try:
        return _employee_queryset().get(pk=pk)
    except User.DoesNotExist:
        raise Http404("Employee not found.") from None


@crm_staff_required
def employee_list_view(request):
    """GET /crm/employees/ — List calling employees (Admin: all; Manager: assigned callers only)."""
    scoped_ids = _scoped_employee_ids(request.user)
    is_active_raw = (request.GET.get("is_active") or "").strip().lower()
    is_active_filter = None
    if is_active_raw == "true":
        is_active_filter = True
    elif is_active_raw == "false":
        is_active_filter = False
    else:
        is_active_raw = ""

    search_term = (request.GET.get("search") or "").strip()
    manager_filter_raw = (request.GET.get("manager_id") or "").strip() if request.user.is_admin else ""

    period = resolve_kolkata_period()
    qs = build_employee_performance_queryset(
        start_dt=period["start_dt"],
        end_exclusive_dt=period["end_exclusive_dt"],
        today_midnight=period["today_midnight"],
        is_active=is_active_filter,
        allowed_employee_ids=scoped_ids,
    ).select_related("manager")

    if manager_filter_raw == "unassigned":
        qs = qs.filter(manager__isnull=True)
    elif manager_filter_raw.isdigit() and int(manager_filter_raw) >= 1:
        qs = qs.filter(manager_id=int(manager_filter_raw))
    else:
        manager_filter_raw = ""

    if search_term:
        qs = qs.filter(
            Q(username__icontains=search_term)
            | Q(first_name__icontains=search_term)
            | Q(last_name__icontains=search_term)
            | Q(designation__icontains=search_term)
            | Q(phone__icontains=search_term)
        )

    page_obj = _paginate(request, qs, per_page=20)
    current_appreciation_month = get_current_appreciation_month()
    emp_ids = [emp.id for emp in page_obj.object_list]
    peer_map = {}
    if emp_ids:
        for row in (
            PeerAppreciation.objects.filter(
                employee_id__in=emp_ids,
                month=current_appreciation_month,
            )
            .values("employee_id")
            .annotate(avg_score=Avg("score"), rev_count=Count("id"))
        ):
            peer_map[row["employee_id"]] = (
                round(float(row["avg_score"]), 2) if row["avg_score"] is not None else None,
                int(row["rev_count"] or 0),
            )

    from apps.recognition.services import build_employee_recognition_map

    recognition_map = build_employee_recognition_map(emp_ids)

    for emp in page_obj.object_list:
        emp.average_call_duration_seconds = (
            round(emp.total_call_duration_seconds / emp.calls_count, 2)
            if emp.calls_count > 0
            else 0.0
        )
        avg_val, cnt_val = peer_map.get(emp.id, (None, 0))
        emp.peer_rating_avg = avg_val
        emp.peer_rating_count = cnt_val
        stars_val, points_val, rewards_cnt = recognition_map.get(emp.id, (0, 0, 0))
        emp.total_stars = stars_val
        emp.total_points = points_val
        emp.rewards_count = rewards_cnt

    return render(
        request,
        "webcrm/employees/list.html",
        {
            "active_nav": "employees",
            "page_obj": page_obj,
            "period": period,
            "current_appreciation_month": current_appreciation_month,
            "managers": _all_managers() if request.user.is_admin else User.objects.none(),
            "filters": {
                "is_active": is_active_raw,
                "search": search_term,
                "manager_id": manager_filter_raw,
            },
        },
    )


@crm_admin_required
def employee_create_view(request):
    """GET/POST /crm/employees/create/ — Create a non-superuser EMPLOYEE via EmployeeCreateSerializer."""
    form_data = {}
    errors = None
    if request.method == "POST":
        manager_id_raw = (request.POST.get("manager_id") or "").strip()
        form_data = {
            "username": request.POST.get("username", "").strip(),
            "email": request.POST.get("email", "").strip(),
            "first_name": request.POST.get("first_name", "").strip(),
            "last_name": request.POST.get("last_name", "").strip(),
            "phone": request.POST.get("phone", "").strip(),
            "designation": request.POST.get("designation", "").strip(),
            "password": request.POST.get("password", ""),
            "manager_id": manager_id_raw,
        }
        manager_obj, manager_error = _resolve_manager_from_post(manager_id_raw)
        serializer_payload = {k: v for k, v in form_data.items() if k != "manager_id"}
        serializer = EmployeeCreateSerializer(data=serializer_payload)
        if manager_error:
            errors = manager_error
        elif serializer.is_valid():
            employee = serializer.save()
            if manager_obj is not None:
                employee.manager = manager_obj
                employee.save(update_fields=["manager", "updated_at"])
            messages.success(
                request,
                f"Employee '{employee.username}' created successfully.",
            )
            return redirect("webcrm:employee-detail", pk=employee.pk)
        else:
            errors = _format_drf_error(DRFValidationError(serializer.errors))

    return render(
        request,
        "webcrm/employees/create.html",
        {
            "active_nav": "employees",
            "form_data": form_data,
            "managers": _active_managers(),
            "errors": errors,
        },
        status=400 if errors else 200,
    )


def _build_employee_detail_context(
    employee: User,
    *,
    password_error: str | None = None,
    include_admin_controls: bool = True,
) -> dict:
    """Build complete template context for employee detail and error re-renders."""
    period = resolve_kolkata_period()
    perf_obj = (
        build_employee_performance_queryset(
            start_dt=period["start_dt"],
            end_exclusive_dt=period["end_exclusive_dt"],
            today_midnight=period["today_midnight"],
            employee_id=employee.pk,
        ).first()
    )
    if perf_obj is not None:
        perf_obj.average_call_duration_seconds = (
            round(perf_obj.total_call_duration_seconds / perf_obj.calls_count, 2)
            if perf_obj.calls_count > 0
            else 0.0
        )

    assigned_leads = list(
        Lead.objects.filter(assigned_to=employee, is_archived=False)
        .order_by("-created_at", "-id")[:25]
    )
    recent_calls = list(
        Call.objects.filter(caller=employee)
        .select_related("lead")
        .order_by("-started_at", "-id")[:25]
    )
    pending_followups = list(
        FollowUp.objects.filter(owner=employee, status=FollowUp.Status.PENDING)
        .select_related("lead")
        .order_by("scheduled_at", "id")[:25]
    )
    current_appr_month = get_current_appreciation_month()
    current_appr_agg = PeerAppreciation.objects.filter(
        employee_id=employee.pk,
        month=current_appr_month,
    ).aggregate(avg_score=Avg("score"), rev_count=Count("id"))
    all_time_appr_agg = PeerAppreciation.objects.filter(
        employee_id=employee.pk,
    ).aggregate(avg_score=Avg("score"), rev_count=Count("id"))

    cur_cnt = int(current_appr_agg["rev_count"] or 0)
    all_cnt = int(all_time_appr_agg["rev_count"] or 0)
    peer_appreciation = {
        "month": current_appr_month,
        "month_label": format_appreciation_month_label(current_appr_month),
        "current_average_score": (
            round(float(current_appr_agg["avg_score"]), 2)
            if cur_cnt > 0 and current_appr_agg["avg_score"] is not None
            else None
        ),
        "current_review_count": cur_cnt,
        "all_time_average_score": (
            round(float(all_time_appr_agg["avg_score"]), 2)
            if all_cnt > 0 and all_time_appr_agg["avg_score"] is not None
            else None
        ),
        "all_time_review_count": all_cnt,
    }
    from apps.admissions.models import Admission
    from apps.admissions.services import build_admissions_summary
    from apps.recognition.models import EmployeeReward
    from apps.recognition.services import build_employee_recognition_summary

    admission_summary = build_admissions_summary(caller=employee)
    recent_admissions = list(
        Admission.objects.filter(caller=employee)
        .select_related("lead")
        .order_by("-admission_date", "-created_at", "-id")[:10]
    )
    recognition_summary = build_employee_recognition_summary(employee=employee)
    recent_rewards = list(
        EmployeeReward.objects.filter(employee=employee)
        .order_by("-created_at", "-id")[:10]
    )
    managers_qs = _all_managers() if include_admin_controls else User.objects.none()
    context = {
        "active_nav": "employees",
        "employee": employee,
        "performance": perf_obj,
        "period": period,
        "assigned_leads": assigned_leads,
        "recent_calls": recent_calls,
        "pending_followups": pending_followups,
        "peer_appreciation": peer_appreciation,
        "admission_summary": admission_summary,
        "recent_admissions": recent_admissions,
        "recognition_summary": recognition_summary,
        "recent_rewards": recent_rewards,
        "reward_categories": EmployeeReward.Category.choices if include_admin_controls else (),
        "managers": managers_qs,
    }
    if password_error is not None:
        context["password_error"] = password_error
    return context


@crm_staff_required
def employee_detail_view(request, pk: int):
    """GET /crm/employees/<pk>/ — Employee profile, workload & performance (Manager: assigned callers only, read-only)."""
    scoped_ids = _scoped_employee_ids(request.user)
    qs = _employee_queryset().select_related("manager")
    if scoped_ids is not None:
        qs = qs.filter(pk__in=scoped_ids)
    try:
        employee = qs.get(pk=pk)
    except User.DoesNotExist:
        raise Http404("Employee not found.") from None

    return render(
        request,
        "webcrm/employees/detail.html",
        _build_employee_detail_context(
            employee,
            include_admin_controls=request.user.is_admin,
        ),
    )


@crm_admin_required
@require_POST_only
def employee_edit_view(request, pk: int):
    """POST /crm/employees/<pk>/edit/ — Update employee profile fields via EmployeeUpdateSerializer."""
    employee = _get_non_superuser_employee_or_404(pk)
    payload = {
        "first_name": request.POST.get("first_name", "").strip(),
        "last_name": request.POST.get("last_name", "").strip(),
        "email": request.POST.get("email", "").strip(),
        "phone": request.POST.get("phone", "").strip(),
        "designation": request.POST.get("designation", "").strip(),
    }

    has_manager_field = "manager_id" in request.POST
    manager_obj = None
    if has_manager_field:
        manager_obj, manager_error = _resolve_manager_from_post(
            request.POST.get("manager_id", "")
        )
        if manager_error:
            messages.error(request, manager_error)
            return redirect("webcrm:employee-detail", pk=employee.pk)

    serializer = EmployeeUpdateSerializer(employee, data=payload, partial=True)
    if not serializer.is_valid():
        err_text = _format_drf_error(DRFValidationError(serializer.errors))
        messages.error(request, err_text)
        return redirect("webcrm:employee-detail", pk=employee.pk)

    updated = serializer.save()
    if has_manager_field and updated.manager_id != (manager_obj.pk if manager_obj else None):
        updated.manager = manager_obj
        updated.save(update_fields=["manager", "updated_at"])

    messages.success(request, f"Profile for '{employee.username}' updated.")
    return redirect("webcrm:employee-detail", pk=employee.pk)


@crm_admin_required
@require_POST_only
def employee_toggle_active_view(request, pk: int):
    """POST /crm/employees/<pk>/toggle-active/ — Activate or deactivate a non-superuser employee."""
    employee = _get_non_superuser_employee_or_404(pk)
    action = (request.POST.get("action") or "").strip().lower()
    if action == "deactivate":
        target_active = False
    elif action == "activate":
        target_active = True
    else:
        target_active = not employee.is_active

    serializer = EmployeeUpdateSerializer(
        employee,
        data={"is_active": target_active},
        partial=True,
    )
    if serializer.is_valid():
        updated = serializer.save()
        if not updated.is_active:
            revoke_user_refresh_tokens(updated)
            messages.warning(
                request,
                f"Employee '{updated.username}' has been deactivated and active sessions revoked.",
            )
        else:
            messages.success(
                request,
                f"Employee '{updated.username}' has been reactivated.",
            )
    else:
        messages.error(request, _format_drf_error(DRFValidationError(serializer.errors)))

    return redirect("webcrm:employee-detail", pk=employee.pk)


@crm_admin_required
@require_POST_only
def employee_reset_password_view(request, pk: int):
    """POST /crm/employees/<pk>/reset-password/ — Reset employee password and revoke tokens."""
    with transaction.atomic():
        try:
            employee = User.objects.select_for_update().get(
                pk=pk,
                role=User.Role.EMPLOYEE,
                is_superuser=False,
            )
        except User.DoesNotExist:
            raise Http404("Employee not found.") from None

        payload = {
            "new_password": request.POST.get("new_password", ""),
            "confirm_password": request.POST.get("confirm_password", ""),
        }
        serializer = AdminEmployeePasswordResetSerializer(
            data=payload,
            context={"employee": employee},
        )
        if not serializer.is_valid():
            err_text = _format_drf_error(DRFValidationError(serializer.errors))
            messages.error(request, err_text)
            return HttpResponse(
                render(
                    request,
                    "webcrm/employees/detail.html",
                    _build_employee_detail_context(
                        employee,
                        password_error=err_text,
                    ),
                ).content,
                status=400,
            )

        employee.set_password(serializer.validated_data["resolved_password"])
        employee.save(update_fields=["password", "updated_at"])
        revoke_user_refresh_tokens(employee)

    messages.success(
        request,
        f"Password for employee '{employee.username}' has been reset and active tokens revoked.",
    )
    return redirect("webcrm:employee-detail", pk=pk)


# ─── 5. Call History & Call Outcomes Views ────────────────────────────────────

def _format_audio_size(num_bytes: int | None) -> str:
    size = int(num_bytes or 0)
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    if size < 1024 * 1024 * 1024:
        return f"{size / (1024 * 1024):.2f} MB"
    return f"{size / (1024 * 1024 * 1024):.2f} GB"


def _format_audio_duration(total_seconds: int | None) -> str:
    seconds = int(total_seconds or 0)
    if seconds <= 0:
        return "0s"
    hours, rem = divmod(seconds, 3600)
    mins, secs = divmod(rem, 60)
    if hours > 0:
        return f"{hours}h {mins}m"
    if mins > 0:
        return f"{mins}m {secs}s"
    return f"{secs}s"


@crm_staff_required
@require_GET_or_HEAD
def call_list_view(request):
    """GET /crm/calls/ — Read-only call history (Admin: org-wide; Manager: assigned callers + self)."""
    scoped_ids = _scoped_activity_ids(request.user)
    qs = Call.objects.select_related("lead", "recording")
    if scoped_ids is not None:
        qs = qs.filter(caller_id__in=scoped_ids)

    employee_id_raw = (request.GET.get("employee_id") or "").strip()
    selected_employee_id = None
    if employee_id_raw.isdigit() and int(employee_id_raw) >= 1:
        selected_employee_id = int(employee_id_raw)
        if scoped_ids is not None and selected_employee_id not in scoped_ids:
            qs = qs.none()
        else:
            qs = qs.filter(caller_id=selected_employee_id)

    lead_id_raw = (request.GET.get("lead_id") or "").strip()
    selected_lead_id = None
    if lead_id_raw.isdigit() and int(lead_id_raw) >= 1:
        selected_lead_id = int(lead_id_raw)
        qs = qs.filter(lead_id=selected_lead_id)

    outcome_code = (request.GET.get("outcome_code") or "").strip()
    if outcome_code:
        qs = qs.filter(outcome_code_snapshot=outcome_code)

    recording_filter = (request.GET.get("has_recording") or "").strip().lower()
    if recording_filter == "yes":
        qs = qs.filter(recording__isnull=False)
    elif recording_filter == "no":
        qs = qs.filter(recording__isnull=True)
    else:
        recording_filter = ""

    date_from_raw = (request.GET.get("date_from") or "").strip()
    date_to_raw = (request.GET.get("date_to") or "").strip()
    if date_from_raw or date_to_raw:
        date_ser = DashboardFilterSerializer(
            data={
                k: v
                for k, v in (("date_from", date_from_raw), ("date_to", date_to_raw))
                if v
            }
        )
        if date_ser.is_valid():
            period = resolve_kolkata_period(
                date_from=date_ser.validated_data.get("date_from"),
                date_to=date_ser.validated_data.get("date_to"),
            )
            qs = qs.filter(
                started_at__gte=period["start_dt"],
                started_at__lt=period["end_exclusive_dt"],
            )

    search_term = (request.GET.get("search") or "").strip()
    if search_term:
        qs = qs.filter(
            Q(lead__name__icontains=search_term)
            | Q(lead__phone__icontains=search_term)
            | Q(caller_username_snapshot__icontains=search_term)
            | Q(caller_name_snapshot__icontains=search_term)
            | Q(outcome_label_snapshot__icontains=search_term)
            | Q(employee_notes__icontains=search_term)
        )

    qs = qs.order_by("-started_at", "-id")
    page_obj = _paginate(request, qs, per_page=20)

    return render(
        request,
        "webcrm/calls/list.html",
        {
            "active_nav": "calls",
            "page_obj": page_obj,
            "employees": _scoped_activity_callers(request.user),
            "outcomes": CallOutcome.objects.order_by("display_order", "label", "id"),
            "filters": {
                "employee_id": selected_employee_id,
                "lead_id": selected_lead_id,
                "outcome_code": outcome_code,
                "has_recording": recording_filter,
                "date_from": date_from_raw,
                "date_to": date_to_raw,
                "search": search_term,
            },
        },
    )


@crm_staff_required
@require_GET_or_HEAD
def call_detail_view(request, pk: int):
    """GET /crm/calls/<pk>/ — Read-only detail for a single historical call record."""
    scoped_ids = _scoped_activity_ids(request.user)
    call_qs = Call.objects.select_related("lead", "outcome", "recording")
    if scoped_ids is not None:
        call_qs = call_qs.filter(caller_id__in=scoped_ids)
    call = get_object_or_404(call_qs, pk=pk)

    try:
        recording = call.recording
    except CallRecording.DoesNotExist:
        recording = None

    followups_qs = FollowUp.objects.filter(call=call).select_related("lead", "owner")
    if scoped_ids is not None:
        followups_qs = followups_qs.filter(owner_id__in=scoped_ids)
    follow_ups = list(followups_qs.order_by("scheduled_at", "id"))

    return render(
        request,
        "webcrm/calls/detail.html",
        {
            "active_nav": "calls",
            "call": call,
            "recording": recording,
            "recording_size_label": _format_audio_size(recording.file_size) if recording else "",
            "recording_duration_label": (
                _format_audio_duration(recording.duration_seconds)
                if (recording and recording.duration_seconds is not None)
                else _format_audio_duration(call.duration_seconds)
            ),
            "follow_ups": follow_ups,
        },
    )


@crm_staff_required
@require_GET_or_HEAD
def call_recording_stream_view(request, pk: int):
    """GET /crm/calls/<pk>/recording/ — Authenticated audio stream / download (Manager: assigned callers + self)."""
    scoped_ids = _scoped_activity_ids(request.user)
    rec_qs = CallRecording.objects.select_related("call")
    if scoped_ids is not None:
        rec_qs = rec_qs.filter(call__caller_id__in=scoped_ids)
    recording = get_object_or_404(rec_qs, call_id=pk)
    download = (request.GET.get("download") or "").strip().lower() in {"1", "true", "yes"}
    return build_recording_stream_response(recording, request=request, download=download)


@crm_admin_required
@require_POST_only
def call_delete_view(request, pk: int):
    """POST /crm/calls/<pk>/delete/ — Permanently delete a call record and any attached audio (Admin only)."""
    try:
        result = delete_call_record(call_id=pk, actor=request.user)
    except NotFound:
        raise Http404("Call record not found.") from None
    except DRFPermissionDenied as exc:
        raise DjangoPermissionDenied(_format_drf_error(exc)) from None

    details = []
    if result["had_recording"]:
        details.append(f"attached recording removed ({_format_audio_size(result['freed_bytes'])})")
    if result["unlinked_followups"]:
        count = result["unlinked_followups"]
        details.append(f"{count} linked follow-up{'s' if count != 1 else ''} unlinked")
    suffix = f" ({'; '.join(details)})" if details else ""
    lead_part = f" for {result['lead_name']}" if result["lead_name"] else ""
    messages.success(request, f"Call #{pk}{lead_part} has been permanently deleted{suffix}.")
    return redirect(_safe_next_url(request, "webcrm:call-list"))


@crm_admin_required
@require_POST_only
def call_recording_delete_view(request, pk: int):
    """POST /crm/calls/<pk>/recording/delete/ — Permanently delete a synced call audio recording (Admin only)."""
    try:
        result = delete_call_recording(call_id=pk, actor=request.user)
    except NotFound:
        raise Http404("Call recording not found.") from None
    except DRFPermissionDenied as exc:
        raise DjangoPermissionDenied(_format_drf_error(exc)) from None

    freed_label = _format_audio_size(result["freed_bytes"])
    lead_part = f" ({result['lead_name']})" if result["lead_name"] else ""
    messages.success(
        request,
        f"Call recording for Call #{pk}{lead_part} deleted and {freed_label} freed from server storage.",
    )
    return redirect(_safe_next_url(request, "webcrm:recording-list"))


@crm_staff_required
@require_GET_or_HEAD
def recording_list_view(request):
    """GET /crm/recordings/ — Call Recordings library & player (Admin: all; Manager: assigned callers + self)."""
    scoped_ids = _scoped_activity_ids(request.user)
    qs = CallRecording.objects.select_related("call", "call__lead", "uploaded_by")
    if scoped_ids is not None:
        qs = qs.filter(call__caller_id__in=scoped_ids)

    employee_id_raw = (request.GET.get("employee_id") or "").strip()
    selected_employee_id = None
    if employee_id_raw.isdigit() and int(employee_id_raw) >= 1:
        selected_employee_id = int(employee_id_raw)
        if scoped_ids is not None and selected_employee_id not in scoped_ids:
            qs = qs.none()
        else:
            qs = qs.filter(call__caller_id=selected_employee_id)

    outcome_code = (request.GET.get("outcome_code") or "").strip()
    if outcome_code:
        qs = qs.filter(call__outcome_code_snapshot=outcome_code)

    date_from_raw = (request.GET.get("date_from") or "").strip()
    date_to_raw = (request.GET.get("date_to") or "").strip()
    if date_from_raw or date_to_raw:
        date_ser = DashboardFilterSerializer(
            data={
                k: v
                for k, v in (("date_from", date_from_raw), ("date_to", date_to_raw))
                if v
            }
        )
        if date_ser.is_valid():
            period = resolve_kolkata_period(
                date_from=date_ser.validated_data.get("date_from"),
                date_to=date_ser.validated_data.get("date_to"),
            )
            qs = qs.filter(
                call__started_at__gte=period["start_dt"],
                call__started_at__lt=period["end_exclusive_dt"],
            )

    search_term = (request.GET.get("search") or "").strip()
    if search_term:
        qs = qs.filter(
            Q(call__lead__name__icontains=search_term)
            | Q(call__lead__phone__icontains=search_term)
            | Q(call__caller_username_snapshot__icontains=search_term)
            | Q(call__caller_name_snapshot__icontains=search_term)
            | Q(original_filename__icontains=search_term)
        )

    today_ist = timezone.localdate()
    today_period = resolve_kolkata_period(date_from=today_ist, date_to=today_ist)
    today_qs = CallRecording.objects.filter(
        created_at__gte=today_period["start_dt"],
        created_at__lt=today_period["end_exclusive_dt"],
    )
    if scoped_ids is not None:
        today_qs = today_qs.filter(call__caller_id__in=scoped_ids)
    today_count = today_qs.count()

    totals = qs.aggregate(
        total_bytes=Sum("file_size"),
        total_audio_seconds=Sum("duration_seconds"),
        total_call_seconds=Sum("call__duration_seconds"),
    )
    total_duration_seconds = (
        totals["total_audio_seconds"]
        if totals["total_audio_seconds"] is not None
        else (totals["total_call_seconds"] or 0)
    )

    qs = qs.order_by("-call__started_at", "-id")
    page_obj = _paginate(request, qs, per_page=20)
    for rec in page_obj.object_list:
        rec.size_label = _format_audio_size(rec.file_size)
        rec.duration_label = _format_audio_duration(
            rec.duration_seconds
            if rec.duration_seconds is not None
            else rec.call.duration_seconds
        )

    return render(
        request,
        "webcrm/calls/recordings.html",
        {
            "active_nav": "recordings",
            "page_obj": page_obj,
            "employees": _scoped_employees(request.user),
            "outcomes": CallOutcome.objects.order_by("display_order", "label", "id"),
            "summary": {
                "total_count": page_obj.paginator.count,
                "today_count": today_count,
                "storage_label": _format_audio_size(totals["total_bytes"]),
                "duration_label": _format_audio_duration(total_duration_seconds),
            },
            "filters": {
                "employee_id": selected_employee_id,
                "outcome_code": outcome_code,
                "date_from": date_from_raw,
                "date_to": date_to_raw,
                "search": search_term,
            },
        },
    )


@crm_admin_required
def call_outcome_list_view(request):
    """GET/POST /crm/call-outcomes/ — Manage call outcome catalog."""
    errors = None
    form_data = {}
    if request.method == "POST":
        order_raw = (request.POST.get("display_order") or "0").strip()
        form_data = {
            "code": (request.POST.get("code") or "").strip(),
            "label": (request.POST.get("label") or "").strip(),
            "display_order": int(order_raw) if order_raw.isdigit() else order_raw,
            "is_active": bool(request.POST.get("is_active")),
        }
        serializer = CallOutcomeCreateSerializer(data=form_data)
        if serializer.is_valid():
            try:
                with transaction.atomic():
                    outcome = CallOutcome.objects.create(**serializer.validated_data)
                messages.success(
                    request,
                    f"Call outcome '{outcome.code}' created.",
                )
                return redirect("webcrm:call-outcome-list")
            except IntegrityError:
                errors = "An outcome with this code already exists."
        else:
            errors = _format_drf_error(DRFValidationError(serializer.errors))

    outcomes = CallOutcome.objects.order_by("display_order", "label", "id")
    return render(
        request,
        "webcrm/calls/outcomes.html",
        {
            "active_nav": "outcomes",
            "outcomes": outcomes,
            "form_data": form_data,
            "errors": errors,
        },
        status=400 if errors else 200,
    )


@crm_admin_required
@require_POST_only
def call_outcome_update_view(request, pk: int):
    """POST /crm/call-outcomes/<pk>/update/ — Update label, display_order, or is_active (code is immutable)."""
    payload = {}
    if "code" in request.POST:
        payload["code"] = request.POST["code"]
    if "label" in request.POST:
        payload["label"] = request.POST["label"].strip()
    if "display_order" in request.POST:
        raw_ord = request.POST["display_order"].strip()
        payload["display_order"] = int(raw_ord) if raw_ord.isdigit() else raw_ord
    if "is_active" in request.POST:
        payload["is_active"] = request.POST["is_active"].strip().lower() in {"true", "1", "on", "yes"}

    serializer = CallOutcomeUpdateSerializer(data=payload, partial=True)
    if not serializer.is_valid():
        err_text = _format_drf_error(DRFValidationError(serializer.errors))
        messages.error(request, err_text)
        return HttpResponseBadRequest(err_text)

    with transaction.atomic():
        outcome = get_object_or_404(CallOutcome.objects.select_for_update(), pk=pk)
        for field, value in serializer.validated_data.items():
            setattr(outcome, field, value)
        if serializer.validated_data:
            outcome.save(update_fields=[*serializer.validated_data.keys(), "updated_at"])

    messages.success(request, f"Call outcome '{outcome.code}' updated.")
    return redirect("webcrm:call-outcome-list")


# ─── 6. Follow-up Management Views ────────────────────────────────────────────

@crm_staff_required
def followup_list_view(request):
    """GET /crm/follow-ups/ — Follow-up list (Admin: org-wide; Manager: assigned callers + self)."""
    scoped_ids = _scoped_activity_ids(request.user)
    period = resolve_kolkata_period()
    today_midnight = period["today_midnight"]
    tomorrow_midnight = period["tomorrow_midnight"]

    qs = FollowUp.objects.select_related("lead", "owner", "call")
    if scoped_ids is not None:
        qs = qs.filter(owner_id__in=scoped_ids)

    due_state = (request.GET.get("due_state") or "").strip().lower()
    status_filter = (request.GET.get("status") or "").strip().upper()

    if due_state in {"today", "overdue", "upcoming"}:
        qs = qs.filter(status=FollowUp.Status.PENDING)
        if due_state == "today":
            qs = qs.filter(
                scheduled_at__gte=today_midnight,
                scheduled_at__lt=tomorrow_midnight,
            )
        elif due_state == "overdue":
            qs = qs.filter(scheduled_at__lt=today_midnight)
        elif due_state == "upcoming":
            qs = qs.filter(scheduled_at__gte=tomorrow_midnight)
    else:
        due_state = ""

    if status_filter in FollowUp.Status.values:
        qs = qs.filter(status=status_filter)
    else:
        status_filter = ""

    employee_id_raw = (request.GET.get("employee_id") or "").strip()
    selected_employee_id = None
    if employee_id_raw.isdigit() and int(employee_id_raw) >= 1:
        selected_employee_id = int(employee_id_raw)
        if scoped_ids is not None and selected_employee_id not in scoped_ids:
            qs = qs.none()
        else:
            qs = qs.filter(owner_id=selected_employee_id)

    lead_id_raw = (request.GET.get("lead_id") or "").strip()
    selected_lead_id = None
    if lead_id_raw.isdigit() and int(lead_id_raw) >= 1:
        selected_lead_id = int(lead_id_raw)
        qs = qs.filter(lead_id=selected_lead_id)

    date_from_raw = (request.GET.get("date_from") or "").strip()
    date_to_raw = (request.GET.get("date_to") or "").strip()
    if date_from_raw or date_to_raw:
        date_ser = DashboardFilterSerializer(
            data={
                k: v
                for k, v in (("date_from", date_from_raw), ("date_to", date_to_raw))
                if v
            }
        )
        if date_ser.is_valid():
            sched_period = resolve_kolkata_period(
                date_from=date_ser.validated_data.get("date_from"),
                date_to=date_ser.validated_data.get("date_to"),
            )
            qs = qs.filter(
                scheduled_at__gte=sched_period["start_dt"],
                scheduled_at__lt=sched_period["end_exclusive_dt"],
            )

    qs = qs.order_by("scheduled_at", "id")
    page_obj = _paginate(request, qs, per_page=20)

    return render(
        request,
        "webcrm/followups/list.html",
        {
            "active_nav": "followups",
            "page_obj": page_obj,
            "employees": _scoped_activity_callers(request.user),
            "followup_statuses": FollowUp.Status.choices,
            "today_midnight": today_midnight,
            "tomorrow_midnight": tomorrow_midnight,
            "filters": {
                "due_state": due_state,
                "status": status_filter,
                "employee_id": selected_employee_id,
                "lead_id": selected_lead_id,
                "date_from": date_from_raw,
                "date_to": date_to_raw,
            },
        },
    )


@crm_staff_required
def followup_detail_view(request, pk: int):
    """GET /crm/follow-ups/<pk>/ — Follow-up detail (Admin: any + cancel; Manager: assigned callers + self, read-only)."""
    scoped_ids = _scoped_activity_ids(request.user)
    fu_qs = FollowUp.objects.select_related("lead", "owner", "call")
    if scoped_ids is not None:
        fu_qs = fu_qs.filter(owner_id__in=scoped_ids)
    followup = get_object_or_404(fu_qs, pk=pk)

    events = list(
        FollowUpEvent.objects.filter(follow_up=followup)
        .select_related("actor")
        .order_by("created_at", "id")
    )
    can_admin_cancel = (
        request.user.is_admin
        and followup.status == FollowUp.Status.PENDING
        and not followup.owner.is_active
    )
    return render(
        request,
        "webcrm/followups/detail.html",
        {
            "active_nav": "followups",
            "followup": followup,
            "events": events,
            "can_admin_cancel": can_admin_cancel,
        },
    )


@crm_admin_required
@require_POST_only
def followup_cancel_view(request, pk: int):
    """POST /crm/follow-ups/<pk>/cancel/ — Admin cancels a pending follow-up for an inactive employee."""
    reason = request.POST.get("reason", "")
    try:
        cancel_follow_up(
            follow_up_id=pk,
            actor=request.user,
            reason=reason,
        )
    except NotFound:
        raise Http404("Follow-up not found.") from None
    except DRFPermissionDenied as exc:
        raise DjangoPermissionDenied(_format_drf_error(exc)) from None
    except (DRFValidationError, FollowUpConflict, APIException) as exc:
        err_text = _format_drf_error(exc)
        messages.error(request, err_text)
        followup = get_object_or_404(
            FollowUp.objects.select_related("lead", "owner", "call"),
            pk=pk,
        )
        events = list(
            FollowUpEvent.objects.filter(follow_up=followup)
            .select_related("actor")
            .order_by("created_at", "id")
        )
        return render(
            request,
            "webcrm/followups/detail.html",
            {
                "active_nav": "followups",
                "followup": followup,
                "events": events,
                "can_admin_cancel": (
                    followup.status == FollowUp.Status.PENDING
                    and not followup.owner.is_active
                ),
                "cancel_error": err_text,
            },
            status=getattr(exc, "status_code", 400),
        )

    messages.success(request, "Follow-up cancelled and audit event recorded.")
    return redirect("webcrm:followup-detail", pk=pk)


# ─── 7. Reports & Export Views ────────────────────────────────────────────────

@crm_staff_required
def reports_hub_view(request):
    """GET /crm/reports/ — Interactive reporting center (Admin: org-wide; Manager: assigned callers + self)."""
    scoped_ids = _scoped_activity_ids(request.user)
    report_type = (request.GET.get("report_type") or "employee_performance").strip()
    if report_type not in {"employee_performance", "calls", "leads", "followups"}:
        report_type = "employee_performance"

    allowed_for_type = ReportExportFilterSerializer.allowed_by_report_type[report_type]
    raw_filters = {"report_type": report_type}
    for key in allowed_for_type:
        if key in {"report_type", "export_format"}:
            continue
        val = (request.GET.get(key) or "").strip()
        if val:
            raw_filters[key] = val

    filter_errors = None
    preview_headers = []
    preview_rows = []
    total_matching_rows = 0

    serializer = ReportExportFilterSerializer(data=raw_filters)
    if serializer.is_valid():
        filters = dict(serializer.validated_data)
        filters.pop("report_type", None)
        filters.pop("export_format", None)
        if (
            scoped_ids is not None
            and filters.get("employee_id") is not None
            and filters["employee_id"] not in scoped_ids
        ):
            raise DjangoPermissionDenied(
                "You can only run reports for callers assigned to your team."
            )
        try:
            headers, rows, _ = build_export_dataset(
                report_type=report_type,
                filters=filters,
                allowed_employee_ids=scoped_ids,
            )
            preview_headers = headers
            total_matching_rows = len(rows)
            preview_rows = rows[:50]
        except DRFValidationError as exc:
            filter_errors = _format_drf_error(exc)
    else:
        filter_errors = _format_drf_error(DRFValidationError(serializer.errors))

    period = resolve_kolkata_period(
        date_from=serializer.validated_data.get("date_from") if serializer.is_valid() else None,
        date_to=serializer.validated_data.get("date_to") if serializer.is_valid() else None,
    )

    return render(
        request,
        "webcrm/reports/index.html",
        {
            "active_nav": "reports",
            "report_type": report_type,
            "period": period,
            "employees": _scoped_activity_callers(request.user),
            "outcomes": CallOutcome.objects.order_by("display_order", "label", "id"),
            "lead_statuses": Lead.Status.choices,
            "followup_statuses": FollowUp.Status.choices,
            "preview_headers": preview_headers,
            "preview_rows": preview_rows,
            "total_matching_rows": total_matching_rows,
            "filter_errors": filter_errors,
            "query_params": request.GET,
        },
        status=400 if filter_errors else 200,
    )


@crm_staff_required
def reports_export_view(request):
    """GET /crm/reports/export/ — Download CSV or XLSX report (Manager: strictly scoped to assigned callers + self)."""
    scoped_ids = _scoped_activity_ids(request.user)
    allowed_fields = ReportExportFilterSerializer.allowed_fields
    unknown = set(request.GET) - allowed_fields
    if unknown:
        return HttpResponseBadRequest(
            f"Unsupported filter parameters: {', '.join(sorted(unknown))}."
        )
    repeated = [
        name for name in request.GET if len(request.GET.getlist(name)) > 1
    ]
    if repeated:
        return HttpResponseBadRequest(
            f"Provide each filter parameter only once: {', '.join(sorted(repeated))}."
        )

    raw_filters = {
        name: request.GET[name]
        for name in allowed_fields
        if name in request.GET and request.GET[name] != ""
    }
    serializer = ReportExportFilterSerializer(data=raw_filters)
    if not serializer.is_valid():
        return HttpResponseBadRequest(
            _format_drf_error(DRFValidationError(serializer.errors))
        )

    filters = dict(serializer.validated_data)
    report_type = filters.pop("report_type")
    export_format = filters.pop("export_format", "csv")

    if (
        scoped_ids is not None
        and filters.get("employee_id") is not None
        and filters["employee_id"] not in scoped_ids
    ):
        raise DjangoPermissionDenied(
            "You can only export reports for callers assigned to your team."
        )

    try:
        headers, rows, filename_base = build_export_dataset(
            report_type=report_type,
            filters=filters,
            allowed_employee_ids=scoped_ids,
        )
    except DRFValidationError as exc:
        return HttpResponseBadRequest(_format_drf_error(exc))

    safe_base = sanitize_filename(filename_base)
    if export_format == "xlsx":
        content = render_xlsx_bytes(headers, rows)
        content_type = XLSX_CONTENT_TYPE
        filename = f"{safe_base}.xlsx"
    else:
        content = render_csv_bytes(headers, rows)
        content_type = CSV_CONTENT_TYPE
        filename = f"{safe_base}.csv"

    response = HttpResponse(content, content_type=content_type)
    response["Content-Disposition"] = f'attachment; filename="{filename}"'
    return response


# ─── 8. Monthly Peer Appreciation Admin Views ─────────────────────────────────

from django.db.models import Avg, Count  # noqa: E402
from apps.appreciation.api.serializers import AdminPeerAppreciationFilterSerializer  # noqa: E402
from apps.appreciation.models import PeerAppreciation  # noqa: E402
from apps.appreciation.services import (  # noqa: E402
    format_appreciation_month_label,
    get_current_appreciation_month,
)


@crm_admin_required
@require_GET_or_HEAD
def peer_appreciation_list_view(request):
    """GET /crm/peer-appreciation/ — Admin monthly peer appreciation summary, filters, and audit table."""
    current_cycle_month = get_current_appreciation_month()
    current_cycle_label = format_appreciation_month_label(current_cycle_month)

    month_raw = (request.GET.get("month") or "").strip()
    employee_id_raw = (request.GET.get("employee_id") or "").strip()
    reviewer_id_raw = (request.GET.get("reviewer_id") or "").strip()

    filter_data = {}
    if month_raw:
        filter_data["month"] = month_raw
    if employee_id_raw:
        filter_data["employee_id"] = int(employee_id_raw) if employee_id_raw.isdigit() else employee_id_raw
    if reviewer_id_raw:
        filter_data["reviewer_id"] = int(reviewer_id_raw) if reviewer_id_raw.isdigit() else reviewer_id_raw

    filter_error = None
    validated_filters = {}
    if filter_data:
        serializer = AdminPeerAppreciationFilterSerializer(data=filter_data)
        if serializer.is_valid():
            validated_filters = serializer.validated_data
        else:
            filter_error = _format_drf_error(DRFValidationError(serializer.errors))

    qs = PeerAppreciation.objects.all()
    if "month" in validated_filters:
        qs = qs.filter(month=validated_filters["month"])
    if "employee_id" in validated_filters:
        qs = qs.filter(employee_id=validated_filters["employee_id"])
    if "reviewer_id" in validated_filters:
        qs = qs.filter(reviewer_id=validated_filters["reviewer_id"])

    qs = qs.order_by("-month", "-created_at", "-id")

    overall_agg = qs.aggregate(
        avg_score=Avg("score"),
        total_submissions=Count("id"),
        employees_rated=Count("employee_id", distinct=True),
    )
    total_submissions = int(overall_agg["total_submissions"] or 0)
    overall_avg = (
        round(float(overall_agg["avg_score"]), 2)
        if total_submissions > 0 and overall_agg["avg_score"] is not None
        else None
    )

    employee_aggregates = [
        {
            "employee_id": row["employee_id"],
            "employee_username_snapshot": row["employee_username_snapshot"],
            "employee_name_snapshot": row["employee_name_snapshot"],
            "average_score": (
                round(float(row["average_score"]), 2)
                if row["average_score"] is not None
                else 0.0
            ),
            "review_count": int(row["review_count"] or 0),
        }
        for row in (
            qs.values(
                "employee_id",
                "employee_username_snapshot",
                "employee_name_snapshot",
            )
            .annotate(
                average_score=Avg("score"),
                review_count=Count("id"),
            )
            .order_by(
                "-average_score",
                "-review_count",
                "employee_name_snapshot",
                "employee_id",
            )
        )
    ]

    distinct_db_months = list(
        PeerAppreciation.objects.values_list("month", flat=True)
        .distinct()
        .order_by("-month")
    )
    available_months = sorted(
        set(distinct_db_months) | {current_cycle_month},
        reverse=True,
    )

    page_obj = _paginate(request, qs, per_page=20)

    return render(
        request,
        "webcrm/appreciation/list.html",
        {
            "active_nav": "peer_appreciation",
            "current_cycle_month": current_cycle_month,
            "current_cycle_label": current_cycle_label,
            "available_months": available_months,
            "employees": _all_callers(),
            "employee_aggregates": employee_aggregates,
            "page_obj": page_obj,
            "filter_error": filter_error,
            "summary": {
                "total_submissions": total_submissions,
                "overall_average_score": overall_avg,
                "employees_rated_count": int(overall_agg["employees_rated"] or 0),
            },
            "filters": {
                "month": validated_filters.get("month", ""),
                "employee_id": validated_filters.get("employee_id"),
                "reviewer_id": validated_filters.get("reviewer_id"),
            },
        },
        status=400 if filter_error else 200,
    )


# ─────────────────────────────────────────────────────────────────────────────
# Mobile Caller App Releases & In-App Updates (/crm/app-releases/)
# ─────────────────────────────────────────────────────────────────────────────


@crm_admin_required
@require_GET_or_HEAD
def app_release_list_view(request):
    from apps.releases.models import AppRelease
    from apps.releases.services import get_published_release

    releases = list(AppRelease.objects.select_related("uploaded_by").all())
    published_release = get_published_release()
    form = AppReleaseUploadForm()
    return render(
        request,
        "webcrm/releases/list.html",
        {
            "active_nav": "app_releases",
            "releases": releases,
            "published_release": published_release,
            "form": form,
        },
    )


@crm_admin_required
@require_POST_only
def app_release_upload_view(request):
    from django.core.exceptions import ValidationError as DjangoValidationError
    from apps.releases.models import AppRelease
    from apps.releases.services import (
        create_app_release_from_apk,
        get_published_release,
    )

    form = AppReleaseUploadForm(request.POST, request.FILES)
    if form.is_valid():
        try:
            release = create_app_release_from_apk(
                apk_file=form.cleaned_data["apk_file"],
                actor=request.user,
                minimum_version_code=form.cleaned_data.get("minimum_version_code") or 1,
                mandatory=bool(form.cleaned_data.get("mandatory")),
                release_notes=form.cleaned_data.get("release_notes") or "",
                publish_now=bool(form.cleaned_data.get("publish_now")),
            )
            status_word = "uploaded and published" if release.is_published else "uploaded as draft"
            messages.success(
                request,
                f"IQRA TCS v{release.version_name} (Build {release.version_code}) {status_word} successfully.",
            )
            return redirect("webcrm:app-release-list")
        except DjangoValidationError as exc:
            msg = "; ".join(exc.messages) if hasattr(exc, "messages") else str(exc)
            form.add_error(None, msg)

    releases = list(AppRelease.objects.select_related("uploaded_by").all())
    return render(
        request,
        "webcrm/releases/list.html",
        {
            "active_nav": "app_releases",
            "releases": releases,
            "published_release": get_published_release(),
            "form": form,
        },
        status=400,
    )


@crm_admin_required
@require_POST_only
def app_release_publish_toggle_view(request, pk: int):
    from apps.releases.models import AppRelease

    release = get_object_or_404(AppRelease, pk=pk)
    if release.is_published:
        release.unpublish()
        messages.info(
            request,
            f"Build {release.version_code} (v{release.version_name}) unpublished.",
        )
    else:
        release.publish()
        messages.success(
            request,
            f"Build {release.version_code} (v{release.version_name}) is now the active published in-app update.",
        )
    return redirect("webcrm:app-release-list")


@crm_admin_required
@require_POST_only
def app_release_mandatory_toggle_view(request, pk: int):
    from apps.releases.models import AppRelease

    release = get_object_or_404(AppRelease, pk=pk)
    release.mandatory = not release.mandatory
    release.save(update_fields=["mandatory", "updated_at"])
    state_label = "Mandatory" if release.mandatory else "Optional"
    messages.success(
        request,
        f"Build {release.version_code} (v{release.version_name}) marked as {state_label}.",
    )
    return redirect("webcrm:app-release-list")


# ─────────────────────────────────────────────────────────────────────────────
# Admissions & Caller Incentives (/crm/admissions/)
# ─────────────────────────────────────────────────────────────────────────────


def _build_filtered_admissions_queryset(request, *, allowed_caller_ids: list[int] | None = None):
    """Parse and apply admission filter params for both list and export views."""
    from apps.admissions.api.serializers import AdmissionFilterSerializer
    from apps.admissions.api.views import _apply_admission_filters
    from apps.admissions.models import Admission

    filter_keys = (
        "caller_id",
        "status",
        "payout_status",
        "source_type",
        "date_from",
        "date_to",
        "search",
    )
    raw = {}
    for key in filter_keys:
        val = (request.GET.get(key) or "").strip()
        if val:
            if key == "caller_id" and val.isdigit():
                raw[key] = int(val)
            else:
                raw[key] = val

    filter_error = None
    validated = {}
    if raw:
        serializer = AdmissionFilterSerializer(data=raw)
        if serializer.is_valid():
            validated = serializer.validated_data
        else:
            filter_error = _format_drf_error(DRFValidationError(serializer.errors))

    qs = Admission.objects.select_related("caller", "lead", "created_by", "paid_by")
    if allowed_caller_ids is not None:
        qs = qs.filter(caller_id__in=allowed_caller_ids)
        if (
            validated.get("caller_id") is not None
            and validated["caller_id"] not in allowed_caller_ids
        ):
            qs = qs.none()
    if validated:
        qs = _apply_admission_filters(qs, validated)
    qs = qs.order_by("-admission_date", "-created_at", "-id")
    return qs, raw, validated, filter_error


@crm_staff_required
@require_GET_or_HEAD
def admission_list_view(request):
    """GET /crm/admissions/ — Admissions ledger (Admin: all + payouts; Manager: assigned callers only, read-only)."""
    from apps.admissions.models import Admission
    from apps.admissions.services import (
        build_admissions_summary,
        build_caller_payout_breakdown,
    )

    scoped_ids = _scoped_activity_ids(request.user)
    qs, raw_filters, validated_filters, filter_error = _build_filtered_admissions_queryset(
        request,
        allowed_caller_ids=scoped_ids,
    )
    summary = build_admissions_summary(queryset=qs)
    caller_breakdown = build_caller_payout_breakdown(qs)
    page_obj = _paginate(request, qs, per_page=20)

    return render(
        request,
        "webcrm/admissions/list.html",
        {
            "active_nav": "admissions",
            "page_obj": page_obj,
            "summary": summary,
            "caller_breakdown": caller_breakdown,
            "employees": _scoped_activity_callers(request.user),
            "status_choices": Admission.Status.choices,
            "payout_status_choices": Admission.PayoutStatus.choices,
            "source_type_choices": Admission.SourceType.choices,
            "filter_error": filter_error,
            "filters": {
                "caller_id": validated_filters.get("caller_id"),
                "status": validated_filters.get("status", ""),
                "payout_status": validated_filters.get("payout_status", ""),
                "source_type": validated_filters.get("source_type", ""),
                "date_from": raw_filters.get("date_from", ""),
                "date_to": raw_filters.get("date_to", ""),
                "search": raw_filters.get("search", ""),
            },
        },
        status=400 if filter_error else 200,
    )


def _eligible_leads_for_admission():
    from apps.admissions.models import Admission

    admitted_ids = Admission.objects.filter(
        lead__isnull=False,
        status=Admission.Status.CONFIRMED,
    ).values_list("lead_id", flat=True)
    return (
        Lead.objects.filter(is_archived=False)
        .exclude(pk__in=admitted_ids)
        .select_related("assigned_to")
        .order_by("-updated_at", "-id")
    )


def _lead_prefill_payload(leads_qs) -> dict:
    payload = {}
    for lead in leads_qs[:500]:
        assigned_id = None
        if (
            lead.assigned_to_id
            and lead.assigned_to is not None
            and lead.assigned_to.is_active
            and lead.assigned_to.is_caller
        ):
            assigned_id = lead.assigned_to_id
        payload[str(lead.pk)] = {
            "name": lead.name,
            "phone": lead.phone,
            "email": lead.email,
            "course": lead.course_interest,
            "assigned_to_id": assigned_id,
        }
    return payload


@crm_admin_required
def admission_create_view(request):
    """GET/POST /crm/admissions/create/ — Record an admission and award caller incentive amount."""
    from apps.admissions.models import Admission
    from apps.admissions.services import (
        AdmissionConflictError,
        create_admission,
        today_kolkata,
    )

    eligible_leads = _eligible_leads_for_admission()
    selected_lead = None

    if request.method == "POST":
        form = AdmissionForm(request.POST, eligible_leads=eligible_leads)
        if form.is_valid():
            cd = form.cleaned_data
            try:
                admission = create_admission(
                    actor=request.user,
                    source_type=cd["source_type"],
                    lead=cd.get("lead"),
                    caller=cd["caller"],
                    caller_amount=cd["caller_amount"],
                    student_name=cd.get("student_name", ""),
                    student_phone=cd.get("student_phone", ""),
                    student_email=cd.get("student_email", ""),
                    course_name=cd.get("course_name", ""),
                    institute_name=cd.get("institute_name", ""),
                    admission_date=cd["admission_date"],
                    student_fee=cd.get("student_fee"),
                    notes=cd.get("notes", ""),
                    admin_notes=cd.get("admin_notes", ""),
                    mark_as_paid=bool(cd.get("mark_as_paid")),
                    payout_reference=cd.get("payout_reference", ""),
                )
                messages.success(
                    request,
                    f"Admission #{admission.pk} recorded for {admission.student_name}. "
                    f"Credited {admission.caller_name_snapshot} (@{admission.caller_username_snapshot}) "
                    f"with ₹{admission.caller_amount:.2f}.",
                )
                return redirect("webcrm:admission-detail", pk=admission.pk)
            except (DRFValidationError, AdmissionConflictError) as exc:
                detail = getattr(exc, "detail", str(exc))
                if isinstance(detail, dict):
                    for field, err in detail.items():
                        msg = (
                            " ".join(str(x) for x in err)
                            if isinstance(err, list)
                            else str(err)
                        )
                        if field in form.fields:
                            form.add_error(field, msg)
                        else:
                            form.add_error(None, msg)
                else:
                    form.add_error(None, _format_drf_error(exc))
    else:
        initial = {
            "source_type": Admission.SourceType.LEAD,
            "admission_date": today_kolkata(),
        }
        lead_id_raw = (request.GET.get("lead_id") or "").strip()
        caller_id_raw = (request.GET.get("caller_id") or "").strip()
        source_raw = (request.GET.get("source_type") or "").strip().upper()
        if source_raw in (Admission.SourceType.LEAD, Admission.SourceType.EXTERNAL):
            initial["source_type"] = source_raw

        if lead_id_raw.isdigit():
            selected_lead = eligible_leads.filter(pk=int(lead_id_raw)).first()
            if selected_lead is not None:
                initial["source_type"] = Admission.SourceType.LEAD
                initial["lead"] = selected_lead.pk
                initial["student_name"] = selected_lead.name
                initial["student_phone"] = selected_lead.phone
                initial["student_email"] = selected_lead.email
                initial["course_name"] = selected_lead.course_interest
                if (
                    selected_lead.assigned_to_id
                    and selected_lead.assigned_to is not None
                    and selected_lead.assigned_to.is_active
                    and selected_lead.assigned_to.is_caller
                ):
                    initial["caller"] = selected_lead.assigned_to_id
        if caller_id_raw.isdigit() and "caller" not in initial:
            caller_candidate = _active_callers().filter(pk=int(caller_id_raw)).first()
            if caller_candidate is not None:
                initial["caller"] = caller_candidate.pk

        form = AdmissionForm(initial=initial, eligible_leads=eligible_leads)

    return render(
        request,
        "webcrm/admissions/form.html",
        {
            "active_nav": "admissions",
            "form": form,
            "is_edit": False,
            "selected_lead": selected_lead,
            "lead_prefill_map": _lead_prefill_payload(eligible_leads),
        },
        status=400 if request.method == "POST" and form.errors else 200,
    )


@crm_staff_required
@require_GET_or_HEAD
def admission_detail_view(request, pk: int):
    """GET /crm/admissions/<pk>/ — Admission dossier (Admin: any + settlement; Manager: assigned callers + self, read-only)."""
    from apps.admissions.models import Admission

    scoped_ids = _scoped_activity_ids(request.user)
    adm_qs = Admission.objects.select_related(
        "caller", "lead", "created_by", "paid_by", "cancelled_by"
    ).prefetch_related("events")
    if scoped_ids is not None:
        adm_qs = adm_qs.filter(caller_id__in=scoped_ids)
    admission = get_object_or_404(adm_qs, pk=pk)

    return render(
        request,
        "webcrm/admissions/detail.html",
        {
            "active_nav": "admissions",
            "admission": admission,
            "events": list(admission.events.all()[:50]),
        },
    )


@crm_admin_required
def admission_edit_view(request, pk: int):
    """GET/POST /crm/admissions/<pk>/edit/ — Edit confirmed admission details."""
    from apps.admissions.models import Admission
    from apps.admissions.services import AdmissionConflictError, update_admission

    admission = get_object_or_404(
        Admission.objects.select_related("caller", "lead"),
        pk=pk,
    )
    if admission.status != Admission.Status.CONFIRMED:
        messages.error(request, "Cancelled admissions cannot be edited.")
        return redirect("webcrm:admission-detail", pk=admission.pk)

    payout_locked = admission.payout_status == Admission.PayoutStatus.PAID
    if request.method == "POST":
        form = AdmissionForm(
            request.POST,
            is_edit=True,
            payout_locked=payout_locked,
            initial={
                "caller": admission.caller_id,
                "caller_amount": admission.caller_amount,
            },
        )
        if form.is_valid():
            cd = form.cleaned_data
            update_kwargs = {
                "student_name": cd["student_name"],
                "student_phone": cd["student_phone"],
                "student_email": cd.get("student_email", ""),
                "course_name": cd["course_name"],
                "institute_name": cd.get("institute_name", ""),
                "admission_date": cd["admission_date"],
                "student_fee": cd.get("student_fee"),
                "notes": cd.get("notes", ""),
                "admin_notes": cd.get("admin_notes", ""),
            }
            if not payout_locked:
                update_kwargs["caller"] = cd["caller"]
                update_kwargs["caller_amount"] = cd["caller_amount"]
            try:
                updated = update_admission(
                    admission_id=admission.pk,
                    actor=request.user,
                    **update_kwargs,
                )
                messages.success(
                    request,
                    f"Admission #{updated.pk} updated successfully.",
                )
                return redirect("webcrm:admission-detail", pk=updated.pk)
            except (DRFValidationError, AdmissionConflictError) as exc:
                form.add_error(None, _format_drf_error(exc))
    else:
        form = AdmissionForm(
            is_edit=True,
            payout_locked=payout_locked,
            initial={
                "caller": admission.caller_id,
                "caller_amount": admission.caller_amount,
                "student_name": admission.student_name,
                "student_phone": admission.student_phone,
                "student_email": admission.student_email,
                "course_name": admission.course_name,
                "institute_name": admission.institute_name,
                "admission_date": admission.admission_date,
                "student_fee": admission.student_fee,
                "notes": admission.notes,
                "admin_notes": admission.admin_notes,
            },
        )

    return render(
        request,
        "webcrm/admissions/form.html",
        {
            "active_nav": "admissions",
            "form": form,
            "admission": admission,
            "is_edit": True,
            "payout_locked": payout_locked,
            "lead_prefill_map": {},
        },
        status=400 if request.method == "POST" and form.errors else 200,
    )


@crm_admin_required
@require_POST_only
def admission_mark_paid_view(request, pk: int):
    """POST /crm/admissions/<pk>/mark-paid/ — Settle caller payout amount."""
    from apps.admissions.models import Admission
    from apps.admissions.services import AdmissionConflictError, mark_admission_payout_paid

    admission = get_object_or_404(Admission, pk=pk)
    payout_reference = (request.POST.get("payout_reference") or "").strip()
    try:
        updated = mark_admission_payout_paid(
            admission_id=admission.pk,
            actor=request.user,
            payout_reference=payout_reference,
        )
        messages.success(
            request,
            f"Marked ₹{updated.caller_amount:.2f} payout as PAID to {updated.caller_name_snapshot}.",
        )
    except (DRFValidationError, AdmissionConflictError) as exc:
        messages.error(request, _format_drf_error(exc))

    next_url = _safe_next_url(request, default_name="webcrm:admission-list")
    if request.POST.get("next"):
        return redirect(next_url)
    return redirect("webcrm:admission-detail", pk=admission.pk)


@crm_admin_required
@require_POST_only
def admission_cancel_view(request, pk: int):
    """POST /crm/admissions/<pk>/cancel/ — Soft-cancel admission and void caller payout."""
    from apps.admissions.models import Admission
    from apps.admissions.services import AdmissionConflictError, cancel_admission

    admission = get_object_or_404(Admission, pk=pk)
    reason = (request.POST.get("reason") or "").strip()
    try:
        updated = cancel_admission(
            admission_id=admission.pk,
            actor=request.user,
            reason=reason,
        )
        messages.warning(
            request,
            f"Admission #{updated.pk} for {updated.student_name} has been cancelled.",
        )
    except (DRFValidationError, AdmissionConflictError) as exc:
        messages.error(request, _format_drf_error(exc))

    return redirect("webcrm:admission-detail", pk=admission.pk)


@crm_admin_required
@require_GET_or_HEAD
def admission_export_view(request):
    """GET /crm/admissions/export/ — Export filtered admissions & caller payouts as CSV or XLSX."""
    qs, _, _, filter_error = _build_filtered_admissions_queryset(request)
    if filter_error:
        messages.error(request, filter_error)
        return redirect("webcrm:admission-list")

    export_format = (request.GET.get("export_format") or "csv").strip().lower()
    if export_format not in ("csv", "xlsx"):
        export_format = "csv"

    headers = [
        "Admission ID",
        "Admission Date",
        "Source",
        "Lead ID",
        "Student Name",
        "Student Phone",
        "Student Email",
        "Course",
        "Institute / College",
        "Student Fee (INR)",
        "Credited Caller",
        "Caller Username",
        "Caller Amount (INR)",
        "Status",
        "Payout Status",
        "Paid At (IST)",
        "Payout Reference",
        "Notes",
        "Recorded By",
        "Recorded At (IST)",
    ]
    rows = []
    for adm in qs[:5000]:
        rows.append(
            [
                adm.pk,
                adm.admission_date,
                adm.get_source_type_display(),
                adm.lead_id or "",
                adm.student_name,
                adm.student_phone,
                adm.student_email,
                adm.course_name,
                adm.institute_name,
                adm.student_fee if adm.student_fee is not None else "",
                adm.caller_name_snapshot,
                adm.caller_username_snapshot,
                adm.caller_amount,
                adm.get_status_display(),
                adm.get_payout_status_display(),
                adm.paid_at,
                adm.payout_reference,
                adm.notes,
                adm.created_by_username_snapshot,
                adm.created_at,
            ]
        )

    safe_base = sanitize_filename("iqra_tcs_admissions_payouts")
    if export_format == "xlsx":
        content = render_xlsx_bytes(headers, rows)
        content_type = XLSX_CONTENT_TYPE
        filename = f"{safe_base}.xlsx"
    else:
        content = render_csv_bytes(headers, rows)
        content_type = CSV_CONTENT_TYPE
        filename = f"{safe_base}.csv"

    response = HttpResponse(content, content_type=content_type)
    response["Content-Disposition"] = f'attachment; filename="{filename}"'
    return response


# ─────────────────────────────────────────────────────────────────────────────
# Employee Stars & Points Recognition (/crm/stars-points/)
# ─────────────────────────────────────────────────────────────────────────────


def _build_filtered_recognition_queryset(request):
    """Parse and apply filter query parameters for recognition list & export views."""
    from apps.recognition.api.serializers import EmployeeRewardFilterSerializer
    from apps.recognition.api.views import _apply_filters
    from apps.recognition.models import EmployeeReward

    raw = {}
    for key in ("employee_id", "award_type", "category", "search"):
        val = (request.GET.get(key) or "").strip()
        if val:
            if key == "employee_id" and val.isdigit():
                raw[key] = int(val)
            else:
                raw[key] = val
    include_revoked_raw = (request.GET.get("include_revoked") or "").strip().lower()
    if include_revoked_raw in ("1", "true", "yes", "on"):
        raw["include_revoked"] = True

    filter_error = None
    validated = {}
    if raw:
        serializer = EmployeeRewardFilterSerializer(data=raw)
        if serializer.is_valid():
            validated = serializer.validated_data
        else:
            filter_error = _format_drf_error(DRFValidationError(serializer.errors))

    qs = EmployeeReward.objects.all()
    if validated:
        qs = _apply_filters(qs, validated, is_admin=True)
    else:
        qs = qs.filter(is_revoked=False)
    qs = qs.order_by("-created_at", "-id")
    return qs, raw, validated, filter_error


@crm_admin_required
@require_GET_or_HEAD
def recognition_list_view(request):
    """GET /crm/stars-points/ — Admin Stars & Points hub, quick award form, and leaderboard."""
    from apps.recognition.models import EmployeeReward
    from apps.recognition.services import (
        build_employee_recognition_summary,
        build_recognition_leaderboard,
    )

    qs, raw_filters, validated_filters, filter_error = _build_filtered_recognition_queryset(request)
    summary = build_employee_recognition_summary(queryset=qs)
    leaderboard = build_recognition_leaderboard(queryset=qs)
    page_obj = _paginate(request, qs, per_page=20)

    initial_form = {}
    if validated_filters.get("employee_id"):
        initial_form["employee"] = validated_filters["employee_id"]

    return render(
        request,
        "webcrm/recognition/list.html",
        {
            "active_nav": "recognition",
            "form": EmployeeRewardForm(initial=initial_form),
            "page_obj": page_obj,
            "summary": summary,
            "leaderboard": leaderboard,
            "employees": _all_callers(),
            "award_type_choices": EmployeeReward.AwardType.choices,
            "category_choices": EmployeeReward.Category.choices,
            "filter_error": filter_error,
            "filters": {
                "employee_id": validated_filters.get("employee_id"),
                "award_type": validated_filters.get("award_type", ""),
                "category": validated_filters.get("category", ""),
                "include_revoked": bool(validated_filters.get("include_revoked", False)),
                "search": raw_filters.get("search", ""),
            },
        },
        status=400 if filter_error else 200,
    )


@crm_admin_required
@require_POST_only
def recognition_award_view(request):
    """POST /crm/stars-points/award/ — Grant stars and/or points to an active employee."""
    from apps.recognition.services import grant_employee_reward

    form = EmployeeRewardForm(request.POST)
    next_url = _safe_next_url(request, default_name="webcrm:recognition-list")

    if form.is_valid():
        cd = form.cleaned_data
        try:
            reward = grant_employee_reward(
                actor=request.user,
                employee=cd["employee"],
                stars=cd["stars"],
                points=cd["points"],
                category=cd.get("category") or "PERFORMANCE",
                title=cd.get("title") or "",
                reason=cd.get("reason") or "",
                admin_notes=cd.get("admin_notes") or "",
            )
            parts = []
            if reward.stars:
                parts.append(f"{reward.stars:+d} ★")
            if reward.points:
                parts.append(f"{reward.points:+d} pts")
            messages.success(
                request,
                f"Awarded {' & '.join(parts)} to {reward.employee_name_snapshot} (@{reward.employee_username_snapshot}).",
            )
            return redirect(next_url)
        except DRFValidationError as exc:
            messages.error(request, _format_drf_error(exc))
            return redirect(next_url)

    err_parts = []
    for field, errs in form.errors.items():
        if field == "__all__":
            err_parts.extend(str(e) for e in errs)
        else:
            err_parts.append(f"{field}: {' '.join(str(e) for e in errs)}")
    messages.error(request, " | ".join(err_parts) or "Invalid stars/points award payload.")
    return redirect(next_url)


@crm_admin_required
@require_POST_only
def recognition_revoke_view(request, pk: int):
    """POST /crm/stars-points/<pk>/revoke/ — Soft-revoke a recognition entry."""
    from apps.recognition.models import EmployeeReward
    from apps.recognition.services import RecognitionConflictError, revoke_employee_reward

    reward = get_object_or_404(EmployeeReward, pk=pk)
    reason = (request.POST.get("reason") or "").strip()
    next_url = _safe_next_url(request, default_name="webcrm:recognition-list")
    try:
        revoke_employee_reward(reward_id=reward.pk, actor=request.user, reason=reason)
        messages.warning(
            request,
            f"Revoked recognition #{reward.pk} for {reward.employee_name_snapshot}.",
        )
    except (DRFValidationError, RecognitionConflictError) as exc:
        messages.error(request, _format_drf_error(exc))
    return redirect(next_url)


@crm_admin_required
@require_GET_or_HEAD
def recognition_export_view(request):
    """GET /crm/stars-points/export/ — Export filtered stars & points ledger as CSV or XLSX."""
    qs, _, _, filter_error = _build_filtered_recognition_queryset(request)
    if filter_error:
        messages.error(request, filter_error)
        return redirect("webcrm:recognition-list")

    export_format = (request.GET.get("export_format") or "csv").strip().lower()
    if export_format not in ("csv", "xlsx"):
        export_format = "csv"

    headers = [
        "Reward ID",
        "Date (IST)",
        "Employee",
        "Username",
        "Award Type",
        "Stars",
        "Points",
        "Category",
        "Title",
        "Appreciation Message",
        "Status",
        "Awarded By",
        "Revoked By",
        "Revocation Reason",
    ]
    rows = [
        [
            r.pk,
            r.created_at,
            r.employee_name_snapshot,
            r.employee_username_snapshot,
            r.get_award_type_display(),
            r.stars,
            r.points,
            r.get_category_display(),
            r.title,
            r.reason,
            "Revoked" if r.is_revoked else "Active",
            r.awarded_by_username_snapshot,
            r.revoked_by_username_snapshot,
            r.revocation_reason,
        ]
        for r in qs[:5000]
    ]

    safe_base = sanitize_filename("iqra_tcs_employee_stars_points")
    if export_format == "xlsx":
        content = render_xlsx_bytes(headers, rows)
        content_type = XLSX_CONTENT_TYPE
        filename = f"{safe_base}.xlsx"
    else:
        content = render_csv_bytes(headers, rows)
        content_type = CSV_CONTENT_TYPE
        filename = f"{safe_base}.csv"

    response = HttpResponse(content, content_type=content_type)
    response["Content-Disposition"] = f'attachment; filename="{filename}"'
    return response


# ─────────────────────────────────────────────────────────────────────────────
# Manager Accounts & Caller Team Assignment (/crm/managers/) — Admin Only
# ─────────────────────────────────────────────────────────────────────────────


def _get_non_superuser_manager_or_404(pk: int) -> User:
    try:
        return User.objects.get(
            pk=pk,
            role=User.Role.MANAGER,
            is_superuser=False,
        )
    except User.DoesNotExist:
        raise Http404("Manager not found.") from None


def _build_manager_detail_context(
    manager: User,
    *,
    password_error: str | None = None,
) -> dict:
    """Build full template context for Admin manager detail view."""
    period = resolve_kolkata_period()
    assigned_callers = list(
        build_employee_performance_queryset(
            start_dt=period["start_dt"],
            end_exclusive_dt=period["end_exclusive_dt"],
            today_midnight=period["today_midnight"],
            allowed_employee_ids=list(
                User.objects.filter(
                    role=User.Role.EMPLOYEE,
                    is_superuser=False,
                    manager=manager,
                ).values_list("id", flat=True)
            ),
        )
    )
    assigned_ids = {emp.pk for emp in assigned_callers}
    team_summary = {
        "assigned_callers_count": len(assigned_callers),
        "active_callers_count": sum(1 for emp in assigned_callers if emp.is_active),
        "active_leads_count": sum(emp.assigned_active_leads_count for emp in assigned_callers),
        "calls_30d_count": sum(emp.calls_count for emp in assigned_callers),
        "pending_followups_count": sum(emp.pending_followups_count for emp in assigned_callers),
    }

    all_callers = list(
        User.objects.filter(role=User.Role.EMPLOYEE, is_superuser=False)
        .select_related("manager")
        .order_by("-is_active", "username", "id")
    )
    # Sort so callers currently assigned to this manager appear first, then unassigned, then others
    all_callers.sort(
        key=lambda u: (
            0 if u.manager_id == manager.pk else (1 if u.manager_id is None else 2),
            0 if u.is_active else 1,
            u.username.lower(),
        )
    )

    context = {
        "active_nav": "managers",
        "manager": manager,
        "period": period,
        "assigned_callers": assigned_callers,
        "assigned_caller_ids": assigned_ids,
        "all_callers": all_callers,
        "team_summary": team_summary,
    }
    if password_error is not None:
        context["password_error"] = password_error
    return context


@crm_admin_required
@require_GET_or_HEAD
def manager_list_view(request):
    """GET /crm/managers/ — List all non-superuser MANAGER accounts with team metrics."""
    is_active_raw = (request.GET.get("is_active") or "").strip().lower()
    qs = _all_managers()
    if is_active_raw == "true":
        qs = qs.filter(is_active=True)
    elif is_active_raw == "false":
        qs = qs.filter(is_active=False)
    else:
        is_active_raw = ""

    search_term = (request.GET.get("search") or "").strip()
    if search_term:
        qs = qs.filter(
            Q(username__icontains=search_term)
            | Q(first_name__icontains=search_term)
            | Q(last_name__icontains=search_term)
            | Q(email__icontains=search_term)
            | Q(phone__icontains=search_term)
            | Q(designation__icontains=search_term)
        )

    page_obj = _paginate(request, qs, per_page=20)
    period = resolve_kolkata_period()
    manager_ids = [mgr.pk for mgr in page_obj.object_list]

    caller_counts_map: dict[int, tuple[int, int]] = {}
    leads_counts_map: dict[int, int] = {}
    calls_counts_map: dict[int, int] = {}

    if manager_ids:
        for row in (
            User.objects.filter(
                role=User.Role.EMPLOYEE,
                is_superuser=False,
                manager_id__in=manager_ids,
            )
            .values("manager_id")
            .annotate(
                total_callers=Count("id"),
                active_callers=Count("id", filter=Q(is_active=True)),
            )
        ):
            caller_counts_map[row["manager_id"]] = (
                int(row["total_callers"] or 0),
                int(row["active_callers"] or 0),
            )

        for row in (
            Lead.objects.filter(
                is_archived=False,
                assigned_to__role=User.Role.EMPLOYEE,
                assigned_to__is_superuser=False,
                assigned_to__manager_id__in=manager_ids,
            )
            .values("assigned_to__manager_id")
            .annotate(total_leads=Count("id"))
        ):
            leads_counts_map[row["assigned_to__manager_id"]] = int(row["total_leads"] or 0)

        for row in (
            Call.objects.filter(
                started_at__gte=period["start_dt"],
                started_at__lt=period["end_exclusive_dt"],
                caller__role=User.Role.EMPLOYEE,
                caller__is_superuser=False,
                caller__manager_id__in=manager_ids,
            )
            .values("caller__manager_id")
            .annotate(total_calls=Count("id"))
        ):
            calls_counts_map[row["caller__manager_id"]] = int(row["total_calls"] or 0)

    for mgr in page_obj.object_list:
        total_c, active_c = caller_counts_map.get(mgr.pk, (0, 0))
        mgr.assigned_callers_count = total_c
        mgr.active_callers_count = active_c
        mgr.team_active_leads_count = leads_counts_map.get(mgr.pk, 0)
        mgr.team_calls_30d_count = calls_counts_map.get(mgr.pk, 0)

    return render(
        request,
        "webcrm/managers/list.html",
        {
            "active_nav": "managers",
            "page_obj": page_obj,
            "period": period,
            "filters": {
                "is_active": is_active_raw,
                "search": search_term,
            },
        },
    )


@crm_admin_required
def manager_create_view(request):
    """GET/POST /crm/managers/create/ — Create a new MANAGER account and optionally assign callers."""
    all_callers = list(
        User.objects.filter(role=User.Role.EMPLOYEE, is_superuser=False)
        .select_related("manager")
        .order_by("-is_active", "username", "id")
    )
    selected_caller_ids: set[int] = set()

    if request.method == "POST":
        form = ManagerCreateForm(request.POST)
        selected_caller_ids = {
            int(raw_id)
            for raw_id in request.POST.getlist("caller_ids")
            if str(raw_id).strip().isdigit()
        }
        if form.is_valid():
            cd = form.cleaned_data
            with transaction.atomic():
                manager = User(
                    username=cd["username"],
                    email=cd["email"],
                    first_name=cd["first_name"],
                    last_name=cd["last_name"],
                    phone=cd["phone"],
                    designation=cd["designation"],
                    role=User.Role.MANAGER,
                    is_active=True,
                )
                manager.set_password(cd["password"])
                manager.save()

                if selected_caller_ids:
                    User.objects.filter(
                        role=User.Role.EMPLOYEE,
                        is_superuser=False,
                        pk__in=selected_caller_ids,
                    ).update(manager=manager, updated_at=timezone.now())

            messages.success(
                request,
                f"Manager '{manager.username}' created successfully.",
            )
            return redirect("webcrm:manager-detail", pk=manager.pk)
    else:
        form = ManagerCreateForm()

    return render(
        request,
        "webcrm/managers/create.html",
        {
            "active_nav": "managers",
            "form": form,
            "all_callers": all_callers,
            "selected_caller_ids": selected_caller_ids,
        },
        status=400 if request.method == "POST" and form.errors else 200,
    )


@crm_admin_required
@require_GET_or_HEAD
def manager_detail_view(request, pk: int):
    """GET /crm/managers/<pk>/ — Manager profile, assigned callers, and Admin controls."""
    manager = _get_non_superuser_manager_or_404(pk)
    return render(
        request,
        "webcrm/managers/detail.html",
        _build_manager_detail_context(manager),
    )


@crm_admin_required
@require_POST_only
def manager_edit_view(request, pk: int):
    """POST /crm/managers/<pk>/edit/ — Update a manager's profile details."""
    manager = _get_non_superuser_manager_or_404(pk)
    form = ManagerUpdateForm(request.POST, instance=manager)
    if not form.is_valid():
        err_parts = []
        for field, errs in form.errors.items():
            err_parts.append(f"{field}: {' '.join(str(e) for e in errs)}")
        messages.error(request, " | ".join(err_parts) or "Invalid manager profile data.")
        return redirect("webcrm:manager-detail", pk=manager.pk)

    cd = form.cleaned_data
    manager.first_name = cd["first_name"]
    manager.last_name = cd["last_name"]
    manager.email = cd["email"]
    manager.phone = cd["phone"]
    manager.designation = cd["designation"]
    manager.save(
        update_fields=[
            "first_name",
            "last_name",
            "email",
            "phone",
            "designation",
            "updated_at",
        ]
    )
    messages.success(request, f"Profile for manager '{manager.username}' updated.")
    return redirect("webcrm:manager-detail", pk=manager.pk)


@crm_admin_required
@require_POST_only
def manager_assign_callers_view(request, pk: int):
    """POST /crm/managers/<pk>/assign-callers/ — Atomically update the callers assigned to a manager."""
    submitted_ids = {
        int(raw_id)
        for raw_id in request.POST.getlist("caller_ids")
        if str(raw_id).strip().isdigit()
    }
    now = timezone.now()
    with transaction.atomic():
        try:
            manager = User.objects.select_for_update().get(
                pk=pk,
                role=User.Role.MANAGER,
                is_superuser=False,
            )
        except User.DoesNotExist:
            raise Http404("Manager not found.") from None

        valid_caller_ids = set(
            User.objects.filter(
                role=User.Role.EMPLOYEE,
                is_superuser=False,
                pk__in=submitted_ids,
            ).values_list("id", flat=True)
        )
        User.objects.filter(
            role=User.Role.EMPLOYEE,
            is_superuser=False,
            manager=manager,
        ).exclude(pk__in=valid_caller_ids).update(manager=None, updated_at=now)

        if valid_caller_ids:
            User.objects.filter(
                role=User.Role.EMPLOYEE,
                is_superuser=False,
                pk__in=valid_caller_ids,
            ).exclude(manager=manager).update(manager=manager, updated_at=now)

    messages.success(
        request,
        f"Updated assigned callers for manager '{manager.username}' ({len(valid_caller_ids)} assigned).",
    )
    return redirect("webcrm:manager-detail", pk=manager.pk)


@crm_admin_required
@require_POST_only
def manager_toggle_active_view(request, pk: int):
    """POST /crm/managers/<pk>/toggle-active/ — Activate or deactivate a manager account."""
    manager = _get_non_superuser_manager_or_404(pk)
    action = (request.POST.get("action") or "").strip().lower()
    if action == "deactivate":
        target_active = False
    elif action == "activate":
        target_active = True
    else:
        target_active = not manager.is_active

    manager.is_active = target_active
    manager.save(update_fields=["is_active", "updated_at"])
    if not manager.is_active:
        revoke_user_refresh_tokens(manager)
        messages.warning(
            request,
            f"Manager '{manager.username}' has been deactivated and sessions revoked.",
        )
    else:
        messages.success(
            request,
            f"Manager '{manager.username}' has been reactivated.",
        )
    return redirect("webcrm:manager-detail", pk=manager.pk)


@crm_admin_required
@require_POST_only
def manager_reset_password_view(request, pk: int):
    """POST /crm/managers/<pk>/reset-password/ — Reset a manager's password and invalidate sessions."""
    with transaction.atomic():
        try:
            manager = User.objects.select_for_update().get(
                pk=pk,
                role=User.Role.MANAGER,
                is_superuser=False,
            )
        except User.DoesNotExist:
            raise Http404("Manager not found.") from None

        payload = {
            "new_password": request.POST.get("new_password", ""),
            "confirm_password": request.POST.get("confirm_password", ""),
        }
        serializer = AdminEmployeePasswordResetSerializer(
            data=payload,
            context={"employee": manager},
        )
        if not serializer.is_valid():
            err_text = _format_drf_error(DRFValidationError(serializer.errors))
            messages.error(request, err_text)
            return HttpResponse(
                render(
                    request,
                    "webcrm/managers/detail.html",
                    _build_manager_detail_context(
                        manager,
                        password_error=err_text,
                    ),
                ).content,
                status=400,
            )

        manager.set_password(serializer.validated_data["resolved_password"])
        manager.save(update_fields=["password", "updated_at"])
        revoke_user_refresh_tokens(manager)

    messages.success(
        request,
        f"Password for manager '{manager.username}' has been reset.",
    )
    return redirect("webcrm:manager-detail", pk=pk)


# ─────────────────────────────────────────────────────────────────────────────
# Partner Institutes, Courses & Fee Structures (/crm/institutes/)
# ─────────────────────────────────────────────────────────────────────────────


@crm_staff_required
@require_GET_or_HEAD
def institute_list_view(request):
    """GET /crm/institutes/ — Browse partner institutes, courses, and fee structures."""
    search = (request.GET.get("search") or "").strip()
    status_filter = (request.GET.get("status") or "").strip().lower()

    qs = Institute.objects.annotate(
        total_courses_count=Count("courses", distinct=True),
        active_courses_count=Count("courses", filter=Q(courses__is_active=True), distinct=True),
    )
    if not request.user.is_admin:
        qs = qs.filter(is_active=True)
    elif status_filter == "active":
        qs = qs.filter(is_active=True)
    elif status_filter == "inactive":
        qs = qs.filter(is_active=False)

    if search:
        qs = qs.filter(
            Q(name__icontains=search)
            | Q(code__icontains=search)
            | Q(location__icontains=search)
            | Q(courses__name__icontains=search)
            | Q(courses__stream__icontains=search)
        ).distinct()

    qs = qs.order_by("display_order", "name", "id")
    paginator = Paginator(qs, 25)
    page_obj = paginator.get_page(request.GET.get("page") or 1)

    total_institutes = Institute.objects.filter(is_active=True).count()
    total_courses = InstituteCourse.objects.filter(
        is_active=True, institute__is_active=True
    ).count()

    return render(
        request,
        "webcrm/institutes/list.html",
        {
            "active_nav": "institutes",
            "page_obj": page_obj,
            "filters": {
                "search": search,
                "status": status_filter,
            },
            "stats": {
                "active_institutes": total_institutes,
                "active_courses": total_courses,
            },
        },
    )


@crm_admin_required
def institute_create_view(request):
    """GET/POST /crm/institutes/create/ — Add a new partner institute."""
    if request.method == "POST":
        form = InstituteForm(request.POST)
        if form.is_valid():
            cd = form.cleaned_data
            institute = Institute.objects.create(
                name=cd["name"],
                code=cd.get("code") or "",
                location=cd.get("location") or "",
                description=cd.get("description") or "",
                display_order=cd.get("display_order") or 0,
                is_active=bool(cd.get("is_active", True)),
                created_by=request.user,
            )
            messages.success(
                request,
                f"Institute '{institute.name}' created. You can now add courses and fee structures below.",
            )
            return redirect("webcrm:institute-detail", pk=institute.pk)
    else:
        form = InstituteForm(initial={"is_active": True, "display_order": 0})

    return render(
        request,
        "webcrm/institutes/form.html",
        {
            "active_nav": "institutes",
            "form": form,
            "is_edit": False,
        },
    )


@crm_staff_required
@require_GET_or_HEAD
def institute_detail_view(request, pk: int):
    """GET /crm/institutes/<pk>/ — Inspect institute courses, fee structures, and manage courses."""
    qs = Institute.objects.all()
    if not request.user.is_admin:
        qs = qs.filter(is_active=True)
    institute = get_object_or_404(qs, pk=pk)

    courses_qs = institute.courses.order_by("display_order", "name", "id")
    if not request.user.is_admin:
        courses_qs = courses_qs.filter(is_active=True)
    courses = list(courses_qs)

    course_form = InstituteCourseForm(
        institute=institute,
        initial={"is_active": True, "display_order": 0},
    )
    return render(
        request,
        "webcrm/institutes/detail.html",
        {
            "active_nav": "institutes",
            "institute": institute,
            "courses": courses,
            "course_form": course_form,
        },
    )


@crm_admin_required
def institute_edit_view(request, pk: int):
    """GET/POST /crm/institutes/<pk>/edit/ — Edit institute details."""
    institute = get_object_or_404(Institute, pk=pk)
    if request.method == "POST":
        form = InstituteForm(request.POST, instance=institute)
        if form.is_valid():
            cd = form.cleaned_data
            institute.name = cd["name"]
            institute.code = cd.get("code") or ""
            institute.location = cd.get("location") or ""
            institute.description = cd.get("description") or ""
            institute.display_order = cd.get("display_order") or 0
            institute.is_active = bool(cd.get("is_active", False))
            institute.save()
            messages.success(request, f"Updated institute '{institute.name}'.")
            return redirect("webcrm:institute-detail", pk=institute.pk)
    else:
        form = InstituteForm(
            instance=institute,
            initial={
                "name": institute.name,
                "code": institute.code,
                "location": institute.location,
                "description": institute.description,
                "display_order": institute.display_order,
                "is_active": institute.is_active,
            },
        )

    return render(
        request,
        "webcrm/institutes/form.html",
        {
            "active_nav": "institutes",
            "form": form,
            "institute": institute,
            "is_edit": True,
        },
    )


@crm_admin_required
@require_POST_only
def institute_toggle_active_view(request, pk: int):
    """POST /crm/institutes/<pk>/toggle-active/ — Activate or deactivate an institute."""
    institute = get_object_or_404(Institute, pk=pk)
    institute.is_active = not institute.is_active
    institute.save(update_fields=["is_active", "updated_at"])
    state_label = "activated" if institute.is_active else "deactivated"
    messages.success(request, f"Institute '{institute.name}' {state_label}.")
    return redirect(_safe_next_url(request, default_name="webcrm:institute-list"))


@crm_admin_required
@require_POST_only
def institute_delete_view(request, pk: int):
    """POST /crm/institutes/<pk>/delete/ — Permanently delete an institute and its courses."""
    institute = get_object_or_404(Institute, pk=pk)
    name = institute.name
    institute.delete()
    messages.success(request, f"Deleted institute '{name}' and its courses.")
    return redirect("webcrm:institute-list")


@crm_admin_required
@require_POST_only
def institute_course_create_view(request, pk: int):
    """POST /crm/institutes/<pk>/courses/add/ — Add a course and fee structure to an institute."""
    institute = get_object_or_404(Institute, pk=pk)
    form = InstituteCourseForm(request.POST, institute=institute)
    if form.is_valid():
        cd = form.cleaned_data
        course = InstituteCourse.objects.create(
            institute=institute,
            name=cd["name"],
            stream=cd.get("stream") or "",
            duration=cd.get("duration") or "",
            total_fee=cd.get("total_fee"),
            tuition_fee=cd.get("tuition_fee"),
            admission_fee=cd.get("admission_fee"),
            hostel_fee=cd.get("hostel_fee"),
            other_fee=cd.get("other_fee"),
            eligibility=cd.get("eligibility") or "",
            fee_structure_details=cd.get("fee_structure_details") or "",
            display_order=cd.get("display_order") or 0,
            is_active=bool(cd.get("is_active", True)),
        )
        messages.success(
            request,
            f"Added course '{course.name}' to '{institute.name}'.",
        )
        return redirect("webcrm:institute-detail", pk=institute.pk)

    courses = list(institute.courses.order_by("display_order", "name", "id"))
    return render(
        request,
        "webcrm/institutes/detail.html",
        {
            "active_nav": "institutes",
            "institute": institute,
            "courses": courses,
            "course_form": form,
        },
        status=400,
    )


@crm_admin_required
def institute_course_edit_view(request, pk: int):
    """GET/POST /crm/institutes/courses/<pk>/edit/ — Edit a course & its fee structure."""
    course = get_object_or_404(InstituteCourse.objects.select_related("institute"), pk=pk)
    if request.method == "POST":
        form = InstituteCourseForm(
            request.POST,
            institute=course.institute,
            instance=course,
        )
        if form.is_valid():
            cd = form.cleaned_data
            course.name = cd["name"]
            course.stream = cd.get("stream") or ""
            course.duration = cd.get("duration") or ""
            course.total_fee = cd.get("total_fee")
            course.tuition_fee = cd.get("tuition_fee")
            course.admission_fee = cd.get("admission_fee")
            course.hostel_fee = cd.get("hostel_fee")
            course.other_fee = cd.get("other_fee")
            course.eligibility = cd.get("eligibility") or ""
            course.fee_structure_details = cd.get("fee_structure_details") or ""
            course.display_order = cd.get("display_order") or 0
            course.is_active = bool(cd.get("is_active", False))
            course.save()
            messages.success(
                request,
                f"Updated course '{course.name}' under '{course.institute.name}'.",
            )
            return redirect("webcrm:institute-detail", pk=course.institute_id)
    else:
        form = InstituteCourseForm(
            institute=course.institute,
            instance=course,
            initial={
                "name": course.name,
                "stream": course.stream,
                "duration": course.duration,
                "total_fee": course.total_fee,
                "tuition_fee": course.tuition_fee,
                "admission_fee": course.admission_fee,
                "hostel_fee": course.hostel_fee,
                "other_fee": course.other_fee,
                "eligibility": course.eligibility,
                "fee_structure_details": course.fee_structure_details,
                "display_order": course.display_order,
                "is_active": course.is_active,
            },
        )

    return render(
        request,
        "webcrm/institutes/course_form.html",
        {
            "active_nav": "institutes",
            "course": course,
            "institute": course.institute,
            "form": form,
        },
    )


@crm_admin_required
@require_POST_only
def institute_course_toggle_active_view(request, pk: int):
    """POST /crm/institutes/courses/<pk>/toggle-active/ — Activate or deactivate a course."""
    course = get_object_or_404(InstituteCourse.objects.select_related("institute"), pk=pk)
    course.is_active = not course.is_active
    course.save(update_fields=["is_active", "updated_at"])
    state_label = "activated" if course.is_active else "deactivated"
    messages.success(request, f"Course '{course.name}' {state_label}.")
    return redirect("webcrm:institute-detail", pk=course.institute_id)


@crm_admin_required
@require_POST_only
def institute_course_delete_view(request, pk: int):
    """POST /crm/institutes/courses/<pk>/delete/ — Remove a course from an institute."""
    course = get_object_or_404(InstituteCourse.objects.select_related("institute"), pk=pk)
    inst_id = course.institute_id
    name = course.name
    course.delete()
    messages.success(request, f"Deleted course '{name}'.")
    return redirect("webcrm:institute-detail", pk=inst_id)


@crm_admin_required
def institute_fee_import_view(request):
    """GET/POST /crm/institutes/import/ — Bulk upload Institutes, Courses & Fee Structures via CSV/Excel."""
    import_summary = None
    initial = {}
    preselect_id = request.GET.get("institute_id")
    if preselect_id and preselect_id.isdigit():
        initial["default_institute"] = int(preselect_id)

    if request.method == "POST":
        form = InstituteFeeImportForm(request.POST, request.FILES)
        if form.is_valid():
            uploaded = form.cleaned_data["file"]
            default_institute = form.cleaned_data.get("default_institute")
            try:
                import_summary = import_fee_structure_upload(
                    uploaded,
                    actor=request.user,
                    default_institute=default_institute,
                )
                messages.success(
                    request,
                    (
                        f"Fee structure import completed: "
                        f"{import_summary.institutes_created} new institute(s), "
                        f"{import_summary.courses_created} new course(s), "
                        f"{import_summary.courses_updated} updated course(s)."
                    ),
                )
            except ImportFileError as exc:
                form.add_error("file", str(exc))
    else:
        form = InstituteFeeImportForm(initial=initial)

    return render(
        request,
        "webcrm/institutes/import.html",
        {
            "active_nav": "institutes",
            "form": form,
            "import_summary": import_summary,
        },
    )


@crm_admin_required
@require_GET_or_HEAD
def institute_fee_import_template_view(request):
    """GET /crm/institutes/import/template/ — Download sample CSV fee structure template."""
    response = HttpResponse(
        FEE_STRUCTURE_TEMPLATE_CSV.encode("utf-8-sig"),
        content_type="text/csv; charset=utf-8",
    )
    response["Content-Disposition"] = (
        'attachment; filename="iqra_institute_fee_structure_template.csv"'
    )
    return response
