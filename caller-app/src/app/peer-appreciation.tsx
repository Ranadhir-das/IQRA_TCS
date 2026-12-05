import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { ApiError } from '../services/api.ts';
import {
  DEFAULT_PEER_SCORE,
  fetchPeerAppreciationStatus,
  submitPeerAppreciationRating,
} from '../services/peerAppreciation.ts';
import type { PeerAppreciationStatusResponse } from '../types/index.ts';
import { formatDateTime } from '../utils/format.ts';
import { IdempotentOperationCoordinator } from '../utils/idempotency.ts';

const SCORE_PILLS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

export default function PeerAppreciationScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();

  const [statusData, setStatusData] =
    useState<PeerAppreciationStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedScore, setSelectedScore] = useState<number>(DEFAULT_PEER_SCORE);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const coordinatorRef = useRef(new IdempotentOperationCoordinator());

  const loadStatus = useCallback(async (isPull = false) => {
    if (isPull) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const data = await fetchPeerAppreciationStatus();
      setStatusData(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not load Peer Appreciation status.'
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  const currentPeer = statusData?.pending_peers[0] ?? null;

  useEffect(() => {
    setSelectedScore(DEFAULT_PEER_SCORE);
    setSubmitError(null);
    coordinatorRef.current.reset();
  }, [currentPeer?.id]);

  const handleSubmitCurrentPeer = async () => {
    if (!statusData || !currentPeer || submitting) return;
    setSubmitting(true);
    setSubmitError(null);

    const signature = `${statusData.month}:${currentPeer.id}:${selectedScore}`;
    try {
      await coordinatorRef.current.execute(signature, async (clientEventId) => {
        return submitPeerAppreciationRating({
          employee_id: currentPeer.id,
          score: selectedScore,
          client_event_id: clientEventId,
        });
      });
      await loadStatus(false);
    } catch (err) {
      if (err instanceof ApiError && err.isConflict) {
        await loadStatus(false);
      } else if (err instanceof Error) {
        setSubmitError(err.message);
      } else {
        setSubmitError('Unable to submit rating. Please retry.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.headerBar}>
        <AnimatedBackButton fallbackHref="/(tabs)/account" />
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>Peer Appreciation</Text>
          <Text style={styles.headerSubtitle}>
            {statusData?.month_label
              ? `${statusData.month_label} Review Cycle`
              : 'Monthly Collaboration & Support'}
          </Text>
        </View>
        <View style={styles.headerSpacer} />
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadStatus(true)}
            tintColor={colors.primary}
          />
        }
      >
        {error ? (
          <ErrorBanner
            message={error}
            actionLabel="Retry"
            onAction={() => void loadStatus(false)}
          />
        ) : null}

        {loading && !statusData ? (
          <View style={styles.centerBox}>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={styles.mutedText}>
              Loading monthly peer appreciation status…
            </Text>
          </View>
        ) : statusData ? (
          <>
            {/* Aggregate Received Appreciation Card (Confidential) */}
            <View style={styles.card}>
              <View style={styles.cardHeaderRow}>
                <Text style={styles.cardTitle}>
                  My Received Rating ({statusData.month_label})
                </Text>
                <View style={styles.privacyBadge}>
                  <Text style={styles.privacyBadgeText}>AGGREGATE ONLY</Text>
                </View>
              </View>
              <Text style={styles.cardHint}>
                Individual reviewer identities and individual received scores are kept strictly confidential.
              </Text>

              <View style={styles.aggregateRow}>
                <View style={styles.aggregateBox}>
                  <Text style={styles.aggregateScoreValue}>
                    {statusData.received_appreciation.average_score !== null
                      ? `${statusData.received_appreciation.average_score.toFixed(1)} / 10`
                      : '—'}
                  </Text>
                  <Text style={styles.aggregateLabel}>Average Score</Text>
                </View>
                <View style={styles.aggregateBox}>
                  <Text style={styles.aggregateScoreValue}>
                    {statusData.received_appreciation.review_count}
                  </Text>
                  <Text style={styles.aggregateLabel}>Colleague Reviews</Text>
                </View>
              </View>
            </View>

            {/* Current Cycle Completion Status */}
            <View style={styles.card}>
              <View style={styles.cardHeaderRow}>
                <Text style={styles.cardTitle}>My Review Progress</Text>
                <View
                  style={[
                    styles.statusBadge,
                    statusData.is_completed
                      ? styles.statusBadgeDone
                      : styles.statusBadgePending,
                  ]}
                >
                  <Text
                    style={[
                      styles.statusBadgeText,
                      statusData.is_completed
                        ? styles.statusBadgeTextDone
                        : styles.statusBadgeTextPending,
                    ]}
                  >
                    {statusData.is_completed
                      ? 'COMPLETED'
                      : `${statusData.remaining_count} PENDING`}
                  </Text>
                </View>
              </View>
              <Text style={styles.cardHint}>
                Completed {statusData.completed_count} of{' '}
                {statusData.total_eligible_peers} eligible colleague ratings for{' '}
                {statusData.month_label}.
              </Text>

              {/* Inline Rating Form when Pending Peers Remain */}
              {currentPeer ? (
                <View style={styles.inlineRateBox}>
                  <Text style={styles.inlinePeerTitle}>
                    Next Colleague: {currentPeer.full_name} (@
                    {currentPeer.username})
                  </Text>
                  {currentPeer.designation ? (
                    <Text style={styles.inlinePeerSubtitle}>
                      {currentPeer.designation}
                    </Text>
                  ) : null}

                  <Text style={styles.rateLabel}>
                    Rate Collaboration & Support (1–10)
                  </Text>

                  <View style={styles.scoreGrid}>
                    {SCORE_PILLS.map((val) => {
                      const selected = selectedScore === val;
                      return (
                        <Pressable
                          key={val}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={submitting}
                          onPress={() => setSelectedScore(val)}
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
                            {val}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {submitError ? (
                    <Text style={styles.errorText}>{submitError}</Text>
                  ) : null}

                  <Pressable
                    accessibilityRole="button"
                    disabled={submitting}
                    onPress={() => void handleSubmitCurrentPeer()}
                    style={({ pressed }) => [
                      styles.primaryButton,
                      submitting && styles.buttonDisabled,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    {submitting ? (
                      <ActivityIndicator size="small" color={colors.onPrimary} />
                    ) : (
                      <Text style={styles.primaryButtonText}>
                        Submit Rating ({selectedScore}/10)
                      </Text>
                    )}
                  </Pressable>
                </View>
              ) : null}
            </View>

            {/* Submitted Reviews by This Employee (Read-Only) */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                My Submitted Ratings ({statusData.given_reviews.length})
              </Text>
              <Text style={styles.cardHint}>
                Submitted ratings are final and cannot be edited or deleted.
              </Text>

              {statusData.given_reviews.length === 0 ? (
                <Text style={styles.mutedText}>
                  You have not submitted any peer ratings for {statusData.month_label} yet.
                </Text>
              ) : (
                <View style={styles.givenList}>
                  {statusData.given_reviews.map((item) => (
                    <View key={item.id} style={styles.givenRow}>
                      <View style={styles.givenTextCol}>
                        <Text style={styles.givenName}>
                          {item.employee_full_name}
                        </Text>
                        <Text style={styles.givenMeta}>
                          @{item.employee_username} ·{' '}
                          {formatDateTime(item.created_at)}
                        </Text>
                      </View>
                      <View style={styles.scoreBadge}>
                        <Text style={styles.scoreBadgeText}>
                          {item.score} / 10
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>
              )}
            </View>
          </>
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
      backgroundColor: colors.background,
    },
    headerCenter: {
      flex: 1,
      minWidth: 0,
      alignItems: 'center',
      paddingHorizontal: 10,
    },
    headerTitle: {
      fontSize: 17,
      fontWeight: '700',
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
      gap: 16,
    },
    centerBox: {
      paddingVertical: 48,
      alignItems: 'center',
      gap: 10,
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
    },
    cardHeaderRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    cardTitle: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.text,
      flex: 1,
      minWidth: 0,
    },
    cardHint: {
      fontSize: 12.5,
      color: colors.muted,
      lineHeight: 18,
      marginTop: 4,
      marginBottom: 12,
    },
    privacyBadge: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 9,
      paddingVertical: 3,
      borderRadius: 999,
    },
    privacyBadgeText: {
      fontSize: 10,
      fontWeight: '800',
      color: colors.primary,
    },
    aggregateRow: {
      flexDirection: 'row',
      gap: 10,
    },
    aggregateBox: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.background,
      borderRadius: 12,
      paddingVertical: 14,
      paddingHorizontal: 10,
      alignItems: 'center',
      borderWidth: 1,
      borderColor: colors.border,
    },
    aggregateScoreValue: {
      fontSize: 20,
      fontWeight: '800',
      color: colors.primary,
    },
    aggregateLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 4,
    },
    statusBadge: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
    },
    statusBadgeDone: {
      backgroundColor: colors.successSoft,
    },
    statusBadgePending: {
      backgroundColor: colors.warningSoft,
    },
    statusBadgeText: {
      fontSize: 10.5,
      fontWeight: '800',
    },
    statusBadgeTextDone: {
      color: colors.success,
    },
    statusBadgeTextPending: {
      color: colors.warning,
    },
    inlineRateBox: {
      backgroundColor: colors.background,
      borderRadius: 14,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
    },
    inlinePeerTitle: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.text,
    },
    inlinePeerSubtitle: {
      fontSize: 12.5,
      color: colors.secondary,
      marginTop: 2,
    },
    rateLabel: {
      fontSize: 13.5,
      fontWeight: '700',
      color: colors.text,
      marginTop: 12,
      marginBottom: 10,
    },
    scoreGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      justifyContent: 'space-between',
      marginBottom: 14,
    },
    scorePill: {
      width: '18%',
      minWidth: 42,
      paddingVertical: 10,
      borderRadius: 10,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
    },
    scorePillSelected: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    scorePillText: {
      fontSize: 14,
      fontWeight: '800',
      color: colors.text,
    },
    scorePillTextSelected: {
      color: colors.onPrimary,
    },
    errorText: {
      fontSize: 12.5,
      color: colors.danger,
      marginBottom: 10,
    },
    primaryButton: {
      backgroundColor: colors.primary,
      borderRadius: 12,
      paddingVertical: 13,
      alignItems: 'center',
      justifyContent: 'center',
    },
    primaryButtonText: {
      color: colors.onPrimary,
      fontSize: 14.5,
      fontWeight: '700',
    },
    givenList: {
      gap: 10,
    },
    givenRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 10,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
      gap: 10,
    },
    givenTextCol: {
      flex: 1,
      minWidth: 0,
    },
    givenName: {
      fontSize: 14.5,
      fontWeight: '700',
      color: colors.text,
    },
    givenMeta: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    scoreBadge: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
    },
    scoreBadgeText: {
      fontSize: 12.5,
      fontWeight: '800',
      color: colors.primary,
    },
    mutedText: {
      fontSize: 13,
      color: colors.muted,
    },
    buttonDisabled: {
      opacity: 0.6,
    },
    buttonPressed: {
      opacity: 0.82,
    },
  });
