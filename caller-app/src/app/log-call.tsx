import React, { useCallback, useEffect, useRef, useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { InterestedPreferencesSection } from '../components/InterestedPreferencesSection.tsx';
import { KeyboardAwareContainer } from '../components/KeyboardAwareContainer.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useAutoDialer } from '../context/AutoDialerContext.tsx';
import { ApiError } from '../services/api.ts';
import { calculateDetectedCallDurationAndTimestamps } from '../services/autoDialer.ts';
import {
  MAX_CALL_DURATION_SECONDS,
  MAX_EMPLOYEE_NOTES_LENGTH,
  computeCallTimestampsFromDuration,
  fetchActiveCallOutcomes,
  getCachedActiveCallOutcomes,
  submitCallOutcome,
} from '../services/calls.ts';
import {
  fetchInstitutesCatalog,
  formatInterestedStreamLabel,
  getCachedInstitutesCatalog,
  isInterestedOutcomeCode,
  pruneCoursesForSelectedInstitutes,
} from '../services/institutes.ts';
import { markLeadsMutated } from '../services/leads.ts';
import { enqueueOutgoingCallForRecordingSync } from '../services/recordingSyncEngine.ts';
import type {
  CallOutcome,
  CallSubmissionResponse,
  InstituteItem,
  InterestedStream,
  InterestedSubStream,
} from '../types/index.ts';
import { formatDateTime, formatDurationSeconds } from '../utils/format.ts';
import {
  IdempotentOperationCoordinator,
  generateIdempotencyKey,
  isValidUuid,
} from '../utils/idempotency.ts';

const DURATION_PRESETS: { label: string; seconds: number }[] = [
  { label: '0s (Not Connected)', seconds: 0 },
  { label: '30s', seconds: 30 },
  { label: '1m', seconds: 60 },
  { label: '2m', seconds: 120 },
  { label: '3m', seconds: 180 },
  { label: '5m', seconds: 300 },
  { label: '10m', seconds: 600 },
];

export default function LogCallScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { user } = useAuth();
  const {
    session: dialerSession,
    saveDraftProgress,
    completeCallForDraft,
    recordLeadCalledExternally,
    pauseSession,
    abandonCurrentDraft,
  } = useAutoDialer();

  const params = useLocalSearchParams<{
    leadId?: string;
    leadName?: string;
    leadPhone?: string;
    dialerOpenedAt?: string;
    fromAutoDialer?: string;
    clientEventId?: string;
    suggestedDurationSeconds?: string;
  }>();

  const activeDraft = dialerSession?.activeAttemptDraft ?? null;
  const paramLeadId = Number(params.leadId ?? 0);
  const leadId =
    paramLeadId > 0
      ? paramLeadId
      : activeDraft?.leadId
        ? activeDraft.leadId
        : 0;

  const hasMatchingDraft = Boolean(activeDraft && activeDraft.leadId === leadId);

  const isFromAutoDialer =
    params.fromAutoDialer === '1' || hasMatchingDraft;

  const leadName =
    params.leadName ||
    (hasMatchingDraft ? activeDraft?.leadName : '') ||
    (leadId ? `Lead #${leadId}` : 'Lead');
  const leadPhone =
    params.leadPhone ||
    (hasMatchingDraft ? activeDraft?.normalizedPhone : '') ||
    '';
  const dialerOpenedAt =
    params.dialerOpenedAt ||
    (hasMatchingDraft ? activeDraft?.dialerOpenedAtIso : '');

  const detectedDurationSeconds =
    hasMatchingDraft &&
    typeof activeDraft?.detectedDurationSeconds === 'number' &&
    Number.isFinite(activeDraft.detectedDurationSeconds) &&
    activeDraft.detectedDurationSeconds >= 0
      ? Math.min(
          MAX_CALL_DURATION_SECONDS,
          Math.floor(activeDraft.detectedDurationSeconds)
        )
      : null;

  const hasDetectedDuration = detectedDurationSeconds !== null;
  const isAmbiguousDetection =
    hasMatchingDraft &&
    (activeDraft?.durationSource === 'AMBIGUOUS_FALLBACK' ||
      Boolean(activeDraft?.interruptedByIncomingCall));

  const detectionFailureReason = hasMatchingDraft
    ? activeDraft?.detectionFailureReason ?? null
    : null;

  const initialManualSeconds = (() => {
    if (
      hasMatchingDraft &&
      typeof activeDraft?.confirmedDurationSeconds === 'number' &&
      activeDraft.confirmedDurationSeconds >= 0
    ) {
      return activeDraft.confirmedDurationSeconds;
    }
    if (hasDetectedDuration) {
      return detectedDurationSeconds;
    }
    return 0;
  })();

  const [isManualOverrideActive, setIsManualOverrideActive] = useState<boolean>(
    () =>
      !hasDetectedDuration ||
      isAmbiguousDetection ||
      activeDraft?.durationSource === 'MANUAL_CORRECTION'
  );

  const [outcomes, setOutcomes] = useState<CallOutcome[]>(
    () => getCachedActiveCallOutcomes() ?? []
  );
  const [loadingOutcomes, setLoadingOutcomes] = useState<boolean>(
    () => !getCachedActiveCallOutcomes()
  );
  const [outcomesError, setOutcomesError] = useState<string | null>(null);

  const [selectedOutcomeCode, setSelectedOutcomeCode] = useState<string>(
    hasMatchingDraft && activeDraft?.selectedOutcomeCode
      ? activeDraft.selectedOutcomeCode
      : ''
  );
  const [institutes, setInstitutes] = useState<InstituteItem[]>(
    () => getCachedInstitutesCatalog() ?? []
  );
  const [loadingInstitutes, setLoadingInstitutes] = useState<boolean>(
    () => getCachedInstitutesCatalog() === null
  );
  const [institutesError, setInstitutesError] = useState<string | null>(null);
  const [interestedStream, setInterestedStream] = useState<InterestedStream | ''>(
    hasMatchingDraft && activeDraft?.interestedStream
      ? activeDraft.interestedStream
      : ''
  );
  const [interestedSubStream, setInterestedSubStream] = useState<
    InterestedSubStream | ''
  >(
    hasMatchingDraft && activeDraft?.interestedSubStream
      ? activeDraft.interestedSubStream
      : ''
  );
  const [interestedInstituteIds, setInterestedInstituteIds] = useState<number[]>(
    hasMatchingDraft && Array.isArray(activeDraft?.interestedInstituteIds)
      ? activeDraft.interestedInstituteIds
      : []
  );
  const [interestedCourseIds, setInterestedCourseIds] = useState<number[]>(
    hasMatchingDraft && Array.isArray(activeDraft?.interestedCourseIds)
      ? activeDraft.interestedCourseIds
      : []
  );
  const [durationMinutes, setDurationMinutes] = useState<string>(
    String(Math.floor(initialManualSeconds / 60))
  );
  const [durationSecondsPart, setDurationSecondsPart] = useState<string>(
    String(initialManualSeconds % 60)
  );
  const [employeeNotes, setEmployeeNotes] = useState<string>(
    hasMatchingDraft && activeDraft?.employeeNotes
      ? activeDraft.employeeNotes
      : ''
  );

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isConflictError, setIsConflictError] = useState(false);
  const [isUnavailableLeadError, setIsUnavailableLeadError] = useState(false);
  const [submittedCall, setSubmittedCall] = useState<{
    call: CallSubmissionResponse;
    created: boolean;
    wasAutoDetected?: boolean;
  } | null>(null);

  const coordinatorRef = useRef(
    new IdempotentOperationCoordinator<{
      started_at: string;
      ended_at: string;
    }>()
  );
  const draftHydratedRef = useRef(false);

  useEffect(() => {
    if (draftHydratedRef.current) return;
    if (activeDraft && activeDraft.leadId === leadId) {
      draftHydratedRef.current = true;
      if (activeDraft.selectedOutcomeCode && !selectedOutcomeCode) {
        setSelectedOutcomeCode(activeDraft.selectedOutcomeCode);
      }
      if (activeDraft.interestedStream && !interestedStream) {
        setInterestedStream(activeDraft.interestedStream);
      }
      if (activeDraft.interestedSubStream && !interestedSubStream) {
        setInterestedSubStream(activeDraft.interestedSubStream);
      }
      if (
        Array.isArray(activeDraft.interestedInstituteIds) &&
        activeDraft.interestedInstituteIds.length > 0 &&
        interestedInstituteIds.length === 0
      ) {
        setInterestedInstituteIds(activeDraft.interestedInstituteIds);
      }
      if (
        Array.isArray(activeDraft.interestedCourseIds) &&
        activeDraft.interestedCourseIds.length > 0 &&
        interestedCourseIds.length === 0
      ) {
        setInterestedCourseIds(activeDraft.interestedCourseIds);
      }
      if (activeDraft.employeeNotes && !employeeNotes) {
        setEmployeeNotes(activeDraft.employeeNotes);
      }
      const sec =
        activeDraft.confirmedDurationSeconds ??
        activeDraft.detectedDurationSeconds;
      if (typeof sec === 'number' && sec >= 0) {
        setDurationMinutes(String(Math.floor(sec / 60)));
        setDurationSecondsPart(String(sec % 60));
      }
      if (
        typeof activeDraft.detectedDurationSeconds === 'number' &&
        activeDraft.durationSource === 'DETECTED_CALL_STATE' &&
        !activeDraft.interruptedByIncomingCall
      ) {
        setIsManualOverrideActive(false);
      }
    }
  }, [activeDraft, leadId, selectedOutcomeCode, employeeNotes]);

  const loadOutcomes = useCallback(async (forceRefresh = false) => {
    const cached = !forceRefresh ? getCachedActiveCallOutcomes() : null;
    if (!cached) {
      setLoadingOutcomes(true);
    }
    setOutcomesError(null);
    try {
      const list = await fetchActiveCallOutcomes(undefined, { forceRefresh });
      setOutcomes(list);
    } catch (err) {
      const fallback = getCachedActiveCallOutcomes();
      if (fallback && fallback.length > 0) {
        setOutcomes(fallback);
      } else {
        setOutcomesError(
          err instanceof Error
            ? err.message
            : 'Could not load call outcomes. Please retry.'
        );
      }
    } finally {
      setLoadingOutcomes(false);
    }
  }, []);

  useEffect(() => {
    void loadOutcomes(false);
  }, [loadOutcomes]);

  const selectedOutcomeObj = outcomes.find(
    (item) => item.code === selectedOutcomeCode
  );
  const isInterestedSelected = isInterestedOutcomeCode(
    selectedOutcomeCode,
    selectedOutcomeObj?.label
  );

  const loadInstitutes = useCallback(async (forceRefresh = false) => {
    const cached = !forceRefresh ? getCachedInstitutesCatalog() : null;
    if (cached === null) {
      setLoadingInstitutes(true);
    }
    setInstitutesError(null);
    try {
      const list = await fetchInstitutesCatalog(undefined, { forceRefresh });
      setInstitutes(list);
    } catch (err) {
      const fallback = getCachedInstitutesCatalog();
      if (fallback !== null) {
        setInstitutes(fallback);
      } else {
        setInstitutesError(
          err instanceof Error
            ? err.message
            : 'Could not load institutes. Tap Retry.'
        );
      }
    } finally {
      setLoadingInstitutes(false);
    }
  }, []);

  useEffect(() => {
    if (isInterestedSelected) {
      void loadInstitutes(false);
    }
  }, [isInterestedSelected, loadInstitutes]);

  const handleChangeInterestedInstitutes = (nextInstituteIds: number[]) => {
    setInterestedInstituteIds(nextInstituteIds);
    setInterestedCourseIds((prevCourses) =>
      pruneCoursesForSelectedInstitutes(institutes, nextInstituteIds, prevCourses)
    );
    setSubmitError(null);
  };

  const parsedMinutes = Number(durationMinutes || '0');
  const parsedSeconds = Number(durationSecondsPart || '0');
  const manualTotalSeconds =
    Number.isInteger(parsedMinutes) &&
    parsedMinutes >= 0 &&
    Number.isInteger(parsedSeconds) &&
    parsedSeconds >= 0 &&
    parsedSeconds < 60
      ? parsedMinutes * 60 + parsedSeconds
      : -1;

  const effectiveDurationSeconds =
    hasDetectedDuration && !isManualOverrideActive
      ? detectedDurationSeconds
      : manualTotalSeconds;

  const applyDurationPreset = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    setDurationMinutes(String(mins));
    setDurationSecondsPart(String(secs));
    setSubmitError(null);
  };

  const handleEnableManualOverride = () => {
    if (hasDetectedDuration) {
      applyDurationPreset(detectedDurationSeconds);
    }
    setIsManualOverrideActive(true);
  };

  const handleRestoreDetectedDuration = () => {
    if (!hasDetectedDuration) return;
    applyDurationPreset(detectedDurationSeconds);
    setIsManualOverrideActive(false);
  };

  const handleSubmit = async (forceNewKey = false) => {
    if (submitting || coordinatorRef.current.isSubmitting()) {
      return;
    }

    setSubmitError(null);
    setIsConflictError(false);
    setIsUnavailableLeadError(false);

    if (!Number.isInteger(leadId) || leadId <= 0) {
      setSubmitError(
        'Invalid lead ID. Please return to the lead screen and try again.'
      );
      return;
    }

    if (!selectedOutcomeCode) {
      setSubmitError('Please select a call outcome before submitting.');
      return;
    }

    if (
      effectiveDurationSeconds < 0 ||
      effectiveDurationSeconds > MAX_CALL_DURATION_SECONDS
    ) {
      setSubmitError(
        'Please enter a valid call duration (0–59 seconds and up to 24 hours total).'
      );
      return;
    }

    const trimmedNotes = employeeNotes.trim();
    if (trimmedNotes.length > MAX_EMPLOYEE_NOTES_LENGTH) {
      setSubmitError(
        `Notes cannot exceed ${MAX_EMPLOYEE_NOTES_LENGTH} characters.`
      );
      return;
    }

    if (forceNewKey) {
      coordinatorRef.current.reset();
    }

    const effectiveInterestedStream = isInterestedSelected ? interestedStream : '';
    const effectiveInterestedSubStream =
      isInterestedSelected && interestedStream === 'SCIENCE'
        ? interestedSubStream
        : '';
    const effectiveInterestedInstituteIds = isInterestedSelected
      ? interestedInstituteIds
      : [];
    const effectiveInterestedCourseIds = isInterestedSelected
      ? pruneCoursesForSelectedInstitutes(
          institutes,
          interestedInstituteIds,
          interestedCourseIds
        )
      : [];

    const logicalSignature = JSON.stringify({
      leadId,
      outcomeCode: selectedOutcomeCode,
      durationSeconds: effectiveDurationSeconds,
      notes: trimmedNotes,
      interestedStream: effectiveInterestedStream,
      interestedSubStream: effectiveInterestedSubStream,
      interestedInstituteIds: [...effectiveInterestedInstituteIds].sort((a, b) => a - b),
      interestedCourseIds: [...effectiveInterestedCourseIds].sort((a, b) => a - b),
    });

    setSubmitting(true);
    try {
      const preferredDraftUuid =
        !forceNewKey &&
        ((params.clientEventId && isValidUuid(params.clientEventId)
          ? params.clientEventId.trim().toLowerCase()
          : null) ||
          (hasMatchingDraft && activeDraft?.clientEventId
            ? activeDraft.clientEventId
            : null));

      if (hasMatchingDraft && activeDraft) {
        const usingUnmodifiedDetectedDuration =
          hasDetectedDuration &&
          !isManualOverrideActive &&
          effectiveDurationSeconds === detectedDurationSeconds &&
          Boolean(activeDraft.offhookStartedAtIso) &&
          Boolean(activeDraft.idleEndedAtIso);

        const shouldResetFrozenWindow =
          forceNewKey ||
          activeDraft.confirmedDurationSeconds !== effectiveDurationSeconds ||
          !activeDraft.frozenStartedAtIso ||
          !activeDraft.frozenEndedAtIso;

        const timeWindow = (() => {
          if (!shouldResetFrozenWindow) {
            return {
              started_at: activeDraft.frozenStartedAtIso!,
              ended_at: activeDraft.frozenEndedAtIso!,
              duration_seconds: effectiveDurationSeconds,
            };
          }
          if (
            usingUnmodifiedDetectedDuration &&
            activeDraft.offhookStartedAtIso &&
            activeDraft.idleEndedAtIso
          ) {
            const detectedCalc = calculateDetectedCallDurationAndTimestamps({
              offhookStartedAtIso: activeDraft.offhookStartedAtIso,
              idleEndedAtIso: activeDraft.idleEndedAtIso,
              offhookMonotonicMs: activeDraft.offhookMonotonicMs,
              idleMonotonicMs: activeDraft.idleMonotonicMs,
            });
            return {
              started_at: detectedCalc.startedAtIso,
              ended_at: detectedCalc.endedAtIso,
              duration_seconds: detectedCalc.detectedDurationSeconds,
            };
          }
          const referenceEnd = activeDraft.idleEndedAtIso
            ? new Date(activeDraft.idleEndedAtIso)
            : new Date();
          return computeCallTimestampsFromDuration(
            effectiveDurationSeconds,
            referenceEnd
          );
        })();

        const eventIdToUse = preferredDraftUuid || generateIdempotencyKey();
        const nextDurationSource = usingUnmodifiedDetectedDuration
          ? 'DETECTED_CALL_STATE'
          : hasDetectedDuration
            ? 'MANUAL_CORRECTION'
            : 'MANUAL_FALLBACK';

        await saveDraftProgress({
          selectedOutcomeCode,
          interestedStream: effectiveInterestedStream,
          interestedSubStream: effectiveInterestedSubStream,
          interestedInstituteIds: effectiveInterestedInstituteIds,
          interestedCourseIds: effectiveInterestedCourseIds,
          confirmedDurationSeconds: effectiveDurationSeconds,
          durationSource: nextDurationSource,
          employeeNotes: trimmedNotes,
          frozenStartedAtIso: timeWindow.started_at,
          frozenEndedAtIso: timeWindow.ended_at,
          lastError: null,
        });

        const result = await submitCallOutcome({
          lead_id: leadId,
          client_event_id: eventIdToUse,
          outcome_code: selectedOutcomeCode,
          started_at: timeWindow.started_at,
          ended_at: timeWindow.ended_at,
          employee_notes: trimmedNotes,
          ...(effectiveInterestedStream
            ? { interested_stream: effectiveInterestedStream }
            : {}),
          ...(effectiveInterestedSubStream
            ? { interested_sub_stream: effectiveInterestedSubStream }
            : {}),
          ...(effectiveInterestedInstituteIds.length > 0
            ? { interested_institute_ids: effectiveInterestedInstituteIds }
            : {}),
          ...(effectiveInterestedCourseIds.length > 0
            ? { interested_course_ids: effectiveInterestedCourseIds }
            : {}),
        });

        const wasAutoDetected =
          hasDetectedDuration && !isManualOverrideActive;

        markLeadsMutated();
        await completeCallForDraft(leadId, eventIdToUse, result.call.ended_at);

        if (user?.id) {
          void enqueueOutgoingCallForRecordingSync({
            userId: user.id,
            callId: result.call.id,
            leadId,
            leadName,
            leadPhone,
            startedAtIso: result.call.started_at,
            endedAtIso: result.call.ended_at,
            durationSeconds: result.call.duration_seconds,
          }).catch(() => {});
        }

        setSubmittedCall({
          call: result.call,
          created: result.created,
          wasAutoDetected,
        });
      } else {
        const result = await coordinatorRef.current.execute(
          logicalSignature,
          async (clientEventId, timeWindow) => {
            const effectiveEventId = preferredDraftUuid || clientEventId;
            return submitCallOutcome({
              lead_id: leadId,
              client_event_id: effectiveEventId,
              outcome_code: selectedOutcomeCode,
              started_at: timeWindow.started_at,
              ended_at: timeWindow.ended_at,
              employee_notes: trimmedNotes,
              ...(effectiveInterestedStream
                ? { interested_stream: effectiveInterestedStream }
                : {}),
              ...(effectiveInterestedSubStream
                ? { interested_sub_stream: effectiveInterestedSubStream }
                : {}),
              ...(effectiveInterestedInstituteIds.length > 0
                ? { interested_institute_ids: effectiveInterestedInstituteIds }
                : {}),
              ...(effectiveInterestedCourseIds.length > 0
                ? { interested_course_ids: effectiveInterestedCourseIds }
                : {}),
            });
          },
          () => computeCallTimestampsFromDuration(effectiveDurationSeconds)
        );

        markLeadsMutated();
        if (isFromAutoDialer) {
          await completeCallForDraft(
            leadId,
            preferredDraftUuid || result.call.client_event_id,
            result.call.ended_at
          );
        } else {
          await recordLeadCalledExternally(leadId, result.call.ended_at);
        }

        if (user?.id) {
          void enqueueOutgoingCallForRecordingSync({
            userId: user.id,
            callId: result.call.id,
            leadId,
            leadName,
            leadPhone,
            startedAtIso: result.call.started_at,
            endedAtIso: result.call.ended_at,
            durationSeconds: result.call.duration_seconds,
          }).catch(() => {});
        }

        setSubmittedCall({
          call: result.call,
          created: result.created,
        });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setIsUnavailableLeadError(true);
        const msg =
          'This lead is no longer assigned to your account or has been archived by an administrator. The call cannot be submitted.';
        setSubmitError(msg);
        if (hasMatchingDraft) {
          await saveDraftProgress({ lastError: msg });
        }
      } else if (err instanceof ApiError && err.isConflict) {
        setIsConflictError(true);
        const msg =
          err.message ||
          'This call submission conflicted with an earlier event ID. Tap "Submit as New Event" to log a fresh entry.';
        setSubmitError(msg);
        if (hasMatchingDraft) {
          await saveDraftProgress({ lastError: msg });
        }
      } else if (err instanceof Error) {
        setSubmitError(err.message);
        if (hasMatchingDraft) {
          await saveDraftProgress({ lastError: err.message });
        }
      } else {
        setSubmitError(
          'Could not submit call outcome. Your entry is preserved — tap Retry.'
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (submittedCall) {
    const { call, created } = submittedCall;
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.headerBar}>
          <AnimatedBackButton
            fallbackHref={
              isFromAutoDialer ? '/auto-dialer' : `/lead-details?id=${leadId}`
            }
          />
          <Text style={styles.headerTitle}>Call Logged</Text>
          <View style={styles.headerSpacer} />
        </View>

        <View style={styles.confirmationContainer}>
          <View style={styles.confirmationCard}>
            <View style={styles.successCircle}>
              <Text style={styles.successCircleText}>✓</Text>
            </View>
            <Text style={styles.confirmationTitle}>
              {created ? 'Call Outcome Saved' : 'Call Outcome Confirmed'}
            </Text>
            <Text style={styles.confirmationSubtitle}>
              {created
                ? `Your call for ${leadName} has been recorded.`
                : `Your existing call record for ${leadName} was confirmed without creating a duplicate.`}
            </Text>

            <View style={styles.summaryBox}>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Lead</Text>
                <Text style={styles.summaryValue}>{leadName}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Outcome</Text>
                <Text style={styles.summaryValue}>
                  {call.outcome_label_snapshot || call.outcome_code_snapshot}
                </Text>
              </View>
              {call.interested_stream ? (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>Stream</Text>
                  <Text style={styles.summaryValue}>
                    {formatInterestedStreamLabel(
                      call.interested_stream,
                      call.interested_sub_stream
                    )}
                  </Text>
                </View>
              ) : null}
              {call.interested_institutes && call.interested_institutes.length > 0 ? (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>Institutes</Text>
                  <Text style={styles.summaryValue} numberOfLines={2}>
                    {call.interested_institutes.map((i) => i.name).join(', ')}
                  </Text>
                </View>
              ) : null}
              {call.interested_courses && call.interested_courses.length > 0 ? (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>Courses</Text>
                  <Text style={styles.summaryValue} numberOfLines={2}>
                    {call.interested_courses.map((c) => c.name).join(', ')}
                  </Text>
                </View>
              ) : null}
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>
                  {submittedCall.wasAutoDetected ||
                  (hasDetectedDuration && !isManualOverrideActive)
                    ? 'Detected Call Duration'
                    : 'Recorded Call Duration'}
                </Text>
                <Text style={styles.summaryValue}>
                  {formatDurationSeconds(call.duration_seconds)}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Recorded At</Text>
                <Text style={styles.summaryValue}>
                  {formatDateTime(call.ended_at)}
                </Text>
              </View>
            </View>

            {isFromAutoDialer ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Continue to Next Lead in Auto Dialer"
                  onPress={() => router.navigate('/auto-dialer')}
                  style={({ pressed }) => [
                    styles.primaryButton,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.primaryButtonText}>
                    Continue to Next Lead in Auto Dialer
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Pause Auto Dialer & Exit"
                  onPress={() => {
                    void pauseSession().then(() => {
                      router.navigate('/(tabs)');
                    });
                  }}
                  style={({ pressed }) => [
                    styles.secondaryButton,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.secondaryButtonText}>
                    Pause Auto Dialer & Exit
                  </Text>
                </Pressable>
              </>
            ) : null}

            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.replace({
                  pathname: '/schedule-followup',
                  params: {
                    mode: 'create',
                    leadId: String(leadId),
                    leadName,
                    callId: String(call.id),
                    ...(isFromAutoDialer ? { fromAutoDialer: '1' } : {}),
                  },
                })
              }
              style={({ pressed }) => [
                isFromAutoDialer ? styles.secondaryButton : styles.primaryButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text
                style={
                  isFromAutoDialer
                    ? styles.secondaryButtonText
                    : styles.primaryButtonText
                }
              >
                Schedule Follow-Up for This Call
              </Text>
            </Pressable>

            {!isFromAutoDialer ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  router.replace({
                    pathname: '/lead-details',
                    params: { id: String(leadId) },
                  })
                }
                style={({ pressed }) => [
                  styles.secondaryButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.secondaryButtonText}>Done — Back to Lead</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.headerBar}>
        <AnimatedBackButton
          fallbackHref={
            isFromAutoDialer ? '/auto-dialer' : `/lead-details?id=${leadId}`
          }
        />
        <View style={styles.headerCenter}>
          <Text
            style={styles.headerTitle}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.85}
          >
            {isFromAutoDialer ? 'Auto Dialer · Log Call Outcome' : 'Log Call Outcome'}
          </Text>
          <Text style={styles.headerSubtitle} numberOfLines={1}>
            {leadName}
            {leadPhone ? ` · ${leadPhone}` : ''}
          </Text>
        </View>
        <View style={styles.headerSpacer} />
      </View>

      <KeyboardAwareContainer contentContainerStyle={styles.scrollContent}>
        {submitError ? (
          <View style={styles.bannerWrap}>
            <ErrorBanner
              variant="error"
              message={submitError}
              actionLabel={
                isUnavailableLeadError
                  ? 'Skip Unavailable Lead'
                  : isConflictError
                    ? 'Submit as New Event'
                    : 'Retry'
              }
              onAction={() => {
                if (isUnavailableLeadError) {
                  void abandonCurrentDraft(
                    'Lead reassigned or archived before call submission',
                    true
                  ).then(() => {
                    router.navigate('/auto-dialer');
                  });
                } else {
                  void handleSubmit(isConflictError);
                }
              }}
            />
          </View>
        ) : null}

        {/* Step 1: Detected Call Duration OR Explicit Manual Duration Fallback */}
        <View style={styles.card}>
          <View style={styles.durationHeaderRow}>
            <Text style={styles.sectionTitle}>
              {hasDetectedDuration && !isManualOverrideActive
                ? '1. Detected Call Duration'
                : hasDetectedDuration && isManualOverrideActive
                  ? '1. Call Duration (Manual Correction)'
                  : '1. Call Duration (Manual Fallback) *'}
            </Text>
            <View
              style={[
                styles.provenanceBadge,
                hasDetectedDuration && !isManualOverrideActive
                  ? styles.provenanceBadgeDetected
                  : styles.provenanceBadgeManual,
              ]}
            >
              <Text
                style={[
                  styles.provenanceBadgeText,
                  hasDetectedDuration && !isManualOverrideActive
                    ? styles.provenanceBadgeTextDetected
                    : styles.provenanceBadgeTextManual,
                ]}
              >
                {hasDetectedDuration && !isManualOverrideActive
                  ? 'AUTO-DETECTED'
                  : hasDetectedDuration
                    ? 'MANUAL OVERRIDE'
                    : 'MANUAL ENTRY'}
              </Text>
            </View>
          </View>

          {hasDetectedDuration ? (
            <>
              <View style={styles.detectedHeroBox}>
                <View style={styles.detectedMainRow}>
                  <View style={styles.flexCol}>
                    <Text style={styles.detectedLabel}>
                      DETECTED CALL DURATION
                    </Text>
                    <Text style={styles.detectedValueText}>
                      {formatDurationSeconds(detectedDurationSeconds)}
                    </Text>
                    <Text style={styles.detectedSubnote}>
                      Measured from native Android call-state transitions (OFFHOOK → IDLE: dialing, active, or on hold).
                    </Text>
                  </View>
                </View>

                <View style={styles.timestampMetaBox}>
                  {activeDraft?.offhookStartedAtIso ? (
                    <View style={styles.timestampMetaRow}>
                      <Text style={styles.timestampMetaLabel}>
                        OFFHOOK Observed
                      </Text>
                      <Text style={styles.timestampMetaValue}>
                        {formatDateTime(activeDraft.offhookStartedAtIso)}
                      </Text>
                    </View>
                  ) : null}
                  {activeDraft?.idleEndedAtIso ? (
                    <View style={styles.timestampMetaRow}>
                      <Text style={styles.timestampMetaLabel}>
                        IDLE Observed
                      </Text>
                      <Text style={styles.timestampMetaValue}>
                        {formatDateTime(activeDraft.idleEndedAtIso)}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>

              {isAmbiguousDetection && detectionFailureReason ? (
                <View style={styles.fallbackReasonBox}>
                  <Text style={styles.fallbackReasonTitle}>
                    Employee Confirmation Requested
                  </Text>
                  <Text style={styles.fallbackReasonText}>
                    {detectionFailureReason}
                  </Text>
                </View>
              ) : null}

              {!isManualOverrideActive ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Adjust or Correct Duration Manually"
                  onPress={handleEnableManualOverride}
                  style={({ pressed }) => [
                    styles.manualOverrideToggleBtn,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.manualOverrideToggleText}>
                    Need to adjust duration? Correct Manually
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Restore Detected Call Duration"
                  onPress={handleRestoreDetectedDuration}
                  style={({ pressed }) => [
                    styles.manualOverrideToggleBtn,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.manualOverrideToggleText}>
                    Restore Detected Call Duration (
                    {formatDurationSeconds(detectedDurationSeconds)})
                  </Text>
                </Pressable>
              )}
            </>
          ) : (
            <View style={styles.fallbackReasonBox}>
              <Text style={styles.fallbackReasonTitle}>
                Why automatic duration detection was unavailable:
              </Text>
              <Text style={styles.fallbackReasonText}>
                {detectionFailureReason ||
                  (dialerOpenedAt
                    ? `Call initiated at ${formatDateTime(dialerOpenedAt)} without native OFFHOOK → IDLE call-state events. Please enter the call duration manually below.`
                    : 'This call outcome is being logged manually without an active Auto Dialer call-state session. Please select or enter the call duration below.')}
              </Text>
            </View>
          )}

          {/* Manual Duration Controls (Shown only as fallback or explicit override) */}
          {!hasDetectedDuration || isManualOverrideActive ? (
            <View style={styles.manualControlsWrap}>
              <Text style={styles.sectionHint}>
                Select a quick preset or enter minutes and seconds manually (use 0s if the call was not answered, busy, or unreachable).
              </Text>

              <View style={styles.presetsRow}>
                {DURATION_PRESETS.map((preset) => {
                  const selected = manualTotalSeconds === preset.seconds;
                  return (
                    <Pressable
                      key={preset.label}
                      accessibilityRole="button"
                      disabled={submitting}
                      onPress={() => applyDurationPreset(preset.seconds)}
                      style={[
                        styles.presetPill,
                        selected && styles.presetPillSelected,
                      ]}
                    >
                      <Text
                        style={[
                          styles.presetPillText,
                          selected && styles.presetPillTextSelected,
                        ]}
                      >
                        {preset.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View style={styles.durationInputsRow}>
                <View style={styles.durationFieldCol}>
                  <Text style={styles.fieldLabel}>Minutes</Text>
                  <TextInput
                    value={durationMinutes}
                    onChangeText={(val) => {
                      setDurationMinutes(val.replace(/\D/g, '').slice(0, 4));
                      setSubmitError(null);
                    }}
                    keyboardType="number-pad"
                    editable={!submitting}
                    placeholder="0"
                    placeholderTextColor={colors.placeholder}
                    style={styles.durationInput}
                  />
                </View>

                <View style={styles.durationFieldCol}>
                  <Text style={styles.fieldLabel}>Seconds (0–59)</Text>
                  <TextInput
                    value={durationSecondsPart}
                    onChangeText={(val) => {
                      setDurationSecondsPart(val.replace(/\D/g, '').slice(0, 2));
                      setSubmitError(null);
                    }}
                    keyboardType="number-pad"
                    editable={!submitting}
                    placeholder="0"
                    placeholderTextColor={colors.placeholder}
                    style={styles.durationInput}
                  />
                </View>

                <View style={styles.durationSummaryBox}>
                  <Text style={styles.durationSummaryLabel}>Selected</Text>
                  <Text style={styles.durationSummaryValue}>
                    {manualTotalSeconds >= 0
                      ? formatDurationSeconds(manualTotalSeconds)
                      : 'Invalid'}
                  </Text>
                </View>
              </View>
            </View>
          ) : null}
        </View>

        {/* Step 2: Select Dynamic Call Outcome */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>2. Select Call Outcome *</Text>
          <Text style={styles.sectionHint}>
            Outcomes are loaded dynamically from the IQRA TCS server.
          </Text>

          {loadingOutcomes ? (
            <View style={styles.outcomesLoadingBox}>
              <ActivityIndicator size="small" color={colors.primary} />
              <Text style={styles.outcomesLoadingText}>
                Loading active outcomes…
              </Text>
            </View>
          ) : outcomesError ? (
            <ErrorBanner
              message={outcomesError}
              actionLabel="Retry"
              onAction={() => void loadOutcomes(true)}
            />
          ) : outcomes.length === 0 ? (
            <Text style={styles.emptyOutcomesText}>
              No active call outcomes are currently configured. Please contact your
              administrator.
            </Text>
          ) : (
            <View style={styles.outcomesGrid}>
              {outcomes.map((outcome) => {
                const selected = selectedOutcomeCode === outcome.code;
                return (
                  <Pressable
                    key={outcome.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    disabled={submitting}
                    onPress={() => {
                      setSelectedOutcomeCode(outcome.code);
                      setSubmitError(null);
                    }}
                    style={[
                      styles.outcomeOption,
                      selected && styles.outcomeOptionSelected,
                    ]}
                  >
                    <Text
                      style={[
                        styles.outcomeLabel,
                        selected && styles.outcomeLabelSelected,
                      ]}
                    >
                      {outcome.label}
                    </Text>
                    <Text
                      style={[
                        styles.outcomeCode,
                        selected && styles.outcomeCodeSelected,
                      ]}
                    >
                      {outcome.code}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>

        {/* Conditional Interested Dropdowns: Stream (+ Science Sub-Stream), Institutes, Courses */}
        {isInterestedSelected ? (
          <InterestedPreferencesSection
            institutes={institutes}
            loadingInstitutes={loadingInstitutes}
            institutesError={institutesError}
            onRetryInstitutes={() => void loadInstitutes(true)}
            stream={interestedStream}
            subStream={interestedSubStream}
            selectedInstituteIds={interestedInstituteIds}
            selectedCourseIds={interestedCourseIds}
            disabled={submitting}
            onChangeStream={(next) => {
              setInterestedStream(next);
              if (next !== 'SCIENCE') {
                setInterestedSubStream('');
              }
              setSubmitError(null);
            }}
            onChangeSubStream={(next) => {
              setInterestedSubStream(next);
              setSubmitError(null);
            }}
            onChangeInstituteIds={handleChangeInterestedInstitutes}
            onChangeCourseIds={(nextIds) => {
              setInterestedCourseIds(nextIds);
              setSubmitError(null);
            }}
          />
        ) : null}

        {/* Step 3: Optional Employee Notes */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>3. Call Notes (Optional)</Text>
          <TextInput
            value={employeeNotes}
            onChangeText={(val) => {
              setEmployeeNotes(val);
              setSubmitError(null);
            }}
            placeholder="Add any relevant conversation notes or student requirements…"
            placeholderTextColor={colors.placeholder}
            multiline
            numberOfLines={4}
            maxLength={MAX_EMPLOYEE_NOTES_LENGTH}
            editable={!submitting}
            textAlignVertical="top"
            style={styles.notesInput}
          />
          <Text style={styles.charCountText}>
            {employeeNotes.trim().length} / {MAX_EMPLOYEE_NOTES_LENGTH}
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Submit Call Outcome"
          disabled={submitting || loadingOutcomes || outcomes.length === 0}
          onPress={() => void handleSubmit(false)}
          style={({ pressed }) => [
            styles.primaryButton,
            (submitting || loadingOutcomes || outcomes.length === 0) &&
              styles.buttonDisabled,
            pressed && !submitting && styles.buttonPressed,
          ]}
        >
          {submitting ? (
            <View style={styles.submittingRow}>
              <ActivityIndicator size="small" color={colors.onPrimary} />
              <Text style={styles.primaryButtonText}>Saving Call Log…</Text>
            </View>
          ) : (
            <Text style={styles.primaryButtonText}>
              {submitError ? 'Retry Call Submission' : 'Save Call Outcome'}
            </Text>
          )}
        </Pressable>
      </KeyboardAwareContainer>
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
    bannerWrap: {
      marginBottom: 2,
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
    durationHeaderRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 10,
    },
    provenanceBadge: {
      paddingHorizontal: 9,
      paddingVertical: 3,
      borderRadius: 999,
      flexShrink: 0,
    },
    provenanceBadgeDetected: {
      backgroundColor: colors.successSoft,
    },
    provenanceBadgeManual: {
      backgroundColor: colors.warningSoft,
    },
    provenanceBadgeText: {
      fontSize: 10,
      fontWeight: '800',
      letterSpacing: 0.4,
    },
    provenanceBadgeTextDetected: {
      color: colors.success,
    },
    provenanceBadgeTextManual: {
      color: colors.warning,
    },
    detectedHeroBox: {
      backgroundColor: colors.background,
      borderRadius: 14,
      padding: 14,
      borderWidth: 1.5,
      borderColor: colors.success,
    },
    detectedMainRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    flexCol: {
      flex: 1,
      minWidth: 0,
    },
    detectedLabel: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.success,
      letterSpacing: 0.6,
    },
    detectedValueText: {
      fontSize: 28,
      fontWeight: '900',
      color: colors.text,
      marginTop: 4,
    },
    detectedSubnote: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 4,
      lineHeight: 17,
    },
    timestampMetaBox: {
      marginTop: 12,
      paddingTop: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      gap: 6,
    },
    timestampMetaRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    timestampMetaLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    timestampMetaValue: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.secondary,
    },
    fallbackReasonBox: {
      marginTop: 8,
      backgroundColor: colors.warningSoft,
      borderRadius: 12,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.warning,
    },
    fallbackReasonTitle: {
      fontSize: 12.5,
      fontWeight: '800',
      color: colors.warning,
    },
    fallbackReasonText: {
      fontSize: 12.5,
      color: colors.text,
      marginTop: 3,
      lineHeight: 18,
    },
    manualOverrideToggleBtn: {
      marginTop: 10,
      paddingVertical: 8,
      alignItems: 'center',
    },
    manualOverrideToggleText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    manualControlsWrap: {
      marginTop: 12,
      paddingTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    sectionTitle: {
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
      flex: 1,
      minWidth: 0,
    },
    sectionHint: {
      fontSize: 12.5,
      lineHeight: 18,
      color: colors.muted,
      marginTop: 4,
      marginBottom: 12,
    },
    outcomesLoadingBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 14,
    },
    outcomesLoadingText: {
      fontSize: 13.5,
      color: colors.muted,
    },
    emptyOutcomesText: {
      fontSize: 13.5,
      color: colors.danger,
      paddingVertical: 8,
    },
    outcomesGrid: {
      gap: 8,
    },
    outcomeOption: {
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.background,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    outcomeOptionSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.accentSoft,
    },
    outcomeLabel: {
      flex: 1,
      minWidth: 0,
      fontSize: 14.5,
      fontWeight: '700',
      color: colors.text,
    },
    outcomeLabelSelected: {
      color: colors.primary,
    },
    outcomeCode: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.muted,
      flexShrink: 0,
    },
    outcomeCodeSelected: {
      color: colors.primary,
    },
    presetsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginBottom: 14,
    },
    presetPill: {
      paddingHorizontal: 11,
      paddingVertical: 7,
      borderRadius: 999,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
    },
    presetPillSelected: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    presetPillText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    presetPillTextSelected: {
      color: colors.onPrimary,
      fontWeight: '700',
    },
    durationInputsRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: 10,
    },
    durationFieldCol: {
      flex: 1,
      minWidth: 0,
    },
    fieldLabel: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
      marginBottom: 6,
    },
    durationInput: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
      textAlign: 'center',
    },
    durationSummaryBox: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 10,
      paddingVertical: 8,
      paddingHorizontal: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    durationSummaryLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    durationSummaryValue: {
      fontSize: 14,
      fontWeight: '800',
      color: colors.text,
      marginTop: 2,
    },
    notesInput: {
      marginTop: 10,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 11,
      minHeight: 96,
      fontSize: 14.5,
      color: colors.text,
    },
    charCountText: {
      fontSize: 11.5,
      color: colors.muted,
      textAlign: 'right',
      marginTop: 6,
    },
    primaryButton: {
      backgroundColor: colors.primary,
      borderRadius: 13,
      paddingVertical: 14,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 48,
    },
    primaryButtonText: {
      color: colors.onPrimary,
      fontSize: 15,
      fontWeight: '700',
    },
    secondaryButton: {
      marginTop: 10,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 13,
      paddingVertical: 13,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 46,
    },
    secondaryButtonText: {
      color: colors.text,
      fontSize: 14.5,
      fontWeight: '600',
    },
    submittingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    buttonDisabled: {
      opacity: 0.6,
    },
    buttonPressed: {
      opacity: 0.84,
    },
    confirmationContainer: {
      flex: 1,
      justifyContent: 'center',
      paddingHorizontal: 20,
    },
    confirmationCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 22,
      borderWidth: 1,
      borderColor: colors.border,
    },
    successCircle: {
      width: 54,
      height: 54,
      borderRadius: 27,
      backgroundColor: colors.successSoft,
      alignSelf: 'center',
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 14,
    },
    successCircleText: {
      fontSize: 24,
      fontWeight: '800',
      color: colors.success,
    },
    confirmationTitle: {
      fontSize: 20,
      fontWeight: '800',
      color: colors.text,
      textAlign: 'center',
    },
    confirmationSubtitle: {
      fontSize: 13.5,
      lineHeight: 19,
      color: colors.muted,
      textAlign: 'center',
      marginTop: 6,
      marginBottom: 18,
    },
    summaryBox: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 10,
      marginBottom: 18,
      gap: 8,
    },
    summaryRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    summaryLabel: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.muted,
    },
    summaryValue: {
      fontSize: 13.5,
      fontWeight: '700',
      color: colors.text,
      textAlign: 'right',
      flexShrink: 1,
    },
  });
