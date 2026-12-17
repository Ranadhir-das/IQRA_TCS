import React, { useCallback, useEffect, useRef, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CallRecordingPlayer } from '../../components/CallRecordingPlayer.tsx';
import { ErrorBanner } from '../../components/ErrorBanner.tsx';
import { DEFAULT_LEADS_PAGE_SIZE } from '../../constants/config.ts';
import type { AppColors } from '../../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../../context/AppThemeContext.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiError } from '../../services/api.ts';
import { fetchActiveCallOutcomes, fetchMyCallHistory } from '../../services/calls.ts';
import { formatInterestedStreamLabel } from '../../services/institutes.ts';
import { stopCallRecording } from '../../services/recordingPlayback.ts';
import { attachManualRecordingToCall } from '../../services/recordingSyncEngine.ts';
import { fetchEmployeeWorkspaceSummary } from '../../services/workspace.ts';
import type { CallHistoryItem, CallOutcome } from '../../types/index.ts';
import {
  formatDateTime,
  formatDurationSeconds,
  getInitials,
} from '../../utils/format.ts';
import { useResponsiveLayout } from '../../utils/responsive.ts';

export default function MyCallHistoryScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { user } = useAuth();
  const { horizontalPadding, contentMaxWidth, isCompact } =
    useResponsiveLayout();
  const [attachingCallId, setAttachingCallId] = useState<number | null>(null);
  const [playingCallId, setPlayingCallId] = useState<number | null>(null);

  const [outcomes, setOutcomes] = useState<CallOutcome[]>([]);
  const [selectedOutcomeCode, setSelectedOutcomeCode] = useState<string>('ALL');

  const [calls, setCalls] = useState<CallHistoryItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [talkTimeSeconds, setTalkTimeSeconds] = useState(0);
  const [avgDurationSeconds, setAvgDurationSeconds] = useState(0);
  const [page, setPage] = useState(1);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void fetchActiveCallOutcomes()
      .then((list) => setOutcomes(list))
      .catch(() => {});
  }, []);

  const loadPage = useCallback(
    async (
      targetPage: number,
      mode: 'initial' | 'refresh' | 'append',
      outcomeFilter: string = selectedOutcomeCode
    ) => {
      if (mode !== 'append') {
        activeControllerRef.current?.abort();
      }
      const controller = new AbortController();
      if (mode !== 'append') {
        activeControllerRef.current = controller;
      }

      if (mode === 'initial') {
        if (lastLoadedAtRef.current === 0 || lastOutcomeRef.current !== outcomeFilter) {
          setLoading(true);
        }
        setError(null);
      } else if (mode === 'refresh') {
        setRefreshing(true);
        setError(null);
      } else {
        setLoadingMore(true);
      }

      try {
        const outcomeParam = outcomeFilter === 'ALL' ? undefined : outcomeFilter;
        const [response, summary] = await Promise.all([
          fetchMyCallHistory(
            {
              page: targetPage,
              page_size: DEFAULT_LEADS_PAGE_SIZE,
              outcome_code: outcomeParam,
            },
            controller.signal
          ),
          mode === 'append'
            ? Promise.resolve(null)
            : fetchEmployeeWorkspaceSummary(
                { outcome_code: outcomeParam },
                controller.signal
              ).catch(() => null),
        ]);

        if (controller.signal.aborted) return;

        lastLoadedAtRef.current = Date.now();
        lastOutcomeRef.current = outcomeFilter;
        setTotalCount(response.count);
        if (summary) {
          setTalkTimeSeconds(summary.calls.total_talk_time_seconds);
          setAvgDurationSeconds(summary.calls.average_duration_seconds);
        }
        setHasNextPage(Boolean(response.next));
        setPage(targetPage);

        if (mode === 'append') {
          setCalls((prev) => {
            const seen = new Set(prev.map((c) => c.id));
            const merged = [...prev];
            for (const item of response.results) {
              if (!seen.has(item.id)) {
                seen.add(item.id);
                merged.push(item);
              }
            }
            return merged;
          });
        } else {
          setCalls(response.results);
        }
        setError(null);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.isRateLimited) {
          lastLoadedAtRef.current = Date.now();
          lastOutcomeRef.current = outcomeFilter;
        }
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load call history. Please try again.'
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
        if (mode === 'append') {
          setLoadingMore(false);
        }
      }
    },
    [selectedOutcomeCode]
  );

  const lastLoadedAtRef = useRef(0);
  const lastOutcomeRef = useRef<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      const now = Date.now();
      const isFreshSameOutcome =
        lastOutcomeRef.current === selectedOutcomeCode &&
        lastLoadedAtRef.current > 0 &&
        now - lastLoadedAtRef.current < 15_000;
      if (!isFreshSameOutcome) {
        void loadPage(1, 'initial', selectedOutcomeCode);
      }
      return () => {
        activeControllerRef.current?.abort();
        setPlayingCallId(null);
        void stopCallRecording();
      };
    }, [loadPage, selectedOutcomeCode])
  );

  const handleAttachRecording = async (item: CallHistoryItem) => {
    if (!user?.id || attachingCallId !== null) return;
    setAttachingCallId(item.id);
    try {
      const res = await attachManualRecordingToCall({
        userId: user.id,
        callId: item.id,
        leadId: item.lead_id,
        leadName: item.lead_name,
        startedAtIso: item.started_at,
        endedAtIso: item.ended_at,
        durationSeconds: item.duration_seconds,
      });
      if (!res.cancelled) {
        Alert.alert(res.uploaded ? 'Recording Synced' : 'Upload Failed', res.message);
        if (res.uploaded) {
          setCalls((prev) =>
            prev.map((c) => (c.id === item.id ? { ...c, has_recording: true } : c))
          );
        }
      }
    } finally {
      setAttachingCallId(null);
    }
  };

  const renderCallItem = ({ item }: { item: CallHistoryItem }) => (
    <View style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open lead ${item.lead_name}`}
        onPress={() =>
          router.push({
            pathname: '/lead-details',
            params: { id: String(item.lead_id) },
          })
        }
        style={({ pressed }) => [
          styles.cardBody,
          pressed && styles.cardPressed,
        ]}
      >
        <View style={styles.cardTopRow}>
          <View style={styles.avatarBadge}>
            <Text style={styles.avatarBadgeText}>
              {getInitials(item.lead_name)}
            </Text>
          </View>
          <View style={styles.leadInfoCol}>
            <Text style={styles.leadName}>
              {item.lead_name || `Lead #${item.lead_id}`}
            </Text>
            <Text style={styles.metaText}>{formatDateTime(item.started_at)}</Text>
          </View>
          <View style={styles.outcomeBadge}>
            <View style={styles.outcomeDot} />
            <Text style={styles.outcomeBadgeText} numberOfLines={1}>
              {item.outcome_label_snapshot || item.outcome_code_snapshot}
            </Text>
          </View>
        </View>

        <View style={styles.metaRow}>
          <Text style={styles.outcomeCodeSubtext}>
            Code: {item.outcome_code_snapshot}
          </Text>
          <View style={styles.metaBadgesRow}>
            {item.has_recording ? (
              <View style={styles.recordedPill}>
                <Text style={styles.recordedPillText}>● Recorded</Text>
              </View>
            ) : null}
            <View style={styles.durationPill}>
              <Text style={styles.durationPillText}>
                Duration: {formatDurationSeconds(item.duration_seconds)}
              </Text>
            </View>
          </View>
        </View>

        {item.interested_stream ||
        (item.interested_institutes && item.interested_institutes.length > 0) ||
        (item.interested_courses && item.interested_courses.length > 0) ? (
          <View style={styles.interestedSummaryBox}>
            {item.interested_stream ? (
              <Text style={styles.interestedSummaryLine}>
                <Text style={styles.interestedSummaryLabel}>Stream: </Text>
                {formatInterestedStreamLabel(
                  item.interested_stream,
                  item.interested_sub_stream
                )}
              </Text>
            ) : null}
            {item.interested_institutes && item.interested_institutes.length > 0 ? (
              <Text style={styles.interestedSummaryLine}>
                <Text style={styles.interestedSummaryLabel}>Institutes: </Text>
                {item.interested_institutes.map((i) => i.name).join(', ')}
              </Text>
            ) : null}
            {item.interested_courses && item.interested_courses.length > 0 ? (
              <Text style={styles.interestedSummaryLine}>
                <Text style={styles.interestedSummaryLabel}>Courses: </Text>
                {item.interested_courses
                  .map((c) => `${c.name} (${c.institute_name})`)
                  .join(', ')}
              </Text>
            ) : null}
          </View>
        ) : null}

        {item.employee_notes ? (
          <Text style={styles.notesText}>{item.employee_notes}</Text>
        ) : null}
      </Pressable>

      {item.has_recording ? (
        <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
          <CallRecordingPlayer
            callId={item.id}
            knownDurationSeconds={
              item.recording_duration_seconds ?? item.duration_seconds
            }
            isActive={playingCallId === item.id}
            onActivate={(cid) => setPlayingCallId(cid)}
            onDeactivate={(cid) =>
              setPlayingCallId((prev) => (prev === cid ? null : prev))
            }
          />
        </View>
      ) : null}

      <View style={styles.cardFooterRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Schedule follow-up for ${item.lead_name}`}
          onPress={() =>
            router.push({
              pathname: '/schedule-followup',
              params: {
                mode: 'create',
                leadId: String(item.lead_id),
                leadName: item.lead_name,
                callId: String(item.id),
              },
            })
          }
          style={({ pressed }) => [
            styles.followUpQuickLink,
            pressed && styles.cardPressed,
          ]}
        >
          <Text style={styles.followUpQuickLinkText}>+ Follow-Up</Text>
        </Pressable>

        {!item.has_recording ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Attach recording for ${item.lead_name}`}
            disabled={attachingCallId !== null}
            onPress={() => void handleAttachRecording(item)}
            style={({ pressed }) => [
              styles.followUpQuickLink,
              pressed && styles.cardPressed,
            ]}
          >
            <Text style={styles.attachAudioText}>
              {attachingCallId === item.id ? 'Uploading…' : '+ Audio'}
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          onPress={() =>
            router.push({
              pathname: '/lead-details',
              params: { id: String(item.lead_id) },
            })
          }
          style={({ pressed }) => [
            styles.openLeadBtn,
            pressed && styles.cardPressed,
          ]}
        >
          <Text style={styles.openLeadHint}>View Lead ›</Text>
        </Pressable>
      </View>
    </View>
  );

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.safeArea}>
      <View
        style={[
          styles.headerBlock,
          { paddingHorizontal: horizontalPadding },
        ]}
      >
        <View
          style={[
            styles.responsiveInner,
            { maxWidth: contentMaxWidth },
          ]}
        >
          <View style={styles.titleRow}>
            <View>
              <Text
                style={[
                  styles.screenTitle,
                  isCompact && styles.screenTitleCompact,
                ]}
              >
                My Call History
              </Text>
              <Text style={styles.screenSubtitle}>
                {loading && calls.length === 0
                  ? 'Loading your logged calls…'
                  : `${totalCount} ${totalCount === 1 ? 'call' : 'calls'} recorded`}
              </Text>
            </View>
            <View style={styles.headerActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Call Recording Sync"
                onPress={() => router.push('/recording-sync')}
                style={styles.resetPill}
              >
                <Text style={styles.resetPillText}>Recordings</Text>
              </Pressable>
              {selectedOutcomeCode !== 'ALL' ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setSelectedOutcomeCode('ALL')}
                  style={styles.resetPill}
                >
                  <Text style={styles.resetPillText}>Show All</Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          {/* Compact Talk-Time & Volume Summary Strip */}
          {calls.length > 0 ? (
            <View style={styles.summaryStrip}>
              <View style={styles.summaryTile}>
                <Text
                  style={styles.summaryValue}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.78}
                >
                  {totalCount}
                </Text>
                <Text
                  style={styles.summaryLabel}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.78}
                >
                  Total Logged
                </Text>
              </View>
              <View style={styles.summaryTile}>
                <Text
                  style={[styles.summaryValue, { color: colors.primary }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.78}
                >
                  {formatDurationSeconds(talkTimeSeconds)}
                </Text>
                <Text
                  style={styles.summaryLabel}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.78}
                >
                  Talk Time
                </Text>
              </View>
              <View style={styles.summaryTile}>
                <Text
                  style={[styles.summaryValue, { color: colors.success }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.78}
                >
                  {formatDurationSeconds(avgDurationSeconds)}
                </Text>
                <Text
                  style={styles.summaryLabel}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.78}
                >
                  Avg Duration
                </Text>
              </View>
            </View>
          ) : null}

          {outcomes.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterChipsRow}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: selectedOutcomeCode === 'ALL' }}
                onPress={() => setSelectedOutcomeCode('ALL')}
                style={[
                  styles.filterChip,
                  selectedOutcomeCode === 'ALL' && styles.filterChipSelected,
                ]}
              >
                <Text
                  style={[
                    styles.filterChipText,
                    selectedOutcomeCode === 'ALL' && styles.filterChipTextSelected,
                  ]}
                >
                  All Outcomes
                </Text>
              </Pressable>
              {outcomes.map((o) => {
                const selected = selectedOutcomeCode === o.code;
                return (
                  <Pressable
                    key={o.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => setSelectedOutcomeCode(o.code)}
                    style={[
                      styles.filterChip,
                      selected && styles.filterChipSelected,
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterChipText,
                        selected && styles.filterChipTextSelected,
                      ]}
                    >
                      {o.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
        </View>
      </View>

      {error ? (
        <View
          style={[
            styles.bannerWrap,
            { paddingHorizontal: horizontalPadding },
          ]}
        >
          <ErrorBanner
            message={error}
            actionLabel="Retry"
            onAction={() => void loadPage(1, 'refresh', selectedOutcomeCode)}
          />
        </View>
      ) : null}

      {loading && calls.length === 0 ? (
        <View style={styles.centerState}>
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={styles.centerStateSubtitle}>
            Loading your call history…
          </Text>
        </View>
      ) : (
        <FlatList
          data={calls}
          keyExtractor={(item) => String(item.id)}
          renderItem={renderCallItem}
          initialNumToRender={8}
          maxToRenderPerBatch={8}
          windowSize={5}
          removeClippedSubviews
          contentContainerStyle={[
            calls.length === 0 ? styles.emptyListContent : styles.listContent,
            {
              paddingHorizontal: horizontalPadding,
              maxWidth: contentMaxWidth + horizontalPadding * 2,
              width: '100%',
              alignSelf: 'center',
            },
          ]}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void loadPage(1, 'refresh', selectedOutcomeCode)}
              tintColor={colors.primary}
            />
          }
          onEndReachedThreshold={0.35}
          onEndReached={() => {
            if (hasNextPage && !loading && !refreshing && !loadingMore) {
              void loadPage(page + 1, 'append', selectedOutcomeCode);
            }
          }}
          ListEmptyComponent={
            <View style={styles.centerState}>
              <Text style={styles.centerStateTitle}>
                {selectedOutcomeCode !== 'ALL'
                  ? 'No calls with this outcome'
                  : 'No calls logged yet'}
              </Text>
              <Text style={styles.centerStateSubtitle}>
                {selectedOutcomeCode !== 'ALL'
                  ? 'Try selecting another call outcome filter.'
                  : 'Calls you log from your assigned leads will appear here in chronological order.'}
              </Text>
            </View>
          }
          ListFooterComponent={
            loadingMore ? (
              <View style={styles.footerLoader}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={styles.footerText}>Loading more calls…</Text>
              </View>
            ) : calls.length > 0 ? (
              <Text style={styles.footerText}>
                Showing {calls.length} of {totalCount} logged{' '}
                {totalCount === 1 ? 'call' : 'calls'}
              </Text>
            ) : null
          }
        />
      )}
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    safeArea: {
      flex: 1,
      backgroundColor: colors.background,
    },
    headerBlock: {
      paddingTop: 12,
      paddingBottom: 10,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      backgroundColor: colors.background,
    },
    responsiveInner: {
      width: '100%',
      alignSelf: 'center',
    },
    titleRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 10,
    },
    screenTitle: {
      fontSize: 22,
      fontWeight: '800',
      color: colors.text,
    },
    screenTitleCompact: {
      fontSize: 19,
    },
    screenSubtitle: {
      fontSize: 13,
      color: colors.muted,
      marginTop: 2,
    },
    resetPill: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
    },
    resetPillText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    summaryStrip: {
      flexDirection: 'row',
      gap: 8,
      marginBottom: 10,
    },
    summaryTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surface,
      borderRadius: 12,
      paddingVertical: 8,
      paddingHorizontal: 6,
      alignItems: 'center',
      borderWidth: 1,
      borderColor: colors.border,
    },
    summaryValue: {
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    summaryLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 2,
    },
    filterChipsRow: {
      flexDirection: 'row',
      gap: 8,
      paddingVertical: 2,
    },
    filterChip: {
      paddingHorizontal: 13,
      paddingVertical: 7,
      borderRadius: 999,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    filterChipSelected: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    filterChipText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    filterChipTextSelected: {
      color: colors.onPrimary,
      fontWeight: '700',
    },
    bannerWrap: {
      paddingTop: 12,
    },
    listContent: {
      paddingTop: 14,
      paddingBottom: 112,
      gap: 12,
    },
    emptyListContent: {
      flexGrow: 1,
      justifyContent: 'center',
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    cardBody: {
      padding: 15,
    },
    cardPressed: {
      opacity: 0.84,
    },
    cardTopRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 10,
    },
    avatarBadge: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 1,
      flexShrink: 0,
    },
    avatarBadgeText: {
      fontSize: 13.5,
      fontWeight: '800',
      color: colors.primary,
    },
    leadInfoCol: {
      flex: 1,
      minWidth: 0,
    },
    leadName: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.text,
    },
    outcomeBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
      maxWidth: '48%',
      flexShrink: 0,
    },
    outcomeDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.primary,
    },
    outcomeBadgeText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.primary,
    },
    metaRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: 10,
      gap: 8,
    },
    metaText: {
      fontSize: 12.5,
      color: colors.muted,
      fontWeight: '500',
      marginTop: 2,
    },
    durationPill: {
      backgroundColor: colors.surfaceMuted,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 8,
    },
    metaBadgesRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 6,
    },
    recordedPill: {
      backgroundColor: colors.successSoft,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 8,
    },
    recordedPillText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.success,
    },
    headerActionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      flexShrink: 0,
      gap: 6,
    },
    attachAudioText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    durationPillText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.secondary,
      fontVariant: ['tabular-nums'],
    },
    notesText: {
      marginTop: 10,
      fontSize: 13.5,
      lineHeight: 19,
      color: colors.secondary,
      backgroundColor: colors.surfaceMuted,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 10,
    },
    cardFooterRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      paddingHorizontal: 15,
      paddingVertical: 10,
      backgroundColor: colors.surfaceMuted,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    outcomeCodeSubtext: {
      fontSize: 12,
      color: colors.muted,
      fontWeight: '500',
    },
    followUpQuickLink: {
      paddingVertical: 2,
    },
    followUpQuickLinkText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.secondary,
    },
    openLeadBtn: {
      paddingVertical: 2,
    },
    openLeadHint: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    centerState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 24,
      paddingVertical: 40,
    },
    centerStateTitle: {
      fontSize: 17,
      fontWeight: '700',
      color: colors.text,
      textAlign: 'center',
    },
    centerStateSubtitle: {
      fontSize: 13.5,
      lineHeight: 19,
      color: colors.muted,
      textAlign: 'center',
      marginTop: 8,
    },
    footerLoader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      paddingVertical: 14,
    },
    footerText: {
      textAlign: 'center',
      fontSize: 12.5,
      color: colors.muted,
      paddingVertical: 14,
    },
    interestedSummaryBox: {
      marginTop: 8,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: colors.accentSoft,
      gap: 3,
    },
    interestedSummaryLine: {
      fontSize: 12,
      lineHeight: 17,
      color: colors.text,
    },
    interestedSummaryLabel: {
      fontWeight: '700',
      color: colors.primary,
    },
  });
