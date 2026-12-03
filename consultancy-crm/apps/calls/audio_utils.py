"""Android OEM call recording validation and browser-playback audio normalization.

Accepts standard audio formats recorded by Samsung, Oppo, Realme, OnePlus,
Vivo, iQOO, Xiaomi, Redmi, Poco, and generic Android dialers, enforces strict
size limits and magic-byte header validation, computes cryptographic SHA-256
digests, and optionally transcodes non-HTML5 containers (AMR, AMR-WB, 3GP,
raw AAC, Opus, large WAV) into browser-playable .m4a (AAC-LC with +faststart)
when ffmpeg is installed on the server.
"""

from __future__ import annotations

import hashlib
import logging
import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from django.conf import settings

logger = logging.getLogger("apps.calls")

MIN_RECORDING_SIZE = 12
DEFAULT_MAX_RECORDING_SIZE = 30 * 1024 * 1024  # 30 MB
WAV_TRANSCODE_THRESHOLD_BYTES = 2 * 1024 * 1024  # 2 MB

ALLOWED_AUDIO_EXTENSIONS: dict[str, str] = {
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".amr": "audio/amr",
    ".awb": "audio/amr-wb",
    ".3gp": "audio/3gpp",
    ".3gpp": "audio/3gpp",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".webm": "audio/webm",
}

# Formats that Chrome/Safari/Edge HTML5 <audio> either cannot decode natively
# or cannot seek reliably without remuxing into MP4/M4A +faststart.
TRANSCODE_REQUIRED_EXTENSIONS = frozenset({".amr", ".awb", ".3gp", ".3gpp", ".aac", ".opus"})


class AudioValidationError(ValueError):
    """Raised when an uploaded call recording fails format, header, or size checks."""


@dataclass(frozen=True)
class ProcessedCallRecording:
    data: bytes
    extension: str
    content_type: str
    original_format: str
    transcoded: bool
    uploaded_file_size: int
    file_size: int
    source_sha256: str
    sha256: str
    probed_duration_seconds: int | None = None


def get_max_recording_size() -> int:
    return int(getattr(settings, "CALL_RECORDING_MAX_FILE_SIZE", DEFAULT_MAX_RECORDING_SIZE))


def infer_content_type(filename: str | None, fallback: str = "audio/mp4") -> str:
    if not filename:
        return fallback
    ext = Path(filename).suffix.lower()
    return ALLOWED_AUDIO_EXTENSIONS.get(ext, fallback)


def sanitize_original_filename(filename: str | None) -> str:
    base = Path(filename or "recording.m4a").name.strip()
    if not base:
        return "recording.m4a"
    return base[:255]


def validate_audio_header(ext: str, header: bytes) -> bool:
    """Strict magic-byte validation per supported audio container/codec."""
    if len(header) < MIN_RECORDING_SIZE:
        return False

    ext = ext.lower()
    if ext in {".m4a", ".mp4", ".3gp", ".3gpp"}:
        return header[4:8] == b"ftyp"
    if ext == ".mp3":
        if header[:3] == b"ID3":
            return True
        return header[0] == 0xFF and (header[1] & 0xE0) == 0xE0
    if ext == ".amr":
        return header.startswith(b"#!AMR\n") or header.startswith(b"#!AMR_MC1.0\n")
    if ext == ".awb":
        return header.startswith(b"#!AMR-WB\n") or header.startswith(b"#!AMR-WB_MC1.0\n")
    if ext == ".aac":
        if header[:3] == b"ID3":
            return True
        return header[0] == 0xFF and (header[1] & 0xF0) == 0xF0
    if ext == ".wav":
        return header[:4] == b"RIFF" and header[8:12] == b"WAVE"
    if ext in {".ogg", ".oga", ".opus"}:
        return header[:4] == b"OggS"
    if ext == ".webm":
        return header[:4] == b"\x1a\x45\xdf\xa3"
    return False


