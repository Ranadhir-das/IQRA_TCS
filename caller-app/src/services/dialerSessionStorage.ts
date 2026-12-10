import { LEAD_STATUS_META } from '../constants/leads.ts';
import type {
  AutoDialerAttemptDraft,
  AutoDialerSessionState,
  AutoDialerSessionStatus,
  AutoDialerSkippedLead,
  CallAttemptLifecycleState,
  CallDurationDetectionSource,
  CallLaunchActionMode,
  LeadStatus,
} from '../types/index.ts';
import { isValidUuid } from '../utils/idempotency.ts';
import {
  deleteSecureStoreItem,
  getSecureStoreItem,
  setSecureStoreItem,
} from './secureStorage.ts';

const DIALER_SESSION_KEY_PREFIX = 'iqra_tcs_autodialer_session_user_';

const VALID_SESSION_STATUSES: ReadonlySet<AutoDialerSessionStatus> = new Set([
  'idle',
  'active',
  'paused',
  'stopped',
]);

const RESTORABLE_ATTEMPT_STATES: ReadonlySet<CallAttemptLifecycleState> = new Set([
  'CALL_INITIATED',
  'RINGING',
  'OFFHOOK',
  'CALL_ENDED',
  'OUTCOME_PENDING',
  'FAILED',
]);

const NON_RESTORABLE_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  'PREPARED',
  'COUNTDOWN',
  'CANCELLED',
  'SUBMITTED',
]);

const VALID_DURATION_SOURCES: ReadonlySet<CallDurationDetectionSource> = new Set([
  'DETECTED_CALL_STATE',
  'MANUAL_FALLBACK',
  'MANUAL_CORRECTION',
  'AMBIGUOUS_FALLBACK',
]);

export function buildDialerSessionStorageKey(userId: number): string {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('A valid authenticated userId is required for Auto Dialer storage.');
  }
  return `${DIALER_SESSION_KEY_PREFIX}${userId}`;
}

function sanitizeAttemptDraft(raw: unknown): AutoDialerAttemptDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const clientEventId =
    typeof rec.clientEventId === 'string' ? rec.clientEventId.trim().toLowerCase() : '';
  const leadId = typeof rec.leadId === 'number' ? rec.leadId : Number(rec.leadId ?? 0);
  const normalizedPhone =
    typeof rec.normalizedPhone === 'string' ? rec.normalizedPhone.trim() : '';
  const dialerOpenedAtIso =
    typeof rec.dialerOpenedAtIso === 'string' ? rec.dialerOpenedAtIso.trim() : '';

  if (
    !isValidUuid(clientEventId) ||
    !Number.isInteger(leadId) ||
    leadId <= 0 ||
    !normalizedPhone ||
    !dialerOpenedAtIso
  ) {
    return null;
  }

  const rawAttemptState =
    typeof rec.attemptState === 'string' ? rec.attemptState.trim() : '';
  if (rawAttemptState && NON_RESTORABLE_ATTEMPT_STATES.has(rawAttemptState)) {
    return null;
  }

  const attemptState: CallAttemptLifecycleState = RESTORABLE_ATTEMPT_STATES.has(
    rawAttemptState as CallAttemptLifecycleState
  )
    ? (rawAttemptState as CallAttemptLifecycleState)
    : 'OUTCOME_PENDING';

  const callActionMode: CallLaunchActionMode =
    rec.callActionMode === 'ACTION_DIAL_FALLBACK'
      ? 'ACTION_DIAL_FALLBACK'
      : 'ACTION_CALL';

  const durationSource: CallDurationDetectionSource | undefined =
    typeof rec.durationSource === 'string' &&
    VALID_DURATION_SOURCES.has(rec.durationSource as CallDurationDetectionSource)
      ? (rec.durationSource as CallDurationDetectionSource)
      : undefined;

  return {
    clientEventId,
    leadId,
    leadName: typeof rec.leadName === 'string' ? rec.leadName : `Lead #${leadId}`,
    normalizedPhone,
    dialerOpenedAtIso,
    returnedToAppAtIso:
      typeof rec.returnedToAppAtIso === 'string' ? rec.returnedToAppAtIso : null,
    suggestedDurationSeconds:
      typeof rec.suggestedDurationSeconds === 'number' &&
      Number.isFinite(rec.suggestedDurationSeconds) &&
      rec.suggestedDurationSeconds >= 0
        ? Math.floor(rec.suggestedDurationSeconds)
        : null,
    attemptState,
    callActionMode,
    callInitiatedMonotonicMs:
      typeof rec.callInitiatedMonotonicMs === 'number' &&
      Number.isFinite(rec.callInitiatedMonotonicMs)
        ? rec.callInitiatedMonotonicMs
        : null,
    offhookStartedAtIso:
      typeof rec.offhookStartedAtIso === 'string' ? rec.offhookStartedAtIso : null,
    offhookMonotonicMs:
      typeof rec.offhookMonotonicMs === 'number' &&
      Number.isFinite(rec.offhookMonotonicMs)
        ? rec.offhookMonotonicMs
        : null,
    idleEndedAtIso:
      typeof rec.idleEndedAtIso === 'string' ? rec.idleEndedAtIso : null,
    idleMonotonicMs:
      typeof rec.idleMonotonicMs === 'number' &&
      Number.isFinite(rec.idleMonotonicMs)
        ? rec.idleMonotonicMs
        : null,
    detectedDurationSeconds:
      typeof rec.detectedDurationSeconds === 'number' &&
      Number.isFinite(rec.detectedDurationSeconds) &&
      rec.detectedDurationSeconds >= 0
        ? Math.floor(rec.detectedDurationSeconds)
        : null,
    durationSource,
    detectionFailureReason:
      typeof rec.detectionFailureReason === 'string'
        ? rec.detectionFailureReason
        : null,
    interruptedByIncomingCall: Boolean(rec.interruptedByIncomingCall),
    selectedOutcomeCode:
      typeof rec.selectedOutcomeCode === 'string' ? rec.selectedOutcomeCode : undefined,
    confirmedDurationSeconds:
      typeof rec.confirmedDurationSeconds === 'number' &&
      Number.isFinite(rec.confirmedDurationSeconds) &&
      rec.confirmedDurationSeconds >= 0
        ? Math.floor(rec.confirmedDurationSeconds)
        : undefined,
    employeeNotes: typeof rec.employeeNotes === 'string' ? rec.employeeNotes : undefined,
    frozenStartedAtIso:
      typeof rec.frozenStartedAtIso === 'string' ? rec.frozenStartedAtIso : undefined,
    frozenEndedAtIso:
      typeof rec.frozenEndedAtIso === 'string' ? rec.frozenEndedAtIso : undefined,
    lastError: typeof rec.lastError === 'string' ? rec.lastError : null,
  };
}

function sanitizePositiveIntArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const item of raw) {
    const num = typeof item === 'number' ? item : Number(item);
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      result.push(num);
    }
  }
  return result;
}

function sanitizeSkippedLeads(raw: unknown): AutoDialerSkippedLead[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const result: AutoDialerSkippedLead[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const leadId = typeof rec.leadId === 'number' ? rec.leadId : Number(rec.leadId ?? 0);
    if (!Number.isInteger(leadId) || leadId <= 0 || seen.has(leadId)) continue;
    seen.add(leadId);
    result.push({
      leadId,
      reason: typeof rec.reason === 'string' ? rec.reason.trim() : '',
      skippedAtIso:
        typeof rec.skippedAtIso === 'string'
          ? rec.skippedAtIso
          : new Date().toISOString(),
    });
  }
  return result;
}

function sanitizeEligibleStatuses(raw: unknown): LeadStatus[] {
  if (!Array.isArray(raw)) return ['NEW', 'CONTACTED', 'INTERESTED'];
  const valid: LeadStatus[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item in LEAD_STATUS_META) {
      const status = item as LeadStatus;
      if (!valid.includes(status)) {
        valid.push(status);
      }
    }
  }
  return valid.length > 0 ? valid : ['NEW', 'CONTACTED', 'INTERESTED'];
}

export async function loadPersistedDialerSession(
  userId: number
): Promise<AutoDialerSessionState | null> {
  if (!Number.isInteger(userId) || userId <= 0) {
    return null;
  }
  const key = buildDialerSessionStorageKey(userId);
  const rawJson = await getSecureStoreItem(key);
  if (!rawJson) return null;

  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const storedUserId =
      typeof parsed.userId === 'number' ? parsed.userId : Number(parsed.userId ?? 0);
    if (storedUserId !== userId) {
      return null;
    }

    const sessionId =
      typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
        ? parsed.sessionId.trim()
        : '';
    if (!sessionId) return null;

    const rawStatus = parsed.status as AutoDialerSessionStatus;
    const status: AutoDialerSessionStatus = VALID_SESSION_STATUSES.has(rawStatus)
      ? rawStatus
      : 'paused';

    const queueLeadIds = sanitizePositiveIntArray(parsed.queueLeadIds);
    const completedLeadIds = sanitizePositiveIntArray(parsed.completedLeadIds);
    const skippedLeads = sanitizeSkippedLeads(parsed.skippedLeads);
    const activeAttemptDraft = sanitizeAttemptDraft(parsed.activeAttemptDraft);

    const rawCurrentLeadId =
      typeof parsed.currentLeadId === 'number'
        ? parsed.currentLeadId
        : Number(parsed.currentLeadId ?? 0);
    const currentLeadId =
      Number.isInteger(rawCurrentLeadId) && rawCurrentLeadId > 0 ? rawCurrentLeadId : null;

    return {
      sessionId,
      userId,
      status,
      startedAtIso:
        typeof parsed.startedAtIso === 'string'
          ? parsed.startedAtIso
          : new Date().toISOString(),
      updatedAtIso:
        typeof parsed.updatedAtIso === 'string'
          ? parsed.updatedAtIso
          : new Date().toISOString(),
      eligibleStatuses: sanitizeEligibleStatuses(parsed.eligibleStatuses),
      includeCalledLeads: Boolean(parsed.includeCalledLeads),
      queueLeadIds,
      currentLeadId,
      completedLeadIds,
      skippedLeads,
      activeAttemptDraft,
    };
  } catch {
    return null;
  }
}

export async function savePersistedDialerSession(
  session: AutoDialerSessionState
): Promise<void> {
  const key = buildDialerSessionStorageKey(session.userId);
  await setSecureStoreItem(key, JSON.stringify(session));
}

export async function clearPersistedDialerSession(userId: number): Promise<void> {
  if (!Number.isInteger(userId) || userId <= 0) return;
  const key = buildDialerSessionStorageKey(userId);
  await deleteSecureStoreItem(key);
}
