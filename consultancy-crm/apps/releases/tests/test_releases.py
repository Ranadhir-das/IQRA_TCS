"""Comprehensive unit & integration tests for IQRA TCS In-App Updates (apps.releases)."""

from __future__ import annotations

import hashlib
import io
from pathlib import Path
import struct
import tempfile
import zipfile

from django.core.exceptions import ValidationError
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.releases.apk_inspector import APK_SIG_BLOCK_MAGIC, inspect_uploaded_apk
from apps.releases.models import AppRelease
from apps.releases.services import create_app_release_from_apk


def _build_minimal_axml(
    *,
    package_name: str = "com.iqracentral.tcs.caller",
    version_code: int = 2,
    version_name: str = "1.0.1",
) -> bytes:
    """Build a valid minimal compiled Android binary XML (AXML) with manifest version attributes."""
    strings = ["versionCode", "versionName", "package", "manifest", package_name, version_name]
    encoded_strings = []
    offsets = []
    cur = 0
    for s in strings:
        offsets.append(cur)
        u16 = s.encode("utf-16-le")
        entry = struct.pack("<H", len(s)) + u16 + b"\x00\x00"
        encoded_strings.append(entry)
        cur += len(entry)
    string_data = b"".join(encoded_strings)
    while len(string_data) % 4 != 0:
        string_data += b"\x00"

    sp_header_size = 28
    strings_start = sp_header_size + len(strings) * 4
    sp_chunk_size = strings_start + len(string_data)
    sp_chunk = (
        struct.pack(
            "<HHIIIIII",
            0x0001,
            sp_header_size,
            sp_chunk_size,
            len(strings),
            0,
            0,
            strings_start,
            0,
        )
        + b"".join(struct.pack("<I", o) for o in offsets)
        + string_data
    )

    # Resource IDs corresponding to string indices 0 ("versionCode") and 1 ("versionName")
    res_ids = [0x0101021B, 0x0101021C]
    rm_chunk_size = 8 + len(res_ids) * 4
    rm_chunk = struct.pack("<HHI", 0x0180, 8, rm_chunk_size) + struct.pack(
        "<2I", *res_ids
    )

    # StartElement <manifest package=... android:versionCode=... android:versionName=...>
    attrs = [
        # package="com.iqracentral.tcs.caller" (ns=-1, name=2, rawVal=4, type=STRING(0x03), data=4)
        struct.pack("<iiiHBBI", -1, 2, 4, 8, 0, 0x03, 4),
        # versionCode (ns=0, name=0, rawVal=-1, type=INT_DEC(0x10), data=version_code)
        struct.pack("<iiiHBBI", 0, 0, -1, 8, 0, 0x10, version_code),
        # versionName (ns=0, name=1, rawVal=5, type=STRING(0x03), data=5)
        struct.pack("<iiiHBBI", 0, 1, 5, 8, 0, 0x03, 5),
    ]
    elem_chunk_size = 36 + len(attrs) * 20
    elem_chunk = (
        struct.pack("<HHIIiiiHHHHHH", 0x0102, 16, elem_chunk_size, 1, -1, -1, 3, 20, 20, len(attrs), 0, 0, 0)
        + b"".join(attrs)
    )

    body = sp_chunk + rm_chunk + elem_chunk
    return struct.pack("<HHI", 0x0003, 8, 8 + len(body)) + body


