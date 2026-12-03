"""Authenticated HTTP Range audio streaming helpers for CRM call playback."""

from __future__ import annotations

import re
from pathlib import Path

from django.http import FileResponse, Http404, HttpResponse, StreamingHttpResponse

from .audio_utils import infer_content_type
from .models import CallRecording

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def _iter_file_slice(file_obj, start: int, length: int, chunk_size: int = 64 * 1024):
    try:
        file_obj.seek(start)
        remaining = length
        while remaining > 0:
            chunk = file_obj.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
    finally:
        file_obj.close()


def _safe_download_filename(recording: CallRecording) -> str:
    ext = Path(recording.audio_file.name or "").suffix.lower()
    if not ext or not ext.startswith(".") or len(ext) > 8:
        ext = ".m4a"
    return f"iqra_call_{recording.call_id}{ext}"


def build_recording_stream_response(
    recording: CallRecording,
    request=None,
    *,
    download: bool = False,
):
    """Build an authenticated, Range-capable audio playback or download response."""
    content_type = recording.content_type or infer_content_type(recording.audio_file.name)
    try:
        file_obj = recording.audio_file.open("rb")
    except FileNotFoundError:
        raise Http404("Call recording audio file is unavailable on storage.")

    total_size = recording.file_size
    if not total_size:
        try:
            total_size = recording.audio_file.size
        except Exception:
            file_obj.seek(0, 2)
            total_size = file_obj.tell()
            file_obj.seek(0)

    disposition = (
        f'attachment; filename="{_safe_download_filename(recording)}"'
        if download
        else "inline"
    )

    range_header = (
        request.META.get("HTTP_RANGE", "").strip()
        if (request is not None and not download)
        else ""
    )
    if range_header and total_size > 0:
        match = _RANGE_RE.match(range_header)
        if match:
            start_s, end_s = match.group(1), match.group(2)
            if start_s == "" and end_s == "":
                file_obj.close()
                resp = HttpResponse(status=416)
                resp["Content-Range"] = f"bytes */{total_size}"
                return resp
            if start_s == "":
                suffix_len = int(end_s)
                if suffix_len <= 0:
                    file_obj.close()
                    resp = HttpResponse(status=416)
                    resp["Content-Range"] = f"bytes */{total_size}"
                    return resp
                start = max(0, total_size - suffix_len)
                end = total_size - 1
            else:
                start = int(start_s)
                end = int(end_s) if end_s else total_size - 1

            if start >= total_size or start > end:
                file_obj.close()
                resp = HttpResponse(status=416)
                resp["Content-Range"] = f"bytes */{total_size}"
                return resp

            end = min(end, total_size - 1)
            length = end - start + 1
            response = StreamingHttpResponse(
                _iter_file_slice(file_obj, start, length),
                status=206,
                content_type=content_type,
            )
            response["Content-Length"] = str(length)
            response["Content-Range"] = f"bytes {start}-{end}/{total_size}"
            response["Accept-Ranges"] = "bytes"
            response["Cache-Control"] = "private, no-store"
            response["X-Content-Type-Options"] = "nosniff"
            response["Content-Disposition"] = disposition
            return response

    response = FileResponse(file_obj, content_type=content_type)
    if total_size:
        response["Content-Length"] = str(total_size)
    response["Accept-Ranges"] = "bytes"
    response["Cache-Control"] = "private, no-store"
    response["X-Content-Type-Options"] = "nosniff"
    response["Content-Disposition"] = disposition
    return response
