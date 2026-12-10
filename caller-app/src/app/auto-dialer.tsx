import React, { useCallback, useEffect, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { LeadStatusBadge } from '../components/LeadStatusBadge.tsx';
import { LEAD_STATUS_META } from '../constants/leads.ts';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { useAutoDialer } from '../context/AutoDialerContext.tsx';
import {
  DEFAULT_ELIGIBLE_LEAD_STATUSES,
  isLeadPendingCall,
} from '../services/autoDialer.ts';
import type { LeadStatus } from '../types/index.ts';
import { formatDateTime, formatDurationSeconds } from '../utils/format.ts';

const SELECTABLE_LEAD_STATUSES: LeadStatus[] = [
  'NEW',
  'CONTACTED',
  'INTERESTED',
  'NOT_INTERESTED',
  'CONVERTED',
];

export default function AutoDialerScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const {
    session,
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
    dialCurrentLeadFallback,
    abandonCurrentDraft,
  } = useAutoDialer();

  const [selectedStatuses, setSelectedStatuses] = useState<LeadStatus[]>(
    session?.eligibleStatuses ?? DEFAULT_ELIGIBLE_LEAD_STATUSES
  );
  const [includeCalledLeads, setIncludeCalledLeads] = useState<boolean>(
    Boolean(session?.includeCalledLeads)
  );
  const [skipReasonInput, setSkipReasonInput] = useState('');
  const [showSkipBox, setShowSkipBox] = useState(false);
  const [dialError, setDialError] = useState<string | null>(null);
  const [dialing, setDialing] = useState(false);
  const [requestingPermissions, setRequestingPermissions] = useState(false);
  const [cancelNotice, setCancelNotice] = useState<string | null>(null);

  useEffect(() => {
    void refreshPermissions();
  }, [refreshPermissions]);

  const sessionId = session?.sessionId ?? null;
  const sessionStatus = session?.status ?? null;
  const hasActiveDraft = Boolean(session?.activeAttemptDraft);
  const isCountdownRunning = countdown?.state === 'COUNTDOWN';

  // Automatically re-check server queue when returning to Auto Dialer (e.g. after a call or new batch assignment)
  useFocusEffect(
    useCallback(() => {
      if (
        sessionId &&
        (sessionStatus === 'active' || sessionStatus === 'paused') &&
        !hasActiveDraft &&
        !isCountdownRunning
      ) {
        void refreshSessionLeads({ silent: true });
      }
    }, [
      sessionId,
      sessionStatus,
      hasActiveDraft,
      isCountdownRunning,
      refreshSessionLeads,
    ])
  );

  const toggleStatusFilter = (status: LeadStatus) => {
    setSelectedStatuses((prev) => {
      if (prev.includes(status)) {
        if (prev.length <= 1) return prev;
        return prev.filter((item) => item !== status);
      }
      return [...prev, status];
    });
  };

  const handleStartSession = async () => {
    setDialError(null);
    setCancelNotice(null);
    setShowSkipBox(false);
    setSkipReasonInput('');
    const created = await startNewSession(selectedStatuses, {
      includeCalledLeads,
    });
    if (created && created.queueLeadIds.length === 0) {
      setDialError(
        includeCalledLeads
          ? 'No assigned leads with valid phone numbers match the selected status filters.'
          : 'No pending (uncalled) leads remain for the selected statuses. Enable "Include Already Called (Redial)" below if you want to redial previously called leads.'
      );
    }
  };

  const handleRequestPermissions = async () => {
    if (requestingPermissions) return;
    setRequestingPermissions(true);
    setDialError(null);
    try {
      await requestPermissions();
    } catch (err) {
      setDialError(
        err instanceof Error
          ? err.message
          : 'Unable to request calling permissions.'
      );
    } finally {
      setRequestingPermissions(false);
    }
  };

  const handleInitiateCountdownCall = async () => {
    if (dialing || !currentLead || countdown?.state === 'COUNTDOWN') return;
    setDialError(null);
    setCancelNotice(null);
    setDialing(true);
    try {
      const result = await startCallCountdown();
      if (!result.started && !result.permissions.canDirectCall) {
        setDialError(
          'Direct phone call permission (CALL_PHONE) was not granted. Grant permission below to use automatic countdown calling, or use the system dialer fallback.'
        );
      }
    } catch (err) {
      setDialError(
        err instanceof Error
          ? err.message
          : 'Could not start call countdown for this lead.'
      );
    } finally {
      setDialing(false);
    }
  };

  const handleCancelCountdown = () => {
    const targetName = countdown?.leadName || currentLead?.name || 'lead';
    cancelCallCountdown();
    setCancelNotice(
      `Call countdown for ${targetName} was cancelled. No call was placed.`
    );
  };

  const handleExplicitDialerFallback = async () => {
    if (dialing || !currentLead) return;
    setDialError(null);
    setCancelNotice(null);
    setDialing(true);
    try {
      await dialCurrentLeadFallback();
    } catch (err) {
      setDialError(
        err instanceof Error
          ? err.message
          : 'Could not open the system phone dialer.'
      );
    } finally {
      setDialing(false);
    }
  };

  const handleContinueDraftLogging = () => {
    const draft = session?.activeAttemptDraft;
    if (!draft) return;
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
  };

  const handleConfirmAbandonDraft = () => {
    const draft = session?.activeAttemptDraft;
    if (!draft) return;
    Alert.alert(
      'Abandon Unsaved Call Attempt?',
      `Are you sure you want to discard the pending call log for ${draft.leadName} (${draft.normalizedPhone})? Only do this if no call was placed.`,
      [
        { text: 'Keep Call Attempt', style: 'cancel' },
        {
          text: 'Discard & Skip Lead',
          style: 'destructive',
          onPress: () => {
            void abandonCurrentDraft('Abandoned unsaved dialer attempt', true);
          },
        },
      ]
    );
  };

  const handleConfirmSkip = async () => {
    setDialError(null);
    setCancelNotice(null);
    await skipCurrentLead(skipReasonInput);
    setSkipReasonInput('');
    setShowSkipBox(false);
  };

  const handleConfirmStop = () => {
    Alert.alert(
      'Stop Auto Dialer Session?',
      'Stopping the session ends automatic queue progression. Completed call logs remain saved.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Stop Session',
          style: 'destructive',
          onPress: () => {
            void stopSession();
          },
        },
      ]
    );
  };

  const isQueueCompleted =
    Boolean(session) &&
    progress.totalQueued > 0 &&
    progress.remainingCount === 0;

  const statusLabel = session
    ? isQueueCompleted
      ? 'COMPLETED'
      : session.status.toUpperCase()
    : 'IDLE';

  const progressRatio =
    progress.totalQueued > 0
      ? Math.min(
          1,
          (progress.completedCount + progress.skippedCount) / progress.totalQueued
        )
      : 0;

  const isCountdownActive = countdown?.state === 'COUNTDOWN';
  const activeDraft = session?.activeAttemptDraft ?? null;
  const isCallInProgress =
    liveCallState === 'OFFHOOK' ||
    activeDraft?.attemptState === 'OFFHOOK' ||
    activeDraft?.attemptState === 'CALL_INITIATED';

  const hasMissingPermissions =
    permissions !== null &&
    (!permissions.canDirectCall || !permissions.canDetectCallState);

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.headerBar}>
        <AnimatedBackButton fallbackHref="/(tabs)" />
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>Semi-Automatic Auto Dialer</Text>
          <Text style={styles.headerSubtitle}>
            3-second countdown calling & automatic duration detection
          </Text>
        </View>
        <View style={styles.headerSpacer} />
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {queueError ? (
          <ErrorBanner
            message={queueError}
            actionLabel="Retry"
            onAction={() => void handleStartSession()}
          />
        ) : null}

        {unavailableLeadWarning ? (
          <ErrorBanner
            variant="info"
            message={unavailableLeadWarning}
            actionLabel="Dismiss"
            onAction={dismissUnavailableLeadWarning}
          />
        ) : null}

        {priorityQueueNotice ? (
          <ErrorBanner
            variant="info"
            message={priorityQueueNotice}
            actionLabel="Dismiss"
            onAction={dismissPriorityQueueNotice}
          />
        ) : null}

        {dialError ? (
          <ErrorBanner
            message={dialError}
            actionLabel="Dismiss"
            onAction={() => setDialError(null)}
          />
        ) : null}

        {cancelNotice ? (
          <ErrorBanner
            variant="info"
            message={cancelNotice}
            actionLabel="Dismiss"
            onAction={() => setCancelNotice(null)}
          />
        ) : null}

        {/* Contextual Calling & Phone-State Permissions Banner */}
        {hasMissingPermissions ? (
          <View style={styles.permissionCard}>
            <View style={styles.permissionHeaderRow}>
              <Text style={styles.permissionBadgeText}>
                CALLING PERMISSIONS REQUIRED
              </Text>
            </View>
            <Text style={styles.permissionTitle}>
              Enable Direct Calling & Call Duration Detection
            </Text>
            <Text style={styles.permissionBody}>
              IQRA TCS uses two Android permissions only during employee-initiated Auto Dialer calls:
            </Text>

            <View style={styles.permissionList}>
              <View style={styles.permissionItemRow}>
                <View
                  style={[
                    styles.permStatusDot,
                    permissions?.canDirectCall
                      ? styles.permStatusDotGranted
                      : styles.permStatusDotMissing,
                  ]}
                />
                <View style={styles.flexButton}>
                  <Text style={styles.permissionItemTitle}>
                    Direct Phone Call (CALL_PHONE):{' '}
                    {permissions?.canDirectCall ? 'Granted' : 'Not Granted'}
                  </Text>
                  <Text style={styles.permissionItemDesc}>
                    {permissions?.canDirectCall
                      ? 'Direct call launch after the 3-second countdown is enabled.'
                      : 'Unavailable without permission: calls cannot be placed automatically after the 3-second countdown.'}
                  </Text>
                </View>
              </View>

              <View style={styles.permissionItemRow}>
                <View
                  style={[
                    styles.permStatusDot,
                    permissions?.canDetectCallState
                      ? styles.permStatusDotGranted
                      : styles.permStatusDotMissing,
                  ]}
                />
                <View style={styles.flexButton}>
                  <Text style={styles.permissionItemTitle}>
                    Call-State Detection (READ_PHONE_STATE):{' '}
                    {permissions?.canDetectCallState ? 'Granted' : 'Not Granted'}
                  </Text>
                  <Text style={styles.permissionItemDesc}>
                    {permissions?.canDetectCallState
                      ? 'Automatic OFFHOOK → IDLE call duration detection is enabled.'
                      : 'Unavailable without permission: automatic call duration detection is disabled and manual duration fallback will be required.'}
                  </Text>
                </View>
              </View>
            </View>

            <Text style={styles.permissionPrivacyNote}>
              Privacy guarantee: IQRA TCS never accesses call logs, contacts, SMS, or microphone audio.
            </Text>

            <View style={styles.permissionActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Grant Calling Permissions"
                disabled={requestingPermissions}
                onPress={() => void handleRequestPermissions()}
                style={({ pressed }) => [
                  styles.primaryButton,
                  styles.flexButton,
                  requestingPermissions && styles.buttonDisabled,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.primaryButtonText}>
                  {requestingPermissions
                    ? 'Requesting…'
                    : 'Request Permissions'}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Android App Settings"
                onPress={() => void openPermissionSettings()}
                style={({ pressed }) => [
                  styles.secondaryOutlineButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.secondaryOutlineButtonText}>
                  App Settings
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* Active Call in Progress Banner */}
        {isCallInProgress && activeDraft ? (
          <View style={styles.inProgressCard}>
            <View style={styles.recoveryBadgeRow}>
              <View style={styles.inProgressBadge}>
                <Text style={styles.inProgressBadgeText}>CALL IN PROGRESS</Text>
              </View>
              <Text style={styles.recoveryTimeText}>
                State: {liveCallState === 'OFFHOOK' ? 'OFFHOOK' : 'DIALING'}
              </Text>
            </View>
            <Text style={styles.recoveryTitle}>
              Active Call Attempt · {activeDraft.leadName}
            </Text>
            <Text style={styles.recoverySubtitle}>
              Destination: {activeDraft.normalizedPhone}. Device call state is currently active (dialing, active, or on hold). The outcome screen will open automatically with detected call duration once the call disconnects (IDLE).
            </Text>
            <View style={styles.recoveryActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Outcome Form Manually"
                onPress={handleContinueDraftLogging}
                style={({ pressed }) => [
                  styles.primaryButton,
                  styles.flexButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.primaryButtonText}>
                  Open Outcome Screen
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Abandon Unsaved Attempt"
                onPress={handleConfirmAbandonDraft}
                style={({ pressed }) => [
                  styles.dangerOutlineButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.dangerOutlineButtonText}>Discard</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* Interrupted Call / Pending Outcome Recovery Banner */}
        {activeDraft && !isCallInProgress ? (
          <View style={styles.recoveryCard}>
            <View style={styles.recoveryBadgeRow}>
              <View style={styles.recoveryBadge}>
                <Text style={styles.recoveryBadgeText}>PENDING CALL OUTCOME</Text>
              </View>
              <Text style={styles.recoveryTimeText}>
                Opened {formatDateTime(activeDraft.dialerOpenedAtIso)}
              </Text>
            </View>
            <Text style={styles.recoveryTitle}>
              Finish logging call for {activeDraft.leadName}
            </Text>
            <Text style={styles.recoverySubtitle}>
              Phone: {activeDraft.normalizedPhone}
              {typeof activeDraft.detectedDurationSeconds === 'number'
                ? ` · Detected call duration: ${formatDurationSeconds(
                    activeDraft.detectedDurationSeconds
                  )}`
                : ' · Event ID preserved for duplicate-free submission.'}
            </Text>
            <View style={styles.recoveryActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Log Call Outcome Now"
                onPress={handleContinueDraftLogging}
                style={({ pressed }) => [
                  styles.primaryButton,
                  styles.flexButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.primaryButtonText}>
                  Log Call Outcome Now
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Abandon Unsaved Attempt"
                onPress={handleConfirmAbandonDraft}
                style={({ pressed }) => [
                  styles.dangerOutlineButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.dangerOutlineButtonText}>Discard</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* Session Status & Progress Summary Card */}
        <View style={styles.card}>
          <View style={styles.sessionTopRow}>
            <View style={styles.flexButton}>
              <Text style={styles.cardSectionTitle}>Session Status</Text>
              <Text style={styles.sessionSubtext}>
                {session
                  ? `Started ${formatDateTime(session.startedAtIso)}`
                  : 'Configure eligible lead statuses and start a calling session.'}
              </Text>
            </View>
            <View
              style={[
                styles.statusBadge,
                session?.status === 'active' || isQueueCompleted
                  ? styles.statusBadgeActive
                  : session?.status === 'paused'
                    ? styles.statusBadgePaused
                    : styles.statusBadgeNeutral,
              ]}
            >
              <Text
                style={[
                  styles.statusBadgeText,
                  session?.status === 'active' || isQueueCompleted
                    ? styles.statusBadgeTextActive
                    : session?.status === 'paused'
                      ? styles.statusBadgeTextPaused
                      : styles.statusBadgeTextNeutral,
                ]}
              >
                {statusLabel}
              </Text>
            </View>
          </View>

          {session ? (
            <>
              <View style={styles.progressBarTrack}>
                <View
                  style={[
                    styles.progressBarFill,
                    { width: `${Math.round(progressRatio * 100)}%` },
                  ]}
                />
              </View>

              <View style={styles.metricsRow}>
                <View style={styles.metricBox}>
                  <Text style={styles.metricValue}>
                    {progress.completedCount} / {progress.totalQueued}
                  </Text>
                  <Text style={styles.metricLabel}>Completed</Text>
                </View>
                <View style={styles.metricBox}>
                  <Text style={styles.metricValue}>{progress.skippedCount}</Text>
                  <Text style={styles.metricLabel}>Skipped</Text>
                </View>
                <View style={styles.metricBox}>
                  <Text style={styles.metricValue}>{progress.remainingCount}</Text>
                  <Text style={styles.metricLabel}>Remaining</Text>
                </View>
              </View>
            </>
          ) : null}
        </View>

        {/* Idle or Stopped Configuration & Start */}
        {!session || session.status === 'stopped' ? (
          <View style={styles.card}>
            <Text style={styles.cardSectionTitle}>
              {isQueueCompleted
                ? 'Dialing Session Complete'
                : session?.status === 'stopped'
                  ? 'Session Stopped'
                  : 'Queue Eligibility Filters'}
            </Text>
            <Text style={styles.sessionSubtext}>
              {isQueueCompleted
                ? `All ${progress.totalQueued} eligible leads in this session have been processed (${progress.completedCount} called, ${progress.skippedCount} skipped). Select statuses below to start a new session.`
                : 'Priority order: Pending (uncalled) leads first → Newest assigned batch first → Status (New → Interested → Contacted).'}
            </Text>

            <View style={styles.queueModeWrap}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: !includeCalledLeads }}
                onPress={() => setIncludeCalledLeads(false)}
                style={[
                  styles.queueModePill,
                  !includeCalledLeads && styles.queueModePillSelected,
                ]}
              >
                <Text
                  style={[
                    styles.queueModePillText,
                    !includeCalledLeads && styles.queueModePillTextSelected,
                  ]}
                >
                  Pending Only (Recommended)
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: includeCalledLeads }}
                onPress={() => setIncludeCalledLeads(true)}
                style={[
                  styles.queueModePill,
                  includeCalledLeads && styles.queueModePillSelected,
                ]}
              >
                <Text
                  style={[
                    styles.queueModePillText,
                    includeCalledLeads && styles.queueModePillTextSelected,
                  ]}
                >
                  Include Already Called (Redial)
                </Text>
              </Pressable>
            </View>

            <View style={styles.statusChipsWrap}>
              {SELECTABLE_LEAD_STATUSES.map((statusItem) => {
                const selected = selectedStatuses.includes(statusItem);
                return (
                  <Pressable
                    key={statusItem}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => toggleStatusFilter(statusItem)}
                    style={[
                      styles.statusChip,
                      selected && styles.statusChipSelected,
                    ]}
                  >
                    <Text
                      style={[
                        styles.statusChipText,
                        selected && styles.statusChipTextSelected,
                      ]}
                    >
                      {LEAD_STATUS_META[statusItem].label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Start Auto Dialer Session"
              disabled={loadingQueue}
              onPress={() => void handleStartSession()}
              style={({ pressed }) => [
                styles.primaryButton,
                loadingQueue && styles.buttonDisabled,
                pressed && styles.buttonPressed,
              ]}
            >
              {loadingQueue ? (
                <View style={styles.rowCenter}>
                  <ActivityIndicator size="small" color={colors.onPrimary} />
                  <Text style={styles.primaryButtonText}>
                    Building Assigned Queue…
                  </Text>
                </View>
              ) : (
                <Text style={styles.primaryButtonText}>
                  {session?.status === 'stopped'
                    ? 'Start New Auto Dialer Session'
                    : 'Start Session'}
                </Text>
              )}
            </Pressable>

            {session?.status === 'stopped' ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void clearStoppedSession()}
                style={({ pressed }) => [
                  styles.secondaryButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.secondaryButtonText}>
                  Clear Finished Session Summary
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Active / Paused Current Lead Card */}
        {session && (session.status === 'active' || session.status === 'paused') ? (
          <View style={styles.card}>
            <View style={styles.leadHeaderRow}>
              <Text style={styles.cardSectionTitle}>Current Queued Lead</Text>
              {currentLead ? (
                <LeadStatusBadge status={currentLead.status} />
              ) : null}
            </View>

            {!currentLead ? (
              <View style={styles.emptyLeadBox}>
                {loadingQueue ? (
                  <>
                    <ActivityIndicator size="small" color={colors.primary} />
                    <Text style={styles.sessionSubtext}>
                      Loading current lead details…
                    </Text>
                  </>
                ) : (
                  <>
                    <Text style={styles.emptyLeadTitle}>
                      No remaining eligible leads in queue
                    </Text>
                    <Text style={styles.sessionSubtext}>
                      All queued leads have been called or skipped.
                    </Text>
                  </>
                )}
              </View>
            ) : isCountdownActive && countdown ? (
              <View
                style={styles.countdownCard}
                accessible
                accessibilityLabel={`Calling ${countdown.leadName} at ${countdown.normalizedPhone} in ${countdown.remainingSeconds} seconds`}
              >
                <Text style={styles.countdownEyebrow}>
                  DIRECT CALL STARTING IN
                </Text>
                <View style={styles.countdownCircle}>
                  <Text style={styles.countdownDigitText}>
                    {countdown.remainingSeconds}
                  </Text>
                </View>
                <Text style={styles.countdownLeadText}>
                  {countdown.leadName}
                </Text>
                <Text style={styles.countdownPhoneText}>
                  {countdown.normalizedPhone}
                </Text>
                <Text style={styles.countdownHintText}>
                  Tap Cancel below to stop this call before it connects.
                </Text>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel Call Countdown"
                  onPress={handleCancelCountdown}
                  style={({ pressed }) => [
                    styles.cancelCountdownButton,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.cancelCountdownButtonText}>
                    Cancel Call
                  </Text>
                </Pressable>
              </View>
            ) : (
              <>
                <View style={styles.leadInfoBox}>
                  <Text style={styles.leadNameText}>{currentLead.name}</Text>
                  <Text style={styles.leadPhoneText} selectable>
                    {currentLead.phone}
                    {currentLead.alternate_phone
                      ? ` · Alt: ${currentLead.alternate_phone}`
                      : ''}
                  </Text>

                  <View style={styles.leadPriorityPillsRow}>
                    <View
                      style={[
                        styles.leadPriorityPill,
                        isLeadPendingCall(currentLead)
                          ? styles.leadPriorityPillPending
                          : styles.leadPriorityPillCalled,
                      ]}
                    >
                      <Text
                        style={[
                          styles.leadPriorityPillText,
                          isLeadPendingCall(currentLead)
                            ? styles.leadPriorityPillTextPending
                            : styles.leadPriorityPillTextCalled,
                        ]}
                      >
                        {isLeadPendingCall(currentLead)
                          ? 'Pending · Priority Call'
                          : `Called ${currentLead.call_count ?? 1}× · Redial`}
                      </Text>
                    </View>
                    {currentLead.import_batch_name ? (
                      <View style={styles.leadBatchPill}>
                        <Text style={styles.leadBatchPillText} numberOfLines={1}>
                          Batch: {currentLead.import_batch_name}
                        </Text>
                      </View>
                    ) : currentLead.is_external ? (
                      <View style={styles.leadBatchPill}>
                        <Text style={styles.leadBatchPillText}>External Lead</Text>
                      </View>
                    ) : null}
                  </View>

                  <View style={styles.leadDetailGrid}>
                    <View style={styles.leadDetailPairRow}>
                      <View style={styles.leadDetailCell}>
                        <Text style={styles.leadDetailLabel}>Father&apos;s Name</Text>
                        <Text
                          style={[
                            styles.leadDetailValue,
                            !currentLead.father_name?.trim() &&
                              styles.leadDetailValueMuted,
                          ]}
                        >
                          {currentLead.father_name?.trim() || 'Not provided'}
                        </Text>
                      </View>
                      <View style={styles.leadDetailCell}>
                        <Text style={styles.leadDetailLabel}>School Name</Text>
                        <Text
                          style={[
                            styles.leadDetailValue,
                            !currentLead.school?.trim() &&
                              styles.leadDetailValueMuted,
                          ]}
                        >
                          {currentLead.school?.trim() || 'Not provided'}
                        </Text>
                      </View>
                    </View>

                    <View style={styles.leadDetailPairRow}>
                      <View style={styles.leadDetailCell}>
                        <Text style={styles.leadDetailLabel}>Stream</Text>
                        <Text
                          style={[
                            styles.leadDetailValue,
                            !currentLead.stream_12th?.trim() &&
                              styles.leadDetailValueMuted,
                          ]}
                        >
                          {currentLead.stream_12th?.trim() || 'Not provided'}
                        </Text>
                      </View>
                      <View style={styles.leadDetailCell}>
                        <Text style={styles.leadDetailLabel}>Course</Text>
                        <Text style={styles.leadDetailValue}>
                          {currentLead.course_interest?.trim() ||
                            'General Enquiry'}
                        </Text>
                      </View>
                    </View>

                    <View style={styles.leadDetailRow}>
                      <Text style={styles.leadDetailLabel}>Address</Text>
                      <Text
                        style={[
                          styles.leadDetailValue,
                          !currentLead.address?.trim() &&
                            styles.leadDetailValueMuted,
                        ]}
                      >
                        {currentLead.address?.trim() || 'Not provided'}
                      </Text>
                    </View>

                    {currentLead.enquiry_details?.trim() ? (
                      <View style={styles.leadDetailRow}>
                        <Text style={styles.leadDetailLabel}>
                          Enquiry Details
                        </Text>
                        <Text style={styles.leadDetailValue}>
                          {currentLead.enquiry_details.trim()}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>

                {session.status === 'paused' ? (
                  <View style={styles.pausedNoticeBox}>
                    <Text style={styles.pausedNoticeText}>
                      Session is paused. Tap Resume Session to continue dialing.
                    </Text>
                  </View>
                ) : null}

                {/* Primary Explicit Employee Action: Start 3-Second Call Countdown */}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Call ${currentLead.name} at ${currentLead.phone}`}
                  disabled={
                    session.status !== 'active' ||
                    dialing ||
                    isCallInProgress
                  }
                  onPress={() => void handleInitiateCountdownCall()}
                  style={({ pressed }) => [
                    styles.callActionButton,
                    (session.status !== 'active' ||
                      dialing ||
                      isCallInProgress) &&
                      styles.buttonDisabled,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  {dialing ? (
                    <ActivityIndicator size="small" color={colors.onPrimary} />
                  ) : (
                    <View style={styles.callActionContent}>
                      <Text style={styles.callActionButtonText}>
                        Call {currentLead.phone}
                      </Text>
                      <Text style={styles.callActionSubtext}>
                        Starts 3-second cancellable countdown
                      </Text>
                    </View>
                  )}
                </Pressable>

                {/* Explicit ACTION_DIAL Fallback only when CALL_PHONE permission is denied */}
                {permissions && !permissions.canDirectCall ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Open System Dialer Fallback"
                    disabled={session.status !== 'active' || dialing}
                    onPress={() => void handleExplicitDialerFallback()}
                    style={({ pressed }) => [
                      styles.secondaryButton,
                      (session.status !== 'active' || dialing) &&
                        styles.buttonDisabled,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.secondaryButtonText}>
                      Open System Dialer Fallback ({currentLead.phone})
                    </Text>
                  </Pressable>
                ) : null}

                {/* Manual Log Call Outcome shortcut if an active draft exists for current lead */}
                {session.activeAttemptDraft?.leadId === currentLead.id &&
                !isCountdownActive ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={handleContinueDraftLogging}
                    style={({ pressed }) => [
                      styles.secondaryButton,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.secondaryButtonText}>
                      Open Call Outcome Form for {currentLead.name}
                    </Text>
                  </Pressable>
                ) : null}

                {/* Skip Lead Box */}
                {showSkipBox && !isCountdownActive ? (
                  <View style={styles.skipBox}>
                    <Text style={styles.skipBoxLabel}>
                      Optional reason for skipping {currentLead.name}:
                    </Text>
                    <TextInput
                      value={skipReasonInput}
                      onChangeText={setSkipReasonInput}
                      placeholder="e.g. Call requested later in evening"
                      placeholderTextColor={colors.placeholder}
                      style={styles.skipInput}
                    />
                    <View style={styles.skipActionsRow}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => void handleConfirmSkip()}
                        style={({ pressed }) => [
                          styles.primaryButton,
                          styles.flexButton,
                          pressed && styles.buttonPressed,
                        ]}
                      >
                        <Text style={styles.primaryButtonText}>Confirm Skip</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          setShowSkipBox(false);
                          setSkipReasonInput('');
                        }}
                        style={({ pressed }) => [
                          styles.secondaryButton,
                          styles.noMarginTop,
                          pressed && styles.buttonPressed,
                        ]}
                      >
                        <Text style={styles.secondaryButtonText}>Cancel</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}

                {/* Session Controls: Pause / Resume / Skip / Refresh / Stop */}
                <View style={styles.controlsGrid}>
                  {session.status === 'active' ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Pause Session"
                      disabled={isCountdownActive}
                      onPress={() => void pauseSession()}
                      style={({ pressed }) => [
                        styles.controlButton,
                        isCountdownActive && styles.buttonDisabled,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Text style={styles.controlButtonText}>Pause</Text>
                    </Pressable>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Resume Session"
                      onPress={() => void resumeSession()}
                      style={({ pressed }) => [
                        styles.controlButtonPrimary,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Text style={styles.controlButtonPrimaryText}>Resume</Text>
                    </Pressable>
                  )}

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Skip Lead"
                    disabled={isCountdownActive}
                    onPress={() => setShowSkipBox((prev) => !prev)}
                    style={({ pressed }) => [
                      styles.controlButton,
                      isCountdownActive && styles.buttonDisabled,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.controlButtonText}>Skip Lead</Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Refresh Queue"
                    disabled={loadingQueue || isCountdownActive}
                    onPress={() => void refreshSessionLeads()}
                    style={({ pressed }) => [
                      styles.controlButton,
                      (loadingQueue || isCountdownActive) &&
                        styles.buttonDisabled,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.controlButtonText}>Refresh</Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Stop Session"
                    disabled={isCountdownActive}
                    onPress={handleConfirmStop}
                    style={({ pressed }) => [
                      styles.controlButtonDanger,
                      isCountdownActive && styles.buttonDisabled,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.controlButtonDangerText}>
                      Stop Session
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    safeArea: {
      flex: 1,
      backgroundColor: colors.background,
    },
    headerBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 18,
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      backgroundColor: colors.surface,
    },
    headerCenter: {
      flex: 1,
      minWidth: 0,
      alignItems: 'center',
      paddingHorizontal: 10,
    },
    headerTitle: {
      fontSize: 17,
      fontWeight: '800',
      color: colors.text,
    },
    headerSubtitle: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    headerSpacer: {
      width: 40,
    },
    scrollContent: {
      paddingHorizontal: 18,
      paddingVertical: 16,
      paddingBottom: 32,
      gap: 16,
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
      shadowColor: colors.shadow,
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.04,
      shadowRadius: 6,
      elevation: 1,
    },
    permissionCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1.5,
      borderColor: colors.primary,
    },
    permissionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginBottom: 6,
    },
    permissionBadgeText: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.primary,
      letterSpacing: 0.6,
    },
    permissionTitle: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.text,
    },
    permissionBody: {
      fontSize: 12.5,
      color: colors.secondary,
      marginTop: 4,
      lineHeight: 18,
    },
    permissionList: {
      marginTop: 12,
      gap: 10,
      backgroundColor: colors.background,
      borderRadius: 12,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.border,
    },
    permissionItemRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 10,
    },
    permStatusDot: {
      width: 10,
      height: 10,
      borderRadius: 5,
      marginTop: 5,
    },
    permStatusDotGranted: {
      backgroundColor: colors.success,
    },
    permStatusDotMissing: {
      backgroundColor: colors.warning,
    },
    permissionItemTitle: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
    },
    permissionItemDesc: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
      lineHeight: 17,
    },
    permissionPrivacyNote: {
      fontSize: 11.5,
      color: colors.muted,
      marginTop: 10,
      marginBottom: 12,
      lineHeight: 16,
    },
    permissionActionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 10,
    },
    secondaryOutlineButton: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 13,
      paddingVertical: 13,
      paddingHorizontal: 14,
      alignItems: 'center',
      justifyContent: 'center',
    },
    secondaryOutlineButtonText: {
      color: colors.text,
      fontSize: 13.5,
      fontWeight: '700',
    },
    inProgressCard: {
      backgroundColor: colors.accentSoft,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1.5,
      borderColor: colors.primary,
    },
    inProgressBadge: {
      backgroundColor: colors.primary,
      paddingHorizontal: 10,
      paddingVertical: 3,
      borderRadius: 999,
    },
    inProgressBadgeText: {
      fontSize: 10.5,
      fontWeight: '800',
      color: '#FFFFFF',
    },
    recoveryCard: {
      backgroundColor: colors.warningSoft,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.warning,
    },
    recoveryBadgeRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
      marginBottom: 8,
    },
    recoveryBadge: {
      backgroundColor: colors.warning,
      paddingHorizontal: 9,
      paddingVertical: 3,
      borderRadius: 999,
    },
    recoveryBadgeText: {
      fontSize: 10.5,
      fontWeight: '800',
      color: '#FFFFFF',
    },
    recoveryTimeText: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    recoveryTitle: {
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
    },
    recoverySubtitle: {
      fontSize: 13,
      color: colors.secondary,
      marginTop: 4,
      marginBottom: 12,
      lineHeight: 18,
    },
    recoveryActionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 10,
    },
    sessionTopRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 10,
    },
    cardSectionTitle: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.text,
    },
    sessionSubtext: {
      fontSize: 12.5,
      color: colors.muted,
      marginTop: 4,
      lineHeight: 18,
    },
    statusBadge: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
    },
    statusBadgeActive: {
      backgroundColor: colors.successSoft,
    },
    statusBadgePaused: {
      backgroundColor: colors.warningSoft,
    },
    statusBadgeNeutral: {
      backgroundColor: colors.surfaceMuted,
    },
    statusBadgeText: {
      fontSize: 11,
      fontWeight: '800',
    },
    statusBadgeTextActive: {
      color: colors.success,
    },
    statusBadgeTextPaused: {
      color: colors.warning,
    },
    statusBadgeTextNeutral: {
      color: colors.muted,
    },
    progressBarTrack: {
      height: 8,
      borderRadius: 999,
      backgroundColor: colors.surfaceMuted,
      overflow: 'hidden',
      marginTop: 14,
    },
    progressBarFill: {
      height: '100%',
      backgroundColor: colors.primary,
      borderRadius: 999,
    },
    metricsRow: {
      flexDirection: 'row',
      gap: 10,
      marginTop: 14,
    },
    metricBox: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.background,
      borderRadius: 12,
      paddingVertical: 10,
      paddingHorizontal: 6,
      alignItems: 'center',
      borderWidth: 1,
      borderColor: colors.border,
    },
    metricValue: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.text,
    },
    metricLabel: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 2,
    },
    statusChipsWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginVertical: 14,
    },
    statusChip: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 999,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
    },
    statusChipSelected: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    statusChipText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    statusChipTextSelected: {
      color: colors.onPrimary,
      fontWeight: '700',
    },
    leadHeaderRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      marginBottom: 12,
    },
    leadInfoBox: {
      backgroundColor: colors.background,
      borderRadius: 14,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 14,
    },
    leadNameText: {
      fontSize: 19,
      fontWeight: '800',
      color: colors.text,
    },
    leadPhoneText: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.primary,
      marginTop: 4,
    },
    leadDetailGrid: {
      marginTop: 12,
      gap: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingTop: 12,
    },
    leadDetailPairRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 10,
    },
    leadDetailCell: {
      flexGrow: 1,
      flexBasis: '45%',
      minWidth: 0,
      gap: 2,
    },
    leadDetailRow: {
      gap: 2,
    },
    leadDetailLabel: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.muted,
      textTransform: 'uppercase',
      letterSpacing: 0.3,
    },
    leadDetailValue: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.text,
      lineHeight: 19,
    },
    leadDetailValueMuted: {
      color: colors.muted,
      fontWeight: '500',
    },
    pausedNoticeBox: {
      backgroundColor: colors.warningSoft,
      borderRadius: 10,
      padding: 10,
      marginBottom: 12,
    },
    pausedNoticeText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.warning,
      textAlign: 'center',
    },
    countdownCard: {
      backgroundColor: colors.background,
      borderRadius: 16,
      padding: 18,
      borderWidth: 2,
      borderColor: colors.primary,
      alignItems: 'center',
      marginBottom: 4,
    },
    countdownEyebrow: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.primary,
      letterSpacing: 0.8,
      marginBottom: 10,
    },
    countdownCircle: {
      width: 84,
      height: 84,
      borderRadius: 42,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 12,
    },
    countdownDigitText: {
      fontSize: 38,
      fontWeight: '900',
      color: colors.onPrimary,
    },
    countdownLeadText: {
      fontSize: 16.5,
      fontWeight: '800',
      color: colors.text,
      textAlign: 'center',
    },
    countdownPhoneText: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.primary,
      marginTop: 3,
    },
    countdownHintText: {
      fontSize: 12,
      color: colors.muted,
      textAlign: 'center',
      marginTop: 6,
      marginBottom: 14,
    },
    cancelCountdownButton: {
      width: '100%',
      backgroundColor: colors.danger,
      borderRadius: 13,
      paddingVertical: 14,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 48,
    },
    cancelCountdownButtonText: {
      color: '#FFFFFF',
      fontSize: 15.5,
      fontWeight: '800',
    },
    callActionButton: {
      backgroundColor: colors.success,
      borderRadius: 14,
      paddingVertical: 14,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 56,
    },
    callActionContent: {
      alignItems: 'center',
    },
    callActionButtonText: {
      color: '#FFFFFF',
      fontSize: 16.5,
      fontWeight: '800',
    },
    callActionSubtext: {
      color: 'rgba(255, 255, 255, 0.88)',
      fontSize: 11.5,
      fontWeight: '600',
      marginTop: 2,
    },
    skipBox: {
      marginTop: 14,
      backgroundColor: colors.background,
      borderRadius: 12,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 10,
    },
    skipBoxLabel: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    skipInput: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 9,
      fontSize: 14,
      color: colors.text,
    },
    skipActionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 10,
    },
    controlsGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 14,
    },
    controlButton: {
      flexGrow: 1,
      flexBasis: '47%',
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 11,
      paddingVertical: 11,
      paddingHorizontal: 10,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
    },
    controlButtonText: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
    },
    controlButtonPrimary: {
      flexGrow: 1,
      flexBasis: '47%',
      backgroundColor: colors.primary,
      borderRadius: 11,
      paddingVertical: 11,
      paddingHorizontal: 10,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
    },
    controlButtonPrimaryText: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.onPrimary,
    },
    controlButtonDanger: {
      flexGrow: 1,
      flexBasis: '47%',
      backgroundColor: colors.dangerSoft,
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: 11,
      paddingVertical: 11,
      paddingHorizontal: 10,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
    },
    controlButtonDangerText: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.danger,
    },
    primaryButton: {
      backgroundColor: colors.primary,
      borderRadius: 13,
      paddingVertical: 13,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 46,
    },
    primaryButtonText: {
      color: colors.onPrimary,
      fontSize: 14.5,
      fontWeight: '700',
    },
    secondaryButton: {
      marginTop: 10,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 13,
      paddingVertical: 12,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 46,
    },
    secondaryButtonText: {
      color: colors.text,
      fontSize: 14,
      fontWeight: '600',
    },
    dangerOutlineButton: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: 13,
      paddingVertical: 13,
      paddingHorizontal: 14,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 46,
    },
    dangerOutlineButtonText: {
      color: colors.danger,
      fontSize: 13.5,
      fontWeight: '700',
    },
    emptyLeadBox: {
      paddingVertical: 20,
      alignItems: 'center',
      gap: 8,
    },
    emptyLeadTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    flexButton: {
      flex: 1,
    },
    noMarginTop: {
      marginTop: 0,
    },
    rowCenter: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    buttonDisabled: {
      opacity: 0.58,
    },
    buttonPressed: {
      opacity: 0.82,
    },
    queueModeWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 12,
      marginBottom: 4,
    },
    queueModePill: {
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.background,
    },
    queueModePillSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.infoSoft,
    },
    queueModePillText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.secondary,
    },
    queueModePillTextSelected: {
      color: colors.primary,
      fontWeight: '700',
    },
    leadPriorityPillsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 6,
      marginTop: 8,
    },
    leadPriorityPill: {
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
    },
    leadPriorityPillPending: {
      backgroundColor: colors.successSoft,
      borderColor: colors.success,
    },
    leadPriorityPillCalled: {
      backgroundColor: colors.warningSoft,
      borderColor: colors.warning,
    },
    leadPriorityPillText: {
      fontSize: 11,
      fontWeight: '700',
    },
    leadPriorityPillTextPending: {
      color: colors.success,
    },
    leadPriorityPillTextCalled: {
      color: colors.warning,
    },
    leadBatchPill: {
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      backgroundColor: colors.infoSoft,
      borderWidth: 1,
      borderColor: colors.primary,
      maxWidth: '100%',
    },
    leadBatchPillText: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.primary,
    },
  });
