"""Service functions for uploading, validating, and publishing IQRA TCS Android APKs."""

from __future__ import annotations

from pathlib import Path

from django.core.exceptions import ValidationError
from django.core.files import File
from django.db import transaction
from django.utils import timezone

from apps.accounts.models import User

from .apk_inspector import EXPECTED_ANDROID_PACKAGE, inspect_uploaded_apk
from .models import AppRelease


def parse_release_notes_text(raw_notes: str | list[str] | None) -> list[str]:
    if raw_notes is None:
        return []
    if isinstance(raw_notes, list):
        items = [str(item).strip() for item in raw_notes]
    else:
        items = [
            line.strip().lstrip("•*-").strip()
            for line in str(raw_notes).splitlines()
        ]
    cleaned = [item[:500] for item in items if item]
    return cleaned[:30]


def create_app_release_from_apk(
    *,
    apk_file,
    actor: User | None = None,
    minimum_version_code: int | None = None,
    mandatory: bool = False,
    release_notes: str | list[str] | None = None,
    publish_now: bool = True,
    require_v2_signature: bool = True,
) -> AppRelease:
    """Inspect an uploaded APK, verify package & signature, and persist AppRelease."""
    inspected = inspect_uploaded_apk(
        apk_file,
        expected_package=EXPECTED_ANDROID_PACKAGE,
        require_v2_signature=require_v2_signature,
    )

    if AppRelease.objects.filter(version_code=inspected.version_code).exists():
        raise ValidationError(
            f"Build number (versionCode) {inspected.version_code} already exists. "
            "Increment android versionCode before uploading a newer release."
        )

    resolved_min_code = (
        int(minimum_version_code)
        if minimum_version_code is not None
        else 1
    )
    if resolved_min_code < 1 or resolved_min_code > inspected.version_code:
        raise ValidationError(
            f"Minimum supported build number must be between 1 and {inspected.version_code}."
        )

    notes_list = parse_release_notes_text(release_notes)

    with transaction.atomic():
        if publish_now:
            AppRelease.objects.select_for_update().filter(is_published=True).update(
                is_published=False,
                updated_at=timezone.now(),
            )

        apk_file.seek(0)
        django_file = apk_file if isinstance(apk_file, File) else File(apk_file, name=Path(getattr(apk_file, "name", "app-release.apk")).name)

        release = AppRelease(
            version_name=inspected.version_name,
            version_code=inspected.version_code,
            minimum_version_code=resolved_min_code,
            package_name=inspected.package_name,
            min_sdk_version=inspected.min_sdk_version,
            target_sdk_version=inspected.target_sdk_version,
            sha256=inspected.sha256,
            file_size_bytes=inspected.file_size_bytes,
            mandatory=bool(mandatory),
            release_notes=notes_list,
            is_published=bool(publish_now),
            published_at=timezone.now() if publish_now else None,
            uploaded_by=actor if actor and getattr(actor, "pk", None) else None,
        )
        release.apk_file.save(
            f"iqra-tcs-v{inspected.version_code}.apk",
            django_file,
            save=False,
        )
        release.full_clean()
        release.save()

    return release


def get_published_release() -> AppRelease | None:
    """Return the active published release if its APK file exists on disk."""
    release = AppRelease.objects.filter(is_published=True).first()
    if release is None or not release.apk_file:
        return None
    try:
        apk_path = Path(release.apk_file.path)
    except Exception:
        return None
    if not apk_path.is_file() or apk_path.stat().st_size <= 0:
        return None
    return release
