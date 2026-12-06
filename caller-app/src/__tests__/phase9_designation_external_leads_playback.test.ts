import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearSessionTokens,
  setAccessToken,
} from '../services/api.ts';
import { fetchMyCallHistory } from '../services/calls.ts';
import {
  buildAssignedLeadsQueryString,
  createExternalLead,
  getLastLeadMutationAt,
  sanitizeEmployeeLead,
} from '../services/leads.ts';
import {
  buildCallRecordingStreamUrl,
  clampSeekPositionMs,
  formatPlaybackMs,
  nextPlaybackRate,
  playCallRecordingFromServer,
  setRecordingPlaybackAdapter,
  stopCallRecording,
  type RecordingPlaybackAdapter,
} from '../services/recordingPlayback.ts';
import {
  setSecureStoreAdapter,
  setStoredRefreshToken,
} from '../services/secureStorage.ts';
import { getDesignationBadgeTheme } from '../utils/designation.ts';

function createMemoryStore() {
  const map = new Map<string, string>();
  return {
    async getItemAsync(key: string) {
      return map.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string) {
      map.set(key, value);
    },
    async deleteItemAsync(key: string) {
      map.delete(key);
    },
  };
}

test('Phase 9: Designation badge renders colored designation without role labels', () => {
  const counselorLight = getDesignationBadgeTheme('Counseler', 'monika', 'light');
  assert.equal(counselorLight.label, 'Counseler');
  assert.ok(counselorLight.bg.startsWith('#'));
  assert.ok(counselorLight.text.startsWith('#'));
  assert.ok(counselorLight.dot.startsWith('#'));
  assert.notEqual(counselorLight.label.toLowerCase(), 'employee');
  assert.notEqual(counselorLight.label.toLowerCase(), 'manager');

  const leadDark = getDesignationBadgeTheme('Senior Admission Lead', 'rahul', 'dark');
  assert.equal(leadDark.label, 'Senior Admission Lead');
  assert.notEqual(leadDark.bg, counselorLight.bg);

  // Blank designation falls back to @username, never role
  const fallback = getDesignationBadgeTheme('   ', 'caller_01', 'light');
  assert.equal(fallback.label, '@caller_01');
});

test('Phase 9: External lead creation, sanitization, and source query filtering', async () => {
  const originalFetch = globalThis.fetch;
  setSecureStoreAdapter(createMemoryStore());
  await clearSessionTokens();
  setAccessToken('caller-access-token');

  try {
    // Query string includes source filter for CRM/EXTERNAL
    assert.equal(
      buildAssignedLeadsQueryString({ page: 1, page_size: 20, source: 'EXTERNAL' }),
      '?page=1&page_size=20&source=EXTERNAL'
    );
    assert.equal(
      buildAssignedLeadsQueryString({ page: 2, status: 'NEW', source: 'CRM' }),
      '?page=2&page_size=20&status=NEW&source=CRM'
    );

    // Client-side validation rejects blank name and short phone
    await assert.rejects(
      () => createExternalLead({ name: '   ', phone: '9876543210' }),
      /Student name is required/
    );
    await assert.rejects(
      () => createExternalLead({ name: 'Arjun', phone: '123' }),
      /at least 6 digits/
    );

    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 901,
          name: 'Arjun Das',
          phone: '9876543210',
          alternate_phone: '',
          email: 'arjun@example.com',
          course_interest: 'MBBS',
          enquiry_details: 'Walk-in referral',
          status: 'NEW',
          source: 'EXTERNAL',
          is_external: true,
          internal_notes: 'should-be-stripped',
          created_at: '2026-12-06T12:00:00Z',
          updated_at: '2026-12-06T12:00:00Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const beforeMutation = getLastLeadMutationAt();
    const created = await createExternalLead({
      name: '  Arjun Das  ',
      phone: ' 9876543210 ',
      email: ' arjun@example.com ',
      course_interest: ' MBBS ',
      enquiry_details: ' Walk-in referral ',
    });

    assert.ok(capturedUrl.endsWith('/leads/external/'));
    assert.equal(capturedBody.name, 'Arjun Das');
    assert.equal(capturedBody.phone, '9876543210');
    assert.equal(created.id, 901);
    assert.equal(created.source, 'EXTERNAL');
    assert.equal(created.is_external, true);
    assert.equal('internal_notes' in created, false);
    assert.ok(getLastLeadMutationAt() >= beforeMutation);

    const crmLead = sanitizeEmployeeLead({
      id: 902,
      name: 'CRM Student',
      phone: '9123456789',
      status: 'CONTACTED',
      source: 'CRM',
    });
    assert.equal(crmLead.source, 'CRM');
    assert.equal(crmLead.is_external, false);
  } finally {
    globalThis.fetch = originalFetch;
    await clearSessionTokens();
    setSecureStoreAdapter(null);
  }
});

