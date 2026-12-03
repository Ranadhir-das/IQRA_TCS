import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  extractPhoneSuffixes,
  matchOutgoingRecording,
  parseTimestampFromFilename,
  type OutgoingCallMatchTarget,
  type ScannedAudioCandidate,
} from '../services/recordingMatcher.ts';
import {
  loadPendingCleanupUris,
  loadRecordingSyncConfig,
  loadRecordingSyncJobs,
  savePendingCleanupUris,
  saveRecordingSyncConfig,
  saveRecordingSyncJobs,
} from '../services/recordingSyncStore.ts';
import {
  mergeUniqueCleanupUris,
  pruneRecordingSyncJobs,
  verifyServerUploadReceipt,
} from '../services/recordingUploadContract.ts';
import { setSecureStoreAdapter } from '../services/secureStorage.ts';
import type { CallRecordingUploadResponse, RecordingSyncJob } from '../types/index.ts';

function createMemoryStore() {
  const map = new Map<string, string>();
  return {
    async getItemAsync(key: string) {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    async setItemAsync(key: string, value: string) {
      map.set(key, value);
    },
    async deleteItemAsync(key: string) {
      map.delete(key);
    },
  };
}

test('Phase 8: OEM filename timestamp parser and phone suffix normalization', () => {
  const { last10, last8 } = extractPhoneSuffixes('+91 98765-43210');
  assert.equal(last10, '9876543210');
  assert.equal(last8, '76543210');

  const samsungTs = parseTimestampFromFilename('Call recording +919876543210_261203_143522.m4a');
  assert.ok(samsungTs !== null && Number.isFinite(samsungTs));

  const xiaomiTs = parseTimestampFromFilename('Rohan(00919876543210)_20261203143522.mp3');
  assert.ok(xiaomiTs !== null && Number.isFinite(xiaomiTs));
});

test('Phase 8: Outgoing call matcher picks exact phone+time+duration match and prefers SAF', () => {
  const startIso = '2026-12-03T10:00:00.000Z';
  const endIso = '2026-12-03T10:01:35.000Z';
  const endMs = Date.parse(endIso);

  const target: OutgoingCallMatchTarget = {
    callId: 401,
    leadName: 'Rohan Verma',
    leadPhone: '+919876543210',
    startedAtIso: startIso,
    endedAtIso: endIso,
    durationSeconds: 95,
  };

  const candidates: ScannedAudioCandidate[] = [
    // Unrelated older call outside window
    {
      uri: 'content://media/external/audio/media/10',
      name: 'Call_9876543210_old.m4a',
      size: 120_000,
      lastModifiedMs: endMs - 30 * 60 * 1000,
      mimeType: 'audio/mp4',
      durationMs: 95_000,
      relativePath: 'Recordings/Call',
      sourceKind: 'mediastore',
    },
    // MediaStore match
    {
      uri: 'content://media/external/audio/media/11',
      name: 'Call recording +919876543210.m4a',
      size: 145_000,
      lastModifiedMs: endMs + 4_000,
      mimeType: 'audio/mp4',
      durationMs: 94_000,
      relativePath: 'Recordings/Call',
      sourceKind: 'mediastore',
    },
    // Identical SAF match (should win slightly so silent delete works!)
    {
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ARecordings%2FCall/document/11',
      name: 'Call recording +919876543210.m4a',
      size: 145_000,
      lastModifiedMs: endMs + 4_000,
      mimeType: 'audio/mp4',
      durationMs: 94_000,
      relativePath: 'Call',
      sourceKind: 'saf',
    },
  ];

  const matched = matchOutgoingRecording(target, candidates);
  assert.ok(matched);
  assert.equal(matched.candidate.sourceKind, 'saf');
  assert.ok(matched.reasons.includes('phone_last10'));
  assert.ok(matched.reasons.includes('duration_exact'));

  // Claimed URIs cannot be re-matched to another call
  const claimed = new Set([candidates[1].uri, candidates[2].uri]);
  assert.equal(matchOutgoingRecording(target, candidates, claimed), null);
});

test('Phase 8: Outgoing call matcher refuses ambiguous anonymous recordings', () => {
  const endMs = Date.parse('2026-12-03T10:02:00.000Z');
  const target: OutgoingCallMatchTarget = {
    callId: 402,
    leadName: 'Meera Nair',
    leadPhone: '9123456789',
    startedAtIso: '2026-12-03T10:01:00.000Z',
    endedAtIso: '2026-12-03T10:02:00.000Z',
    durationSeconds: 60,
  };

  const candidates: ScannedAudioCandidate[] = [
    {
      uri: 'content://media/external/audio/media/21',
      name: 'REC_001.m4a',
      size: 80_000,
      lastModifiedMs: endMs + 5_000,
      mimeType: 'audio/mp4',
      durationMs: 60_000,
      relativePath: 'Recordings/Call',
      sourceKind: 'mediastore',
    },
    {
      uri: 'content://media/external/audio/media/22',
      name: 'REC_002.m4a',
      size: 81_000,
      lastModifiedMs: endMs + 6_000,
      mimeType: 'audio/mp4',
      durationMs: 61_000,
      relativePath: 'Recordings/Call',
      sourceKind: 'mediastore',
    },
  ];

  assert.equal(matchOutgoingRecording(target, candidates), null);
});

test('Phase 8: Strict SHA-256 + byte size receipt gate protects phone files before deletion', () => {
  const sha = 'a'.repeat(64);
  const transcodedSha = 'b'.repeat(64);

  const validTranscodedReceipt: CallRecordingUploadResponse = {
    call_id: 501,
    has_recording: true,
    original_filename: 'call_501.amr',
    original_format: 'amr',
    content_type: 'audio/mp4',
    source_type: 'OEM_AUTO_SYNC',
    duration_seconds: 80,
    uploaded_file_size: 42_000,
    file_size: 51_200, // Server transcoded AMR -> M4A (different stored size, exact uploaded size!)
    source_sha256: sha,
    sha256: transcodedSha,
    transcoded: true,
    created_at: '2026-12-03T10:05:00Z',
  };

  // Exact match passes even when server transcoded stored bytes
  const ok = verifyServerUploadReceipt(
    { callId: 501, stagedSize: 42_000, stagedSha256: sha },
    validTranscodedReceipt
  );
  assert.equal(ok.verified, true);

  // Wrong call ID must NEVER authorize local deletion
  assert.equal(
    verifyServerUploadReceipt(
      { callId: 999, stagedSize: 42_000, stagedSha256: sha },
      validTranscodedReceipt
    ).verified,
    false
  );

  // Wrong byte count must NEVER authorize local deletion
  assert.equal(
    verifyServerUploadReceipt(
      { callId: 501, stagedSize: 41_999, stagedSha256: sha },
      validTranscodedReceipt
    ).verified,
    false
  );

  // Wrong SHA-256 must NEVER authorize local deletion
  assert.equal(
    verifyServerUploadReceipt(
      { callId: 501, stagedSize: 42_000, stagedSha256: 'c'.repeat(64) },
      validTranscodedReceipt
    ).verified,
    false
  );
});

test('Phase 8: Per-user store defaults deleteAfterSync=true and isolates cleanup queues', async () => {
  setSecureStoreAdapter(createMemoryStore());
  try {
    const cfg1 = await loadRecordingSyncConfig(10);
    assert.equal(cfg1.autoSyncEnabled, true);
    assert.equal(cfg1.deleteAfterSync, true);

    await saveRecordingSyncConfig(10, {
      ...cfg1,
      folderUri: 'content://tree/call',
      folderName: 'Call',
      folderWritable: true,
    });
    const cfg2 = await loadRecordingSyncConfig(20);
    assert.equal(cfg2.folderUri, null);

    const job: RecordingSyncJob = {
      callId: 77,
      leadId: 12,
      leadName: 'Arjun Roy',
      leadPhone: '9988776655',
      startedAtIso: '2026-12-03T10:00:00Z',
      endedAtIso: '2026-12-03T10:01:00Z',
      durationSeconds: 60,
      status: 'pending',
      attempts: 0,
      deviceCleanupState: 'pending',
      createdAtIso: '2026-12-03T10:01:05Z',
      updatedAtIso: '2026-12-03T10:01:05Z',
    };
    await saveRecordingSyncJobs(10, [job]);
    assert.equal((await loadRecordingSyncJobs(10)).length, 1);
    assert.equal((await loadRecordingSyncJobs(20)).length, 0);

    await savePendingCleanupUris(10, ['content://media/1', 'content://media/2']);
    const afterRemoval = mergeUniqueCleanupUris(
      await loadPendingCleanupUris(10),
      ['content://media/3'],
      new Set(['content://media/1'])
    );
    assert.deepEqual(afterRemoval, ['content://media/2', 'content://media/3']);

    // Queue pruning keeps pending jobs ahead of old finished jobs
    const manyJobs: RecordingSyncJob[] = [
      ...Array.from({ length: 30 }, (_, i) => ({
        ...job,
        callId: i + 1,
        status: 'uploaded' as const,
        updatedAtIso: `2026-12-03T09:${String(i).padStart(2, '0')}:00Z`,
      })),
      { ...job, callId: 999, status: 'pending' as const },
    ];
    const pruned = pruneRecordingSyncJobs(manyJobs, 10);
    assert.equal(pruned.length, 10);
    assert.equal(pruned[0].callId, 999);
  } finally {
    setSecureStoreAdapter(null);
  }
});

test('Phase 8: App manifest strictly blocks READ_CALL_LOG (no incoming call scanning)', () => {
  const appJsonPath = path.resolve(import.meta.dirname, '../../app.json');
  const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
  const perms: string[] = appJson.expo.android.permissions ?? [];
  const blocked: string[] = appJson.expo.android.blockedPermissions ?? [];

  assert.ok(perms.includes('android.permission.READ_MEDIA_AUDIO'));
  assert.ok(!perms.includes('android.permission.READ_CALL_LOG'));
  assert.ok(blocked.includes('android.permission.READ_CALL_LOG'));
  assert.ok(blocked.includes('android.permission.WRITE_CALL_LOG'));
});
