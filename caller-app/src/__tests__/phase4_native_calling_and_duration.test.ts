import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NativeCallStateEvent } from '../../modules/callstate/src/Callstate.types.ts';
import { setAccessToken } from '../services/api.ts';
import { fetchEmployeeWorkspaceSummary } from '../services/workspace.ts';
import {
  DEFAULT_COUNTDOWN_SECONDS,
  INITIAL_IDLE_GRACE_WINDOW_MS,
  assertValidAttemptTransition,
  calculateDetectedCallDurationAndTimestamps,
  canTransitionAttemptState,
  cancelCountdownAttempt,
  completeCurrentCallAttempt,
  createAutoDialerSession,
  createCountdownAttempt,
  finalizeCountdownToCallInitiated,
  initiateNativeAutoDialerCallAttempt,
  loadPersistedDialerSession,
  processNativeCallStateEvent,
  reconcileAttemptOnForegroundReturn,
  reconcileRestoredSessionDraft,
  savePersistedDialerSession,
  tickCountdownAttempt,
} from '../services/autoDialer.ts';
import { submitCallOutcome } from '../services/calls.ts';
import {
  type CallstateBridgeAdapter,
  checkAutoDialerPermissions,
  openAndroidAppSettings,
  requestAutoDialerPermissions,
  setCallstateBridgeAdapter,
  subscribeToNativeCallState,
} from '../services/callstate.ts';
import {
  type SecureStoreAdapter,
  setSecureStoreAdapter,
} from '../services/secureStorage.ts';
import type {
  EmployeeLead,
  PermissionGrantState,
} from '../types/index.ts';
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

function makeLead(
  overrides: Partial<EmployeeLead> & { id: number }
): EmployeeLead {
  return {
    id: overrides.id,
    name: overrides.name ?? `Lead ${overrides.id}`,
    phone:
      overrides.phone ?? `+9198765432${String(overrides.id).padStart(2, '0')}`,
    alternate_phone: overrides.alternate_phone ?? '',
    email: overrides.email ?? '',
    course_interest: overrides.course_interest ?? 'MBA Finance',
    enquiry_details: overrides.enquiry_details ?? 'Interested in admissions',
    status: overrides.status ?? 'NEW',
    source: overrides.source ?? 'CRM',
    is_external: overrides.is_external ?? (overrides.source === 'EXTERNAL'),
    created_at: overrides.created_at ?? '2026-11-18T10:00:00Z',
    updated_at: overrides.updated_at ?? '2026-11-18T10:00:00Z',
  };
}

