import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  compareAutoDialerLeadPriority,
  completeCurrentCallAttempt,
  createAutoDialerSession,
  filterAndOrderEligibleLeads,
  isLeadPendingCall,
  loadPersistedDialerSession,
  markLeadCalledInSession,
  mergeRefreshedLeadsIntoSession,
  savePersistedDialerSession,
  stopAutoDialerSession,
} from '../services/autoDialer.ts';
import { sanitizeEmployeeLead } from '../services/leads.ts';
import {
  type SecureStoreAdapter,
  setSecureStoreAdapter,
} from '../services/secureStorage.ts';
import type { EmployeeLead } from '../types/index.ts';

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

function makeLead(
  overrides: Partial<EmployeeLead> & { id: number }
): EmployeeLead {
  return {
    id: overrides.id,
    name: overrides.name ?? `Lead ${overrides.id}`,
    phone:
      overrides.phone ??
      `+91987654${String(overrides.id).padStart(4, '0')}`,
    alternate_phone: overrides.alternate_phone ?? '',
    email: overrides.email ?? '',
    course_interest: overrides.course_interest ?? 'B.Tech',
    enquiry_details: overrides.enquiry_details ?? '',
    status: overrides.status ?? 'NEW',
    source: overrides.source ?? 'CRM',
    is_external: overrides.is_external ?? (overrides.source === 'EXTERNAL'),
    import_batch_id: overrides.import_batch_id ?? null,
    import_batch_name: overrides.import_batch_name ?? null,
    import_batch_created_at: overrides.import_batch_created_at ?? null,
    assigned_at: overrides.assigned_at ?? '2026-12-09T10:00:00Z',
    call_count: overrides.call_count ?? 0,
    last_called_at: overrides.last_called_at ?? null,
    is_pending_call: overrides.is_pending_call ?? true,
    created_at: overrides.created_at ?? '2026-12-09T10:00:00Z',
    updated_at: overrides.updated_at ?? '2026-12-09T10:00:00Z',
  };
}

