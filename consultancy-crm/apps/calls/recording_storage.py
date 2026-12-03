"""Private, non-web-accessible filesystem storage for IQRA TCS call recordings.

Recordings are stored strictly outside STATIC_ROOT and MEDIA_ROOT so they can
never be served anonymously by Nginx or Django static handlers. Playback is
only exposed through authenticated Admin Web CRM views with HTTP Range support.
"""

from __future__ import annotations

import os
import uuid
from pathlib import Path

from django.conf import settings
from django.core.files.storage import FileSystemStorage
from django.utils import timezone


def _resolve_recordings_root() -> str:
    root = getattr(settings, "CALL_RECORDINGS_ROOT", None)
    if root:
        return str(root)
    return str(Path(settings.BASE_DIR) / "private_call_recordings")


class PrivateCallRecordingStorage(FileSystemStorage):
    """Filesystem storage rooted at settings.CALL_RECORDINGS_ROOT with no public URL."""

    def __init__(self):
        super().__init__(
            file_permissions_mode=0o640,
            directory_permissions_mode=0o750,
        )

    @property
    def base_location(self) -> str:  # type: ignore[override]
        location = _resolve_recordings_root()
        os.makedirs(location, mode=0o750, exist_ok=True)
        return location

    @property
    def location(self) -> str:  # type: ignore[override]
        return os.path.abspath(self.base_location)

    def url(self, name: str) -> str:
        raise ValueError(
            "Call recordings are private and must be streamed through authenticated CRM views."
        )


call_recording_storage = PrivateCallRecordingStorage()


def recording_upload_to(instance, filename: str) -> str:
    """Generate a traversal-safe, dated relative path for a CallRecording file."""
    now = timezone.localtime(timezone.now())
    ext = Path(filename or "").suffix.lower()
    if not ext or not ext.startswith(".") or len(ext) > 8 or not ext[1:].isalnum():
        ext = ".m4a"
    call_id = getattr(instance, "call_id", None) or "unknown"
    token = uuid.uuid4().hex
    return f"{now:%Y}/{now:%m}/call_{call_id}_{token}{ext}"