function createMockCallstateBridge(options?: {
  callPhone?: PermissionGrantState;
  readPhoneState?: PermissionGrantState;
  initialCallState?: 'IDLE' | 'RINGING' | 'OFFHOOK' | 'UNKNOWN';
  initialMonotonicMs?: number;
}) {
  let callPhoneState: PermissionGrantState = options?.callPhone ?? 'granted';
  let readPhoneState: PermissionGrantState =
    options?.readPhoneState ?? 'granted';
  let currentCallState: 'IDLE' | 'RINGING' | 'OFFHOOK' | 'UNKNOWN' =
    options?.initialCallState ?? 'IDLE';
  let monotonicMs = options?.initialMonotonicMs ?? 100_000;
  let monitoring = false;
  let settingsOpenedCount = 0;
  const directCallsStarted: string[] = [];
  const fallbackDialersOpened: string[] = [];
  const listeners = new Set<(event: NativeCallStateEvent) => void>();

  const adapter: CallstateBridgeAdapter = {
    async getPermissionStatus() {
      return {
        callPhoneGranted: callPhoneState === 'granted',
        readPhoneStateGranted: readPhoneState === 'granted',
      };
    },
    async requestPermissions() {
      return {
        callPhone: callPhoneState,
        readPhoneState: readPhoneState,
      };
    },
    async openAppSettings() {
      settingsOpenedCount += 1;
    },
    startMonitoring() {
      if (readPhoneState !== 'granted') {
        monitoring = false;
        return false;
      }
      monitoring = true;
      return true;
    },
    stopMonitoring() {
      monitoring = false;
    },
    isMonitoring() {
      return monitoring;
    },
    getCurrentState() {
      if (readPhoneState !== 'granted') return 'UNKNOWN';
      return currentCallState;
    },
    getMonotonicTimeMs() {
      return monotonicMs;
    },
    startCall(phoneNumber: string) {
      if (callPhoneState !== 'granted') {
        throw new Error('CALL_PHONE permission not granted');
      }
      directCallsStarted.push(phoneNumber);
    },
    openDialer(phoneNumber: string) {
      fallbackDialersOpened.push(phoneNumber);
    },
    addCallStateListener(listener) {
      listeners.add(listener);
      return {
        remove() {
          listeners.delete(listener);
        },
      };
    },
  };

  return {
    adapter,
    setPermissions(next: {
      callPhone?: PermissionGrantState;
      readPhoneState?: PermissionGrantState;
    }) {
      if (next.callPhone) callPhoneState = next.callPhone;
      if (next.readPhoneState) readPhoneState = next.readPhoneState;
    },
    setCurrentCallState(state: 'IDLE' | 'RINGING' | 'OFFHOOK' | 'UNKNOWN') {
      currentCallState = state;
    },
    setMonotonicMs(ms: number) {
      monotonicMs = ms;
    },
    emitCallState(event: NativeCallStateEvent) {
      currentCallState = event.state;
      monotonicMs = event.monotonicMs;
      for (const listener of listeners) {
        listener(event);
      }
    },
    getDirectCallsStarted() {
      return directCallsStarted;
    },
    getFallbackDialersOpened() {
      return fallbackDialersOpened;
    },
    getSettingsOpenedCount() {
      return settingsOpenedCount;
    },
    isMonitoring() {
      return monitoring;
    },
  };
}

