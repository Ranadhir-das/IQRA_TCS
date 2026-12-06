import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ApiError, setAccessToken } from '../services/api.ts';
import {
  MIN_DIALER_BACKGROUND_MS,
  abandonActiveAttemptDraft,
  clearPersistedDialerSession,
  completeCurrentCallAttempt,
  computeAutoDialerProgress,
  createAutoDialerSession,
  fetchAllEligibleAssignedLeads,
  filterAndOrderEligibleLeads,
  handleDialerAppStateTransition,
  initiateAutoDialerCallAttempt,
  loadPersistedDialerSession,
  mergeRefreshedLeadsIntoSession,
  pauseAutoDialerSession,
  resumeAutoDialerSession,
  skipCurrentDialerLead,
  stopAutoDialerSession,
} from '../services/autoDialer.ts';
import { submitCallOutcome } from '../services/calls.ts';
import {
  fetchPeerAppreciationStatus,
  isValidPeerScore,
  submitPeerAppreciationRating,
} from '../services/peerAppreciation.ts';
import {
  type SecureStoreAdapter,
  setSecureStoreAdapter,
} from '../services/secureStorage.ts';
import type { EmployeeLead, PaginatedResponse } from '../types/index.ts';
import { isValidUuid } from '../utils/idempotency.ts';

