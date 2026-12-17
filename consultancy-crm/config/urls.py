"""IQRA TCS Calling CRM — Root URL Configuration."""

from django.conf import settings
from django.contrib import admin
from django.contrib.staticfiles.urls import staticfiles_urlpatterns
from django.db import connection
from django.http import JsonResponse
from django.urls import include, path
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods
from django.views.generic.base import RedirectView

from apps.releases.views import (
    public_app_download_apk,
    public_app_download_page,
)

admin.site.site_header = "IQRA TCS Admin"
admin.site.site_title = "IQRA TCS"
admin.site.index_title = "Administration"


@never_cache
@require_http_methods(["GET", "HEAD"])
def health_check_view(_request):
    """Lightweight liveness/readiness probe without leaking internal diagnostics."""
    try:
        connection.ensure_connection()
    except Exception:
        return JsonResponse({"status": "unavailable"}, status=503)
    return JsonResponse({"status": "ok"}, status=200)


urlpatterns = [
    path(
        "",
        RedirectView.as_view(url="/crm/", permanent=False),
        name="root-redirect",
    ),
    path(
        "favicon.ico",
        RedirectView.as_view(
            url=f"{settings.STATIC_URL}webcrm/images/favicon.ico?v=20261117",
            permanent=False,
        ),
        name="favicon",
    ),
    # Lightweight production health endpoint
    path("api/v1/health/", health_check_view, name="api-health-check"),

    # Django admin — maintenance interface only (not the IQRA web CRM interface)
    path("admin/", admin.site.urls),

    # Auth & Employee Management — Phase 1
    path("api/v1/auth/", include("apps.accounts.api.urls")),

    # Lead management — Phase 2.1
    path("api/v1/leads/", include("apps.leads.api.urls")),

    # Call submission — Phase 3.2.1
    path("api/v1/calls/", include("apps.calls.api.urls")),

    # Call outcomes — Phase 3.2.2
    path("api/v1/call-outcomes/", include("apps.calls.api.outcome_urls")),

    # Follow-ups — Phase 3.3.2
    path("api/v1/follow-ups/", include("apps.followups.api.urls")),

    # Admin dashboard & reporting — Phase 4.1
    path("api/v1/reports/", include("apps.reports.api.urls")),

    # Monthly employee peer appreciation
    path("api/v1/peer-appreciation/", include("apps.appreciation.api.urls")),

    # Mobile Caller App In-App Updates
    path("api/v1/app-update/", include("apps.releases.api.urls")),

    # Admissions & Caller Incentives
    path("api/v1/admissions/", include("apps.admissions.api.urls")),

    # Employee Stars & Points Recognition
    path("api/v1/recognition/", include("apps.recognition.api.urls")),

    # Partner Institutes, Courses & Fee Structures
    path("api/v1/institutes/", include("apps.institutes.api.urls")),

    # Public New-User App Download Page & Direct APK Link
    path("download/", public_app_download_page, name="public-app-download"),
    path("download/apk/", public_app_download_apk, name="public-app-download-apk"),
    path(
        "app/download/",
        RedirectView.as_view(url="/download/", permanent=False),
        name="public-app-download-alias",
    ),

    # Admin CRM Web Interface — Phase 4.2
    path("crm/", include(("apps.webcrm.urls", "webcrm"), namespace="webcrm")),
]

if settings.DEBUG:
    urlpatterns += staticfiles_urlpatterns()