test('Phase 9: Call history preserves has_recording and playback stream utilities work accurately', async () => {
  const originalFetch = globalThis.fetch;
  setSecureStoreAdapter(createMemoryStore());
  await clearSessionTokens();
  setAccessToken('caller-access-token');

  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          count: 2,
          next: null,
          previous: null,
          results: [
            {
              id: 55,
              lead_id: 901,
              lead_name: 'Arjun Das',
              caller_username_snapshot: 'monika',
              caller_name_snapshot: 'Monika Baidya',
              outcome_code_snapshot: 'CONNECTED',
              outcome_label_snapshot: 'Connected',
              started_at: '2026-12-06T12:10:00Z',
              ended_at: '2026-12-06T12:11:35Z',
              duration_seconds: 95,
              employee_notes: 'Discussed fees',
              has_recording: true,
              recording_duration_seconds: 94,
              created_at: '2026-12-06T12:11:40Z',
            },
            {
              id: 54,
              lead_id: 901,
              lead_name: 'Arjun Das',
              caller_username_snapshot: 'monika',
              caller_name_snapshot: 'Monika Baidya',
              outcome_code_snapshot: 'NO_ANSWER',
              outcome_label_snapshot: 'No Answer',
              started_at: '2026-12-06T11:00:00Z',
              ended_at: '2026-12-06T11:00:10Z',
              duration_seconds: 10,
              employee_notes: '',
              has_recording: false,
              recording_duration_seconds: null,
              created_at: '2026-12-06T11:00:12Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const page = await fetchMyCallHistory({ lead_id: 901 });
    assert.equal(page.results.length, 2);
    assert.equal(page.results[0].has_recording, true);
    assert.equal(page.results[0].recording_duration_seconds, 94);
    assert.equal(page.results[1].has_recording, false);
    assert.equal(page.results[1].recording_duration_seconds, null);

    // Playback URL & formatting helpers
    assert.equal(
      buildCallRecordingStreamUrl(55, 'https://iqracentral.com/api/v1/'),
      'https://iqracentral.com/api/v1/calls/55/recording/stream/'
    );
    assert.equal(formatPlaybackMs(0), '00:00');
    assert.equal(formatPlaybackMs(95_000), '01:35');
    assert.equal(formatPlaybackMs(3_665_000), '1:01:05');
    assert.equal(clampSeekPositionMs(-5_000, 95_000), 0);
    assert.equal(clampSeekPositionMs(120_000, 95_000), 95_000);
    assert.equal(clampSeekPositionMs(42_500, 95_000), 42_500);
    assert.equal(nextPlaybackRate(1), 1.25);
    assert.equal(nextPlaybackRate(1.25), 1.5);
    assert.equal(nextPlaybackRate(1.5), 2);
    assert.equal(nextPlaybackRate(2), 1);

    // Native playback adapter: retries once after 401 token refresh and maps 404 cleanly
    await setStoredRefreshToken('valid-refresh-token');
    globalThis.fetch = async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/auth/refresh/')) {
        return new Response(
          JSON.stringify({ access: 'refreshed-token-2', refresh: 'rotated-refresh-2' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const seenTokens: string[] = [];
    let stoppedCount = 0;
    const mockAdapter: RecordingPlaybackAdapter = {
      async startRecordingPlayback(opts) {
        seenTokens.push(opts.bearerToken);
        if (opts.bearerToken === 'caller-access-token') {
          return { ok: false, statusCode: 401, error: 'Token expired' };
        }
        if (opts.callId === 404) {
          return { ok: false, statusCode: 404, error: 'Not found' };
        }
        return {
          ok: true,
          statusCode: 200,
          active: true,
          callId: opts.callId,
          isPlaying: true,
          isBuffering: false,
          positionMs: 0,
          durationMs: 94_000,
          playbackRate: 1,
          didJustFinish: false,
        };
      },
      async pauseRecordingPlayback() {
        return { active: true, callId: 55, isPlaying: false, isBuffering: false, positionMs: 1200, durationMs: 94000, playbackRate: 1, didJustFinish: false };
      },
      async resumeRecordingPlayback() {
        return { active: true, callId: 55, isPlaying: true, isBuffering: false, positionMs: 1200, durationMs: 94000, playbackRate: 1, didJustFinish: false };
      },
      async seekRecordingPlayback(pos) {
        return { active: true, callId: 55, isPlaying: true, isBuffering: false, positionMs: pos, durationMs: 94000, playbackRate: 1, didJustFinish: false };
      },
      async setRecordingPlaybackRate(rate) {
        return { active: true, callId: 55, isPlaying: true, isBuffering: false, positionMs: 1200, durationMs: 94000, playbackRate: rate, didJustFinish: false };
      },
      async getRecordingPlaybackState() {
        return { active: true, callId: 55, isPlaying: true, isBuffering: false, positionMs: 2500, durationMs: 94000, playbackRate: 1, didJustFinish: false };
      },
      async stopRecordingPlayback() {
        stoppedCount += 1;
        return true;
      },
    };
    setRecordingPlaybackAdapter(mockAdapter);

    const outcome = await playCallRecordingFromServer(55);
    assert.equal(outcome.ok, true);
    assert.deepEqual(seenTokens, ['caller-access-token', 'refreshed-token-2']);
    assert.equal(outcome.state.durationMs, 94_000);

    const missingOutcome = await playCallRecordingFromServer(404);
    assert.equal(missingOutcome.ok, false);
    assert.match(missingOutcome.error || '', /no longer available/);

    await stopCallRecording();
    assert.equal(stoppedCount, 1);
  } finally {
    setRecordingPlaybackAdapter(null);
    globalThis.fetch = originalFetch;
    await clearSessionTokens();
    setSecureStoreAdapter(null);
  }
});