def build_synthetic_signed_apk(
    *,
    package_name: str = "com.iqracentral.tcs.caller",
    version_code: int = 2,
    version_name: str = "1.0.1",
    include_v2_sig: bool = True,
) -> bytes:
    """Create a synthetic ZIP APK with valid AXML, classes.dex, and optional APK Sig Block 42."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("AndroidManifest.xml", _build_minimal_axml(
            package_name=package_name,
            version_code=version_code,
            version_name=version_name,
        ))
        zf.writestr("classes.dex", b"dex\n035\x00" + b"\x00" * 1200)

    raw_zip = buf.getvalue()
    if not include_v2_sig:
        return raw_zip

    eocd_pos = raw_zip.rfind(b"PK\x05\x06")
    cd_offset = struct.unpack_from("<I", raw_zip, eocd_pos + 16)[0]
    sig_block = b"\x20\x00\x00\x00\x00\x00\x00\x00" + b"\x00" * 8 + b"\x20\x00\x00\x00\x00\x00\x00\x00" + APK_SIG_BLOCK_MAGIC
    new_cd_offset = cd_offset + len(sig_block)
    updated_eocd = (
        raw_zip[eocd_pos : eocd_pos + 16]
        + struct.pack("<I", new_cd_offset)
        + raw_zip[eocd_pos + 20 :]
    )
    return raw_zip[:cd_offset] + sig_block + raw_zip[cd_offset:eocd_pos] + updated_eocd


class AppReleaseUpdateTests(TestCase):
    def setUp(self):
        self.temp_media = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_media.cleanup)
        self.override = override_settings(MEDIA_ROOT=Path(self.temp_media.name))
        self.override.enable()
        self.addCleanup(self.override.disable)

        self.admin = User.objects.create_user(
            username="release_admin",
            password="AdminPassword123!",
            role=User.Role.ADMIN,
            is_active=True,
        )
        self.employee = User.objects.create_user(
            username="release_caller",
            password="CallerPassword123!",
            role=User.Role.EMPLOYEE,
            is_active=True,
        )
        self.api = APIClient()

    def test_inspects_synthetic_and_rejects_unsigned_or_wrong_package_apk(self):
        valid_bytes = build_synthetic_signed_apk(version_code=5, version_name="1.2.0")
        meta = inspect_uploaded_apk(io.BytesIO(valid_bytes))
        self.assertEqual(meta.package_name, "com.iqracentral.tcs.caller")
        self.assertEqual(meta.version_code, 5)
        self.assertEqual(meta.version_name, "1.2.0")
        self.assertEqual(meta.sha256, hashlib.sha256(valid_bytes).hexdigest())

        unsigned_bytes = build_synthetic_signed_apk(include_v2_sig=False)
        with self.assertRaises(ValidationError):
            inspect_uploaded_apk(io.BytesIO(unsigned_bytes))

        wrong_pkg_bytes = build_synthetic_signed_apk(package_name="com.other.app")
        with self.assertRaises(ValidationError):
            inspect_uploaded_apk(io.BytesIO(wrong_pkg_bytes))

    def test_metadata_503_when_unconfigured_and_200_with_download_when_published(self):
        unauth = self.api.get("/api/v1/app-update/")
        self.assertEqual(unauth.status_code, status.HTTP_401_UNAUTHORIZED)

        self.api.force_authenticate(user=self.employee)
        empty_res = self.api.get("/api/v1/app-update/")
        self.assertEqual(empty_res.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)

        apk_v1 = build_synthetic_signed_apk(version_code=1, version_name="1.0.0")
        rel1 = create_app_release_from_apk(
            apk_file=SimpleUploadedFile("v1.apk", apk_v1),
            actor=self.admin,
            release_notes="Initial release",
            publish_now=True,
        )

        apk_v2 = build_synthetic_signed_apk(version_code=2, version_name="1.0.1")
        rel2 = create_app_release_from_apk(
            apk_file=SimpleUploadedFile("v2.apk", apk_v2),
            actor=self.admin,
            minimum_version_code=1,
            mandatory=True,
            release_notes="Faster auto dialer\nIn-app updates",
            publish_now=True,
        )

        rel1.refresh_from_db()
        self.assertFalse(rel1.is_published)
        self.assertTrue(rel2.is_published)

        meta_res = self.api.get("/api/v1/app-update/")
        self.assertEqual(meta_res.status_code, status.HTTP_200_OK)
        self.assertEqual(meta_res["Cache-Control"], "no-store")
        data = meta_res.json()
        self.assertEqual(data["latest_version"], "1.0.1")
        self.assertEqual(data["version_code"], 2)
        self.assertTrue(data["mandatory"])
        self.assertEqual(data["sha256"], hashlib.sha256(apk_v2).hexdigest())
        self.assertEqual(data["release_notes"], ["Faster auto dialer", "In-app updates"])
        self.assertTrue(data["download_url"].endswith("/api/v1/app-update/download/"))

        dl_res = self.api.get(
            "/api/v1/app-update/download/",
            HTTP_ACCEPT="application/vnd.android.package-archive, application/octet-stream",
        )
        self.assertEqual(dl_res.status_code, status.HTTP_200_OK)
        self.assertEqual(dl_res["Content-Type"], "application/vnd.android.package-archive")
        body = b"".join(dl_res.streaming_content)
        self.assertEqual(hashlib.sha256(body).hexdigest(), rel2.sha256)

        # Unauthenticated request with Android APK Accept header must return 401 (never 406)
        self.api.force_authenticate(user=None)
        unauth_dl = self.api.get(
            "/api/v1/app-update/download/",
            HTTP_ACCEPT="application/vnd.android.package-archive, application/octet-stream",
        )
        self.assertEqual(unauth_dl.status_code, status.HTTP_401_UNAUTHORIZED)
        self.api.force_authenticate(user=self.employee)

        with override_settings(APP_RELEASE_USE_X_ACCEL_REDIRECT=True):
            accel_res = self.api.get(
                "/api/v1/app-update/download/",
                HTTP_ACCEPT="application/vnd.android.package-archive, application/octet-stream",
            )
            self.assertEqual(accel_res.status_code, status.HTTP_200_OK)
            self.assertTrue(accel_res["X-Accel-Redirect"].startswith("/media/app_releases/"))

    def test_webcrm_admin_upload_and_publish_toggle(self):
        self.client.force_login(self.admin)
        list_res = self.client.get(reverse("webcrm:app-release-list"))
        self.assertEqual(list_res.status_code, 200)

        apk_v3 = build_synthetic_signed_apk(version_code=3, version_name="1.1.0")
        upload_res = self.client.post(
            reverse("webcrm:app-release-upload"),
            {
                "apk_file": SimpleUploadedFile("iqra-v3.apk", apk_v3),
                "minimum_version_code": 2,
                "mandatory": "on",
                "publish_now": "on",
                "release_notes": "Seamless in-app updater",
            },
        )
        self.assertEqual(upload_res.status_code, 302)
        rel = AppRelease.objects.get(version_code=3)
        self.assertTrue(rel.is_published)
        self.assertTrue(rel.mandatory)
        self.assertEqual(rel.minimum_version_code, 2)

        # Public download page and direct APK download work without login for new employees
        self.client.logout()
        page_res = self.client.get(reverse("public-app-download"))
        self.assertEqual(page_res.status_code, 200)
        self.assertContains(page_res, "v1.1.0")
        self.assertContains(page_res, "Seamless in-app updater")

        apk_res = self.client.get(reverse("public-app-download-apk"))
        self.assertEqual(apk_res.status_code, 200)
        self.assertEqual(apk_res["Content-Type"], "application/vnd.android.package-archive")
        downloaded = b"".join(apk_res.streaming_content)
        self.assertEqual(hashlib.sha256(downloaded).hexdigest(), rel.sha256)
