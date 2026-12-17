import type {
  NativeCallAttemptMetrics,
  NativeCallState,
  NativeCallStateEvent,
} from '../../modules/callstate/src/Callstate.types.ts';
import type {
  AutoDialerAttemptDraft,
  AutoDialerProgressSummary,
  AutoDialerSessionState,
  CallAttemptLifecycleState,
  CallDurationDetectionSource,
  CallLaunchActionMode,
  EmployeeLead,
  LeadStatus,
  PaginatedResponse,
} from '../types/index.ts';
import { toExplicitOffsetIsoString } from '../utils/format.ts';
import { generateIdempotencyKey } from '../utils/idempotency.ts';
import { buildTelUri } from '../utils/phone.ts';
import { ApiError } from './api.ts';
import { MAX_CALL_DURATION_SECONDS } from './calls.ts';
import {
  checkAutoDialerPermissions,
  getNativeCallState,
  getNativeMonotonicTimeMs,
  launchFallbackDialer,
  launchNativeDirectCall,
} from './callstate.ts';
import {
  type DialerLaunchResult,
  type DialerLinker,
  openNativeDialer,
} from './dialer.ts';
import {
  clearPersistedDialerSession,
  loadPersistedDialerSession,
  savePersistedDialerSession,
} from './dialerSessionStorage.ts';
import { fetchAssignedLeads, fetchDialerQueueLeads } from './leads.ts';

export const DEFAULT_ELIGIBLE_LEAD_STATUSES: LeadStatus[] = [
  'NEW',
  'CONTACTED',
  'INTERESTED',
];

const STATUS_PRIORITY_ORDER: Record<LeadStatus, number> = {
  NEW: 1,
  INTERESTED: 2,
  CONTACTED: 3,
  NOT_INTERESTED: 4,
  CONVERTED: 5,
};

export const MIN_DIALER_BACKGROUND_MS = 1_200;
export const DEFAULT_COUNTDOWN_SECONDS = 3;
export const INITIAL_IDLE_GRACE_WINDOW_MS = 2_000;
export const CALL_LAUNCH_TRAMPOLINE_GRACE_MS = 3_500;

/**
 * Valid attempt state machine transitions.
 * Prevents invalid transitions such as CANCELLED -> CALL_INITIATED
 * or SUBMITTED -> SUBMITTED.
 */
const ALLOWED_ATTEMPT_TRANSITIONS: Record<
  CallAttemptLifecycleState,
  ReadonlySet<CallAttemptLifecycleState>
> = {
  PREPARED: new Set(['COUNTDOWN', 'CANCELLED']),
  COUNTDOWN: new Set(['COUNTDOWN', 'CALL_INITIATED', 'CANCELLED']),
  CALL_INITIATED: new Set([
    'RINGING',
    'OFFHOOK',
    'CALL_ENDED',
    'OUTCOME_PENDING',
    'FAILED',
    'CANCELLED',
  ]),
  RINGING: new Set([
    'RINGING',
    'OFFHOOK',
    'CALL_ENDED',
    'OUTCOME_PENDING',
    'FAILED',
    'CANCELLED',
  ]),
  OFFHOOK: new Set(['OFFHOOK', 'RINGING', 'CALL_ENDED', 'OUTCOME_PENDING']),
  CALL_ENDED: new Set(['OUTCOME_PENDING']),
  OUTCOME_PENDING: new Set(['OUTCOME_PENDING', 'SUBMITTED', 'CANCELLED']),
  SUBMITTED: new Set([]),
  FAILED: new Set(['OUTCOME_PENDING', 'CANCELLED']),
  CANCELLED: new Set([]),
};

export function canTransitionAttemptState(
  from: CallAttemptLifecycleState,
  to: CallAttemptLifecycleState
): boolean {
  return ALLOWED_ATTEMPT_TRANSITIONS[from]?.has(to) ?? false;
}

export function assertValidAttemptTransition(
  from: CallAttemptLifecycleState,
  to: CallAttemptLifecycleState
): CallAttemptLifecycleState {
  if (!canTransitionAttemptState(from, to)) {
    throw new Error(
      `Invalid call attempt state transition from ${from} to ${to}.`
    );
  }
  return to;
}

export interface CountdownAttemptState {
  attemptToken: string;
  leadId: number;
  leadName: string;
  normalizedPhone: string;
  state: 'PREPARED' | 'COUNTDOWN' | 'CANCELLED' | 'CALL_INITIATED';
  remainingSeconds: number;
}

export function createCountdownAttempt(
  lead: EmployeeLead,
  initialSeconds: number = DEFAULT_COUNTDOWN_SECONDS
): CountdownAttemptState {
  const { normalizedPhone } = buildTelUri(lead.phone);
  return {
    attemptToken: generateIdempotencyKey(),
    leadId: lead.id,
    leadName: lead.name || `Lead #${lead.id}`,
    normalizedPhone,
    state: 'COUNTDOWN',
    remainingSeconds: Math.max(1, Math.floor(initialSeconds)),
  };
}

export function tickCountdownAttempt(
  countdown: CountdownAttemptState
): CountdownAttemptState {
  if (countdown.state !== 'COUNTDOWN') {
    return countdown;
  }
  const nextRemaining = Math.max(0, countdown.remainingSeconds - 1);
  return {
    ...countdown,
    remainingSeconds: nextRemaining,
  };
}

export function cancelCountdownAttempt(
  countdown: CountdownAttemptState
): CountdownAttemptState {
  if (countdown.state === 'CALL_INITIATED') {
    throw new Error('Cannot cancel countdown after the call has been initiated.');
  }
  return {
    ...countdown,
    state: 'CANCELLED',
    remainingSeconds: 0,
  };
}

export function finalizeCountdownToCallInitiated(
  countdown: CountdownAttemptState
): CountdownAttemptState {
  if (countdown.state !== 'COUNTDOWN') {
    throw new Error(
      `Cannot initiate call from countdown state "${countdown.state}".`
    );
  }
  if (countdown.remainingSeconds > 0) {
    throw new Error(
      `Cannot initiate call while ${countdown.remainingSeconds}s remain in countdown.`
    );
  }
  return {
    ...countdown,
    state: 'CALL_INITIATED',
    remainingSeconds: 0,
  };
}

export function isLeadDialable(lead: EmployeeLead): boolean {
  if (!lead || !Number.isInteger(lead.id) || lead.id <= 0) {
    return false;
  }
  try {
    buildTelUri(lead.phone);
    return true;
  } catch {
    return false;
  }
}

export function isLeadPendingCall(lead: EmployeeLead): boolean {
  if (!lead) return false;
  if (typeof lead.is_pending_call === 'boolean') {
    return lead.is_pending_call;
  }
  if (typeof lead.call_count === 'number' && Number.isFinite(lead.call_count)) {
    return lead.call_count <= 0;
  }
  if (lead.last_called_at && lead.last_called_at.trim().length > 0) {
    return false;
  }
  return true;
}

