import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { router, usePathname } from 'expo-router';
import { AppState, type AppStateStatus } from 'react-native';
import type { NativeCallState } from '../../modules/callstate/src/Callstate.types.ts';
import { ApiError } from '../services/api.ts';
import { isCallerRole } from '../services/auth.ts';
import {
  type CountdownAttemptState,
  DEFAULT_COUNTDOWN_SECONDS,
  DEFAULT_ELIGIBLE_LEAD_STATUSES,
  abandonActiveAttemptDraft,
  cancelCountdownAttempt,
  clearPersistedDialerSession,
  completeCurrentCallAttempt,
  computeAutoDialerProgress,
  createAutoDialerSession,
  createCountdownAttempt,
  fetchAllEligibleAssignedLeads,
  finalizeCountdownToCallInitiated,
  initiateNativeAutoDialerCallAttempt,
  loadPersistedDialerSession,
  markLeadCalledInSession,
  mergeRefreshedLeadsIntoSession,
  pauseAutoDialerSession,
  processNativeCallStateEvent,
  reconcileAttemptOnForegroundReturn,
  reconcileRestoredSessionDraft,
  resumeAutoDialerSession,
  savePersistedDialerSession,
  skipCurrentDialerLead,
  stopAutoDialerSession,
  tickCountdownAttempt,
  updateActiveAttemptDraftFields,
} from '../services/autoDialer.ts';
import {
  type CallstateSubscription,
  checkAutoDialerPermissions,
  clearNativeCallAttemptMetrics,
  getNativeCallState,
  getNativeLastCallAttemptMetrics,
  getNativeMonotonicTimeMs,
  openAndroidAppSettings,
  requestAutoDialerPermissions,
  startNativeCallStateMonitoring,
  stopNativeCallStateMonitoring,
  subscribeToNativeCallState,
} from '../services/callstate.ts';
import { fetchAssignedLeadDetail, markLeadsMutated } from '../services/leads.ts';
import type {
  AutoDialerAttemptDraft,
  AutoDialerPermissionSnapshot,
  AutoDialerProgressSummary,
  AutoDialerSessionState,
  EmployeeLead,
  LeadStatus,
} from '../types/index.ts';
import { useAuth } from './AuthContext.tsx';

interface AutoDialerContextValue {
  session: AutoDialerSessionState | null;
  leadsById: Record<number, EmployeeLead>;
  currentLead: EmployeeLead | null;
  progress: AutoDialerProgressSummary;
  loadingQueue: boolean;
  queueError: string | null;
  unavailableLeadWarning: string | null;
  priorityQueueNotice: string | null;
  permissions: AutoDialerPermissionSnapshot | null;
  countdown: CountdownAttemptState | null;
  liveCallState: NativeCallState;
  dismissUnavailableLeadWarning: () => void;
  dismissPriorityQueueNotice: () => void;
  refreshPermissions: () => Promise<AutoDialerPermissionSnapshot>;
  requestPermissions: () => Promise<AutoDialerPermissionSnapshot>;
  openPermissionSettings: () => Promise<void>;
  startNewSession: (
    eligibleStatuses?: LeadStatus[],
    options?: { includeCalledLeads?: boolean }
  ) => Promise<AutoDialerSessionState | null>;
  refreshSessionLeads: (options?: { silent?: boolean; force?: boolean }) => Promise<void>;
  pauseSession: () => Promise<void>;
  resumeSession: () => Promise<void>;
  stopSession: () => Promise<void>;
  clearStoppedSession: () => Promise<void>;
  skipCurrentLead: (reason?: string) => Promise<void>;
  startCallCountdown: () => Promise<{
    started: boolean;
    permissions: AutoDialerPermissionSnapshot;
  }>;
  cancelCallCountdown: () => void;
  dialCurrentLead: () => Promise<void>;
  dialCurrentLeadFallback: () => Promise<void>;
  saveDraftProgress: (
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
    >
  ) => Promise<void>;
  completeCallForDraft: (
    leadId: number,
    clientEventId: string,
    endedAtIso?: string
  ) => Promise<AutoDialerSessionState | null>;
  recordLeadCalledExternally: (
    leadId: number,
    endedAtIso?: string
  ) => Promise<void>;
  abandonCurrentDraft: (reason?: string, advanceToNext?: boolean) => Promise<void>;
}