function createMemorySecureStore(): SecureStoreAdapter {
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

function makeLead(overrides: Partial<EmployeeLead> & { id: number }): EmployeeLead {
  return {
    id: overrides.id,
    name: overrides.name ?? `Lead ${overrides.id}`,
    phone: overrides.phone ?? `+9198765432${String(overrides.id).padStart(2, '0')}`,
    alternate_phone: overrides.alternate_phone ?? '',
    email: overrides.email ?? '',
    course_interest: overrides.course_interest ?? 'B.Tech',
    enquiry_details: overrides.enquiry_details ?? 'Interested in admissions',
    status: overrides.status ?? 'NEW',
    source: overrides.source ?? 'CRM',
    is_external: overrides.is_external ?? (overrides.source === 'EXTERNAL'),
    created_at: overrides.created_at ?? '2026-11-17T10:00:00Z',
    updated_at: overrides.updated_at ?? '2026-11-17T10:00:00Z',
  };
}

describe('Phase 3A — Semi-Automatic Auto Dialer Queue, Lifecycle & Crash Recovery', () => {
  beforeEach(() => {
    setSecureStoreAdapter(createMemorySecureStore());
  });

  afterEach(() => {
    setSecureStoreAdapter(null);
  });

  it('orders eligible leads by status priority (NEW -> INTERESTED -> CONTACTED) and excludes terminal/invalid leads', () => {
    const leads: EmployeeLead[] = [
      makeLead({ id: 1, status: 'CONTACTED' }),
      makeLead({ id: 2, status: 'CONVERTED' }),
      makeLead({ id: 3, status: 'INTERESTED' }),
      makeLead({ id: 4, status: 'NEW' }),
      makeLead({ id: 5, status: 'NOT_INTERESTED' }),
      makeLead({ id: 6, status: 'NEW', phone: 'invalid-phone' }),
    ];

    const eligible = filterAndOrderEligibleLeads(leads);
    assert.deepEqual(
      eligible.map((l) => l.id),
      [4, 3, 1]
    );
  });

  it('fetches across all paginated pages of assigned leads without stopping on page 1', async () => {
    const page1 = [makeLead({ id: 10, status: 'NEW' }), makeLead({ id: 11, status: 'CONTACTED' })];
    const page2 = [makeLead({ id: 12, status: 'INTERESTED' }), makeLead({ id: 13, status: 'CONVERTED' })];

    const calls: number[] = [];
    const mockFetchPage = async ({
      page,
    }: {
      page: number;
      page_size: number;
    }): Promise<PaginatedResponse<EmployeeLead>> => {
      calls.push(page);
      if (page === 1) {
        return {
          count: 4,
          next: 'https://crm.iqracentral.com/api/v1/leads/?page=2',
          previous: null,
          results: page1,
        };
      }
      return {
        count: 4,
        next: null,
        previous: 'https://crm.iqracentral.com/api/v1/leads/?page=1',
        results: page2,
      };
    };

    const { eligibleLeads, leadsById } = await fetchAllEligibleAssignedLeads({
      pageSize: 2,
      fetchPage: mockFetchPage,
    });

    assert.deepEqual(calls, [1, 2]);
    assert.deepEqual(
      eligibleLeads.map((l) => l.id),
      [10, 12, 11]
    );
    assert.equal(Object.keys(leadsById).length, 4);
  });

  it('handles start, pause, resume, skip with reason, completion, and stop transitions', () => {
    const leads = [
      makeLead({ id: 101, status: 'NEW' }),
      makeLead({ id: 102, status: 'INTERESTED' }),
      makeLead({ id: 103, status: 'CONTACTED' }),
    ];

    let session = createAutoDialerSession({
      userId: 42,
      leads,
      nowIso: '2026-11-17T12:00:00Z',
    });

    assert.equal(session.status, 'active');
    assert.equal(session.currentLeadId, 101);
    assert.deepEqual(computeAutoDialerProgress(session), {
      totalQueued: 3,
      completedCount: 0,
      skippedCount: 0,
      remainingCount: 3,
    });

    // Pause and resume
    session = pauseAutoDialerSession(session);
    assert.equal(session.status, 'paused');
    session = resumeAutoDialerSession(session);
    assert.equal(session.status, 'active');

    // Skip lead 101 with reason
    session = skipCurrentDialerLead(session, 'Student in class');
    assert.equal(session.currentLeadId, 102);
    assert.equal(session.skippedLeads.length, 1);
    assert.equal(session.skippedLeads[0].leadId, 101);
    assert.equal(session.skippedLeads[0].reason, 'Student in class');

    // Complete lead 102
    session = completeCurrentCallAttempt(
      session,
      102,
      '11111111-2222-4333-8444-555555555555'
    );
    assert.equal(session.currentLeadId, 103);
    assert.deepEqual(session.completedLeadIds, [102]);
    assert.deepEqual(computeAutoDialerProgress(session), {
      totalQueued: 3,
      completedCount: 1,
      skippedCount: 1,
      remainingCount: 1,
    });

    // Complete final lead 103 -> session automatically transitions to stopped
    session = completeCurrentCallAttempt(
      session,
      103,
      '22222222-3333-4444-8555-666666666666'
    );
    assert.equal(session.currentLeadId, null);
    assert.equal(session.status, 'stopped');

    // Explicit stop helper
    const stoppedAgain = stopAutoDialerSession(session);
    assert.equal(stoppedAgain.status, 'stopped');
  });

  it('persists UUID client_event_id before opening dialer, reuses it on retry, and isolates storage by user', async () => {
    const lead1 = makeLead({ id: 201, name: 'Riya Kapoor', phone: '+91 98765 43210' });
    const lead2 = makeLead({ id: 202, name: 'Karan Mehta', phone: '+91 98765 43211' });

    const sessionUser7 = createAutoDialerSession({
      userId: 7,
      leads: [lead1, lead2],
    });

    const openedUrls: string[] = [];
    const { session: afterDial1, draft: draft1 } = await initiateAutoDialerCallAttempt(
      sessionUser7,
      lead1,
      {
        nowIso: '2026-11-17T12:10:00.000Z',
        customLinker: {
          async openURL(url: string) {
            openedUrls.push(url);
          },
        },
      }
    );

    assert.deepEqual(openedUrls, ['tel:+919876543210']);
    assert.ok(isValidUuid(draft1.clientEventId));
    assert.equal(draft1.leadId, 201);

    // Simulate process termination & crash recovery for user 7
    const recoveredUser7 = await loadPersistedDialerSession(7);
    assert.ok(recoveredUser7);
    assert.equal(recoveredUser7.activeAttemptDraft?.clientEventId, draft1.clientEventId);
    assert.equal(recoveredUser7.activeAttemptDraft?.leadId, 201);

    // Different user (user 8) cannot see user 7's session
    const recoveredUser8 = await loadPersistedDialerSession(8);
    assert.equal(recoveredUser8, null);

    // Retrying dial for the same active draft preserves the exact same clientEventId
    const { draft: retryDraft } = await initiateAutoDialerCallAttempt(
      afterDial1,
      lead1,
      {
        customLinker: {
          async openURL() {},
        },
      }
    );
    assert.equal(retryDraft.clientEventId, draft1.clientEventId);

    // Abandoning the draft with confirmation clears the draft and advances to lead2
    const afterAbandon = abandonActiveAttemptDraft(
      afterDial1,
      'No call placed',
      true
    );
    assert.equal(afterAbandon.activeAttemptDraft, null);
    assert.equal(afterAbandon.currentLeadId, 202);

    await clearPersistedDialerSession(7);
    assert.equal(await loadPersistedDialerSession(7), null);
  });

  it('detects AppState return from background/inactive safely and computes editable suggested duration', () => {
    const lead = makeLead({ id: 301, status: 'NEW' });
    const baseSession = createAutoDialerSession({ userId: 9, leads: [lead] });
    const openedMs = Date.parse('2026-11-17T12:00:00.000Z');
    const sessionWithDraft = {
      ...baseSession,
      activeAttemptDraft: {
        clientEventId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        leadId: 301,
        leadName: lead.name,
        normalizedPhone: '+919876543210',
        dialerOpenedAtIso: new Date(openedMs).toISOString(),
        returnedToAppAtIso: null,
        suggestedDurationSeconds: null,
      },
    };

    // Transient inactive -> active flicker (< 1.2s) does NOT open outcome screen
    const briefFlicker = handleDialerAppStateTransition(
      sessionWithDraft,
      'inactive',
      'active',
      openedMs + MIN_DIALER_BACKGROUND_MS - 400
    );
    assert.equal(briefFlicker.shouldOpenOutcomeScreen, false);

    // Real return from background after 47 seconds opens outcome screen with suggestedDurationSeconds = 47
    const returned = handleDialerAppStateTransition(
      sessionWithDraft,
      'background',
      'active',
      openedMs + 47_500
    );
    assert.equal(returned.shouldOpenOutcomeScreen, true);
    assert.equal(returned.draft?.suggestedDurationSeconds, 47);
    assert.ok(returned.draft?.returnedToAppAtIso);
  });

  it('reconciles refreshed leads mid-session and warns if current lead was reassigned or archived', () => {
    const lead1 = makeLead({ id: 401, status: 'NEW' });
    const lead2 = makeLead({ id: 402, status: 'CONTACTED' });
    const lead3 = makeLead({ id: 403, status: 'INTERESTED' });

    const session = createAutoDialerSession({
      userId: 12,
      leads: [lead1, lead2],
    });
    assert.equal(session.currentLeadId, 401);

    // Admin reassigns lead 401 away and assigns lead 403
    const { session: merged, currentLeadUnavailableReason } =
      mergeRefreshedLeadsIntoSession(session, [lead2, lead3]);

    assert.ok(currentLeadUnavailableReason);
    assert.equal(merged.currentLeadId, 402);
    assert.ok(merged.queueLeadIds.includes(403));
  });

  it('submits Auto Dialer call via existing /api/v1/calls/ endpoint with preserved UUID client_event_id', async () => {
    const originalFetch = globalThis.fetch;
    setAccessToken('test-access-token');

    const capturedRequests: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headersObj = Object.fromEntries(new Headers(init?.headers).entries());
      const bodyObj = init?.body ? JSON.parse(String(init.body)) : null;
      capturedRequests.push({
        url: String(input),
        headers: headersObj,
        body: bodyObj,
      });
      return new Response(
        JSON.stringify({
          id: 9001,
          lead_id: 201,
          client_event_id: bodyObj.client_event_id,
          outcome_code_snapshot: 'CONNECTED_INTERESTED',
          outcome_label_snapshot: 'Connected — Interested',
          started_at: bodyObj.started_at,
          ended_at: bodyObj.ended_at,
          duration_seconds: 45,
          employee_notes: bodyObj.employee_notes,
          created_at: '2026-11-17T12:01:00Z',
        }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }) as typeof fetch;

    try {
      const draftUuid = '12345678-1234-4234-8234-123456789abc';
      const result = await submitCallOutcome({
        lead_id: 201,
        client_event_id: draftUuid,
        outcome_code: 'CONNECTED_INTERESTED',
        started_at: '2026-11-17T12:00:00.000+05:30',
        ended_at: '2026-11-17T12:00:45.000+05:30',
        employee_notes: 'Confirmed admission interest via Auto Dialer',
      });

      assert.equal(result.created, true);
      assert.equal(result.call.client_event_id, draftUuid);
      assert.equal(capturedRequests.length, 1);
      assert.equal(capturedRequests[0].headers['idempotency-key'], draftUuid);
    } finally {
      globalThis.fetch = originalFetch;
      setAccessToken(null);
    }
  });
});

describe('Phase 3B — Monthly Employee Peer Appreciation Service & Privacy', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setAccessToken('test-employee-jwt');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setAccessToken(null);
  });

  it('validates score range strictly as integer 1..10', () => {
    assert.equal(isValidPeerScore(1), true);
    assert.equal(isValidPeerScore(7), true);
    assert.equal(isValidPeerScore(10), true);
    assert.equal(isValidPeerScore(0), false);
    assert.equal(isValidPeerScore(11), false);
    assert.equal(isValidPeerScore(7.5), false);
    assert.equal(isValidPeerScore('8'), false);
    assert.equal(isValidPeerScore(null), false);
  });

  it('sanitizes peer appreciation status to expose only safe colleague fields and aggregate received score', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          month: '2026-10',
          month_label: 'October 2026',
          is_eligible: true,
          is_completed: false,
          has_pending: true,
          total_eligible_peers: 2,
          completed_count: 1,
          remaining_count: 1,
          pending_peers: [
            {
              id: 14,
              username: 'colleague_1',
              full_name: 'Neha Gupta',
              designation: 'Counselor',
              email: 'should_not_leak@example.com',
              phone: '9999999999',
            },
          ],
          given_reviews: [
            {
              id: 501,
              employee_id: 15,
              employee_username: 'colleague_2',
              employee_full_name: 'Vikram Rao',
              month: '2026-10',
              score: 9,
              created_at: '2026-11-17T10:00:00Z',
            },
          ],
          received_appreciation: {
            month: '2026-10',
            average_score: 8.75,
            review_count: 4,
            reviewer_names: ['hidden'],
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )) as typeof fetch;

    const status = await fetchPeerAppreciationStatus();
    assert.equal(status.month, '2026-10');
    assert.equal(status.remaining_count, 1);
    assert.equal(status.pending_peers.length, 1);
    assert.deepEqual(Object.keys(status.pending_peers[0]).sort(), [
      'designation',
      'full_name',
      'id',
      'username',
    ]);
    assert.deepEqual(Object.keys(status.received_appreciation).sort(), [
      'average_score',
      'month',
      'review_count',
    ]);
    assert.equal(status.received_appreciation.average_score, 8.75);
    assert.equal(status.received_appreciation.review_count, 4);
  });

  it('submits sequential ratings and handles duplicate/conflict responses cleanly', async () => {
    let callCount = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body));
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            id: 701,
            employee_id: body.employee_id,
            employee_username: 'colleague_1',
            employee_full_name: 'Neha Gupta',
            month: '2026-10',
            score: body.score,
            client_event_id: body.client_event_id,
            created_at: '2026-11-17T12:00:00Z',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (callCount === 2) {
        // Exact idempotent retry returns 200 OK
        return new Response(
          JSON.stringify({
            id: 701,
            employee_id: body.employee_id,
            employee_username: 'colleague_1',
            employee_full_name: 'Neha Gupta',
            month: '2026-10',
            score: body.score,
            client_event_id: body.client_event_id,
            created_at: '2026-11-17T12:00:00Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          detail:
            'A rating for this colleague has already been submitted for this month with a different score.',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const eventId = '88888888-4444-4444-8444-121212121212';
    const first = await submitPeerAppreciationRating({
      employee_id: 14,
      score: 8,
      client_event_id: eventId,
    });
    assert.equal(first.created, true);
    assert.equal(first.rating.score, 8);

    const retry = await submitPeerAppreciationRating({
      employee_id: 14,
      score: 8,
      client_event_id: eventId,
    });
    assert.equal(retry.created, false);
    assert.equal(retry.status, 200);

    await assert.rejects(
      async () => {
        await submitPeerAppreciationRating({
          employee_id: 14,
          score: 5,
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.isConflict, true);
        return true;
      }
    );
  });
});
