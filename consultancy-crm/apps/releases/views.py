"""Public new-user Android Caller App download page and direct APK delivery views."""

from pathlib import Path

from django.conf import settings
from django.http import FileResponse, Http404, HttpResponse
from django.shortcuts import render
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods

from .api.views import APK_CONTENT_TYPE
from .services import get_published_release


@never_cache
@require_http_methods(["GET", "HEAD"])
def public_app_download_page(request):
    """Public landing page for new employees to download the latest published IQRA TCS APK."""
    release = get_published_release()
    return render(
        request,
        "releases/download.html",
        {
            "release": release,
        },
    )


@never_cache
@require_http_methods(["GET", "HEAD"])
def public_app_download_apk(request):
    """Stream the currently published signed Android APK to new users."""
    release = get_published_release()
    if release is None:
        raise Http404("The IQRA TCS Android app build is not published yet.")

    safe_version = "".join(
        ch for ch in release.version_name if ch.isalnum() or ch in "._-"
    ) or str(release.version_code)
    filename = f"IQRA-TCS-v{safe_version}.apk"
    apk_path = Path(release.apk_file.path)

    if getattr(settings, "APP_RELEASE_USE_X_ACCEL_REDIRECT", False):
        rel_media = release.apk_file.name.lstrip("/")
        response = HttpResponse(content_type=APK_CONTENT_TYPE)
        response["X-Accel-Redirect"] = f"{settings.MEDIA_URL}{rel_media}"
    else:
        response = FileResponse(
            apk_path.open("rb"),
            content_type=APK_CONTENT_TYPE,
        )
        response["Content-Length"] = str(apk_path.stat().st_size)

    response["Content-Disposition"] = f'attachment; filename="{filename}"'
    response["Cache-Control"] = "no-store"
    response["X-APK-SHA256"] = release.sha256
    response["X-APK-Version-Code"] = str(release.version_code)
    return response