describe('Phase 4 — Native Auto Calling, 3-Second Countdown & Automatic Call Duration Detection', () => {
  beforeEach(() => {
    setSecureStoreAdapter(createMemorySecureStore());
  });

  afterEach(() => {
    setSecureStoreAdapter(null);
    setCallstateBridgeAdapter(null);
  });

  it('handles CALL_PHONE and READ_PHONE_STATE permission combinations and App Settings route', async () => {
    const bridge = createMockCallstateBridge({
      callPhone: 'granted',
      readPhoneState: 'granted',
    });
    setCallstateBridgeAdapter(bridge.adapter);

    // 1. Both granted
    let status = await checkAutoDialerPermissions();
    assert.equal(status.canDirectCall, true);
    assert.equal(status.canDetectCallState, true);

    // 2. CALL_PHONE denied, READ_PHONE_STATE granted
    bridge.setPermissions({
      callPhone: 'denied',
      readPhoneState: 'granted',
    });
    status = await requestAutoDialerPermissions();
    assert.equal(status.callPhone, 'denied');
    assert.equal(status.canDirectCall, false);
    assert.equal(status.canDetectCallState, true);

    // 3. CALL_PHONE granted, READ_PHONE_STATE denied
    bridge.setPermissions({
      callPhone: 'granted',
      readPhoneState: 'denied',
    });
    status = await requestAutoDialerPermissions();
    assert.equal(status.canDirectCall, true);
    assert.equal(status.readPhoneState, 'denied');
    assert.equal(status.canDetectCallState, false);

    // 4. Both never_ask_again -> openAndroidAppSettings
    bridge.setPermissions({
      callPhone: 'never_ask_again',
      readPhoneState: 'never_ask_again',
    });
    status = await requestAutoDialerPermissions();
    assert.equal(status.callPhone, 'never_ask_again');
    assert.equal(status.readPhoneState, 'never_ask_again');

    await openAndroidAppSettings();
    assert.equal(bridge.getSettingsOpenedCount(), 1);
  });

  it('counts down 3 -> 2 -> 1 -> 0 and supports cancellation even during the final second (1)', () => {
    const lead = makeLead({
      id: 501,
      name: 'Aarav Sharma',
      phone: '+91 98111 22233',
    });

    // Full 3 -> 2 -> 1 -> 0 -> CALL_INITIATED flow
    let countdown = createCountdownAttempt(lead, DEFAULT_COUNTDOWN_SECONDS);
    assert.equal(countdown.state, 'COUNTDOWN');
    assert.equal(countdown.remainingSeconds, 3);
    assert.equal(countdown.normalizedPhone, '+919811122233');

    countdown = tickCountdownAttempt(countdown);
    assert.equal(countdown.remainingSeconds, 2);

    countdown = tickCountdownAttempt(countdown);
    assert.equal(countdown.remainingSeconds, 1);

    // Cannot finalize while 1s still remains
    assert.throws(() => finalizeCountdownToCallInitiated(countdown));

    countdown = tickCountdownAttempt(countdown);
    assert.equal(countdown.remainingSeconds, 0);

    const finalized = finalizeCountdownToCallInitiated(countdown);
    assert.equal(finalized.state, 'CALL_INITIATED');

    // Cancellation during the final second (1) prevents call initiation
    let cancelledAtOne = createCountdownAttempt(lead, 3);
    cancelledAtOne = tickCountdownAttempt(cancelledAtOne); // 2
    cancelledAtOne = tickCountdownAttempt(cancelledAtOne); // 1
    assert.equal(cancelledAtOne.remainingSeconds, 1);

    cancelledAtOne = cancelCountdownAttempt(cancelledAtOne);
    assert.equal(cancelledAtOne.state, 'CANCELLED');
    assert.equal(cancelledAtOne.remainingSeconds, 0);

    // A cancelled countdown can NEVER transition into CALL_INITIATED
    assert.throws(() => finalizeCountdownToCallInitiated(cancelledAtOne));
  });

  it('enforces valid attempt state machine transitions and blocks invalid transitions', () => {
    assert.equal(canTransitionAttemptState('PREPARED', 'COUNTDOWN'), true);
    assert.equal(canTransitionAttemptState('COUNTDOWN', 'CALL_INITIATED'), true);
    assert.equal(canTransitionAttemptState('COUNTDOWN', 'CANCELLED'), true);
    assert.equal(canTransitionAttemptState('CALL_INITIATED', 'OFFHOOK'), true);
    assert.equal(canTransitionAttemptState('OFFHOOK', 'CALL_ENDED'), true);
    assert.equal(
      canTransitionAttemptState('CALL_ENDED', 'OUTCOME_PENDING'),
      true
    );
    assert.equal(
      canTransitionAttemptState('OUTCOME_PENDING', 'SUBMITTED'),
      true
    );

    // Invalid transitions blocked
    assert.equal(
      canTransitionAttemptState('CANCELLED', 'CALL_INITIATED'),
      false
    );
    assert.equal(canTransitionAttemptState('CANCELLED', 'OFFHOOK'), false);
    assert.equal(canTransitionAttemptState('SUBMITTED', 'SUBMITTED'), false);
    assert.equal(
      canTransitionAttemptState('SUBMITTED', 'OUTCOME_PENDING'),
      false
    );
    assert.throws(() =>
      assertValidAttemptTransition('CANCELLED', 'CALL_INITIATED')
    );
    assert.throws(() => assertValidAttemptTransition('SUBMITTED', 'SUBMITTED'));
  });

  it('launches direct native call (ACTION_CALL) exactly once after countdown and blocks direct call if CALL_PHONE is denied', async () => {
    const lead = makeLead({
      id: 601,
      name: 'Kabir Nair',
      phone: '+91 98333 44455',
    });
    const session = createAutoDialerSession({
      userId: 21,
      leads: [lead],
    });

    const bridge = createMockCallstateBridge({
      callPhone: 'granted',
      readPhoneState: 'granted',
      initialMonotonicMs: 250_000,
    });
    setCallstateBridgeAdapter(bridge.adapter);

    const { session: afterLaunch, draft } =
      await initiateNativeAutoDialerCallAttempt(session, lead, {
        mode: 'ACTION_CALL',
        nowIso: '2026-11-19T08:00:00.000Z',
      });

    assert.deepEqual(bridge.getDirectCallsStarted(), ['+919833344455']);
    assert.equal(bridge.isMonitoring(), true);
    assert.ok(isValidUuid(draft.clientEventId));
    assert.equal(draft.attemptState, 'CALL_INITIATED');
    assert.equal(draft.callActionMode, 'ACTION_CALL');
    assert.equal(afterLaunch.activeAttemptDraft?.clientEventId, draft.clientEventId);

    // If CALL_PHONE is denied, ACTION_CALL is rejected without calling startCall
    bridge.setPermissions({ callPhone: 'denied' });
    await assert.rejects(async () => {
      await initiateNativeAutoDialerCallAttempt(session, lead, {
        mode: 'ACTION_CALL',
      });
    });
    assert.equal(bridge.getDirectCallsStarted().length, 1);

    // Explicit ACTION_DIAL_FALLBACK works when CALL_PHONE is denied and marks manual fallback reason
    const { draft: fallbackDraft } = await initiateNativeAutoDialerCallAttempt(
      session,
      lead,
      {
        mode: 'ACTION_DIAL_FALLBACK',
      }
    );
    assert.deepEqual(bridge.getFallbackDialersOpened(), ['+919833344455']);
    assert.equal(fallbackDraft.callActionMode, 'ACTION_DIAL_FALLBACK');
    assert.equal(fallbackDraft.durationSource, 'MANUAL_FALLBACK');
    assert.ok(fallbackDraft.detectionFailureReason);
  });

  it('detects OFFHOOK -> IDLE transitions, computes monotonic detected duration, and opens outcome screen', async () => {
    const lead = makeLead({
      id: 701,
      name: 'Zoya Khan',
      phone: '+919844455566',
    });
    const baseSession = createAutoDialerSession({
      userId: 33,
      leads: [lead],
    });

    const bridge = createMockCallstateBridge({
      callPhone: 'granted',
      readPhoneState: 'granted',
      initialMonotonicMs: 500_000,
    });
    setCallstateBridgeAdapter(bridge.adapter);

    const initiatedAtMs = Date.parse('2026-11-19T09:00:00.000Z');
    let { session } = await initiateNativeAutoDialerCallAttempt(
      baseSession,
      lead,
      {
        mode: 'ACTION_CALL',
        nowIso: new Date(initiatedAtMs).toISOString(),
        monotonicMs: 500_000,
      }
    );

    // 1. Initial IDLE emitted by TelephonyCallback upon listener registration (< 2s) is ignored
    const initialIdleRes = processNativeCallStateEvent(session, {
      state: 'IDLE',
      timestampMs: initiatedAtMs + 150,
      monotonicMs: 500_150,
    });
    assert.equal(initialIdleRes.shouldOpenOutcomeScreen, false);
    assert.equal(
      initialIdleRes.session?.activeAttemptDraft?.attemptState,
      'CALL_INITIATED'
    );

    // 2. OFFHOOK observed at +1.5s
    const offhookRes = processNativeCallStateEvent(session, {
      state: 'OFFHOOK',
      timestampMs: initiatedAtMs + 1_500,
      monotonicMs: 501_500,
    });
    assert.equal(offhookRes.shouldOpenOutcomeScreen, false);
    assert.equal(offhookRes.draft?.attemptState, 'OFFHOOK');
    assert.equal(
      offhookRes.draft?.offhookStartedAtIso,
      new Date(initiatedAtMs + 1_500).toISOString()
    );
    assert.equal(offhookRes.draft?.offhookMonotonicMs, 501_500);
    session = offhookRes.session!;

    // 3. Duplicate OFFHOOK event preserves original offhookStartedAtIso and offhookMonotonicMs
    const dupOffhookRes = processNativeCallStateEvent(session, {
      state: 'OFFHOOK',
      timestampMs: initiatedAtMs + 10_000,
      monotonicMs: 510_000,
    });
    assert.equal(dupOffhookRes.draft?.offhookMonotonicMs, 501_500);
    session = dupOffhookRes.session!;

    // 4. IDLE observed 64 seconds after OFFHOOK (monotonic 501_500 -> 565_500)
    const idleRes = processNativeCallStateEvent(session, {
      state: 'IDLE',
      timestampMs: initiatedAtMs + 65_500,
      monotonicMs: 565_500,
    });
    assert.equal(idleRes.shouldOpenOutcomeScreen, true);
    assert.equal(idleRes.draft?.attemptState, 'OUTCOME_PENDING');
    assert.equal(idleRes.draft?.detectedDurationSeconds, 64);
    assert.equal(idleRes.draft?.confirmedDurationSeconds, 64);
    assert.equal(idleRes.draft?.durationSource, 'DETECTED_CALL_STATE');
    assert.equal(idleRes.draft?.detectionFailureReason, null);
    assert.ok(idleRes.draft?.frozenStartedAtIso);
    assert.ok(idleRes.draft?.frozenEndedAtIso);

    // Verify backend timestamp interval matches detectedDurationSeconds (64s)
    const frozenStartMs = Date.parse(idleRes.draft!.frozenStartedAtIso!);
    const frozenEndMs = Date.parse(idleRes.draft!.frozenEndedAtIso!);
    assert.equal(Math.floor((frozenEndMs - frozenStartMs) / 1000), 64);
    session = idleRes.session!;

    // 5. Second IDLE event after OUTCOME_PENDING is ignored and does not overwrite timestamps
    const secondIdleRes = processNativeCallStateEvent(session, {
      state: 'IDLE',
      timestampMs: initiatedAtMs + 95_000,
      monotonicMs: 595_000,
    });
    assert.equal(secondIdleRes.shouldOpenOutcomeScreen, false);
    assert.equal(secondIdleRes.draft?.detectedDurationSeconds, 64);
  });

  it('handles incoming-call interruption (RINGING) and missing OFFHOOK events without fabricating duration', async () => {
    const lead = makeLead({ id: 801, name: 'Priya Menon' });
    const baseSession = createAutoDialerSession({
      userId: 44,
      leads: [lead],
    });
    const bridge = createMockCallstateBridge({
      callPhone: 'granted',
      readPhoneState: 'granted',
    });
    setCallstateBridgeAdapter(bridge.adapter);

    const t0 = Date.parse('2026-11-19T10:00:00.000Z');
    let { session } = await initiateNativeAutoDialerCallAttempt(
      baseSession,
      lead,
      {
        mode: 'ACTION_CALL',
        nowIso: new Date(t0).toISOString(),
        monotonicMs: 10_000,
      }
    );

    // Scenario A: Incoming call RINGING -> IDLE before outgoing call ever reached OFFHOOK
    const ringingBeforeOffhook = processNativeCallStateEvent(session, {
      state: 'RINGING',
      timestampMs: t0 + 1_000,
      monotonicMs: 11_000,
    });
    assert.equal(ringingBeforeOffhook.shouldOpenOutcomeScreen, false);
    assert.equal(ringingBeforeOffhook.draft?.attemptState, 'RINGING');
    assert.equal(ringingBeforeOffhook.draft?.interruptedByIncomingCall, true);

    // Unrelated incoming call ends (IDLE while state is RINGING without OFFHOOK) -> does NOT complete outgoing attempt
    const idleAfterRingingOnly = processNativeCallStateEvent(
      ringingBeforeOffhook.session!,
      {
        state: 'IDLE',
        timestampMs: t0 + 5_000,
        monotonicMs: 15_000,
      }
    );
    assert.equal(idleAfterRingingOnly.shouldOpenOutcomeScreen, false);

    // Scenario B: Outgoing call goes OFFHOOK, then RINGING overlaps, then IDLE -> flagged as AMBIGUOUS_FALLBACK
    const offhookAfterRing = processNativeCallStateEvent(
      ringingBeforeOffhook.session!,
      {
        state: 'OFFHOOK',
        timestampMs: t0 + 6_000,
        monotonicMs: 16_000,
      }
    );
    const idleAfterOverlap = processNativeCallStateEvent(
      offhookAfterRing.session!,
      {
        state: 'IDLE',
        timestampMs: t0 + 36_000,
        monotonicMs: 46_000,
      }
    );
    assert.equal(idleAfterOverlap.shouldOpenOutcomeScreen, true);
    assert.equal(idleAfterOverlap.draft?.detectedDurationSeconds, 30);
    assert.equal(idleAfterOverlap.draft?.durationSource, 'AMBIGUOUS_FALLBACK');
    assert.ok(
      idleAfterOverlap.draft?.detectionFailureReason?.includes('RINGING')
    );

    // Scenario C: IDLE arrives after grace window with NO OFFHOOK ever observed -> manual fallback, detectedDurationSeconds = null
    const { session: unstartedSession } =
      await initiateNativeAutoDialerCallAttempt(baseSession, lead, {
        mode: 'ACTION_CALL',
        nowIso: new Date(t0).toISOString(),
        monotonicMs: 100_000,
      });
    const idleWithoutOffhook = processNativeCallStateEvent(unstartedSession, {
      state: 'IDLE',
      timestampMs: t0 + INITIAL_IDLE_GRACE_WINDOW_MS + 3_000,
      monotonicMs: 105_000,
    });
    assert.equal(idleWithoutOffhook.shouldOpenOutcomeScreen, true);
    assert.equal(idleWithoutOffhook.draft?.detectedDurationSeconds, null);
    assert.equal(idleWithoutOffhook.draft?.durationSource, 'MANUAL_FALLBACK');
    assert.ok(idleWithoutOffhook.draft?.detectionFailureReason);
  });

  it('reconciles foreground return and process termination / session restoration without fabricating durations', async () => {
    const lead = makeLead({ id: 901, name: 'Rohan Das' });
    const baseSession = createAutoDialerSession({
      userId: 55,
      leads: [lead],
    });
    const bridge = createMockCallstateBridge({
      callPhone: 'granted',
      readPhoneState: 'granted',
    });
    setCallstateBridgeAdapter(bridge.adapter);

    const t0 = Date.parse('2026-11-19T11:00:00.000Z');
    const { session } = await initiateNativeAutoDialerCallAttempt(
      baseSession,
      lead,
      {
        mode: 'ACTION_CALL',
        nowIso: new Date(t0).toISOString(),
        monotonicMs: 200_000,
      }
    );

    // 1. App returns to foreground while phone is still OFFHOOK -> stays on call, does NOT open outcome screen
    const stillOffhook = reconcileAttemptOnForegroundReturn({
      session,
      previousAppState: 'background',
      nextAppState: 'active',
      currentNativeState: 'OFFHOOK',
      canDetectCallState: true,
      nowMs: t0 + 10_000,
      monotonicMs: 210_000,
    });
    assert.equal(stillOffhook.shouldOpenOutcomeScreen, false);
    assert.equal(stillOffhook.draft?.attemptState, 'OFFHOOK');

    // 1b. Android UserCallActivity trampoline bounce (~450ms after ACTION_CALL launch before InCallActivity opens) is ignored
    const trampolineBounce = reconcileAttemptOnForegroundReturn({
      session,
      previousAppState: 'background',
      nextAppState: 'active',
      currentNativeState: 'IDLE',
      canDetectCallState: true,
      nowMs: t0 + 450,
      monotonicMs: 200_450,
    });
    assert.equal(trampolineBounce.shouldOpenOutcomeScreen, false);
    assert.equal(trampolineBounce.draft?.attemptState, 'CALL_INITIATED');

    // 2. App returns to foreground after call ended (IDLE) when OFFHOOK had been recorded -> calculates duration (25s)
    const endedInBg = reconcileAttemptOnForegroundReturn({
      session: stillOffhook.session,
      previousAppState: 'background',
      nextAppState: 'active',
      currentNativeState: 'IDLE',
      canDetectCallState: true,
      nowMs: t0 + 35_000,
      monotonicMs: 235_000,
    });
    assert.equal(endedInBg.shouldOpenOutcomeScreen, true);
    assert.equal(endedInBg.draft?.detectedDurationSeconds, 25);
    assert.equal(endedInBg.draft?.durationSource, 'DETECTED_CALL_STATE');

    // 3. App returns to foreground when READ_PHONE_STATE was denied (no OFFHOOK) -> does NOT use elapsed app-background time
    const noPermReturn = reconcileAttemptOnForegroundReturn({
      session,
      previousAppState: 'background',
      nextAppState: 'active',
      currentNativeState: 'UNKNOWN',
      canDetectCallState: false,
      nowMs: t0 + 50_000,
      monotonicMs: 250_000,
    });
    assert.equal(noPermReturn.shouldOpenOutcomeScreen, true);
    assert.equal(noPermReturn.draft?.detectedDurationSeconds, null);
    assert.equal(noPermReturn.draft?.suggestedDurationSeconds, null);
    assert.equal(noPermReturn.draft?.durationSource, 'MANUAL_FALLBACK');
    assert.ok(
      noPermReturn.draft?.detectionFailureReason?.includes('READ_PHONE_STATE')
    );

    // 4. Process termination while attemptState is OFFHOOK, then cold restart when phone is IDLE
    await savePersistedDialerSession(stillOffhook.session!);
    bridge.setCurrentCallState('IDLE');
    const loaded = await loadPersistedDialerSession(55);
    assert.ok(loaded);
    const reconciledAfterCrash = await reconcileRestoredSessionDraft(loaded);
    assert.equal(
      reconciledAfterCrash.activeAttemptDraft?.attemptState,
      'OUTCOME_PENDING'
    );
    assert.equal(
      reconciledAfterCrash.activeAttemptDraft?.detectedDurationSeconds,
      null
    );
    assert.equal(
      reconciledAfterCrash.activeAttemptDraft?.durationSource,
      'MANUAL_FALLBACK'
    );
    assert.ok(
      reconciledAfterCrash.activeAttemptDraft?.detectionFailureReason?.includes(
        'restarted'
      )
    );
  });

  it('delivers live native call-state events to subscribers and prevents duplicate call completion', async () => {
    const bridge = createMockCallstateBridge({
      callPhone: 'granted',
      readPhoneState: 'granted',
    });
    setCallstateBridgeAdapter(bridge.adapter);

    const receivedStates: string[] = [];
    const sub = await subscribeToNativeCallState((ev) => {
      receivedStates.push(ev.state);
    });

    bridge.emitCallState({
      state: 'OFFHOOK',
      timestampMs: Date.now(),
      monotonicMs: 300_000,
    });
    bridge.emitCallState({
      state: 'IDLE',
      timestampMs: Date.now() + 15_000,
      monotonicMs: 315_000,
    });

    sub.remove();
    bridge.emitCallState({
      state: 'OFFHOOK',
      timestampMs: Date.now() + 20_000,
      monotonicMs: 320_000,
    });

    assert.deepEqual(receivedStates, ['OFFHOOK', 'IDLE']);

    // Verify existing /api/v1/calls/ submission compatibility with detected timestamps
    const originalFetch = globalThis.fetch;
    setAccessToken('test-jwt');
    try {
      const calc = calculateDetectedCallDurationAndTimestamps({
        offhookStartedAtIso: '2026-11-19T08:00:00.000Z',
        idleEndedAtIso: '2026-11-19T08:01:12.000Z',
        offhookMonotonicMs: 100_000,
        idleMonotonicMs: 172_000,
      });
      assert.equal(calc.detectedDurationSeconds, 72);

      let postedPayload: Record<string, unknown> | null = null;
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        postedPayload = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            id: 9100,
            lead_id: 701,
            client_event_id: postedPayload!.client_event_id,
            outcome_code_snapshot: postedPayload!.outcome_code,
            outcome_label_snapshot: 'Connected — Interested',
            started_at: postedPayload!.started_at,
            ended_at: postedPayload!.ended_at,
            duration_seconds: 72,
            employee_notes: postedPayload!.employee_notes,
            created_at: '2026-11-19T08:01:13Z',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const eventId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
      const res = await submitCallOutcome({
        lead_id: 701,
        client_event_id: eventId,
        outcome_code: 'CONNECTED_INTERESTED',
        started_at: calc.startedAtIso,
        ended_at: calc.endedAtIso,
        employee_notes: 'Detected duration 72s via native CallstateModule',
      });

      assert.equal(res.created, true);
      assert.equal(res.call.duration_seconds, 72);
      assert.deepEqual(Object.keys(postedPayload!).sort(), [
        'client_event_id',
        'employee_notes',
        'ended_at',
        'lead_id',
        'outcome_code',
        'started_at',
      ]);

      // Completing the call attempt advances queue and clears the draft
      const lead1 = makeLead({ id: 701 });
      const lead2 = makeLead({ id: 702 });
      const session = createAutoDialerSession({
        userId: 66,
        leads: [lead1, lead2],
      });
      const completedSession = completeCurrentCallAttempt(
        session,
        701,
        eventId
      );
      assert.deepEqual(completedSession.completedLeadIds, [701]);
      assert.equal(completedSession.currentLeadId, 702);
    } finally {
      globalThis.fetch = originalFetch;
      setAccessToken(null);
    }
  });

  it('fetches server-authoritative employee workspace summary and strips admin-only fields', async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = '';
    setAccessToken('test-jwt-token');

    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        capturedUrl = String(input);
        return new Response(
          JSON.stringify({
            timezone: 'Asia/Kolkata',
            server_date: '2026-11-27',
            greeting: 'Good evening',
            leads: {
              total_assigned: 10,
              new_count: 5,
              contacted_count: 3,
              interested_count: 2,
              not_interested_count: 0,
              converted_count: 0,
              pipeline_percentages: {
                new_pct: 50,
                contacted_pct: 30,
                interested_pct: 20,
              },
            },
            follow_ups: {
              pending_count: 4,
              overdue_count: 1,
              today_count: 2,
              upcoming_count: 1,
              completed_count: 6,
              cancelled_count: 0,
            },
            calls: {
              outcome_code: 'INTERESTED',
              total_calls: 8,
              today_calls_count: 3,
              total_talk_time_seconds: 640,
              average_duration_seconds: 80,
            },
            recent_leads: [
              {
                id: 901,
                name: 'Riya Das',
                phone: '+919876543210',
                alternate_phone: '',
                email: '',
                course_interest: 'MBA',
                enquiry_details: '',
                status: 'NEW',
                internal_notes: 'Must never remain on client',
                created_at: '2026-11-27T10:00:00Z',
                updated_at: '2026-11-27T10:00:00Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const summary = await fetchEmployeeWorkspaceSummary({
        outcome_code: 'INTERESTED',
      });
      assert.match(
        capturedUrl,
        /\/reports\/employee-summary\/\?outcome_code=INTERESTED$/
      );
      assert.equal(summary.leads.pipeline_percentages.new_pct, 50);
      assert.equal(summary.calls.total_talk_time_seconds, 640);
      assert.equal(summary.calls.average_duration_seconds, 80);
      assert.equal(summary.recent_leads.length, 1);
      assert.equal('internal_notes' in summary.recent_leads[0], false);
    } finally {
      globalThis.fetch = originalFetch;
      setAccessToken(null);
    }

    // Verify account.tsx never exposes API_BASE_URL or APP_ENV in UI source
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const accountScreenSource = fs.readFileSync(
      path.resolve(thisDir, '../app/(tabs)/account.tsx'),
      'utf8'
    );
    assert.equal(accountScreenSource.includes('API_BASE_URL'), false);
    assert.equal(accountScreenSource.includes('APP_ENV'), false);
  });
});
