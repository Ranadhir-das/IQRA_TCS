"""Pure-Python Android APK binary manifest (AXML), signature, and SHA-256 inspector."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import struct
from typing import BinaryIO
import zipfile

from django.core.exceptions import ValidationError

EXPECTED_ANDROID_PACKAGE = "com.iqracentral.tcs.caller"

# Android AXML chunk constants
RES_XML_TYPE = 0x0003
RES_STRING_POOL_TYPE = 0x0001
RES_XML_RESOURCE_MAP_TYPE = 0x0180
RES_XML_START_ELEMENT_TYPE = 0x0102

UTF8_FLAG = 1 << 8
TYPE_STRING = 0x03
TYPE_INT_DEC = 0x10
TYPE_INT_HEX = 0x11

ATTR_MIN_SDK_RES_ID = 0x0101020C
ATTR_VERSION_CODE_RES_ID = 0x0101021B
ATTR_VERSION_NAME_RES_ID = 0x0101021C
ATTR_TARGET_SDK_RES_ID = 0x01010270

APK_SIG_BLOCK_MAGIC = b"APK Sig Block 42"


@dataclass(frozen=True)
class InspectedApkMetadata:
    package_name: str
    version_code: int
    version_name: str
    min_sdk_version: int
    target_sdk_version: int
    sha256: str
    file_size_bytes: int


def _decode_utf8_len(buf: bytes, offset: int) -> tuple[int, int]:
    first = buf[offset]
    if first & 0x80:
        second = buf[offset + 1]
        return ((first & 0x7F) << 8) | second, offset + 2
    return first, offset + 1


def _decode_utf16_len(buf: bytes, offset: int) -> tuple[int, int]:
    first = struct.unpack_from("<H", buf, offset)[0]
    if first & 0x8000:
        second = struct.unpack_from("<H", buf, offset + 2)[0]
        return ((first & 0x7FFF) << 16) | second, offset + 4
    return first, offset + 2


def _parse_string_pool(buf: bytes, chunk_offset: int, header_size: int) -> list[str]:
    string_count, _style_count, flags, strings_start, _styles_start = struct.unpack_from(
        "<IIIII", buf, chunk_offset + 8
    )
    is_utf8 = bool(flags & UTF8_FLAG)
    offsets_pos = chunk_offset + header_size
    data_start = chunk_offset + strings_start

    strings: list[str] = []
    for idx in range(string_count):
        rel_offset = struct.unpack_from("<I", buf, offsets_pos + idx * 4)[0]
        pos = data_start + rel_offset
        if is_utf8:
            _char_len, pos = _decode_utf8_len(buf, pos)
            byte_len, pos = _decode_utf8_len(buf, pos)
            strings.append(buf[pos : pos + byte_len].decode("utf-8", errors="replace"))
        else:
            char_len, pos = _decode_utf16_len(buf, pos)
            byte_len = char_len * 2
            strings.append(buf[pos : pos + byte_len].decode("utf-16-le", errors="replace"))
    return strings


def parse_binary_android_manifest(axml: bytes) -> dict[str, int | str]:
    """Extract package, versionCode, versionName, minSdk, and targetSdk from compiled AXML."""
    if len(axml) < 8:
        raise ValidationError("AndroidManifest.xml inside APK is truncated or invalid.")

    xml_type, xml_header_size, xml_total_size = struct.unpack_from("<HHI", axml, 0)
    if xml_type != RES_XML_TYPE or xml_total_size > len(axml):
        raise ValidationError("AndroidManifest.xml is not a valid compiled Android binary XML file.")

    strings: list[str] = []
    resource_ids: list[int] = []
    package_name = ""
    version_code: int | None = None
    version_name = ""
    min_sdk = 24
    target_sdk = 36

    pos = xml_header_size
    while pos + 8 <= xml_total_size:
        chunk_type, chunk_header_size, chunk_size = struct.unpack_from("<HHI", axml, pos)
        if chunk_size < 8 or pos + chunk_size > xml_total_size:
            break

        if chunk_type == RES_STRING_POOL_TYPE:
            strings = _parse_string_pool(axml, pos, chunk_header_size)
        elif chunk_type == RES_XML_RESOURCE_MAP_TYPE:
            count = (chunk_size - chunk_header_size) // 4
            resource_ids = list(
                struct.unpack_from(f"<{count}I", axml, pos + chunk_header_size)
            )
        elif chunk_type == RES_XML_START_ELEMENT_TYPE and pos + 36 <= xml_total_size:
            _ns_idx, elem_name_idx, attr_start, attr_size, attr_count = struct.unpack_from(
                "<iiHHH", axml, pos + 16
            )
            elem_name = strings[elem_name_idx] if 0 <= elem_name_idx < len(strings) else ""
            attr_base = pos + 16 + attr_start

            for i in range(attr_count):
                a_pos = attr_base + i * attr_size
                if a_pos + 20 > pos + chunk_size:
                    break
                a_ns, a_name_idx, a_raw_val, _tv_size, _res0, a_type, a_data = (
                    struct.unpack_from("<iiiHBBI", axml, a_pos)
                )
                attr_name = strings[a_name_idx] if 0 <= a_name_idx < len(strings) else ""
                res_id = (
                    resource_ids[a_name_idx]
                    if 0 <= a_name_idx < len(resource_ids)
                    else 0
                )

                str_val = ""
                if 0 <= a_raw_val < len(strings):
                    str_val = strings[a_raw_val]
                elif a_type == TYPE_STRING and 0 <= a_data < len(strings):
                    str_val = strings[a_data]

                if elem_name == "manifest":
                    if a_ns == -1 and attr_name == "package":
                        package_name = str_val.strip()
                    elif res_id == ATTR_VERSION_CODE_RES_ID or attr_name == "versionCode":
                        if a_type in (TYPE_INT_DEC, TYPE_INT_HEX):
                            version_code = int(a_data)
                    elif res_id == ATTR_VERSION_NAME_RES_ID or attr_name == "versionName":
                        version_name = str_val.strip()
                elif elem_name == "uses-sdk":
                    if res_id == ATTR_MIN_SDK_RES_ID or attr_name == "minSdkVersion":
                        if a_type in (TYPE_INT_DEC, TYPE_INT_HEX):
                            min_sdk = int(a_data)
                    elif res_id == ATTR_TARGET_SDK_RES_ID or attr_name == "targetSdkVersion":
                        if a_type in (TYPE_INT_DEC, TYPE_INT_HEX):
                            target_sdk = int(a_data)

        pos += chunk_size

    if not package_name:
        raise ValidationError("Unable to read Android package name from APK manifest.")
    if version_code is None or version_code < 1:
        raise ValidationError("Unable to read a valid positive versionCode from APK manifest.")
    if not version_name:
        raise ValidationError("Unable to read versionName from APK manifest.")

    return {
        "package_name": package_name,
        "version_code": version_code,
        "version_name": version_name,
        "min_sdk_version": min_sdk,
        "target_sdk_version": target_sdk,
    }


def _has_apk_v2_signature_block(file_obj: BinaryIO, file_size: int) -> bool:
    """Verify presence of Android APK Signature Scheme v2/v3 signing block before Central Directory."""
    tail_len = min(file_size, 65557)
    file_obj.seek(file_size - tail_len)
    tail = file_obj.read(tail_len)
    eocd_idx = tail.rfind(b"PK\x05\x06")
    if eocd_idx == -1 or eocd_idx + 20 > len(tail):
        return False
    cd_offset = struct.unpack_from("<I", tail, eocd_idx + 16)[0]
    if cd_offset < 32 or cd_offset > file_size:
        return False
    file_obj.seek(cd_offset - 16)
    return file_obj.read(16) == APK_SIG_BLOCK_MAGIC


def inspect_uploaded_apk(
    file_obj: BinaryIO,
    *,
    expected_package: str = EXPECTED_ANDROID_PACKAGE,
    require_v2_signature: bool = True,
) -> InspectedApkMetadata:
    """Validate an uploaded Android APK archive, extract manifest versions, and compute SHA-256."""
    file_obj.seek(0)
    digest = hashlib.sha256()
    total_bytes = 0
    max_bytes = 150 * 1024 * 1024  # 150 MB upper guardrail

    while True:
        chunk = file_obj.read(65536)
        if not chunk:
            break
        total_bytes += len(chunk)
        if total_bytes > max_bytes:
            raise ValidationError("APK file exceeds the 150 MB maximum size limit.")
        digest.update(chunk)

    if total_bytes < 1024:
        raise ValidationError("Uploaded APK file is empty or too small to be a valid Android package.")

    sha256_hex = digest.hexdigest()

    if require_v2_signature and not _has_apk_v2_signature_block(file_obj, total_bytes):
        raise ValidationError(
            "Uploaded APK is unsigned or missing APK Signature Scheme v2. Upload a release-signed APK."
        )

    file_obj.seek(0)
    if not zipfile.is_zipfile(file_obj):
        raise ValidationError("Uploaded file is not a valid APK archive.")

    file_obj.seek(0)
    try:
        with zipfile.ZipFile(file_obj, "r") as zf:
            names = set(zf.namelist())
            if "AndroidManifest.xml" not in names or "classes.dex" not in names:
                raise ValidationError(
                    "Invalid APK structure: AndroidManifest.xml and classes.dex are required."
                )
            manifest_bytes = zf.read("AndroidManifest.xml")
    except zipfile.BadZipFile as exc:
        raise ValidationError("Corrupted APK archive.") from exc
    finally:
        file_obj.seek(0)

    parsed = parse_binary_android_manifest(manifest_bytes)
    pkg = str(parsed["package_name"])
    if pkg != expected_package:
        raise ValidationError(
            f"APK package ID mismatch: expected '{expected_package}', got '{pkg}'."
        )

    return InspectedApkMetadata(
        package_name=pkg,
        version_code=int(parsed["version_code"]),
        version_name=str(parsed["version_name"]),
        min_sdk_version=int(parsed["min_sdk_version"]),
        target_sdk_version=int(parsed["target_sdk_version"]),
        sha256=sha256_hex,
        file_size_bytes=total_bytes,
    )