const AutoDialerContext = createContext<AutoDialerContextValue | null>(null);
const AUTO_DIALER_SILENT_REFRESH_COOLDOWN_MS = 120_000; // 2 minutes between silent background queue syncs
const AUTO_DIALER_DEFAULT_429_BACKOFF_MS = 60_000;

function navigateToOutcomeScreenForDraft(
  draft: AutoDialerAttemptDraft,
  currentPathname: string
) {
  if (currentPathname === '/log-call') {
    return;
  }
  router.push({
    pathname: '/log-call',
    params: {
      fromAutoDialer: '1',
      leadId: String(draft.leadId),
      leadName: draft.leadName,
      leadPhone: draft.normalizedPhone,
      dialerOpenedAt: draft.dialerOpenedAtIso,
      clientEventId: draft.clientEventId,
      suggestedDurationSeconds:
        draft.detectedDurationSeconds !== null &&
        draft.detectedDurationSeconds !== undefined
          ? String(draft.detectedDurationSeconds)
          : draft.suggestedDurationSeconds !== null
            ? String(draft.suggestedDurationSeconds)
            : '',
    },
  });
}

function AutoDialerPathnameSync({
  pathnameRef,
}: {
  pathnameRef: React.MutableRefObject<string>;
}) {
  const pathname = usePathname();
  pathnameRef.current = pathname;
  return null;
}