def _probe_duration_seconds(file_path: str) -> int | None:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        res = subprocess.run(
            [
                ffprobe,
                "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                file_path,
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            val = float(res.stdout.strip())
            if val > 0:
                return max(1, int(round(val)))
    except Exception as exc:
        logger.debug("ffprobe duration probe skipped: %s", exc)
    return None


def validate_and_process_recording(
    uploaded_file: BinaryIO,
    original_filename: str | None,
) -> ProcessedCallRecording:
    """Validate uploaded audio bytes and optionally transcode to browser-playable .m4a."""
    safe_name = sanitize_original_filename(original_filename)
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_AUDIO_EXTENSIONS:
        supported = ", ".join(sorted(ALLOWED_AUDIO_EXTENSIONS.keys()))
        raise AudioValidationError(
            f"Unsupported audio format '{ext or 'unknown'}'. Supported formats: {supported}."
        )

    max_size = get_max_recording_size()
    declared_size = getattr(uploaded_file, "size", None)
    if isinstance(declared_size, int) and declared_size > max_size:
        raise AudioValidationError(
            f"Recording exceeds the maximum allowed size of {max_size // (1024 * 1024)} MB."
        )

    uploaded_file.seek(0)
    raw_bytes = uploaded_file.read(max_size + 1)
    uploaded_file.seek(0)

    uploaded_size = len(raw_bytes)
    if uploaded_size < MIN_RECORDING_SIZE:
        raise AudioValidationError("Recording file is empty or too small to be valid audio.")
    if uploaded_size > max_size:
        raise AudioValidationError(
            f"Recording exceeds the maximum allowed size of {max_size // (1024 * 1024)} MB."
        )

    if not validate_audio_header(ext, raw_bytes[:32]):
        raise AudioValidationError(
            f"File header does not match a valid {ext} audio container."
        )

    source_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    original_format = ext.lstrip(".")

    needs_transcode = ext in TRANSCODE_REQUIRED_EXTENSIONS or (
        ext == ".wav" and uploaded_size > WAV_TRANSCODE_THRESHOLD_BYTES
    )
    ffmpeg = shutil.which("ffmpeg") if needs_transcode else None

    if not needs_transcode or not ffmpeg:
        if needs_transcode and not ffmpeg:
            logger.warning(
                "ffmpeg not available on PATH; storing %s recording without transcoding.",
                ext,
            )
        return ProcessedCallRecording(
            data=raw_bytes,
            extension=ext,
            content_type=ALLOWED_AUDIO_EXTENSIONS[ext],
            original_format=original_format,
            transcoded=False,
            uploaded_file_size=uploaded_size,
            file_size=uploaded_size,
            source_sha256=source_sha256,
            sha256=source_sha256,
            probed_duration_seconds=None,
        )

    tmp_in_path: str | None = None
    tmp_out_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp_in:
            tmp_in.write(raw_bytes)
            tmp_in_path = tmp_in.name
        with tempfile.NamedTemporaryFile(suffix=".m4a", delete=False) as tmp_out:
            tmp_out_path = tmp_out.name

        cmd = [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel", "error",
            "-i", tmp_in_path,
            "-vn",
            "-ac", "1",
            "-ar", "16000",
            "-c:a", "aac",
            "-b:a", "48k",
            "-movflags", "+faststart",
            tmp_out_path,
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
        if (
            result.returncode != 0
            or not os.path.isfile(tmp_out_path)
            or os.path.getsize(tmp_out_path) < MIN_RECORDING_SIZE
        ):
            logger.warning(
                "ffmpeg transcode failed for %s (rc=%s): %s; storing original audio.",
                ext,
                result.returncode,
                (result.stderr or "")[:300],
            )
            return ProcessedCallRecording(
                data=raw_bytes,
                extension=ext,
                content_type=ALLOWED_AUDIO_EXTENSIONS[ext],
                original_format=original_format,
                transcoded=False,
                uploaded_file_size=uploaded_size,
                file_size=uploaded_size,
                source_sha256=source_sha256,
                sha256=source_sha256,
                probed_duration_seconds=_probe_duration_seconds(tmp_in_path),
            )

        transcoded_bytes = Path(tmp_out_path).read_bytes()
        stored_sha256 = hashlib.sha256(transcoded_bytes).hexdigest()
        probed_duration = _probe_duration_seconds(tmp_out_path)
        return ProcessedCallRecording(
            data=transcoded_bytes,
            extension=".m4a",
            content_type="audio/mp4",
            original_format=original_format,
            transcoded=True,
            uploaded_file_size=uploaded_size,
            file_size=len(transcoded_bytes),
            source_sha256=source_sha256,
            sha256=stored_sha256,
            probed_duration_seconds=probed_duration,
        )
    except Exception as exc:
        logger.warning("Audio transcode error for %s: %s; keeping original audio.", ext, exc)
        return ProcessedCallRecording(
            data=raw_bytes,
            extension=ext,
            content_type=ALLOWED_AUDIO_EXTENSIONS[ext],
            original_format=original_format,
            transcoded=False,
            uploaded_file_size=uploaded_size,
            file_size=uploaded_size,
            source_sha256=source_sha256,
            sha256=source_sha256,
            probed_duration_seconds=None,
        )
    finally:
        for path in (tmp_in_path, tmp_out_path):
            if path and os.path.exists(path):
                try:
                    os.unlink(path)
                except OSError:
                    pass
