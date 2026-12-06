"""Comprehensive tests for IQRA TCS private call recording upload, storage, and Admin CRM playback."""

from __future__ import annotations

import hashlib
import shutil
import tempfile
import uuid
from datetime import timedelta
from pathlib import Path

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.calls.audio_utils import validate_audio_header
from apps.calls.models import Call, CallOutcome, CallRecording
from apps.calls.recording_storage import call_recording_storage
from apps.leads.models import Lead


# Valid minimal audio container payloads (strict magic-byte compliant)
VALID_M4A_BYTES = b"\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A mp42isom" + (b"\x00" * 64)
ALT_M4A_BYTES = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41" + (b"\x11" * 80)
VALID_MP3_BYTES = b"ID3\x03\x00\x00\x00\x00\x00\x20" + (b"\xff\xfb\x90\x00" * 20)
VALID_WAV_BYTES = b"RIFF\x24\x00\x00\x00WAVEfmt " + (b"\x00" * 40)
VALID_AMR_BYTES = b"#!AMR\n" + (b"\x3c\x55\xaa\x01" * 16)


class CallRecordingFeatureTests(TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp(prefix="iqra_call_rec_test_")
        self.override = override_settings(
            CALL_RECORDINGS_ROOT=Path(self.temp_dir),
            CALL_RECORDING_MAX_FILE_SIZE=5 * 1024 * 1024,
        )
        self.override.enable()
        self.addCleanup(self._cleanup_storage)

        self.api_client = APIClient()
        self.web_client = Client()

        self.employee = User.objects.create_user(
            username="rec_caller_1",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Aisha",
            last_name="Khan",
        )
        self.other_employee = User.objects.create_user(
            username="rec_caller_2",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            first_name="Bilal",
            last_name="Ahmed",
        )
        self.inactive_employee = User.objects.create_user(
            username="rec_caller_inactive",
            password="StrongPassword123!",
            role=User.Role.EMPLOYEE,
            is_active=False,
        )
        self.admin = User.objects.create_user(
            username="rec_admin",
            password="StrongPassword123!",
            role=User.Role.ADMIN,
            is_staff=True,
        )
        self.lead = Lead.objects.create(
            name="Rohan Verma",
            phone="9876543210",
            assigned_to=self.employee,
        )
        self.outcome = CallOutcome.objects.create(
            code="REC_CONNECTED",
            label="Connected",
            display_order=1,
        )
        now = timezone.now().replace(microsecond=0)
        self.call = Call.objects.create(
            lead=self.lead,
            caller=self.employee,
            client_event_id=uuid.uuid4(),
            outcome=self.outcome,
            started_at=now - timedelta(seconds=95),
            ended_at=now,
            duration_seconds=95,
            request_fingerprint="b" * 64,
            employee_notes="Discussed admission eligibility.",
        )

    def _cleanup_storage(self):
        self.override.disable()
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def _upload(self, call_id: int, data: bytes, filename: str = "call_9876543210.m4a", **extra):
        file_obj = SimpleUploadedFile(filename, data, content_type="audio/mp4")
        payload = {"recording": file_obj, **extra}
        return self.api_client.post(
            reverse("call-recording", args=[call_id]),
            payload,
            format="multipart",
        )

    def test_scope_boundary_model_has_no_ai_or_lead_scoring_fields(self):
        field_names = {f.name for f in CallRecording._meta.get_fields()}
        forbidden_tokens = ("transcript", "summary", "ai_", "sentiment", "suggestion", "score", "classification")
        for name in field_names:
            for token in forbidden_tokens:
                self.assertNotIn(token, name.lower())

    def test_private_storage_never_exposes_public_url(self):
        with self.assertRaises(ValueError):
            call_recording_storage.url("2026/12/call_1_abc.m4a")

    def test_audio_header_validation_accepts_valid_and_rejects_spoofed_payloads(self):
        self.assertTrue(validate_audio_header(".m4a", VALID_M4A_BYTES))
        self.assertTrue(validate_audio_header(".mp3", VALID_MP3_BYTES))
        self.assertTrue(validate_audio_header(".wav", VALID_WAV_BYTES))
        self.assertTrue(validate_audio_header(".amr", VALID_AMR_BYTES))
        self.assertFalse(validate_audio_header(".m4a", b"<html>not audio</html>"))
        self.assertFalse(validate_audio_header(".mp3", b"MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00"))
        self.assertFalse(validate_audio_header(".wav", b"RIFF\x24\x00\x00\x00AVI listxxxx"))

    def test_employee_uploads_recording_idempotently_and_verifies_sha256(self):
        self.api_client.force_authenticate(user=self.employee)
        expected_sha = hashlib.sha256(VALID_M4A_BYTES).hexdigest()

        # Before upload, status reports has_recording=False
        status_before = self.api_client.get(reverse("call-recording", args=[self.call.pk]))
        self.assertEqual(status_before.status_code, 200)
        self.assertFalse(status_before.data["has_recording"])

        # First upload -> HTTP 201
        res = self._upload(
            self.call.pk,
            VALID_M4A_BYTES,
            filename="Call_Rohan_9876543210.m4a",
            duration_seconds=94,
            source_type=CallRecording.SourceType.OEM_AUTO_SYNC,
        )
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data["call_id"], self.call.pk)
        self.assertTrue(res.data["has_recording"])
        self.assertEqual(res.data["uploaded_file_size"], len(VALID_M4A_BYTES))
        self.assertEqual(res.data["file_size"], len(VALID_M4A_BYTES))
        self.assertEqual(res.data["source_sha256"], expected_sha)
        self.assertEqual(res.data["sha256"], expected_sha)
        self.assertEqual(res.data["duration_seconds"], 94)

        rec = CallRecording.objects.get(call=self.call)
        stored_path = Path(self.temp_dir) / rec.audio_file.name
        self.assertTrue(stored_path.is_file())
        self.assertEqual(stored_path.read_bytes(), VALID_M4A_BYTES)

        # Call history API now includes has_recording=True
        hist = self.api_client.get(reverse("call-history-detail", args=[self.call.pk]))
        self.assertEqual(hist.status_code, 200)
        self.assertTrue(hist.data["has_recording"])

        # Exact duplicate retry -> HTTP 200 idempotent confirmation
        retry = self._upload(
            self.call.pk,
            VALID_M4A_BYTES,
            filename="Call_Rohan_9876543210.m4a",
            duration_seconds=94,
        )
        self.assertEqual(retry.status_code, 200, retry.data)
        self.assertEqual(retry.data["source_sha256"], expected_sha)
        self.assertEqual(retry.data["uploaded_file_size"], len(VALID_M4A_BYTES))
        self.assertEqual(CallRecording.objects.filter(call=self.call).count(), 1)

        # Different audio for same call -> HTTP 409 Conflict
        conflict = self._upload(self.call.pk, ALT_M4A_BYTES, filename="other.m4a")
        self.assertEqual(conflict.status_code, 409)

    def test_upload_rejects_spoofed_files_oversized_and_unauthorized_users(self):
        # Anonymous rejected
        anon = self._upload(self.call.pk, VALID_M4A_BYTES)
        self.assertEqual(anon.status_code, 401)

        # Inactive employee rejected
        self.api_client.force_authenticate(user=self.inactive_employee)
        inactive = self._upload(self.call.pk, VALID_M4A_BYTES)
        self.assertEqual(inactive.status_code, 403)

        # Admin cannot submit employee recordings
        self.api_client.force_authenticate(user=self.admin)
        admin_post = self._upload(self.call.pk, VALID_M4A_BYTES)
        self.assertEqual(admin_post.status_code, 403)

        # Other employee cannot upload to someone else's call (404 — no enumeration)
        self.api_client.force_authenticate(user=self.other_employee)
        other_post = self._upload(self.call.pk, VALID_M4A_BYTES)
        self.assertEqual(other_post.status_code, 404)
        other_get = self.api_client.get(reverse("call-recording", args=[self.call.pk]))
        self.assertEqual(other_get.status_code, 404)

        # Owning employee sending spoofed HTML renamed to .m4a -> 400
        self.api_client.force_authenticate(user=self.employee)
        bad_magic = self._upload(self.call.pk, b"<html>not valid audio bytes</html>", filename="fake.m4a")
        self.assertEqual(bad_magic.status_code, 400)
        self.assertIn("recording", bad_magic.data)

        # Unsupported extension -> 400
        bad_ext = self._upload(self.call.pk, VALID_M4A_BYTES, filename="malware.exe")
        self.assertEqual(bad_ext.status_code, 400)

        # Empty/too small -> 400
        tiny = self._upload(self.call.pk, b"1234", filename="tiny.m4a")
        self.assertEqual(tiny.status_code, 400)

        self.assertEqual(CallRecording.objects.count(), 0)

    def test_admin_crm_playback_range_streaming_download_and_access_control(self):
        # Upload valid recording as owning employee
        self.api_client.force_authenticate(user=self.employee)
        res = self._upload(self.call.pk, VALID_M4A_BYTES, filename="rohan_call.m4a", duration_seconds=95)
        self.assertEqual(res.status_code, 201)

        stream_url = reverse("webcrm:call-recording-stream", args=[self.call.pk])
        library_url = reverse("webcrm:recording-list")
        detail_url = reverse("webcrm:call-detail", args=[self.call.pk])

        # Unauthenticated redirects to CRM login
        self.assertEqual(self.web_client.get(stream_url).status_code, 302)
        self.assertEqual(self.web_client.get(library_url).status_code, 302)

        # Employee cannot access Admin Web CRM playback or recordings library
        self.web_client.force_login(self.employee)
        self.assertEqual(self.web_client.get(stream_url).status_code, 403)
        self.assertEqual(self.web_client.get(library_url).status_code, 403)

        # Admin can view recordings library, call detail player, full stream, Range 206, and download
        self.web_client.force_login(self.admin)

        lib_resp = self.web_client.get(library_url)
        self.assertEqual(lib_resp.status_code, 200)
        self.assertContains(lib_resp, "Rohan Verma")
        self.assertContains(lib_resp, stream_url)
        self.assertContains(lib_resp, "<audio")

        detail_resp = self.web_client.get(detail_url)
        self.assertEqual(detail_resp.status_code, 200)
        self.assertContains(detail_resp, stream_url)
        self.assertContains(detail_resp, "Download audio")

        full_stream = self.web_client.get(stream_url)
        self.assertEqual(full_stream.status_code, 200)
        self.assertEqual(full_stream["Accept-Ranges"], "bytes")
        self.assertEqual(full_stream["Cache-Control"], "private, no-store")
        self.assertEqual(full_stream["X-Content-Type-Options"], "nosniff")
        self.assertEqual(b"".join(full_stream.streaming_content), VALID_M4A_BYTES)

        partial = self.web_client.get(stream_url, HTTP_RANGE="bytes=0-15")
        self.assertEqual(partial.status_code, 206)
        self.assertEqual(partial["Content-Range"], f"bytes 0-15/{len(VALID_M4A_BYTES)}")
        self.assertEqual(partial["Content-Length"], "16")
        self.assertEqual(b"".join(partial.streaming_content), VALID_M4A_BYTES[:16])

        bad_range = self.web_client.get(stream_url, HTTP_RANGE="bytes=999999-")
        self.assertEqual(bad_range.status_code, 416)

        download = self.web_client.get(f"{stream_url}?download=1")
        self.assertEqual(download.status_code, 200)
        self.assertIn("attachment;", download["Content-Disposition"])
        self.assertIn(f"iqra_call_{self.call.pk}.m4a", download["Content-Disposition"])
        self.assertEqual(b"".join(download.streaming_content), VALID_M4A_BYTES)

    @override_settings(CALL_RECORDING_MAX_FILE_SIZE=10 * 1024 * 1024)
    def test_large_mp3_recording_with_spaces_exceeding_memory_threshold_uploads_cleanly(self):
        # 5.2 MB MP3 exceeds FILE_UPLOAD_MAX_MEMORY_SIZE (5 MB), exercising TemporaryUploadedFile
        large_mp3 = VALID_MP3_BYTES + (b"\x00" * (5_200_000))
        expected_sha = hashlib.sha256(large_mp3).hexdigest()

        self.api_client.force_authenticate(user=self.employee)
        res = self._upload(
            self.call.pk,
            large_mp3,
            filename="Tuhina Di-2612052037.mp3",
            duration_seconds=261,
            source_type=CallRecording.SourceType.OEM_AUTO_SYNC,
        )
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data["uploaded_file_size"], len(large_mp3))
        self.assertEqual(res.data["source_sha256"], expected_sha)
        self.assertEqual(res.data["original_filename"], "Tuhina Di-2612052037.mp3")
        self.assertEqual(res.data["content_type"], "audio/mpeg")

    def test_admin_can_delete_call_recording_only_via_web_and_api(self):
        manager = User.objects.create_user(
            username="rec_manager",
            password="StrongPassword123!",
            role=User.Role.MANAGER,
            is_active=True,
        )
        self.employee.manager = manager
        self.employee.save(update_fields=["manager"])

        # Upload recording as owning employee
        self.api_client.force_authenticate(user=self.employee)
        upload_res = self._upload(self.call.pk, VALID_M4A_BYTES, filename="delete_audio.m4a", duration_seconds=95)
        self.assertEqual(upload_res.status_code, 201)
        rec = CallRecording.objects.get(call=self.call)
        stored_path = Path(self.temp_dir) / rec.audio_file.name
        self.assertTrue(stored_path.is_file())

        web_delete_url = reverse("webcrm:call-recording-delete", args=[self.call.pk])
        api_delete_url = reverse("call-recording", args=[self.call.pk])

        # Employee & Manager are strictly forbidden (Web CRM & REST API)
        for non_admin in (self.employee, manager):
            self.web_client.force_login(non_admin)
            self.assertEqual(self.web_client.post(web_delete_url).status_code, 403)
            self.api_client.force_authenticate(user=non_admin)
            self.assertEqual(self.api_client.delete(api_delete_url).status_code, 403)

        self.assertTrue(CallRecording.objects.filter(call=self.call).exists())
        self.assertTrue(stored_path.is_file())

        # Admin Web CRM: GET returns 405, pages show delete controls, POST deletes recording + file but keeps Call
        self.web_client.force_login(self.admin)
        self.assertEqual(self.web_client.get(web_delete_url).status_code, 405)
        self.assertContains(self.web_client.get(reverse("webcrm:call-detail", args=[self.call.pk])), web_delete_url)
        self.assertContains(self.web_client.get(reverse("webcrm:recording-list")), web_delete_url)

        with self.captureOnCommitCallbacks(execute=True):
            resp = self.web_client.post(
                web_delete_url,
                {"next": reverse("webcrm:recording-list")},
            )
        self.assertEqual(resp.status_code, 302)
        self.assertEqual(resp["Location"], reverse("webcrm:recording-list"))
        self.assertFalse(CallRecording.objects.filter(call=self.call).exists())
        self.assertTrue(Call.objects.filter(pk=self.call.pk).exists())
        self.assertFalse(stored_path.exists())

        # Deleting a non-existent recording returns 404
        self.assertEqual(self.web_client.post(web_delete_url).status_code, 404)

        # Re-upload and verify Admin REST API DELETE returns 204 + cleans disk file
        self.api_client.force_authenticate(user=self.employee)
        upload_res2 = self._upload(self.call.pk, VALID_MP3_BYTES, filename="delete_audio_api.mp3", duration_seconds=60)
        self.assertEqual(upload_res2.status_code, 201)
        rec2 = CallRecording.objects.get(call=self.call)
        stored_path2 = Path(self.temp_dir) / rec2.audio_file.name
        self.assertTrue(stored_path2.is_file())

        self.api_client.force_authenticate(user=self.admin)
        with self.captureOnCommitCallbacks(execute=True):
            api_resp = self.api_client.delete(api_delete_url)
        self.assertEqual(api_resp.status_code, 204)
        self.assertFalse(CallRecording.objects.filter(call=self.call).exists())
        self.assertTrue(Call.objects.filter(pk=self.call.pk).exists())
        self.assertFalse(stored_path2.exists())
        self.assertEqual(self.api_client.delete(api_delete_url).status_code, 404)

    def test_admin_can_delete_call_record_unlinking_followups_and_cleaning_audio(self):
        from apps.followups.services import create_follow_up

        manager = User.objects.create_user(
            username="rec_manager_call_del",
            password="StrongPassword123!",
            role=User.Role.MANAGER,
            is_active=True,
        )
        self.employee.manager = manager
        self.employee.save(update_fields=["manager"])

        # Attach recording and a linked FollowUp to self.call
        self.api_client.force_authenticate(user=self.employee)
        upload_res = self._upload(self.call.pk, VALID_M4A_BYTES, filename="call_full_del.m4a", duration_seconds=95)
        self.assertEqual(upload_res.status_code, 201)
        rec = CallRecording.objects.get(call=self.call)
        stored_path = Path(self.temp_dir) / rec.audio_file.name
        self.assertTrue(stored_path.is_file())

        follow_up = create_follow_up(
            actor=self.employee,
            lead_id=self.lead.pk,
            call_id=self.call.pk,
            scheduled_at=timezone.now() + timedelta(days=1),
            notes="Follow up after deleted call",
        )
        self.assertEqual(follow_up.call_id, self.call.pk)

        web_delete_url = reverse("webcrm:call-delete", args=[self.call.pk])
        api_delete_url = reverse("call-history-detail", args=[self.call.pk])

        # Employee & Manager are strictly forbidden (Web CRM & REST API)
        for non_admin in (self.employee, manager):
            self.web_client.force_login(non_admin)
            self.assertEqual(self.web_client.post(web_delete_url).status_code, 403)
            self.api_client.force_authenticate(user=non_admin)
            self.assertEqual(self.api_client.delete(api_delete_url).status_code, 403)

        self.assertTrue(Call.objects.filter(pk=self.call.pk).exists())
        self.assertTrue(CallRecording.objects.filter(call=self.call).exists())
        self.assertTrue(stored_path.is_file())

        # Admin Web CRM: GET -> 405, buttons visible on list & detail, POST deletes Call + Recording + disk file and unlinks FollowUp
        self.web_client.force_login(self.admin)
        self.assertEqual(self.web_client.get(web_delete_url).status_code, 405)
        self.assertContains(self.web_client.get(reverse("webcrm:call-list")), web_delete_url)
        self.assertContains(self.web_client.get(reverse("webcrm:call-detail", args=[self.call.pk])), web_delete_url)

        deleted_call_pk = self.call.pk
        with self.captureOnCommitCallbacks(execute=True):
            resp = self.web_client.post(web_delete_url)
        self.assertEqual(resp.status_code, 302)
        self.assertEqual(resp["Location"], reverse("webcrm:call-list"))
        self.assertFalse(Call.objects.filter(pk=deleted_call_pk).exists())
        self.assertFalse(CallRecording.objects.filter(call_id=deleted_call_pk).exists())
        self.assertFalse(stored_path.exists())

        follow_up.refresh_from_db()
        self.assertIsNone(follow_up.call_id)
        self.assertEqual(follow_up.lead_id, self.lead.pk)
        self.assertEqual(self.web_client.post(web_delete_url).status_code, 404)

        # Verify Admin REST API DELETE on a second call with recording + linked FollowUp
        now = timezone.now().replace(microsecond=0)
        call2 = Call.objects.create(
            lead=self.lead,
            caller=self.employee,
            client_event_id=uuid.uuid4(),
            outcome=self.outcome,
            started_at=now - timedelta(seconds=45),
            ended_at=now,
            duration_seconds=45,
            request_fingerprint="c" * 64,
            employee_notes="Second call for API delete",
        )
        self.api_client.force_authenticate(user=self.employee)
        upload2 = self._upload(call2.pk, VALID_WAV_BYTES, filename="call2_api_del.wav", duration_seconds=45)
        self.assertEqual(upload2.status_code, 201)
        rec2 = CallRecording.objects.get(call=call2)
        stored_path2 = Path(self.temp_dir) / rec2.audio_file.name
        self.assertTrue(stored_path2.is_file())

        follow_up2 = create_follow_up(
            actor=self.employee,
            lead_id=self.lead.pk,
            call_id=call2.pk,
            scheduled_at=timezone.now() + timedelta(days=2),
            notes="Follow up on API-deleted call",
        )

        self.api_client.force_authenticate(user=self.admin)
        api_delete_url2 = reverse("call-history-detail", args=[call2.pk])
        with self.captureOnCommitCallbacks(execute=True):
            del_resp = self.api_client.delete(api_delete_url2)
        self.assertEqual(del_resp.status_code, 204)
        self.assertFalse(Call.objects.filter(pk=call2.pk).exists())
        self.assertFalse(CallRecording.objects.filter(call_id=call2.pk).exists())
        self.assertFalse(stored_path2.exists())
        follow_up2.refresh_from_db()
        self.assertIsNone(follow_up2.call_id)
        self.assertEqual(self.api_client.delete(api_delete_url2).status_code, 404)

    def test_caller_can_stream_own_call_recording_via_api_with_range_and_strict_isolation(self):
        # Upload recording as owning employee
        self.api_client.force_authenticate(user=self.employee)
        upload_res = self._upload(
            self.call.pk,
            VALID_M4A_BYTES,
            filename="caller_playback.m4a",
            duration_seconds=95,
        )
        self.assertEqual(upload_res.status_code, 201)

        # Call history API exposes has_recording=True and recording_duration_seconds
        hist_res = self.api_client.get(
            f"{reverse('call-submit')}?lead_id={self.lead.pk}"
        )
        self.assertEqual(hist_res.status_code, 200)
        call_item = hist_res.data["results"][0]
        self.assertTrue(call_item["has_recording"])
        self.assertEqual(call_item["recording_duration_seconds"], 95)

        stream_url = reverse("call-recording-stream", args=[self.call.pk])

        # Unauthenticated -> 401
        self.api_client.force_authenticate(user=None)
        self.assertEqual(self.api_client.get(stream_url).status_code, 401)

        # Inactive employee -> 403
        self.api_client.force_authenticate(user=self.inactive_employee)
        self.assertEqual(self.api_client.get(stream_url).status_code, 403)

        # Different caller -> generic 404 (no cross-caller eavesdropping)
        self.api_client.force_authenticate(user=self.other_employee)
        self.assertEqual(self.api_client.get(stream_url).status_code, 404)

        # Owning employee streams full audio with audio/* and */* Accept headers (never 406)
        self.api_client.force_authenticate(user=self.employee)
        for accept_header in ("audio/*", "*/*", "audio/mp4"):
            resp = self.api_client.get(stream_url, HTTP_ACCEPT=accept_header)
            self.assertEqual(resp.status_code, 200, f"Failed for Accept: {accept_header}")
            self.assertEqual(resp["Accept-Ranges"], "bytes")
            self.assertEqual(resp["Cache-Control"], "private, no-store")
            self.assertEqual(resp["X-Content-Type-Options"], "nosniff")
            self.assertEqual(b"".join(resp.streaming_content), VALID_M4A_BYTES)

        # Owning employee Range request -> HTTP 206 Partial Content
        partial = self.api_client.get(
            stream_url,
            HTTP_ACCEPT="audio/*",
            HTTP_RANGE="bytes=0-15",
        )
        self.assertEqual(partial.status_code, 206)
        self.assertEqual(partial["Content-Range"], f"bytes 0-15/{len(VALID_M4A_BYTES)}")
        self.assertEqual(b"".join(partial.streaming_content), VALID_M4A_BYTES[:16])

        # Admin can also stream via API
        self.api_client.force_authenticate(user=self.admin)
        admin_resp = self.api_client.get(stream_url, HTTP_ACCEPT="audio/*")
        self.assertEqual(admin_resp.status_code, 200)
        self.assertEqual(b"".join(admin_resp.streaming_content), VALID_M4A_BYTES)

        # After Admin deletes recording, caller gets 404
        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(
                self.api_client.delete(reverse("call-recording", args=[self.call.pk])).status_code,
                204,
            )
        self.api_client.force_authenticate(user=self.employee)
        self.assertEqual(self.api_client.get(stream_url).status_code, 404)