function parseIsoTimestampMs(value: string | null | undefined): number {
  if (!value || typeof value !== 'string') return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Returns the lead's assignment/batch priority timestamp in ms
 * (`assigned_at` -> `import_batch_created_at` -> `created_at`).
 */
export function getLeadPriorityTimestampMs(lead: EmployeeLead): number {
  return (
    parseIsoTimestampMs(lead.assigned_at) ||
    parseIsoTimestampMs(lead.import_batch_created_at) ||
    parseIsoTimestampMs(lead.created_at) ||
    0
  );
}

/**
 * Floors timestamps into 5-second assignment waves so rows created/assigned
 * together in a single CSV/XLSX batch transaction keep natural CSV order
 * (`a.id - b.id`) while newer batches strictly outrank older batches.
 */
function getLeadPriorityWaveBucket(lead: EmployeeLead): number {
  const ms = getLeadPriorityTimestampMs(lead);
  return ms > 0 ? Math.floor(ms / 5_000) : 0;
}

function getNormalizedBatchId(lead: EmployeeLead): number {
  return typeof lead.import_batch_id === 'number' &&
    Number.isInteger(lead.import_batch_id) &&
    lead.import_batch_id > 0
    ? lead.import_batch_id
    : 0;
}

/**
 * Returns true if `candidate` belongs to a strictly newer assigned batch or
 * assignment wave than `existing` (or is pending while `existing` is already called).
 */
export function isStrictlyNewerPriorityLead(
  candidate: EmployeeLead,
  existing: EmployeeLead
): boolean {
  const candidatePending = isLeadPendingCall(candidate);
  const existingPending = isLeadPendingCall(existing);
  if (candidatePending && !existingPending) {
    return true;
  }
  if (!candidatePending && existingPending) {
    return false;
  }

  const candidateWave = getLeadPriorityWaveBucket(candidate);
  const existingWave = getLeadPriorityWaveBucket(existing);
  if (candidateWave !== existingWave) {
    return candidateWave > existingWave;
  }

  const candidateBatchId = getNormalizedBatchId(candidate);
  const existingBatchId = getNormalizedBatchId(existing);
  if (candidateBatchId > 0 && candidateBatchId !== existingBatchId) {
    return candidateBatchId > existingBatchId;
  }

  return false;
}

/**
 * Priority comparator for Auto Dialer queue ordering:
 * 1. Pending (uncalled) leads ALWAYS before already-called leads.
 * 2. Among pending leads: newest assigned batch / assignment wave FIRST
 *    (so newly assigned batches preempt older pending batches), then status
 *    priority (`NEW -> INTERESTED -> CONTACTED`), then natural row order (`a.id - b.id`).
 * 3. Among already-called leads (redial mode): status priority, then least-recently-called
 *    first so the most recently called lead moves to the end of the queue.
 */
export function compareAutoDialerLeadPriority(
  a: EmployeeLead,
  b: EmployeeLead
): number {
  const pendingA = isLeadPendingCall(a);
  const pendingB = isLeadPendingCall(b);
  if (pendingA !== pendingB) {
    return pendingA ? -1 : 1;
  }

  if (pendingA) {
    const batchIdA = getNormalizedBatchId(a);
    const batchIdB = getNormalizedBatchId(b);
    const waveA = getLeadPriorityWaveBucket(a);
    const waveB = getLeadPriorityWaveBucket(b);

    if (batchIdA > 0 && batchIdA === batchIdB) {
      if (waveA !== waveB) {
        return waveB - waveA;
      }
    } else {
      if (waveA !== waveB) {
        return waveB - waveA;
      }
      if (batchIdA !== batchIdB && (batchIdA > 0 || batchIdB > 0)) {
        return batchIdB - batchIdA;
      }
    }

    const statusDiff =
      (STATUS_PRIORITY_ORDER[a.status] ?? 99) -
      (STATUS_PRIORITY_ORDER[b.status] ?? 99);
    if (statusDiff !== 0) {
      return statusDiff;
    }
    return a.id - b.id;
  }

  const statusDiff =
    (STATUS_PRIORITY_ORDER[a.status] ?? 99) -
    (STATUS_PRIORITY_ORDER[b.status] ?? 99);
  if (statusDiff !== 0) {
    return statusDiff;
  }

  const lastCalledA = parseIsoTimestampMs(a.last_called_at);
  const lastCalledB = parseIsoTimestampMs(b.last_called_at);
  if (lastCalledA !== lastCalledB) {
    return lastCalledA - lastCalledB;
  }

  return a.id - b.id;
}

export function filterAndOrderEligibleLeads(
  leads: EmployeeLead[],
  eligibleStatuses: LeadStatus[] = DEFAULT_ELIGIBLE_LEAD_STATUSES,
  options: { includeCalledLeads?: boolean } = {}
): EmployeeLead[] {
  const includeCalledLeads = Boolean(options.includeCalledLeads);
  const allowedStatuses = new Set<LeadStatus>(
    eligibleStatuses.length > 0 ? eligibleStatuses : DEFAULT_ELIGIBLE_LEAD_STATUSES
  );
  const seenIds = new Set<number>();
  const filtered: EmployeeLead[] = [];

  for (const lead of leads) {
    if (!lead || seenIds.has(lead.id)) continue;
    if (!allowedStatuses.has(lead.status)) continue;
    if (!isLeadDialable(lead)) continue;
    if (!includeCalledLeads && !isLeadPendingCall(lead)) continue;
    seenIds.add(lead.id);
    filtered.push(lead);
  }

  return filtered.sort(compareAutoDialerLeadPriority);
}

export interface FetchAssignedLeadsPageFn {
  (params: { page: number; page_size: number }, signal?: AbortSignal): Promise<
    PaginatedResponse<EmployeeLead>
  >;
}

/**
 * Fetches all pages of eligible assigned leads for the authenticated employee so Auto Dialer
 * never silently stops after the first page.
 *
 * Uses the high-efficiency `/api/v1/leads/dialer-queue/` endpoint (`page_size=500`,
 * server-side pending/status filtering) by default, with automatic fallback to
 * `/api/v1/leads/` if connecting to an older backend that does not yet expose it.
 */
export async function fetchAllEligibleAssignedLeads(
  options: {
    eligibleStatuses?: LeadStatus[];
    includeCalledLeads?: boolean;
    pageSize?: number;
    maxPages?: number;
    signal?: AbortSignal;
    fetchPage?: FetchAssignedLeadsPageFn;
  } = {}
): Promise<{
  eligibleLeads: EmployeeLead[];
  leadsById: Record<number, EmployeeLead>;
}> {
  const eligibleStatuses =
    options.eligibleStatuses ?? DEFAULT_ELIGIBLE_LEAD_STATUSES;
  const includeCalledLeads = Boolean(options.includeCalledLeads);
  const usesCustomFetcher = Boolean(options.fetchPage);
  let activePageSize = options.pageSize ?? (usesCustomFetcher ? 100 : 500);
  let activeMaxPages = options.maxPages ?? (usesCustomFetcher ? 25 : 20);
  let activeFetcher: FetchAssignedLeadsPageFn =
    options.fetchPage ??
    ((pageParams, signal) =>
      fetchDialerQueueLeads(
        {
          page: pageParams.page,
          page_size: pageParams.page_size,
          include_called: includeCalledLeads,
          statuses: eligibleStatuses,
        },
        signal
      ));
  let fellBackToStandardLeads = usesCustomFetcher;

  const allLeads: EmployeeLead[] = [];
  const leadsById: Record<number, EmployeeLead> = {};

  for (let page = 1; page <= activeMaxPages; page += 1) {
    let response: PaginatedResponse<EmployeeLead>;
    try {
      response = await activeFetcher(
        { page, page_size: activePageSize },
        options.signal
      );
    } catch (err) {
      if (
        !fellBackToStandardLeads &&
        page === 1 &&
        err instanceof ApiError &&
        err.status === 404
      ) {
        fellBackToStandardLeads = true;
        activeFetcher = fetchAssignedLeads;
        activePageSize = Math.min(options.pageSize ?? 100, 100);
        activeMaxPages = options.maxPages ?? 25;
        response = await activeFetcher(
          { page, page_size: activePageSize },
          options.signal
        );
      } else {
        throw err;
      }
    }

    for (const lead of response.results) {
      if (
        lead &&
        Number.isInteger(lead.id) &&
        lead.id > 0 &&
        !leadsById[lead.id]
      ) {
        leadsById[lead.id] = lead;
        allLeads.push(lead);
      }
    }
    if (
      !response.next ||
      response.results.length === 0 ||
      allLeads.length >= response.count
    ) {
      break;
    }
  }

  const eligibleLeads = filterAndOrderEligibleLeads(allLeads, eligibleStatuses, {
    includeCalledLeads,
  });
  return { eligibleLeads, leadsById };
}

export function resolveNextLeadId(
  queueLeadIds: number[],
  completedLeadIds: number[],
  skippedLeadIds: number[]
): number | null {
  const doneSet = new Set<number>([...completedLeadIds, ...skippedLeadIds]);
  for (const leadId of queueLeadIds) {
    if (!doneSet.has(leadId)) {
      return leadId;
    }
  }
  return null;
}

export function computeAutoDialerProgress(
  session: AutoDialerSessionState | null
): AutoDialerProgressSummary {
  if (!session) {
    return {
      totalQueued: 0,
      completedCount: 0,
      skippedCount: 0,
      remainingCount: 0,
    };
  }
  const completedSet = new Set(session.completedLeadIds);
  const skippedSet = new Set(session.skippedLeads.map((s) => s.leadId));
  let remainingCount = 0;
  for (const id of session.queueLeadIds) {
    if (!completedSet.has(id) && !skippedSet.has(id)) {
      remainingCount += 1;
    }
  }
  return {
    totalQueued: session.queueLeadIds.length,
    completedCount: completedSet.size,
    skippedCount: skippedSet.size,
    remainingCount,
  };
}

export function createAutoDialerSession(params: {
  userId: number;
  leads: EmployeeLead[];
  eligibleStatuses?: LeadStatus[];
  includeCalledLeads?: boolean;
  nowIso?: string;
}): AutoDialerSessionState {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const eligibleStatuses =
    params.eligibleStatuses && params.eligibleStatuses.length > 0
      ? params.eligibleStatuses
      : DEFAULT_ELIGIBLE_LEAD_STATUSES;
  const includeCalledLeads = Boolean(params.includeCalledLeads);
  const ordered = filterAndOrderEligibleLeads(params.leads, eligibleStatuses, {
    includeCalledLeads,
  });
  const queueLeadIds = ordered.map((lead) => lead.id);
  const currentLeadId = queueLeadIds[0] ?? null;

  return {
    sessionId: generateIdempotencyKey(),
    userId: params.userId,
    status: currentLeadId !== null ? 'active' : 'stopped',
    startedAtIso: nowIso,
    updatedAtIso: nowIso,
    eligibleStatuses,
    includeCalledLeads,
    queueLeadIds,
    currentLeadId,
    completedLeadIds: [],
    skippedLeads: [],
    activeAttemptDraft: null,
  };
}

export function pauseAutoDialerSession(
  session: AutoDialerSessionState,
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  if (session.status !== 'active') {
    return session;
  }
  return {
    ...session,
    status: 'paused',
    updatedAtIso: nowIso,
  };
}

export function resumeAutoDialerSession(
  session: AutoDialerSessionState,
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  const nextLeadId =
    session.currentLeadId ??
    resolveNextLeadId(
      session.queueLeadIds,
      session.completedLeadIds,
      session.skippedLeads.map((s) => s.leadId)
    );
  return {
    ...session,
    status: nextLeadId !== null ? 'active' : 'stopped',
    currentLeadId: nextLeadId,
    updatedAtIso: nowIso,
  };
}

export function stopAutoDialerSession(
  session: AutoDialerSessionState,
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  return {
    ...session,
    status: 'stopped',
    currentLeadId: null,
    updatedAtIso: nowIso,
  };
}

/**
 * Marks a lead as already called inside an active/paused session even if the call
 * was submitted outside the Auto Dialer screen (e.g. quick call from Leads tab).
 */
export function markLeadCalledInSession(
  session: AutoDialerSessionState,
  calledLeadId: number,
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  if (!Number.isInteger(calledLeadId) || calledLeadId <= 0) {
    return session;
  }
  const inQueue =
    session.queueLeadIds.includes(calledLeadId) ||
    session.currentLeadId === calledLeadId;
  if (!inQueue) {
    return session;
  }

  const completedLeadIds = session.completedLeadIds.includes(calledLeadId)
    ? session.completedLeadIds
    : [...session.completedLeadIds, calledLeadId];

  const shouldClearDraft = session.activeAttemptDraft?.leadId === calledLeadId;
  const nextLeadId =
    session.currentLeadId === calledLeadId
      ? resolveNextLeadId(
          session.queueLeadIds,
          completedLeadIds,
          session.skippedLeads.map((item) => item.leadId)
        )
      : session.currentLeadId;

  return {
    ...session,
    completedLeadIds,
    currentLeadId: nextLeadId,
    activeAttemptDraft: shouldClearDraft ? null : session.activeAttemptDraft,
    status:
      nextLeadId === null && session.status === 'active'
        ? 'stopped'
        : session.status,
    updatedAtIso: nowIso,
  };
}

export function skipCurrentDialerLead(
  session: AutoDialerSessionState,
  reason = '',
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  const targetLeadId = session.currentLeadId;
  if (targetLeadId === null) {
    return session;
  }

  const alreadySkipped = session.skippedLeads.some(
    (item) => item.leadId === targetLeadId
  );
  const updatedSkipped = alreadySkipped
    ? session.skippedLeads
    : [
        ...session.skippedLeads,
        {
          leadId: targetLeadId,
          reason: reason.trim(),
          skippedAtIso: nowIso,
        },
      ];

  const nextLeadId = resolveNextLeadId(
    session.queueLeadIds,
    session.completedLeadIds,
    updatedSkipped.map((item) => item.leadId)
  );

  // If the skipped lead had an unsaved draft, clear that draft only when explicitly skipping.
  const updatedDraft =
    session.activeAttemptDraft?.leadId === targetLeadId
      ? null
      : session.activeAttemptDraft;

  return {
    ...session,
    currentLeadId: nextLeadId,
    skippedLeads: updatedSkipped,
    activeAttemptDraft: updatedDraft,
    status: nextLeadId !== null ? session.status : 'stopped',
    updatedAtIso: nowIso,
  };
}

/**
 * Computes the detected call duration in whole seconds (`0..86400`) from native
 * OFFHOOK -> IDLE transitions.
 *
 * - Prefers monotonic elapsed time (`idleMonotonicMs - offhookMonotonicMs`) when
 *   both readings come from the same boot/process (`idleMonotonicMs >= offhookMonotonicMs`).
 * - Falls back to wall-clock (`idleEndedAtIso - offhookStartedAtIso`) only if monotonic
 *   readings are unavailable or reset across a reboot.
 * - Also computes consistent `(started_at, ended_at)` timestamps anchored to `idleEndedAtIso`
 *   so the backend `int((ended_at - started_at).total_seconds())` matches `detectedDurationSeconds`.
 */
export function calculateDetectedCallDurationAndTimestamps(params: {
  offhookStartedAtIso: string;
  idleEndedAtIso: string;
  offhookMonotonicMs?: number | null;
  idleMonotonicMs?: number | null;
}): {
  detectedDurationSeconds: number;
  startedAtIso: string;
  endedAtIso: string;
} {
  const offhookWallMs = Date.parse(params.offhookStartedAtIso);
  const idleWallMs = Date.parse(params.idleEndedAtIso);
  if (!Number.isFinite(offhookWallMs) || !Number.isFinite(idleWallMs)) {
    throw new Error('Invalid OFFHOOK or IDLE wall-clock timestamp.');
  }

  let rawSeconds: number;
  if (
    typeof params.offhookMonotonicMs === 'number' &&
    typeof params.idleMonotonicMs === 'number' &&
    Number.isFinite(params.offhookMonotonicMs) &&
    Number.isFinite(params.idleMonotonicMs) &&
    params.idleMonotonicMs >= params.offhookMonotonicMs
  ) {
    rawSeconds = Math.round(
      (params.idleMonotonicMs - params.offhookMonotonicMs) / 1000
    );
  } else {
    rawSeconds = Math.round(Math.max(0, idleWallMs - offhookWallMs) / 1000);
  }

  const detectedDurationSeconds = Math.min(
    MAX_CALL_DURATION_SECONDS,
    Math.max(0, rawSeconds)
  );

  const safeEndMs = Math.min(idleWallMs, Date.now());
  const safeStartMs = safeEndMs - detectedDurationSeconds * 1000;

  return {
    detectedDurationSeconds,
    startedAtIso: toExplicitOffsetIsoString(new Date(safeStartMs)),
    endedAtIso: toExplicitOffsetIsoString(new Date(safeEndMs)),
  };
}

/**
 * Initiates a direct native Android call (`Intent.ACTION_CALL`) or explicit fallback dialer
 * (`Intent.ACTION_DIAL`) for the current queued lead after the 3-second countdown completes.
 *
 * Persists the attempt draft with a frozen UUID `client_event_id` BEFORE invoking native calling.
 */
export async function initiateNativeAutoDialerCallAttempt(
  session: AutoDialerSessionState,
  lead: EmployeeLead,
  options: {
    mode?: CallLaunchActionMode;
    nowIso?: string;
    monotonicMs?: number;
    onPreLaunchSessionReady?: (preLaunchSession: AutoDialerSessionState) => void;
  } = {}
): Promise<{
  session: AutoDialerSessionState;
  draft: AutoDialerAttemptDraft;
}> {
  if (!lead || lead.id !== session.currentLeadId) {
    throw new Error(
      'Selected lead does not match the current Auto Dialer queue item.'
    );
  }
  if (session.completedLeadIds.includes(lead.id)) {
    throw new Error(
      'This lead has already been called in the current Auto Dialer session.'
    );
  }

  const { normalizedPhone } = buildTelUri(lead.phone);
  const perms = await checkAutoDialerPermissions();
  const mode: CallLaunchActionMode = options.mode ?? 'ACTION_CALL';

  if (mode === 'ACTION_CALL' && !perms.canDirectCall) {
    throw new Error(
      'Direct phone call permission (CALL_PHONE) is required to place calls automatically.'
    );
  }

  const openedAtIso = options.nowIso ?? new Date().toISOString();
  const monotonicMs =
    typeof options.monotonicMs === 'number'
      ? options.monotonicMs
      : await getNativeMonotonicTimeMs();

  // Reuse existing UUID only if retrying an unsubmitted draft for the exact same lead
  const existingDraft = session.activeAttemptDraft;
  const clientEventId =
    existingDraft &&
    existingDraft.leadId === lead.id &&
    existingDraft.attemptState !== 'SUBMITTED' &&
    existingDraft.attemptState !== 'CANCELLED'
      ? existingDraft.clientEventId
      : generateIdempotencyKey();

  const initialFailureReason =
    mode === 'ACTION_DIAL_FALLBACK'
      ? 'System dialer fallback (ACTION_DIAL) was used because direct calling permission (CALL_PHONE) was not granted. Please enter call duration manually.'
      : !perms.canDetectCallState
        ? 'Phone state permission (READ_PHONE_STATE) was not granted, so automatic call duration detection is unavailable. Please enter call duration manually.'
        : null;

  const draft: AutoDialerAttemptDraft = {
    clientEventId,
    leadId: lead.id,
    leadName: lead.name || `Lead #${lead.id}`,
    normalizedPhone,
    dialerOpenedAtIso: openedAtIso,
    returnedToAppAtIso: null,
    suggestedDurationSeconds: null,
    attemptState: 'CALL_INITIATED',
    callActionMode: mode,
    callInitiatedMonotonicMs: monotonicMs,
    offhookStartedAtIso: null,
    offhookMonotonicMs: null,
    idleEndedAtIso: null,
    idleMonotonicMs: null,
    detectedDurationSeconds: null,
    durationSource: initialFailureReason ? 'MANUAL_FALLBACK' : undefined,
    detectionFailureReason: initialFailureReason,
    interruptedByIncomingCall: false,
    selectedOutcomeCode: existingDraft?.selectedOutcomeCode,
    confirmedDurationSeconds: undefined,
    employeeNotes: existingDraft?.employeeNotes,
    frozenStartedAtIso: undefined,
    frozenEndedAtIso: undefined,
    lastError: null,
  };

  const updatedSession: AutoDialerSessionState = {
    ...session,
    status: 'active',
    activeAttemptDraft: draft,
    updatedAtIso: openedAtIso,
  };

  // Persist and update in-memory session ref BEFORE launching native call so immediate
  // synchronous OFFHOOK callbacks on Android 16 see the active attempt draft.
  await savePersistedDialerSession(updatedSession);
  options.onPreLaunchSessionReady?.(updatedSession);

  try {
    if (mode === 'ACTION_CALL') {
      await launchNativeDirectCall(normalizedPhone);
    } else {
      await launchFallbackDialer(normalizedPhone);
    }
  } catch (err) {
    const failedDraft: AutoDialerAttemptDraft = {
      ...draft,
      attemptState: 'FAILED',
      lastError:
        err instanceof Error
          ? err.message
          : 'Failed to launch native phone call.',
    };
    const failedSession: AutoDialerSessionState = {
      ...updatedSession,
      activeAttemptDraft: null,
    };
    await savePersistedDialerSession(failedSession);
    throw new Error(failedDraft.lastError || 'Failed to launch native phone call.');
  }

  return {
    session: updatedSession,
    draft,
  };
}

/**
 * Legacy-compatible helper for opening the system dialer with `tel:` and persisting the draft.
 * Preserved for Phase 3A test compatibility and explicit dialer fallback flows.
 */
export async function initiateAutoDialerCallAttempt(
  session: AutoDialerSessionState,
  lead: EmployeeLead,
  options: {
    customLinker?: DialerLinker;
    nowIso?: string;
  } = {}
): Promise<{
  session: AutoDialerSessionState;
  draft: AutoDialerAttemptDraft;
  dialerResult: DialerLaunchResult;
}> {
  if (!lead || lead.id !== session.currentLeadId) {
    throw new Error(
      'Selected lead does not match the current Auto Dialer queue item.'
    );
  }
  if (session.completedLeadIds.includes(lead.id)) {
    throw new Error(
      'This lead has already been called in the current Auto Dialer session.'
    );
  }

  const { normalizedPhone } = buildTelUri(lead.phone);
  const openedAtIso = options.nowIso ?? new Date().toISOString();

  const existingDraft = session.activeAttemptDraft;
  const clientEventId =
    existingDraft && existingDraft.leadId === lead.id
      ? existingDraft.clientEventId
      : generateIdempotencyKey();

  const draft: AutoDialerAttemptDraft = {
    clientEventId,
    leadId: lead.id,
    leadName: lead.name || `Lead #${lead.id}`,
    normalizedPhone,
    dialerOpenedAtIso: openedAtIso,
    returnedToAppAtIso: null,
    suggestedDurationSeconds: existingDraft?.suggestedDurationSeconds ?? null,
    attemptState: 'CALL_INITIATED',
    callActionMode: 'ACTION_DIAL_FALLBACK',
    selectedOutcomeCode: existingDraft?.selectedOutcomeCode,
    confirmedDurationSeconds: existingDraft?.confirmedDurationSeconds,
    employeeNotes: existingDraft?.employeeNotes,
    frozenStartedAtIso: existingDraft?.frozenStartedAtIso,
    frozenEndedAtIso: existingDraft?.frozenEndedAtIso,
    lastError: null,
  };

  const updatedSession: AutoDialerSessionState = {
    ...session,
    status: 'active',
    activeAttemptDraft: draft,
    updatedAtIso: openedAtIso,
  };

  await savePersistedDialerSession(updatedSession);

  const dialerResult = await openNativeDialer(lead.phone, options.customLinker);
  return {
    session: updatedSession,
    draft,
    dialerResult,
  };
}

/**
 * Processes a native Android call-state change event (`IDLE`, `RINGING`, `OFFHOOK`)
 * against the active outgoing attempt state machine.
 */
export function processNativeCallStateEvent(
  session: AutoDialerSessionState | null,
  event: NativeCallStateEvent
): {
  session: AutoDialerSessionState | null;
  shouldOpenOutcomeScreen: boolean;
  draft: AutoDialerAttemptDraft | null;
} {
  if (!session || !session.activeAttemptDraft) {
    return {
      session,
      shouldOpenOutcomeScreen: false,
      draft: null,
    };
  }

  const draft = session.activeAttemptDraft;
  const currentState: CallAttemptLifecycleState =
    draft.attemptState ?? 'CALL_INITIATED';

  // Ignore events when the attempt is already waiting for outcome submission, submitted, or cancelled
  if (
    currentState === 'OUTCOME_PENDING' ||
    currentState === 'SUBMITTED' ||
    currentState === 'CANCELLED' ||
    currentState === 'PREPARED' ||
    currentState === 'COUNTDOWN'
  ) {
    return {
      session,
      shouldOpenOutcomeScreen: false,
      draft,
    };
  }

  const eventIso = new Date(event.timestampMs).toISOString();

  // 1. Incoming call state (RINGING) detected while an outgoing attempt is active
  if (event.state === 'RINGING') {
    const nextState: CallAttemptLifecycleState =
      currentState === 'CALL_INITIATED' ? 'RINGING' : currentState;
    const updatedDraft: AutoDialerAttemptDraft = {
      ...draft,
      attemptState: nextState,
      interruptedByIncomingCall: true,
    };
    const updatedSession: AutoDialerSessionState = {
      ...session,
      activeAttemptDraft: updatedDraft,
      updatedAtIso: eventIso,
    };
    return {
      session: updatedSession,
      shouldOpenOutcomeScreen: false,
      draft: updatedDraft,
    };
  }

  // 2. Call entered OFFHOOK (dialing / active / on hold)
  if (event.state === 'OFFHOOK') {
    const isFirstOffhook = !draft.offhookStartedAtIso;
    const updatedDraft: AutoDialerAttemptDraft = {
      ...draft,
      attemptState: 'OFFHOOK',
      offhookStartedAtIso: isFirstOffhook ? eventIso : draft.offhookStartedAtIso,
      offhookMonotonicMs:
        isFirstOffhook || draft.offhookMonotonicMs == null
          ? event.monotonicMs
          : draft.offhookMonotonicMs,
    };
    const updatedSession: AutoDialerSessionState = {
      ...session,
      activeAttemptDraft: updatedDraft,
      updatedAtIso: eventIso,
    };
    return {
      session: updatedSession,
      shouldOpenOutcomeScreen: false,
      draft: updatedDraft,
    };
  }

  // 3. Device returned to IDLE
  if (event.state === 'IDLE') {
    // Case A: OFFHOOK was previously observed -> calculate detected call duration
    if (draft.offhookStartedAtIso) {
      const calc = calculateDetectedCallDurationAndTimestamps({
        offhookStartedAtIso: draft.offhookStartedAtIso,
        idleEndedAtIso: eventIso,
        offhookMonotonicMs: draft.offhookMonotonicMs,
        idleMonotonicMs: event.monotonicMs,
      });

      const isAmbiguous = Boolean(draft.interruptedByIncomingCall);
      const durationSource: CallDurationDetectionSource = isAmbiguous
        ? 'AMBIGUOUS_FALLBACK'
        : 'DETECTED_CALL_STATE';
      const detectionFailureReason = isAmbiguous
        ? 'An incoming call state (RINGING) overlapped this outgoing attempt. Please verify the detected call duration before submitting.'
        : null;

      const updatedDraft: AutoDialerAttemptDraft = {
        ...draft,
        attemptState: 'OUTCOME_PENDING',
        idleEndedAtIso: eventIso,
        idleMonotonicMs: event.monotonicMs,
        returnedToAppAtIso: draft.returnedToAppAtIso ?? eventIso,
        detectedDurationSeconds: calc.detectedDurationSeconds,
        suggestedDurationSeconds: calc.detectedDurationSeconds,
        confirmedDurationSeconds: calc.detectedDurationSeconds,
        durationSource,
        detectionFailureReason,
        frozenStartedAtIso: calc.startedAtIso,
        frozenEndedAtIso: calc.endedAtIso,
      };
      const updatedSession: AutoDialerSessionState = {
        ...session,
        activeAttemptDraft: updatedDraft,
        updatedAtIso: eventIso,
      };
      return {
        session: updatedSession,
        shouldOpenOutcomeScreen: true,
        draft: updatedDraft,
      };
    }

    // Case B: OFFHOOK has NOT been observed yet.
    // Ignore the initial IDLE callback that Android TelephonyCallback fires on listener registration
    // within INITIAL_IDLE_GRACE_WINDOW_MS of call initiation, or an unrelated incoming RINGING -> IDLE
    // that happened before our outgoing call ever went OFFHOOK.
    const initiatedMs = Date.parse(draft.dialerOpenedAtIso);
    const elapsedSinceInitiationMs = Number.isFinite(initiatedMs)
      ? Math.max(0, event.timestampMs - initiatedMs)
      : 0;

    if (
      currentState === 'RINGING' ||
      elapsedSinceInitiationMs < INITIAL_IDLE_GRACE_WINDOW_MS
    ) {
      return {
        session,
        shouldOpenOutcomeScreen: false,
        draft,
      };
    }

    // IDLE after grace period without OFFHOOK -> transition to OUTCOME_PENDING with manual fallback
    const updatedDraft: AutoDialerAttemptDraft = {
      ...draft,
      attemptState: 'OUTCOME_PENDING',
      idleEndedAtIso: eventIso,
      idleMonotonicMs: event.monotonicMs,
      returnedToAppAtIso: draft.returnedToAppAtIso ?? eventIso,
      detectedDurationSeconds: null,
      suggestedDurationSeconds: null,
      durationSource: 'MANUAL_FALLBACK',
      detectionFailureReason:
        draft.detectionFailureReason ||
        'No active call state (OFFHOOK) was detected before the phone returned to IDLE. Please enter the call duration manually or discard if no call was placed.',
    };
    const updatedSession: AutoDialerSessionState = {
      ...session,
      activeAttemptDraft: updatedDraft,
      updatedAtIso: eventIso,
    };
    return {
      session: updatedSession,
      shouldOpenOutcomeScreen: true,
      draft: updatedDraft,
    };
  }

  return {
    session,
    shouldOpenOutcomeScreen: false,
    draft,
  };
}

/**
 * Reconciles the active call attempt when the app returns to foreground (`AppState === 'active'`),
 * handling devices that delay background callbacks or attempts where `READ_PHONE_STATE` was denied.
 *
 * Never fabricates detected timestamps when native events are missing.
 */
export function reconcileAttemptOnForegroundReturn(params: {
  session: AutoDialerSessionState | null;
  previousAppState: string;
  nextAppState: string;
  currentNativeState: NativeCallState;
  canDetectCallState: boolean;
  nativeMetrics?: NativeCallAttemptMetrics | null;
  nowMs?: number;
  monotonicMs?: number;
}): {
  session: AutoDialerSessionState | null;
  shouldOpenOutcomeScreen: boolean;
  draft: AutoDialerAttemptDraft | null;
} {
  const {
    session,
    previousAppState,
    nextAppState,
    currentNativeState,
    canDetectCallState,
    nativeMetrics,
  } = params;
  const nowMs = params.nowMs ?? Date.now();
  const monotonicMs = params.monotonicMs ?? nowMs;

  if (!session || !session.activeAttemptDraft) {
    return {
      session,
      shouldOpenOutcomeScreen: false,
      draft: null,
    };
  }

  const wasBackgrounded =
    previousAppState === 'background' || previousAppState === 'inactive';
  if (!wasBackgrounded || nextAppState !== 'active') {
    return {
      session,
      shouldOpenOutcomeScreen: false,
      draft: session.activeAttemptDraft,
    };
  }

  // Merge native Kotlin metrics if CallstateModule captured OFFHOOK/IDLE while MainActivity was paused
  let activeSession = session;
  let draft = session.activeAttemptDraft;
  const openedMs = Date.parse(draft.dialerOpenedAtIso);

  if (
    nativeMetrics &&
    nativeMetrics.offhookWallMs > 0 &&
    (!Number.isFinite(openedMs) || nativeMetrics.offhookWallMs >= openedMs - 2000)
  ) {
    const mergedDraft: AutoDialerAttemptDraft = {
      ...draft,
      attemptState:
        draft.attemptState === 'CALL_INITIATED' ? 'OFFHOOK' : draft.attemptState,
      offhookStartedAtIso:
        draft.offhookStartedAtIso ??
        new Date(nativeMetrics.offhookWallMs).toISOString(),
      offhookMonotonicMs:
        draft.offhookMonotonicMs ?? nativeMetrics.offhookMonotonicMs,
      interruptedByIncomingCall:
        Boolean(draft.interruptedByIncomingCall) ||
        Boolean(nativeMetrics.interruptedByRinging),
    };
    draft = mergedDraft;
    activeSession = {
      ...session,
      activeAttemptDraft: mergedDraft,
    };
  }

  const elapsedMs = Number.isFinite(openedMs) ? Math.max(0, nowMs - openedMs) : 0;

  if (previousAppState === 'inactive' && elapsedMs < MIN_DIALER_BACKGROUND_MS) {
    return {
      session: activeSession,
      shouldOpenOutcomeScreen: false,
      draft,
    };
  }

  // Guard against Android's transparent UserCallActivity ACTION_CALL trampoline
  // which briefly pauses and resumes MainActivity (~300-600ms after startCall)
  // before Telecom launches the actual InCallActivity screen (~1.2s after startCall).
  if (
    draft.callActionMode === 'ACTION_CALL' &&
    !draft.offhookStartedAtIso &&
    canDetectCallState &&
    elapsedMs < CALL_LAUNCH_TRAMPOLINE_GRACE_MS
  ) {
    return {
      session: activeSession,
      shouldOpenOutcomeScreen: false,
      draft,
    };
  }

  // If the native IDLE listener already transitioned the draft to OUTCOME_PENDING, open outcome screen
  if (draft.attemptState === 'OUTCOME_PENDING') {
    return {
      session: activeSession,
      shouldOpenOutcomeScreen: true,
      draft,
    };
  }

  // If the phone is currently OFFHOOK or RINGING, the call is still active — do NOT open outcome screen yet
  if (currentNativeState === 'OFFHOOK') {
    const nowIso = new Date(nowMs).toISOString();
    const updatedDraft: AutoDialerAttemptDraft = {
      ...draft,
      attemptState: 'OFFHOOK',
      offhookStartedAtIso: draft.offhookStartedAtIso ?? nowIso,
      offhookMonotonicMs: draft.offhookMonotonicMs ?? monotonicMs,
    };
    const updatedSession: AutoDialerSessionState = {
      ...activeSession,
      activeAttemptDraft: updatedDraft,
      updatedAtIso: nowIso,
    };
    return {
      session: updatedSession,
      shouldOpenOutcomeScreen: false,
      draft: updatedDraft,
    };
  }

  if (currentNativeState === 'RINGING') {
    return {
      session: activeSession,
      shouldOpenOutcomeScreen: false,
      draft,
    };
  }

  // Phone is now IDLE (or UNKNOWN when READ_PHONE_STATE is denied) upon returning to the app
  if (draft.offhookStartedAtIso && currentNativeState === 'IDLE') {
    const effectiveIdleWallMs =
      nativeMetrics && nativeMetrics.idleWallMs >= Date.parse(draft.offhookStartedAtIso)
        ? nativeMetrics.idleWallMs
        : nowMs;
    const effectiveIdleMonoMs =
      nativeMetrics &&
      nativeMetrics.idleMonotonicMs > 0 &&
      typeof draft.offhookMonotonicMs === 'number' &&
      nativeMetrics.idleMonotonicMs >= draft.offhookMonotonicMs
        ? nativeMetrics.idleMonotonicMs
        : monotonicMs;

    return processNativeCallStateEvent(activeSession, {
      state: 'IDLE',
      timestampMs: effectiveIdleWallMs,
      monotonicMs: effectiveIdleMonoMs,
    });
  }

  // Neither OFFHOOK nor IDLE was observed -> do NOT fabricate detected duration from app-background time
  const returnedIso = new Date(nowMs).toISOString();
  const reason =
    draft.detectionFailureReason ||
    (!canDetectCallState
      ? 'Phone state permission (READ_PHONE_STATE) was not granted, so call duration could not be detected automatically.'
      : draft.callActionMode === 'ACTION_DIAL_FALLBACK'
        ? 'System dialer fallback (ACTION_DIAL) was used without native call-state tracking.'
        : 'Native Android call-state events (OFFHOOK → IDLE) were not delivered for this attempt. Please enter the call duration manually.');

  const updatedDraft: AutoDialerAttemptDraft = {
    ...draft,
    attemptState: 'OUTCOME_PENDING',
    returnedToAppAtIso: draft.returnedToAppAtIso ?? returnedIso,
    detectedDurationSeconds: null,
    suggestedDurationSeconds: null,
    durationSource: 'MANUAL_FALLBACK',
    detectionFailureReason: reason,
  };
  const updatedSession: AutoDialerSessionState = {
    ...session,
    activeAttemptDraft: updatedDraft,
    updatedAtIso: returnedIso,
  };
  return {
    session: updatedSession,
    shouldOpenOutcomeScreen: true,
    draft: updatedDraft,
  };
}

/**
 * Legacy AppState transition helper preserved for existing Phase 3A test suite compatibility.
 */
export function handleDialerAppStateTransition(
  session: AutoDialerSessionState | null,
  previousAppState: string,
  nextAppState: string,
  nowMs: number = Date.now()
): {
  session: AutoDialerSessionState | null;
  shouldOpenOutcomeScreen: boolean;
  draft: AutoDialerAttemptDraft | null;
} {
  if (!session || !session.activeAttemptDraft) {
    return {
      session,
      shouldOpenOutcomeScreen: false,
      draft: null,
    };
  }

  const wasBackgrounded =
    previousAppState === 'background' || previousAppState === 'inactive';
  if (!wasBackgrounded || nextAppState !== 'active') {
    return {
      session,
      shouldOpenOutcomeScreen: false,
      draft: session.activeAttemptDraft,
    };
  }

  const draft = session.activeAttemptDraft;
  const openedMs = Date.parse(draft.dialerOpenedAtIso);
  const elapsedMs = Number.isFinite(openedMs) ? Math.max(0, nowMs - openedMs) : 0;

  if (previousAppState === 'inactive' && elapsedMs < MIN_DIALER_BACKGROUND_MS) {
    return {
      session,
      shouldOpenOutcomeScreen: false,
      draft,
    };
  }

  const suggestedSeconds = Math.min(
    MAX_CALL_DURATION_SECONDS,
    Math.max(0, Math.floor(elapsedMs / 1000))
  );
  const returnedIso = new Date(nowMs).toISOString();

  const updatedDraft: AutoDialerAttemptDraft = {
    ...draft,
    returnedToAppAtIso: draft.returnedToAppAtIso ?? returnedIso,
    suggestedDurationSeconds:
      draft.suggestedDurationSeconds !== null
        ? draft.suggestedDurationSeconds
        : suggestedSeconds,
  };

  const updatedSession: AutoDialerSessionState = {
    ...session,
    activeAttemptDraft: updatedDraft,
    updatedAtIso: returnedIso,
  };

  return {
    session: updatedSession,
    shouldOpenOutcomeScreen: true,
    draft: updatedDraft,
  };
}

export function updateActiveAttemptDraftFields(
  session: AutoDialerSessionState,
  updates: Partial<
    Pick<
      AutoDialerAttemptDraft,
      | 'attemptState'
      | 'selectedOutcomeCode'
      | 'interestedStream'
      | 'interestedSubStream'
      | 'interestedInstituteIds'
      | 'interestedCourseIds'
      | 'confirmedDurationSeconds'
      | 'detectedDurationSeconds'
      | 'durationSource'
      | 'detectionFailureReason'
      | 'employeeNotes'
      | 'frozenStartedAtIso'
      | 'frozenEndedAtIso'
      | 'lastError'
    >
  >,
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  if (!session.activeAttemptDraft) {
    return session;
  }
  return {
    ...session,
    activeAttemptDraft: {
      ...session.activeAttemptDraft,
      ...updates,
    },
    updatedAtIso: nowIso,
  };
}

export function completeCurrentCallAttempt(
  session: AutoDialerSessionState,
  completedLeadId: number,
  clientEventId: string,
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  if (session.activeAttemptDraft?.attemptState === 'SUBMITTED') {
    throw new Error('This call attempt has already been submitted.');
  }

  const normalizedEventId = clientEventId.trim().toLowerCase();
  const completedLeadIds = session.completedLeadIds.includes(completedLeadId)
    ? session.completedLeadIds
    : [...session.completedLeadIds, completedLeadId];

  const shouldClearDraft =
    !session.activeAttemptDraft ||
    session.activeAttemptDraft.clientEventId === normalizedEventId ||
    session.activeAttemptDraft.leadId === completedLeadId;

  const nextLeadId = resolveNextLeadId(
    session.queueLeadIds,
    completedLeadIds,
    session.skippedLeads.map((item) => item.leadId)
  );

  return {
    ...session,
    completedLeadIds,
    currentLeadId: nextLeadId,
    activeAttemptDraft: shouldClearDraft ? null : session.activeAttemptDraft,
    status: nextLeadId !== null ? session.status : 'stopped',
    updatedAtIso: nowIso,
  };
}

export function abandonActiveAttemptDraft(
  session: AutoDialerSessionState,
  reason = 'Call attempt abandoned by employee',
  advanceToNext = true,
  nowIso: string = new Date().toISOString()
): AutoDialerSessionState {
  const draftLeadId = session.activeAttemptDraft?.leadId ?? session.currentLeadId;
  if (!advanceToNext || draftLeadId === null) {
    return {
      ...session,
      activeAttemptDraft: null,
      updatedAtIso: nowIso,
    };
  }
  return skipCurrentDialerLead(
    {
      ...session,
      activeAttemptDraft: null,
    },
    reason,
    nowIso
  );
}

/**
 * Safely reconciles the session queue when the assigned lead list is refreshed mid-session.
 *
 * - Drops reassigned, archived, or already-called leads (when `includeCalledLeads` is false).
 * - Promotes newly assigned higher-priority batches ahead of older pending batches, and switches
 *   `currentLeadId` to the new priority pending lead when no active call draft is in progress.
 */
export function mergeRefreshedLeadsIntoSession(
  session: AutoDialerSessionState,
  freshLeads: EmployeeLead[],
  nowIso: string = new Date().toISOString()
): {
  session: AutoDialerSessionState;
  currentLeadUnavailableReason: string | null;
  priorityQueueNotice: string | null;
} {
  const includeCalledLeads = Boolean(session.includeCalledLeads);
  const freshEligible = filterAndOrderEligibleLeads(
    freshLeads,
    session.eligibleStatuses,
    { includeCalledLeads }
  );
  const freshMap = new Map<number, EmployeeLead>(
    freshLeads.map((l) => [l.id, l])
  );
  const freshEligibleIds = new Set<number>(freshEligible.map((l) => l.id));

  const completedSet = new Set(session.completedLeadIds);
  const skippedSet = new Set(session.skippedLeads.map((s) => s.leadId));
  const previousQueueSet = new Set(session.queueLeadIds);
  const activeDraftLeadId = session.activeAttemptDraft?.leadId ?? null;

  // Keep already processed (completed/skipped) IDs so progress counts stay accurate
  const processedIds: number[] = [];
  const existingRemainingIds: number[] = [];
  for (const id of session.queueLeadIds) {
    if (completedSet.has(id) || skippedSet.has(id)) {
      processedIds.push(id);
    } else if (freshEligibleIds.has(id) || id === activeDraftLeadId) {
      existingRemainingIds.push(id);
    }
  }

  const newlyDiscoveredLeads = freshEligible.filter(
    (lead) =>
      !previousQueueSet.has(lead.id) &&
      !completedSet.has(lead.id) &&
      !skippedSet.has(lead.id)
  );

  const existingRemainingLeads = existingRemainingIds
    .map((id) => freshMap.get(id))
    .filter((lead): lead is EmployeeLead => Boolean(lead));

  // Detect whether any newly assigned lead (e.g. a brand new batch) has strictly newer
  // batch/assignment priority than any existing remaining pending lead.
  const hasNewerPriorityBatch = newlyDiscoveredLeads.some((newLead) =>
    existingRemainingLeads.some((oldLead) =>
      isStrictlyNewerPriorityLead(newLead, oldLead)
    )
  );

  let orderedRemainingIds: number[];
  if (hasNewerPriorityBatch) {
    // Re-rank all remaining leads by full priority order so the newly assigned batch leads
    // immediately jump to the front ahead of older pending batches.
    const remainingLeadMap = new Map<number, EmployeeLead>();
    for (const lead of freshEligible) {
      if (!completedSet.has(lead.id) && !skippedSet.has(lead.id)) {
        remainingLeadMap.set(lead.id, lead);
      }
    }
    const sortedRemaining = Array.from(remainingLeadMap.values()).sort(
      compareAutoDialerLeadPriority
    );
    orderedRemainingIds = sortedRemaining.map((l) => l.id);
    if (
      activeDraftLeadId !== null &&
      !completedSet.has(activeDraftLeadId) &&
      !skippedSet.has(activeDraftLeadId)
    ) {
      orderedRemainingIds = [
        activeDraftLeadId,
        ...orderedRemainingIds.filter((id) => id !== activeDraftLeadId),
      ];
    }
  } else {
    // Preserve stable order of existing remaining leads and append same-wave/lower-priority additions
    const seenRemaining = new Set(existingRemainingIds);
    orderedRemainingIds = [...existingRemainingIds];
    for (const lead of newlyDiscoveredLeads) {
      if (!seenRemaining.has(lead.id)) {
        seenRemaining.add(lead.id);
        orderedRemainingIds.push(lead.id);
      }
    }
  }

  const updatedQueueIds: number[] = [];
  const seenQueue = new Set<number>();
  for (const id of [...processedIds, ...orderedRemainingIds]) {
    if (!seenQueue.has(id)) {
      seenQueue.add(id);
      updatedQueueIds.push(id);
    }
  }

  const skippedIds = session.skippedLeads.map((s) => s.leadId);
  let currentLeadUnavailableReason: string | null = null;
  let priorityQueueNotice: string | null = null;
  let nextCurrentLeadId = session.currentLeadId;

  if (
    nextCurrentLeadId !== null &&
    !completedSet.has(nextCurrentLeadId) &&
    !skippedSet.has(nextCurrentLeadId)
  ) {
    const stillAssigned = freshMap.get(nextCurrentLeadId);
    if (!stillAssigned) {
      currentLeadUnavailableReason =
        'The current lead is no longer assigned to your account or was archived.';
      nextCurrentLeadId = resolveNextLeadId(
        updatedQueueIds,
        session.completedLeadIds,
        skippedIds
      );
    } else if (
      nextCurrentLeadId !== activeDraftLeadId &&
      !freshEligibleIds.has(nextCurrentLeadId)
    ) {
      // Lead was already called or moved to a non-eligible status -> advance immediately to next pending lead
      nextCurrentLeadId = resolveNextLeadId(
        updatedQueueIds,
        session.completedLeadIds,
        skippedIds
      );
    } else if (
      hasNewerPriorityBatch &&
      activeDraftLeadId === null &&
      orderedRemainingIds.length > 0 &&
      orderedRemainingIds[0] !== nextCurrentLeadId
    ) {
      const topLead = freshMap.get(orderedRemainingIds[0]);
      if (topLead && isStrictlyNewerPriorityLead(topLead, stillAssigned)) {
        nextCurrentLeadId = topLead.id;
        priorityQueueNotice = topLead.import_batch_name
          ? `New priority batch "${topLead.import_batch_name}" assigned — switched to its pending lead.`
          : 'New priority pending leads assigned — queue updated to call them first.';
      }
    }
  } else {
    nextCurrentLeadId = resolveNextLeadId(
      updatedQueueIds,
      session.completedLeadIds,
      skippedIds
    );
  }

  return {
    session: {
      ...session,
      queueLeadIds: updatedQueueIds,
      currentLeadId: nextCurrentLeadId,
      status:
        nextCurrentLeadId === null && session.status === 'active'
          ? 'stopped'
          : session.status,
      updatedAtIso: nowIso,
    },
    currentLeadUnavailableReason,
    priorityQueueNotice,
  };
}

/**
 * Reconciles a persisted draft upon app cold start / process restart.
 * If the app was terminated mid-call (`CALL_INITIATED` or `OFFHOOK`) and the phone is now `IDLE`,
 * transitions the attempt to `OUTCOME_PENDING` without fabricating missing events.
 */
export async function reconcileRestoredSessionDraft(
  restored: AutoDialerSessionState
): Promise<AutoDialerSessionState> {
  const draft = restored.activeAttemptDraft;
  if (!draft) {
    return restored;
  }

  if (
    draft.attemptState === 'CALL_INITIATED' ||
    draft.attemptState === 'OFFHOOK' ||
    draft.attemptState === 'RINGING'
  ) {
    const currentNativeState = await getNativeCallState();
    if (currentNativeState === 'OFFHOOK') {
      return restored;
    }

    const nowIso = new Date().toISOString();
    const updatedDraft: AutoDialerAttemptDraft = {
      ...draft,
      attemptState: 'OUTCOME_PENDING',
      returnedToAppAtIso: draft.returnedToAppAtIso ?? nowIso,
      detectedDurationSeconds: draft.detectedDurationSeconds ?? null,
      durationSource:
        draft.detectedDurationSeconds !== null &&
        draft.detectedDurationSeconds !== undefined
          ? draft.durationSource ?? 'DETECTED_CALL_STATE'
          : 'MANUAL_FALLBACK',
      detectionFailureReason:
        draft.detectedDurationSeconds !== null &&
        draft.detectedDurationSeconds !== undefined
          ? draft.detectionFailureReason ?? null
          : 'The application was restarted while the call was in progress before the disconnect event (IDLE) could be recorded. Please confirm the call duration manually.',
    };
    const updatedSession: AutoDialerSessionState = {
      ...restored,
      activeAttemptDraft: updatedDraft,
      updatedAtIso: nowIso,
    };
    await savePersistedDialerSession(updatedSession);
    return updatedSession;
  }

  return restored;
}

export {
  clearPersistedDialerSession,
  loadPersistedDialerSession,
  savePersistedDialerSession,
};
