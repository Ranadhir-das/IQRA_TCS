"""Authenticated mobile In-App Update metadata and zero-copy APK download views."""

import json
from pathlib import Path
from urllib.parse import urlsplit

from django.conf import settings
from django.http import FileResponse, HttpResponse
from django.urls import reverse
from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.renderers import BaseRenderer, JSONRenderer
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.api.permissions import IsActiveAuthenticatedUser
from apps.releases.services import get_published_release

APK_CONTENT_TYPE = "application/vnd.android.package-archive"


class ApkBinaryRenderer(BaseRenderer):
    """Allow DRF content negotiation for Android APK Accept headers."""

    media_type = APK_CONTENT_TYPE
    format = "apk"
    charset = None
    render_style = "binary"

    def render(self, data, accepted_media_type=None, renderer_context=None):
        if data is None:
            return b""
        if isinstance(data, (bytes, bytearray)):
            return bytes(data)
        return json.dumps(data).encode("utf-8")


class OctetStreamBinaryRenderer(ApkBinaryRenderer):
    """Allow DRF content negotiation for generic binary Accept headers."""

    media_type = "application/octet-stream"
    format = "bin"


def _build_download_url(request) -> str:
    path = reverse("app-update-download")
    uri = request.build_absolute_uri(path)
    parsed = urlsplit(uri)
    # Enforce https scheme when behind reverse proxy or in non-debug production
    if not settings.DEBUG and parsed.scheme == "http":
        uri = f"https://{parsed.netloc}{parsed.path}"
    return uri


class AppUpdateMetadataView(APIView):
    """GET /api/v1/app-update/ — Return active published Android release metadata."""

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]

    def get(self, request):
        release = get_published_release()
        if release is None:
            return Response(
                {
                    "detail": (
                        "App update information is not available yet. "
                        "Contact your administrator."
                    )
                },
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
                headers={"Cache-Control": "no-store"},
            )

        download_url = _build_download_url(request)
        payload = {
            "package_name": release.package_name,
            "latest_version": release.version_name,
            "version_code": release.version_code,
            "minimum_version_code": release.minimum_version_code,
            "mandatory": release.mandatory,
            "sha256": release.sha256,
            "file_size_bytes": release.file_size_bytes,
            "download_url": download_url,
            "published_at": (
                release.published_at.isoformat() if release.published_at else None
            ),
            "release_notes": list(release.release_notes or []),
        }
        return Response(
            payload,
            status=status.HTTP_200_OK,
            headers={"Cache-Control": "no-store"},
        )


class AppUpdateDownloadView(APIView):
    """GET /api/v1/app-update/download/ — Stream verified signed APK to authenticated app."""

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]
    renderer_classes = [ApkBinaryRenderer, OctetStreamBinaryRenderer, JSONRenderer]

    def get(self, request):
        release = get_published_release()
        if release is None:
            return Response(
                {"detail": "No published APK build is currently available."},
                status=status.HTTP_404_NOT_FOUND,
                headers={"Cache-Control": "no-store"},
            )

        safe_version = "".join(
            ch for ch in release.version_name if ch.isalnum() or ch in "._-"
        ) or str(release.version_code)
        filename = f"IQRA-TCS-v{safe_version}-b{release.version_code}.apk"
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