export function AutoDialerProvider({ children }: { children: React.ReactNode }) {
  const { status: authStatus, user } = useAuth();

  const [session, setSession] = useState<AutoDialerSessionState | null>(null);
  const [leadsById, setLeadsById] = useState<Record<number, EmployeeLead>>({});
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [unavailableLeadWarning, setUnavailableLeadWarning] = useState<string | null>(
    null
  );
  const [priorityQueueNotice, setPriorityQueueNotice] = useState<string | null>(
    null
  );
  const [permissions, setPermissions] =
    useState<AutoDialerPermissionSnapshot | null>(null);
  const [countdown, setCountdown] = useState<CountdownAttemptState | null>(null);
  const [liveCallState, setLiveCallState] = useState<NativeCallState>('IDLE');

  const sessionRef = useRef<AutoDialerSessionState | null>(null);
  sessionRef.current = session;

  const countdownRef = useRef<CountdownAttemptState | null>(null);
  countdownRef.current = countdown;

  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const callLaunchLockRef = useRef(false);
  const activeQueueRefreshPromiseRef = useRef<Promise<void> | null>(null);
  const lastQueueSyncAtRef = useRef<number>(0);
  const rateLimitBackoffUntilRef = useRef<number>(0);

  const pathnameRef = useRef<string>('/');

  const appStateRef = useRef<AppStateStatus>(AppState.currentState);

  const isEmployeeAuthenticated =
    authStatus === 'authenticated' &&
    Boolean(user) &&
    isCallerRole(user?.role) &&
    user?.is_active === true;

  const clearCountdownTimer = useCallback(() => {
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
  }, []);

  const refreshPermissions =
    useCallback(async (): Promise<AutoDialerPermissionSnapshot> => {
      const snap = await checkAutoDialerPermissions();
      setPermissions(snap);
      if (snap.canDetectCallState) {
        await startNativeCallStateMonitoring();
      }
      return snap;
    }, []);

  const requestPermissions =
    useCallback(async (): Promise<AutoDialerPermissionSnapshot> => {
      const snap = await requestAutoDialerPermissions();
      setPermissions(snap);
      if (snap.canDetectCallState) {
        await startNativeCallStateMonitoring();
      }
      return snap;
    }, []);

  const openPermissionSettings = useCallback(async (): Promise<void> => {
    await openAndroidAppSettings();
  }, []);

  // Restore user-scoped session on sign-in / app launch; isolate on logout or account switch
  useEffect(() => {
    let active = true;

    if (!isEmployeeAuthenticated || !user?.id) {
      clearCountdownTimer();
      setCountdown(null);
      countdownRef.current = null;
      activeQueueRefreshPromiseRef.current = null;
      lastQueueSyncAtRef.current = 0;
      rateLimitBackoffUntilRef.current = 0;
      setSession(null);
      setLeadsById({});
      setQueueError(null);
      setUnavailableLeadWarning(null);
      setPriorityQueueNotice(null);
      setLiveCallState('IDLE');
      void stopNativeCallStateMonitoring();
      return;
    }

    const userId = user.id;
    (async () => {
      try {
        const snap = await checkAutoDialerPermissions();
        if (active) {
          setPermissions(snap);
          if (snap.canDetectCallState) {
            await startNativeCallStateMonitoring();
          }
        }

        const persisted = await loadPersistedDialerSession(userId);
        if (!active) return;
        if (persisted) {
          const reconciled = await reconcileRestoredSessionDraft(persisted);
          if (!active) return;
          setSession(reconciled);
          sessionRef.current = reconciled;

          const { eligibleLeads, leadsById: fetchedMap } =
            await fetchAllEligibleAssignedLeads({
              eligibleStatuses: reconciled.eligibleStatuses,
              includeCalledLeads: Boolean(reconciled.includeCalledLeads),
            });
          if (!active) return;
          lastQueueSyncAtRef.current = Date.now();
          setLeadsById(fetchedMap);

          if (reconciled.status === 'active' || reconciled.status === 'paused') {
            const {
              session: merged,
              currentLeadUnavailableReason,
              priorityQueueNotice: notice,
            } = mergeRefreshedLeadsIntoSession(
              reconciled,
              Object.values(fetchedMap).length > 0
                ? Object.values(fetchedMap)
                : eligibleLeads
            );
            if (!active) return;
            setSession(merged);
            sessionRef.current = merged;
            void savePersistedDialerSession(merged);
            if (currentLeadUnavailableReason) {
              setUnavailableLeadWarning(currentLeadUnavailableReason);
            }
            if (notice) {
              setPriorityQueueNotice(notice);
            }
          }
        } else {
          setSession(null);
        }
      } catch {
        // Ignore background hydration errors on startup; user can retry on screen.
      }
    })();

    return () => {
      active = false;
      clearCountdownTimer();
    };
  }, [isEmployeeAuthenticated, user?.id, clearCountdownTimer]);

  // Ensure currentLead is hydrated if missing from leadsById
  useEffect(() => {
    let active = true;
    const leadId = session?.currentLeadId;
    if (!isEmployeeAuthenticated || !leadId || leadsById[leadId]) {
      return;
    }
    (async () => {
      try {
        const detail = await fetchAssignedLeadDetail(leadId);
        if (!active) return;
        setLeadsById((prev) => ({ ...prev, [detail.id]: detail }));
      } catch {
        // Lead may have been reassigned or archived; handled when refreshing or submitting
      }
    })();
    return () => {
      active = false;
    };
  }, [isEmployeeAuthenticated, session?.currentLeadId, leadsById]);

  // Subscribe to native Android CallstateModule events (OFFHOOK, RINGING, IDLE)
  useEffect(() => {
    if (!isEmployeeAuthenticated) return;

    let active = true;
    let subscription: CallstateSubscription | null = null;

    (async () => {
      subscription = await subscribeToNativeCallState((event) => {
        if (!active) return;
        setLiveCallState(event.state);

        const currentSession = sessionRef.current;
        const result = processNativeCallStateEvent(currentSession, event);
        if (result.session && result.session !== currentSession) {
          setSession(result.session);
          sessionRef.current = result.session;
          void savePersistedDialerSession(result.session);
        }
        if (result.shouldOpenOutcomeScreen && result.draft) {
          navigateToOutcomeScreenForDraft(result.draft, pathnameRef.current);
        }
      });
    })();

    return () => {
      active = false;
      subscription?.remove();
    };
  }, [isEmployeeAuthenticated]);

  // Reconcile AppState background -> active transition (and refresh permission status after Settings return)
  useEffect(() => {
    if (!isEmployeeAuthenticated) return;

    const subscription = AppState.addEventListener('change', (nextAppState) => {
      const previousAppState = appStateRef.current;
      appStateRef.current = nextAppState;

      // Cancel any active countdown if the app leaves the active foreground
      if (nextAppState !== 'active' && countdownRef.current?.state === 'COUNTDOWN') {
        clearCountdownTimer();
        const cancelled = cancelCountdownAttempt(countdownRef.current);
        countdownRef.current = cancelled;
        setCountdown(null);
      }

      if (
        (previousAppState === 'background' || previousAppState === 'inactive') &&
        nextAppState === 'active'
      ) {
        void (async () => {
          const snap = await checkAutoDialerPermissions();
          setPermissions(snap);
          if (snap.canDetectCallState) {
            await startNativeCallStateMonitoring();
          }

          const currentSession = sessionRef.current;
          if (!currentSession?.activeAttemptDraft) {
            return;
          }

          const [nativeState, monotonicMs, nativeMetrics] = await Promise.all([
            getNativeCallState(),
            getNativeMonotonicTimeMs(),
            getNativeLastCallAttemptMetrics(),
          ]);
          setLiveCallState(nativeState);

          const result = reconcileAttemptOnForegroundReturn({
            session: currentSession,
            previousAppState,
            nextAppState,
            currentNativeState: nativeState,
            canDetectCallState: snap.canDetectCallState,
            nativeMetrics,
            nowMs: Date.now(),
            monotonicMs,
          });

          if (result.session) {
            setSession(result.session);
            sessionRef.current = result.session;
            void savePersistedDialerSession(result.session);
          }

          if (result.shouldOpenOutcomeScreen && result.draft) {
            navigateToOutcomeScreenForDraft(result.draft, pathnameRef.current);
          }
        })();
      }
    });

    return () => {
      subscription.remove();
    };
  }, [isEmployeeAuthenticated, clearCountdownTimer]);

  const persistAndSetSession = useCallback(
    async (nextSession: AutoDialerSessionState | null) => {
      setSession(nextSession);
      sessionRef.current = nextSession;
      if (nextSession) {
        await savePersistedDialerSession(nextSession);
      } else if (user?.id) {
        await clearPersistedDialerSession(user.id);
      }
    },
    [user?.id]
  );

  const cancelCallCountdown = useCallback(() => {
    clearCountdownTimer();
    if (countdownRef.current && countdownRef.current.state === 'COUNTDOWN') {
      const cancelled = cancelCountdownAttempt(countdownRef.current);
      countdownRef.current = cancelled;
    }
    setCountdown(null);
    callLaunchLockRef.current = false;
  }, [clearCountdownTimer]);

  const resolveCurrentQueuedLead = useCallback(async (): Promise<EmployeeLead> => {
    const current = sessionRef.current;
    if (!current || current.currentLeadId === null) {
      throw new Error('No active lead is selected in the Auto Dialer queue.');
    }
    let lead = leadsById[current.currentLeadId];
    if (!lead) {
      lead = await fetchAssignedLeadDetail(current.currentLeadId);
      setLeadsById((prev) => ({ ...prev, [lead.id]: lead }));
    }
    return lead;
  }, [leadsById]);

  const dialCurrentLead = useCallback(async (): Promise<void> => {
    if (callLaunchLockRef.current) return;
    callLaunchLockRef.current = true;
    try {
      const current = sessionRef.current;
      if (!current || current.currentLeadId === null) {
        throw new Error('No active lead is selected in the Auto Dialer queue.');
      }
      const lead = await resolveCurrentQueuedLead();
      await initiateNativeAutoDialerCallAttempt(current, lead, {
        mode: 'ACTION_CALL',
        onPreLaunchSessionReady: (preLaunchSession) => {
          sessionRef.current = preLaunchSession;
          setSession(preLaunchSession);
        },
      });
    } finally {
      callLaunchLockRef.current = false;
      if (countdownRef.current?.state === 'CALL_INITIATED') {
        countdownRef.current = null;
      }
    }
  }, [resolveCurrentQueuedLead]);

  const dialCurrentLeadFallback = useCallback(async (): Promise<void> => {
    if (callLaunchLockRef.current) return;
    callLaunchLockRef.current = true;
    clearCountdownTimer();
    setCountdown(null);
    try {
      const current = sessionRef.current;
      if (!current || current.currentLeadId === null) {
        throw new Error('No active lead is selected in the Auto Dialer queue.');
      }
      const lead = await resolveCurrentQueuedLead();
      await initiateNativeAutoDialerCallAttempt(current, lead, {
        mode: 'ACTION_DIAL_FALLBACK',
        onPreLaunchSessionReady: (preLaunchSession) => {
          sessionRef.current = preLaunchSession;
          setSession(preLaunchSession);
        },
      });
    } finally {
      callLaunchLockRef.current = false;
    }
  }, [resolveCurrentQueuedLead, clearCountdownTimer]);

  const startCallCountdown = useCallback(async (): Promise<{
    started: boolean;
    permissions: AutoDialerPermissionSnapshot;
  }> => {
    if (
      callLaunchLockRef.current ||
      countdownRef.current?.state === 'COUNTDOWN'
    ) {
      const snap = permissions ?? (await refreshPermissions());
      return { started: false, permissions: snap };
    }

    const current = sessionRef.current;
    if (!current || current.status !== 'active' || current.currentLeadId === null) {
      throw new Error('Start or resume the Auto Dialer session before placing a call.');
    }

    const lead = await resolveCurrentQueuedLead();

    // Check current permissions; request contextually if either CALL_PHONE or READ_PHONE_STATE is not granted
    let permSnap = await checkAutoDialerPermissions();
    if (!permSnap.canDirectCall || !permSnap.canDetectCallState) {
      permSnap = await requestAutoDialerPermissions();
    }
    setPermissions(permSnap);
    if (permSnap.canDetectCallState) {
      await startNativeCallStateMonitoring();
    }

    // Direct calling requires CALL_PHONE
    if (!permSnap.canDirectCall) {
      return {
        started: false,
        permissions: permSnap,
      };
    }

    clearCountdownTimer();
    const initialCountdown = createCountdownAttempt(
      lead,
      DEFAULT_COUNTDOWN_SECONDS
    );
    countdownRef.current = initialCountdown;
    setCountdown(initialCountdown);

    const activeToken = initialCountdown.attemptToken;

    countdownTimerRef.current = setInterval(() => {
      const latest = countdownRef.current;
      if (
        !latest ||
        latest.attemptToken !== activeToken ||
        latest.state !== 'COUNTDOWN'
      ) {
        clearCountdownTimer();
        return;
      }

      const ticked = tickCountdownAttempt(latest);
      countdownRef.current = ticked;

      if (ticked.remainingSeconds > 0) {
        setCountdown(ticked);
        return;
      }

      // Countdown reached 0 -> finalize and launch ACTION_CALL if still valid
      clearCountdownTimer();
      try {
        const finalized = finalizeCountdownToCallInitiated(ticked);
        countdownRef.current = finalized;
        setCountdown(null);
      } catch {
        setCountdown(null);
        return;
      }

      void dialCurrentLead().catch(() => {
        // Error is surfaced by AutoDialerScreen or draft state
      });
    }, 1000);

    return {
      started: true,
      permissions: permSnap,
    };
  }, [
    permissions,
    refreshPermissions,
    resolveCurrentQueuedLead,
    clearCountdownTimer,
    dialCurrentLead,
  ]);

  const startNewSession = useCallback(
    async (
      eligibleStatuses: LeadStatus[] = DEFAULT_ELIGIBLE_LEAD_STATUSES,
      options: { includeCalledLeads?: boolean } = {}
    ): Promise<AutoDialerSessionState | null> => {
      if (!user?.id) return null;
      const includeCalledLeads = Boolean(options.includeCalledLeads);
      cancelCallCountdown();
      setLoadingQueue(true);
      setQueueError(null);
      setUnavailableLeadWarning(null);
      setPriorityQueueNotice(null);

      try {
        const { eligibleLeads, leadsById: fetchedMap } =
          await fetchAllEligibleAssignedLeads({
            eligibleStatuses,
            includeCalledLeads,
          });
        lastQueueSyncAtRef.current = Date.now();
        setLeadsById(fetchedMap);

        const created = createAutoDialerSession({
          userId: user.id,
          leads: eligibleLeads,
          eligibleStatuses,
          includeCalledLeads,
        });
        await persistAndSetSession(created);
        return created;
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to load assigned leads for Auto Dialer.';
        setQueueError(message);
        return null;
      } finally {
        setLoadingQueue(false);
      }
    },
    [user?.id, persistAndSetSession, cancelCallCountdown]
  );

  const refreshSessionLeads = useCallback(
    async (options: { silent?: boolean; force?: boolean } = {}): Promise<void> => {
      const current = sessionRef.current;
      if (!current || !user?.id) return;

      const isSilent = Boolean(options.silent);
      const isForced = Boolean(options.force);
      const now = Date.now();

      if (isSilent && !isForced) {
        if (
          callLaunchLockRef.current ||
          countdownRef.current?.state === 'COUNTDOWN' ||
          countdownRef.current?.state === 'CALL_INITIATED' ||
          Boolean(current.activeAttemptDraft)
        ) {
          return;
        }
        if (now < rateLimitBackoffUntilRef.current) {
          return;
        }
        if (
          lastQueueSyncAtRef.current > 0 &&
          now - lastQueueSyncAtRef.current < AUTO_DIALER_SILENT_REFRESH_COOLDOWN_MS
        ) {
          return;
        }
      }

      if (activeQueueRefreshPromiseRef.current) {
        return activeQueueRefreshPromiseRef.current;
      }

      const run = (async () => {
        if (!isSilent) {
          setLoadingQueue(true);
          setQueueError(null);
        }
        try {
          const { eligibleLeads, leadsById: fetchedMap } =
            await fetchAllEligibleAssignedLeads({
              eligibleStatuses: current.eligibleStatuses,
              includeCalledLeads: Boolean(current.includeCalledLeads),
            });
          lastQueueSyncAtRef.current = Date.now();
          setLeadsById((prev) => ({ ...prev, ...fetchedMap }));

          const latestSession = sessionRef.current;
          if (!latestSession || latestSession.sessionId !== current.sessionId) {
            return;
          }

          const {
            session: merged,
            currentLeadUnavailableReason,
            priorityQueueNotice: notice,
          } = mergeRefreshedLeadsIntoSession(
            latestSession,
            Object.values(fetchedMap).length > 0
              ? Object.values(fetchedMap)
              : eligibleLeads
          );
          if (currentLeadUnavailableReason) {
            setUnavailableLeadWarning(currentLeadUnavailableReason);
          }
          if (notice) {
            setPriorityQueueNotice(notice);
          }
          await persistAndSetSession(merged);
        } catch (err) {
          if (err instanceof ApiError && err.isRateLimited) {
            const backoffMs =
              err.retryAfterSeconds !== null
                ? Math.max(15, err.retryAfterSeconds) * 1000
                : AUTO_DIALER_DEFAULT_429_BACKOFF_MS;
            rateLimitBackoffUntilRef.current = Date.now() + backoffMs;
          }
          if (!isSilent) {
            setQueueError(
              err instanceof Error
                ? err.message
                : 'Could not refresh assigned leads.'
            );
          }
        } finally {
          if (!isSilent) {
            setLoadingQueue(false);
          }
        }
      })();

      activeQueueRefreshPromiseRef.current = run;
      try {
        await run;
      } finally {
        if (activeQueueRefreshPromiseRef.current === run) {
          activeQueueRefreshPromiseRef.current = null;
        }
      }
    },
    [user?.id, persistAndSetSession]
  );

  const pauseSession = useCallback(async (): Promise<void> => {
    cancelCallCountdown();
    const current = sessionRef.current;
    if (!current) return;
    const paused = pauseAutoDialerSession(current);
    await persistAndSetSession(paused);
  }, [persistAndSetSession, cancelCallCountdown]);

  const resumeSession = useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    if (!current) return;
    const resumed = resumeAutoDialerSession(current);
    await persistAndSetSession(resumed);
    void refreshSessionLeads({ silent: true });
  }, [persistAndSetSession, refreshSessionLeads]);

  const stopSession = useCallback(async (): Promise<void> => {
    cancelCallCountdown();
    const current = sessionRef.current;
    if (!current) return;
    const stopped = stopAutoDialerSession(current);
    await persistAndSetSession(stopped);
  }, [persistAndSetSession, cancelCallCountdown]);

  const clearStoppedSession = useCallback(async (): Promise<void> => {
    cancelCallCountdown();
    await persistAndSetSession(null);
  }, [persistAndSetSession, cancelCallCountdown]);

  const skipCurrentLead = useCallback(
    async (reason = ''): Promise<void> => {
      cancelCallCountdown();
      const current = sessionRef.current;
      if (!current) return;
      const updated = skipCurrentDialerLead(current, reason);
      await persistAndSetSession(updated);
    },
    [persistAndSetSession, cancelCallCountdown]
  );

  const saveDraftProgress = useCallback(
    async (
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
      >
    ): Promise<void> => {
      const current = sessionRef.current;
      if (!current || !current.activeAttemptDraft) return;
      const updated = updateActiveAttemptDraftFields(current, updates);
      await persistAndSetSession(updated);
    },
    [persistAndSetSession]
  );

  const completeCallForDraft = useCallback(
    async (
      leadId: number,
      clientEventId: string,
      endedAtIso?: string
    ): Promise<AutoDialerSessionState | null> => {
      const calledAt = endedAtIso || new Date().toISOString();
      markLeadsMutated();
      setLeadsById((prev) => {
        const existing = prev[leadId];
        if (!existing) return prev;
        return {
          ...prev,
          [leadId]: {
            ...existing,
            call_count: (existing.call_count ?? 0) + 1,
            last_called_at: calledAt,
            is_pending_call: false,
          },
        };
      });

      const current = sessionRef.current;
      if (!current) return null;
      await clearNativeCallAttemptMetrics();
      const updated = completeCurrentCallAttempt(current, leadId, clientEventId);
      await persistAndSetSession(updated);
      return updated;
    },
    [persistAndSetSession]
  );

  const recordLeadCalledExternally = useCallback(
    async (leadId: number, endedAtIso?: string): Promise<void> => {
      const calledAt = endedAtIso || new Date().toISOString();
      markLeadsMutated();
      setLeadsById((prev) => {
        const existing = prev[leadId];
        if (!existing) return prev;
        return {
          ...prev,
          [leadId]: {
            ...existing,
            call_count: (existing.call_count ?? 0) + 1,
            last_called_at: calledAt,
            is_pending_call: false,
          },
        };
      });

      const current = sessionRef.current;
      if (!current || (current.status !== 'active' && current.status !== 'paused')) {
        return;
      }
      const updated = markLeadCalledInSession(current, leadId);
      if (updated !== current) {
        await persistAndSetSession(updated);
      }
    },
    [persistAndSetSession]
  );

  const abandonCurrentDraft = useCallback(
    async (reason = 'Abandoned unsaved call attempt', advanceToNext = true) => {
      cancelCallCountdown();
      const current = sessionRef.current;
      if (!current) return;
      await clearNativeCallAttemptMetrics();
      const updated = abandonActiveAttemptDraft(current, reason, advanceToNext);
      await persistAndSetSession(updated);
    },
    [persistAndSetSession, cancelCallCountdown]
  );

  const dismissUnavailableLeadWarning = useCallback(() => {
    setUnavailableLeadWarning(null);
  }, []);

  const dismissPriorityQueueNotice = useCallback(() => {
    setPriorityQueueNotice(null);
  }, []);

  const currentLead = useMemo<EmployeeLead | null>(() => {
    if (!session || session.currentLeadId === null) return null;
    return leadsById[session.currentLeadId] ?? null;
  }, [session, leadsById]);

  const progress = useMemo<AutoDialerProgressSummary>(
    () => computeAutoDialerProgress(session),
    [session]
  );

  const value = useMemo<AutoDialerContextValue>(
    () => ({
      session,
      leadsById,
      currentLead,
      progress,
      loadingQueue,
      queueError,
      unavailableLeadWarning,
      priorityQueueNotice,
      permissions,
      countdown,
      liveCallState,
      dismissUnavailableLeadWarning,
      dismissPriorityQueueNotice,
      refreshPermissions,
      requestPermissions,
      openPermissionSettings,
      startNewSession,
      refreshSessionLeads,
      pauseSession,
      resumeSession,
      stopSession,
      clearStoppedSession,
      skipCurrentLead,
      startCallCountdown,
      cancelCallCountdown,
      dialCurrentLead,
      dialCurrentLeadFallback,
      saveDraftProgress,
      completeCallForDraft,
      recordLeadCalledExternally,
      abandonCurrentDraft,
    }),
    [
      session,
      leadsById,
      currentLead,
      progress,
      loadingQueue,
      queueError,
      unavailableLeadWarning,
      priorityQueueNotice,
      permissions,
      countdown,
      liveCallState,
      dismissUnavailableLeadWarning,
      dismissPriorityQueueNotice,
      refreshPermissions,
      requestPermissions,
      openPermissionSettings,
      startNewSession,
      refreshSessionLeads,
      pauseSession,
      resumeSession,
      stopSession,
      clearStoppedSession,
      skipCurrentLead,
      startCallCountdown,
      cancelCallCountdown,
      dialCurrentLead,
      dialCurrentLeadFallback,
      saveDraftProgress,
      completeCallForDraft,
      recordLeadCalledExternally,
      abandonCurrentDraft,
    ]
  );

  return (
    <AutoDialerContext.Provider value={value}>
      <AutoDialerPathnameSync pathnameRef={pathnameRef} />
      {children}
    </AutoDialerContext.Provider>
  );
}

export function useAutoDialer(): AutoDialerContextValue {
  const context = useContext(AutoDialerContext);
  if (!context) {
    throw new Error('useAutoDialer must be used within an AutoDialerProvider');
  }
  return context;
}
