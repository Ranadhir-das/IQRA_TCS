import React, { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'expo-router';
import {
  ActivityIndicator,
  InteractionManager,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useAutoDialer } from '../context/AutoDialerContext.tsx';
import { ApiError } from '../services/api.ts';
import { isCallerRole } from '../services/auth.ts';
import {
  DEFAULT_PEER_SCORE,
  fetchPeerAppreciationStatus,
  submitPeerAppreciationRating,
} from '../services/peerAppreciation.ts';
import type { PeerAppreciationStatusResponse } from '../types/index.ts';
import { getInitials } from '../utils/format.ts';
import { IdempotentOperationCoordinator } from '../utils/idempotency.ts';

const SCORE_PILLS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

const SUPPRESSED_ROUTES = new Set([
  '/login',
  '/auto-dialer',
  '/log-call',
  '/schedule-followup',
  '/peer-appreciation',
]);

export function PeerAppreciationModal() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { status: authStatus, user } = useAuth();
  const { session: dialerSession } = useAutoDialer();
  const pathname = usePathname();

  const [appreciationStatus, setAppreciationStatus] =
    useState<PeerAppreciationStatusResponse | null>(null);
  const [selectedScore, setSelectedScore] = useState<number>(DEFAULT_PEER_SCORE);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justFinishedAll, setJustFinishedAll] = useState(false);
  const [dismissedAfterCompletion, setDismissedAfterCompletion] = useState(false);

  const coordinatorRef = useRef(new IdempotentOperationCoordinator());
  const checkedForUserRef = useRef<number | null>(null);

  const isEligibleEmployee =
    authStatus === 'authenticated' &&
    Boolean(user) &&
    isCallerRole(user?.role) &&
    user?.is_active === true;

  const refreshStatus = useCallback(async () => {
    if (!isEligibleEmployee) return;
    try {
      const data = await fetchPeerAppreciationStatus();
      setAppreciationStatus(data);
      setError(null);
    } catch {
      // Do not block the employee if status check fails on weak network
    }
  }, [isEligibleEmployee]);

  useEffect(() => {
    if (!isEligibleEmployee || !user?.id) {
      setAppreciationStatus(null);
      setJustFinishedAll(false);
      setDismissedAfterCompletion(false);
      checkedForUserRef.current = null;
      return;
    }

    if (checkedForUserRef.current !== user.id) {
      checkedForUserRef.current = user.id;
      setJustFinishedAll(false);
      setDismissedAfterCompletion(false);
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const interactionTask = InteractionManager.runAfterInteractions(() => {
        timeoutId = setTimeout(() => {
          void refreshStatus();
        }, 900);
      });
      return () => {
        interactionTask.cancel();
        if (timeoutId) clearTimeout(timeoutId);
      };
    }
  }, [isEligibleEmployee, user?.id, refreshStatus]);

  const currentPeer = appreciationStatus?.pending_peers[0] ?? null;

  // Reset default score to 7 whenever the active colleague changes
  useEffect(() => {
    setSelectedScore(DEFAULT_PEER_SCORE);
    setError(null);
    coordinatorRef.current.reset();
  }, [currentPeer?.id]);

  const isCallInProgress =
    Boolean(dialerSession?.activeAttemptDraft) ||
    dialerSession?.status === 'active' ||
    SUPPRESSED_ROUTES.has(pathname);

  const shouldShowModal =
    isEligibleEmployee &&
    !isCallInProgress &&
    !dismissedAfterCompletion &&
    Boolean(appreciationStatus) &&
    (Boolean(currentPeer) || justFinishedAll);

  if (!shouldShowModal || !appreciationStatus) {
    return null;
  }

  const handleSubmitPeerRating = async () => {
    if (!currentPeer || submitting || coordinatorRef.current.isSubmitting()) {
      return;
    }

    setSubmitting(true);
    setError(null);

    const signature = `${appreciationStatus.month}:${currentPeer.id}:${selectedScore}`;

    try {
      await coordinatorRef.current.execute(signature, async (clientEventId) => {
        return submitPeerAppreciationRating({
          employee_id: currentPeer.id,
          score: selectedScore,
          client_event_id: clientEventId,
        });
      });

      const updated = await fetchPeerAppreciationStatus();
      setAppreciationStatus(updated);
      if (updated.remaining_count === 0) {
        setJustFinishedAll(true);
      }
    } catch (err) {
      if (err instanceof ApiError && err.isConflict) {
        // Colleague was already rated in this review month; sync status and advance
        await refreshStatus();
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Could not submit rating. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const reviewStepNumber = Math.min(
    appreciationStatus.total_eligible_peers,
    appreciationStatus.completed_count + 1
  );

  return (
    <Modal
      visible={shouldShowModal}
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (justFinishedAll) {
          setDismissedAfterCompletion(true);
        }
      }}
    >
      <View style={styles.backdrop}>
        <View style={styles.modalCard}>
          {justFinishedAll && !currentPeer ? (
            <View style={styles.completionWrap}>
              <View style={styles.successCircle}>
                <Text style={styles.successCircleText}>✓</Text>
              </View>
              <Text style={styles.modalTitle}>
                Monthly Peer Appreciation Complete
              </Text>
              <Text style={styles.modalSubtitle}>
                Thank you for completing all {appreciationStatus.total_eligible_peers}{' '}
                colleague reviews for {appreciationStatus.month_label}.
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Continue to IQRA TCS"
                onPress={() => {
                  setJustFinishedAll(false);
                  setDismissedAfterCompletion(true);
                }}
                style={({ pressed }) => [
                  styles.submitButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.submitButtonText}>Continue to IQRA TCS</Text>
              </Pressable>
            </View>
          ) : currentPeer ? (
            <>
              <View style={styles.topHeaderRow}>
                <View style={styles.cyclePill}>
                  <Text style={styles.cyclePillText}>
                    {appreciationStatus.month_label.toUpperCase()} CYCLE
                  </Text>
                </View>
                <Text style={styles.progressCounterText}>
                  Review {reviewStepNumber} of{' '}
                  {appreciationStatus.total_eligible_peers}
                </Text>
              </View>

              <Text style={styles.modalTitle}>Monthly Peer Appreciation</Text>
              <Text style={styles.modalSubtitle}>
                Please rate each eligible colleague for the previous completed month. Individual ratings are confidential.
              </Text>

              <View style={styles.peerCard}>
                <View style={styles.avatarCircle}>
                  <Text style={styles.avatarText}>
                    {getInitials(currentPeer.full_name, currentPeer.username)}
                  </Text>
                </View>
                <View style={styles.peerTextCol}>
                  <Text style={styles.peerName} numberOfLines={1}>
                    {currentPeer.full_name}
                  </Text>
                  <Text style={styles.peerMeta} numberOfLines={1}>
                    @{currentPeer.username}
                    {currentPeer.designation ? ` · ${currentPeer.designation}` : ''}
                  </Text>
                </View>
              </View>

              <Text style={styles.ratingLabel}>
                Rate Collaboration & Support
              </Text>
              <Text style={styles.ratingScaleHint}>
                1 = Needs Improvement · 10 = Exceptional Collaboration & Support
              </Text>

              <View style={styles.scoreGrid}>
                {SCORE_PILLS.map((scoreValue) => {
                  const selected = selectedScore === scoreValue;
                  return (
                    <Pressable
                      key={scoreValue}
                      accessibilityRole="button"
                      accessibilityLabel={`Score ${scoreValue}`}
                      accessibilityState={{ selected }}
                      disabled={submitting}
                      onPress={() => {
                        setSelectedScore(scoreValue);
                        setError(null);
                      }}
                      style={[
                        styles.scorePill,
                        selected && styles.scorePillSelected,
                      ]}
                    >
                      <Text
                        style={[
                          styles.scorePillText,
                          selected && styles.scorePillTextSelected,
                        ]}
                      >
                        {scoreValue}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {error ? <Text style={styles.errorText}>{error}</Text> : null}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Submit Peer Rating"
                disabled={submitting}
                onPress={() => void handleSubmitPeerRating()}
                style={({ pressed }) => [
                  styles.submitButton,
                  submitting && styles.buttonDisabled,
                  pressed && styles.buttonPressed,
                ]}
              >
                {submitting ? (
                  <View style={styles.rowCenter}>
                    <ActivityIndicator size="small" color={colors.onPrimary} />
                    <Text style={styles.submitButtonText}>Submitting…</Text>
                  </View>
                ) : (
                  <Text style={styles.submitButtonText}>
                    {appreciationStatus.remaining_count > 1
                      ? `Submit Score (${selectedScore}/10) & Next`
                      : `Submit Final Review (${selectedScore}/10)`}
                  </Text>
                )}
              </Pressable>
            </>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(15, 23, 42, 0.72)',
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 20,
    },
    modalCard: {
      width: '100%',
      maxWidth: 420,
      backgroundColor: colors.surface,
      borderRadius: 20,
      padding: 22,
      borderWidth: 1,
      borderColor: colors.border,
    },
    topHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
      marginBottom: 10,
    },
    cyclePill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
    },
    cyclePillText: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.primary,
      letterSpacing: 0.4,
    },
    progressCounterText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.secondary,
    },
    modalTitle: {
      fontSize: 19,
      fontWeight: '800',
      color: colors.text,
    },
    modalSubtitle: {
      fontSize: 13,
      lineHeight: 18,
      color: colors.muted,
      marginTop: 4,
      marginBottom: 14,
    },
    peerCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: colors.background,
      borderRadius: 14,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 16,
    },
    avatarCircle: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: colors.primaryDark,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarText: {
      color: '#FFFFFF',
      fontSize: 16,
      fontWeight: '800',
    },
    peerTextCol: {
      flex: 1,
      minWidth: 0,
    },
    peerName: {
      fontSize: 16.5,
      fontWeight: '800',
      color: colors.text,
    },
    peerMeta: {
      fontSize: 13,
      color: colors.secondary,
      marginTop: 2,
    },
    ratingLabel: {
      fontSize: 14.5,
      fontWeight: '800',
      color: colors.text,
    },
    ratingScaleHint: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 3,
      marginBottom: 12,
    },
    scoreGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      justifyContent: 'space-between',
      marginBottom: 16,
    },
    scorePill: {
      width: '18%',
      minWidth: 42,
      paddingVertical: 10,
      borderRadius: 11,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scorePillSelected: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    scorePillText: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.text,
    },
    scorePillTextSelected: {
      color: colors.onPrimary,
    },
    errorText: {
      fontSize: 13,
      color: colors.danger,
      marginBottom: 12,
      fontWeight: '600',
    },
    submitButton: {
      backgroundColor: colors.primary,
      borderRadius: 13,
      paddingVertical: 14,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 48,
    },
    submitButtonText: {
      color: colors.onPrimary,
      fontSize: 15,
      fontWeight: '800',
    },
    completionWrap: {
      alignItems: 'center',
      paddingVertical: 8,
    },
    successCircle: {
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: colors.successSoft,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 14,
    },
    successCircleText: {
      fontSize: 26,
      fontWeight: '800',
      color: colors.success,
    },
    rowCenter: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    buttonDisabled: {
      opacity: 0.6,
    },
    buttonPressed: {
      opacity: 0.84,
    },
  });