describe('Phase 10 — Auto Dialer Pending Lead Priority, Batch Preemption & Stop-Restart Fix', () => {
  beforeEach(() => {
    setSecureStoreAdapter(createMemorySecureStore());
  });

  afterEach(() => {
    setSecureStoreAdapter(null);
  });

  it('Bug 1 fix: after calling a lead, logging outcome, and stopping session, restarting opens pending lead (never the recently called lead)', () => {
    const lead1Initial = makeLead({
      id: 101,
      name: 'Subhajit Saha',
      status: 'NEW',
      call_count: 0,
      last_called_at: null,
      is_pending_call: true,
      import_batch_id: 1,
      import_batch_name: 'Batch Alpha',
      assigned_at: '2026-12-09T09:00:00Z',
    });
    const lead2Pending = makeLead({
      id: 102,
      name: 'Pending Student',
      status: 'NEW',
      call_count: 0,
      last_called_at: null,
      is_pending_call: true,
      import_batch_id: 1,
      import_batch_name: 'Batch Alpha',
      assigned_at: '2026-12-09T09:00:00Z',
    });

    // 1. Start session -> opens lead 101 first
    let session = createAutoDialerSession({
      userId: 50,
      leads: [lead1Initial, lead2Pending],
    });
    assert.equal(session.currentLeadId, 101);

    // 2. Call lead 101 and submit call outcome -> advances to 102
    session = completeCurrentCallAttempt(
      session,
      101,
      '11111111-2222-4333-8444-555555555555'
    );
    assert.equal(session.currentLeadId, 102);

    // 3. Stop session -> currentLeadId cleared
    session = stopAutoDialerSession(session);
    assert.equal(session.status, 'stopped');
    assert.equal(session.currentLeadId, null);

    // 4. Server now reports lead 101 STILL has status='NEW', but call_count=1, is_pending_call=false
    const lead1AfterCall = makeLead({
      ...lead1Initial,
      status: 'NEW',
      call_count: 1,
      last_called_at: '2026-12-09T09:57:00Z',
      is_pending_call: false,
    });

    // 5. Start new session (default Pending Only mode) -> opens pending lead 102 ONLY (not 101!)
    const restarted = createAutoDialerSession({
      userId: 50,
      leads: [lead1AfterCall, lead2Pending],
    });
    assert.equal(restarted.status, 'active');
    assert.deepEqual(restarted.queueLeadIds, [102]);
    assert.equal(restarted.currentLeadId, 102);

    // 6. If ALL leads have been called (single-lead case from screenshot), new session has 0 pending leads
    const allCalledSession = createAutoDialerSession({
      userId: 50,
      leads: [lead1AfterCall],
    });
    assert.equal(allCalledSession.status, 'stopped');
    assert.deepEqual(allCalledSession.queueLeadIds, []);
    assert.equal(allCalledSession.currentLeadId, null);

    // 7. Even in Redial mode (includeCalledLeads: true), pending lead 102 STILL comes before called lead 101
    const redialSession = createAutoDialerSession({
      userId: 50,
      leads: [lead1AfterCall, lead2Pending],
      includeCalledLeads: true,
    });
    assert.deepEqual(redialSession.queueLeadIds, [102, 101]);
    assert.equal(redialSession.currentLeadId, 102);
  });

  it('Batch priority fix: when an old batch has pending leads and a NEW batch is assigned, new batch pending leads are called FIRST', () => {
    const oldBatchLead1 = makeLead({
      id: 10,
      name: 'Old Batch Row 1',
      status: 'NEW',
      import_batch_id: 1,
      import_batch_name: 'Old Dec 8 Batch',
      import_batch_created_at: '2026-12-08T10:00:00Z',
      assigned_at: '2026-12-08T10:00:00Z',
    });
    const oldBatchLead2 = makeLead({
      id: 11,
      name: 'Old Batch Row 2',
      status: 'NEW',
      import_batch_id: 1,
      import_batch_name: 'Old Dec 8 Batch',
      import_batch_created_at: '2026-12-08T10:00:00Z',
      assigned_at: '2026-12-08T10:00:00Z',
    });
    const newBatchLead1 = makeLead({
      id: 20,
      name: 'New Batch Row 1',
      status: 'NEW',
      import_batch_id: 2,
      import_batch_name: 'Priority Dec 10 Batch',
      import_batch_created_at: '2026-12-10T09:00:00Z',
      assigned_at: '2026-12-10T09:00:00Z',
    });
    const newBatchLead2 = makeLead({
      id: 21,
      name: 'New Batch Row 2',
      status: 'NEW',
      import_batch_id: 2,
      import_batch_name: 'Priority Dec 10 Batch',
      import_batch_created_at: '2026-12-10T09:00:00Z',
      assigned_at: '2026-12-10T09:00:01Z', // 1s within same batch wave -> preserves CSV row order 20 then 21
    });

    const ordered = filterAndOrderEligibleLeads([
      oldBatchLead1,
      oldBatchLead2,
      newBatchLead2,
      newBatchLead1,
    ]);

    assert.deepEqual(
      ordered.map((l) => l.id),
      [20, 21, 10, 11]
    );
  });

  it('Mid-session preemption: assigning a NEW batch promotes its pending leads to the front and switches currentLeadId', () => {
    const oldLead1 = makeLead({
      id: 301,
      name: 'Old Batch 1',
      import_batch_id: 5,
      import_batch_name: 'Yesterday Batch',
      assigned_at: '2026-12-09T10:00:00Z',
    });
    const oldLead2 = makeLead({
      id: 302,
      name: 'Old Batch 2',
      import_batch_id: 5,
      import_batch_name: 'Yesterday Batch',
      assigned_at: '2026-12-09T10:00:00Z',
    });

    // Start session with old batch
    const session = createAutoDialerSession({
      userId: 77,
      leads: [oldLead1, oldLead2],
    });
    assert.equal(session.currentLeadId, 301);

    // Admin assigns a brand new priority batch mid-session
    const newLead1 = makeLead({
      id: 401,
      name: 'New Priority 1',
      import_batch_id: 6,
      import_batch_name: 'Morning Hot Leads',
      import_batch_created_at: '2026-12-10T10:00:00Z',
      assigned_at: '2026-12-10T10:00:00Z',
    });
    const newLead2 = makeLead({
      id: 402,
      name: 'New Priority 2',
      import_batch_id: 6,
      import_batch_name: 'Morning Hot Leads',
      import_batch_created_at: '2026-12-10T10:00:00Z',
      assigned_at: '2026-12-10T10:00:00Z',
    });

    const { session: merged, priorityQueueNotice } =
      mergeRefreshedLeadsIntoSession(session, [
        oldLead1,
        oldLead2,
        newLead1,
        newLead2,
      ]);

    assert.equal(merged.currentLeadId, 401);
    assert.deepEqual(merged.queueLeadIds, [401, 402, 301, 302]);
    assert.ok(priorityQueueNotice && priorityQueueNotice.includes('Morning Hot Leads'));

    // If an active call draft IS in progress on 301, do NOT yank currentLeadId away mid-call
    const sessionWithDraft = {
      ...session,
      activeAttemptDraft: {
        clientEventId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        leadId: 301,
        leadName: 'Old Batch 1',
        normalizedPhone: '+919876540301',
        dialerOpenedAtIso: '2026-12-10T09:59:00Z',
        returnedToAppAtIso: null,
        suggestedDurationSeconds: null,
      },
    };
    const { session: mergedMidCall } = mergeRefreshedLeadsIntoSession(
      sessionWithDraft,
      [oldLead1, oldLead2, newLead1, newLead2]
    );
    assert.equal(mergedMidCall.currentLeadId, 301);
    // New batch leads are queued right after active draft 301
    assert.deepEqual(mergedMidCall.queueLeadIds.slice(0, 3), [301, 401, 402]);
  });

  it('Redial ordering puts least-recently-called leads first and most-recently-called lead LAST', () => {
    const calledYesterday = makeLead({
      id: 501,
      status: 'CONTACTED',
      call_count: 1,
      last_called_at: '2026-12-09T10:00:00Z',
      is_pending_call: false,
    });
    const calledJustNow = makeLead({
      id: 502,
      status: 'CONTACTED',
      call_count: 2,
      last_called_at: '2026-12-10T21:55:00Z',
      is_pending_call: false,
    });
    const neverCalled = makeLead({
      id: 503,
      status: 'CONTACTED',
      call_count: 0,
      last_called_at: null,
      is_pending_call: true,
    });

    const ordered = [calledJustNow, calledYesterday, neverCalled].sort(
      compareAutoDialerLeadPriority
    );
    assert.deepEqual(
      ordered.map((l) => l.id),
      [503, 501, 502]
    );
  });

  it('Marks leads called outside Auto Dialer as completed and advances active session cleanly', () => {
    const l1 = makeLead({ id: 601 });
    const l2 = makeLead({ id: 602 });
    const session = createAutoDialerSession({ userId: 88, leads: [l1, l2] });
    assert.equal(session.currentLeadId, 601);

    const updated = markLeadCalledInSession(session, 601);
    assert.deepEqual(updated.completedLeadIds, [601]);
    assert.equal(updated.currentLeadId, 602);
  });

  it('Sanitizes batch and call-status priority metadata while stripping admin-only fields and persists includeCalledLeads', async () => {
    const clean = sanitizeEmployeeLead({
      id: 701,
      name: 'Sanitized Student',
      phone: '9876543210',
      status: 'NEW',
      source: 'CRM',
      import_batch_id: 9,
      import_batch_name: 'Dec Evening Batch',
      import_batch_created_at: '2026-12-10T18:00:00Z',
      assigned_at: '2026-12-10T18:00:05Z',
      call_count: 1,
      last_called_at: '2026-12-10T19:00:00Z',
      is_pending_call: false,
      internal_notes: 'SECRET',
      assigned_to: 99,
    });

    assert.equal(clean.import_batch_id, 9);
    assert.equal(clean.import_batch_name, 'Dec Evening Batch');
    assert.equal(clean.call_count, 1);
    assert.equal(clean.last_called_at, '2026-12-10T19:00:00Z');
    assert.equal(clean.is_pending_call, false);
    assert.equal(isLeadPendingCall(clean), false);
    assert.equal('internal_notes' in clean, false);
    assert.equal('assigned_to' in clean, false);

    const session = createAutoDialerSession({
      userId: 99,
      leads: [clean],
      includeCalledLeads: true,
    });
    await savePersistedDialerSession(session);
    const restored = await loadPersistedDialerSession(99);
    assert.ok(restored);
    assert.equal(restored.includeCalledLeads, true);
    assert.equal(restored.currentLeadId, 701);
  });
});
