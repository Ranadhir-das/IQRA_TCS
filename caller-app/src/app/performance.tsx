import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocalSearchParams } from 'expo-router';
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
import { DateRangePickerModal } from '../components/DateRangePickerModal.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { resolveOutcomeAccentColor } from '../components/PerformanceSummaryCard.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import {
  addCalendarDays,
  fetchMyPerformance,
  formatPerformanceDateRangeLabel,
  formatShortCalendarYmd,
  formatWeekdayShortYmd,
  getCachedPerformance,
  getLocalTodayYmd,
  parseCalendarYmd,
} from '../services/performance.ts';
import type {
  CallerPerformanceResponse,
  PerformancePreset,
  PerformanceQueryParams,
} from '../types/index.ts';
import { formatDurationSeconds } from '../utils/format.ts';
import { useResponsiveLayout } from '../utils/responsive.ts';

const PRESET_TABS: { id: PerformancePreset; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last_7_days', label: 'Last 7 Days' },
  { id: 'custom', label: 'Custom' },
];

function parseInitialPreset(raw?: string): PerformancePreset {
  if (raw === 'yesterday' || raw === 'last_7_days' || raw === 'custom') {
    return raw;
  }
  return 'today';
}

export default function CallerPerformanceScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { horizontalPadding, contentMaxWidth } = useResponsiveLayout();
  const params = useLocalSearchParams<{
    preset?: string;
    dateFrom?: string;
    dateTo?: string;
  }>();

  const initialPreset = parseInitialPreset(params.preset);
  const initialCustom = useMemo(() => {
    const today = getLocalTodayYmd();
    const from = parseCalendarYmd(params.dateFrom)
      ? (params.dateFrom as string)
      : addCalendarDays(today, -6);
    const to = parseCalendarYmd(params.dateTo)
      ? (params.dateTo as string)
      : today;
    return from <= to ? { dateFrom: from, dateTo: to } : { dateFrom: to, dateTo: from };
  }, [params.dateFrom, params.dateTo]);

  const [preset, setPreset] = useState<PerformancePreset>(initialPreset);
  const [customRange, setCustomRange] = useState(initialCustom);
  const [pickerVisible, setPickerVisible] = useState(false);

  const initialQuery: PerformanceQueryParams =
    initialPreset === 'custom'
      ? {
          preset: 'custom',
          date_from: initialCustom.dateFrom,
          date_to: initialCustom.dateTo,
        }
      : { preset: initialPreset };

  const [report, setReport] = useState<CallerPerformanceResponse | null>(() =>
    getCachedPerformance(initialQuery)
  );
  const [loading, setLoading] = useState<boolean>(
    () => !getCachedPerformance(initialQuery)
  );
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedDayDate, setSelectedDayDate] = useState<string | null>(null);

  const activeControllerRef = useRef<AbortController | null>(null);

  const activeQuery: PerformanceQueryParams =
    preset === 'custom'
      ? {
          preset: 'custom',
          date_from: customRange.dateFrom,
          date_to: customRange.dateTo,
        }
      : { preset };

  const loadReport = useCallback(
    async (
      query: PerformanceQueryParams,
      options: { isPullRefresh?: boolean; forceRefresh?: boolean } = {}
    ) => {
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;

      const cached = !options.forceRefresh ? getCachedPerformance(query) : null;
      if (options.isPullRefresh) {
        setRefreshing(true);
      } else if (cached) {
        setReport(cached);
        setLoading(false);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const result = await fetchMyPerformance(query, {
          signal: controller.signal,
          forceRefresh: options.forceRefresh || options.isPullRefresh,
        });
        if (controller.signal.aborted) return;
        setReport(result);
        setSelectedDayDate(null);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load performance metrics. Please try again.'
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    void loadReport(activeQuery);
    return () => {
      activeControllerRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, customRange.dateFrom, customRange.dateTo, loadReport]);

  const effectiveMaxDate = report?.period.server_date || getLocalTodayYmd();

  const rangeLabel = report
    ? formatPerformanceDateRangeLabel(
        report.period.preset,
        report.period.date_from,
        report.period.date_to
      )
    : preset === 'custom'
      ? formatPerformanceDateRangeLabel(
          'custom',
          customRange.dateFrom,
          customRange.dateTo
        )
      : preset === 'yesterday'
        ? 'Yesterday'
        : preset === 'last_7_days'
          ? 'Last 7 Days'
          : 'Today';

  const calls = report?.calls;
  const activity = report?.activity;
  const dailyRows = calls?.daily_breakdown ?? [];
  const showDailyTrend =
    (report?.period.day_count ?? 1) > 1 && dailyRows.length > 0;

  const maxDailyCalls = useMemo(() => {
    return dailyRows.reduce(
      (max, item) => (item.total_calls > max ? item.total_calls : max),
      0
    );
  }, [dailyRows]);

  const highlightedDay = useMemo(() => {
    if (!showDailyTrend) return null;
    if (selectedDayDate) {
      const match = dailyRows.find((d) => d.date === selectedDayDate);
      if (match) return match;
    }
    // Default highlight: latest day with calls, or last day in period
    const latestActive = [...dailyRows].reverse().find((d) => d.total_calls > 0);
    return latestActive ?? dailyRows[dailyRows.length - 1] ?? null;
  }, [showDailyTrend, selectedDayDate, dailyRows]);

  const handleSelectPreset = (next: PerformancePreset) => {
    if (next === 'custom') {
      setPickerVisible(true);
      return;
    }
    setPreset(next);
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      {/* Sticky Top Header */}
      <View style={styles.headerBar}>
        <AnimatedBackButton fallbackHref="/(tabs)" />
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            My Performance
          </Text>
          <Text style={styles.headerSubtitle} numberOfLines={1}>
            {rangeLabel} · IST
          </Text>
        </View>
        <View style={styles.headerSpacer}>
          {loading && !refreshing ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : null}
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingHorizontal: horizontalPadding },
        ]}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() =>
              void loadReport(activeQuery, {
                isPullRefresh: true,
                forceRefresh: true,
              })
            }
            tintColor={colors.primary}
          />
        }
      >
        <View
          style={[
            styles.responsiveContainer,
            { maxWidth: contentMaxWidth },
          ]}
        >
          {/* 4-Pill Date Filter Strip */}
          <View style={styles.filterTrack}>
            {PRESET_TABS.map((tab) => {
              const active = preset === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => handleSelectPreset(tab.id)}
                  style={[
                    styles.filterPill,
                    active && styles.filterPillActive,
                  ]}
                >
                  <Text
                    style={[
                      styles.filterPillText,
                      active && styles.filterPillTextActive,
                    ]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.8}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {preset === 'custom' ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setPickerVisible(true)}
              style={({ pressed }) => [
                styles.customBanner,
                pressed && styles.pressed,
              ]}
            >
              <View style={styles.customBannerLeft}>
                <Text style={styles.customBannerEyebrow}>CUSTOM DATE RANGE</Text>
                <Text style={styles.customBannerValue} numberOfLines={1}>
                  {formatPerformanceDateRangeLabel(
                    'custom',
                    customRange.dateFrom,
                    customRange.dateTo
                  )}{' '}
                  ({report?.period.day_count ?? 1}{' '}
                  {(report?.period.day_count ?? 1) === 1 ? 'day' : 'days'})
                </Text>
              </View>
              <View style={styles.customChangePill}>
                <Text style={styles.customChangePillText}>Change</Text>
              </View>
            </Pressable>
          ) : null}

          {error ? (
            <View style={styles.errorWrap}>
              <ErrorBanner
                message={error}
                actionLabel="Retry"
                onAction={() => void loadReport(activeQuery, { forceRefresh: true })}
              />
            </View>
          ) : null}

          {/* Hero Call Volume & Talk Time Summary Card */}
          <View style={styles.heroCard}>
            <View style={styles.heroPrimaryRow}>
              <View style={styles.heroPrimaryCol}>
                <Text style={styles.heroEyebrow}>TOTAL CALLS</Text>
                <Text
                  style={[styles.heroBigValue, { color: colors.primary }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                >
                  {calls?.total_calls ?? 0}
                </Text>
                <Text style={styles.heroSubMeta} numberOfLines={1}>
                  {calls?.unique_leads_called ?? 0} unique{' '}
                  {(calls?.unique_leads_called ?? 0) === 1 ? 'lead' : 'leads'}
                </Text>
              </View>

              <View style={styles.heroDivider} />

              <View style={styles.heroPrimaryCol}>
                <Text style={styles.heroEyebrow}>TOTAL TALK TIME</Text>
                <Text
                  style={[styles.heroBigValue, { color: colors.text }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.65}
                >
                  {formatDurationSeconds(calls?.total_duration_seconds ?? 0)}
                </Text>
                <Text style={styles.heroSubMeta} numberOfLines={1}>
                  Avg {formatDurationSeconds(calls?.average_duration_seconds ?? 0)} / call
                </Text>
              </View>
            </View>

            {/* Secondary Duration Metrics Strip */}
            <View style={styles.secondaryMetricsRow}>
              <View style={styles.secondaryMetricTile}>
                <Text style={styles.secondaryMetricLabel} numberOfLines={1}>
                  Avg Connected
                </Text>
                <Text
                  style={styles.secondaryMetricValue}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {formatDurationSeconds(
                    calls?.average_connected_duration_seconds ?? 0
                  )}
                </Text>
              </View>

              <View style={styles.secondaryMetricTile}>
                <Text style={styles.secondaryMetricLabel} numberOfLines={1}>
                  Longest Call
                </Text>
                <Text
                  style={styles.secondaryMetricValue}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {formatDurationSeconds(calls?.longest_call_seconds ?? 0)}
                </Text>
              </View>

              <View style={styles.secondaryMetricTile}>
                <Text style={styles.secondaryMetricLabel} numberOfLines={1}>
                  Connect Rate
                </Text>
                <Text
                  style={[
                    styles.secondaryMetricValue,
                    { color: colors.success },
                  ]}
                  numberOfLines={1}
                >
                  {calls?.connect_rate_pct ?? 0}%
                </Text>
              </View>
            </View>

            {/* Connected vs Not Connected Bar */}
            <View style={styles.connectBox}>
              <View style={styles.connectLabelRow}>
                <Text style={styles.connectStatText}>
                  Connected (&gt;0s):{' '}
                  <Text style={{ color: colors.success, fontWeight: '800' }}>
                    {calls?.connected_calls ?? 0}
                  </Text>
                </Text>
                <Text style={styles.connectStatText}>
                  Not Connected (0s):{' '}
                  <Text style={{ color: colors.secondary, fontWeight: '800' }}>
                    {calls?.unconnected_calls ?? 0}
                  </Text>
                </Text>
              </View>
              <View style={styles.connectBarTrack}>
                {(calls?.total_calls ?? 0) > 0 ? (
                  <>
                    {(calls?.connected_calls ?? 0) > 0 ? (
                      <View
                        style={[
                          styles.connectBarSeg,
                          {
                            flex: calls!.connected_calls,
                            backgroundColor: colors.success,
                          },
                        ]}
                      />
                    ) : null}
                    {(calls?.unconnected_calls ?? 0) > 0 ? (
                      <View
                        style={[
                          styles.connectBarSeg,
                          {
                            flex: calls!.unconnected_calls,
                            backgroundColor: colors.border,
                          },
                        ]}
                      />
                    ) : null}
                  </>
                ) : null}
              </View>
            </View>
          </View>

          {/* Daily Trend Bar Chart Card (shown on multi-day ranges) */}
          {showDailyTrend ? (
            <View style={styles.sectionCard}>
              <View style={styles.sectionCardHeader}>
                <Text style={styles.sectionCardTitle}>Daily Call Activity</Text>
                <Text style={styles.sectionCardHint}>Tap a bar for details</Text>
              </View>

              {highlightedDay ? (
                <View style={styles.dayHighlightPill}>
                  <Text style={styles.dayHighlightDate}>
                    {formatWeekdayShortYmd(highlightedDay.date)},{' '}
                    {formatShortCalendarYmd(highlightedDay.date)}
                  </Text>
                  <Text style={styles.dayHighlightMetrics} numberOfLines={1}>
                    {highlightedDay.total_calls}{' '}
                    {highlightedDay.total_calls === 1 ? 'call' : 'calls'} ·{' '}
                    {highlightedDay.unique_leads_called} leads ·{' '}
                    {formatDurationSeconds(highlightedDay.total_duration_seconds)}
                  </Text>
                </View>
              ) : null}

              <ScrollView
                horizontal={dailyRows.length > 7}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={[
                  styles.chartBarsContainer,
                  dailyRows.length <= 7 && styles.chartBarsFullWidth,
                ]}
              >
                {dailyRows.map((day) => {
                  const isSelected = highlightedDay?.date === day.date;
                  const ratio =
                    maxDailyCalls > 0 ? day.total_calls / maxDailyCalls : 0;
                  const barHeight =
                    day.total_calls > 0 ? Math.max(10, Math.round(ratio * 92)) : 4;
                  const label =
                    dailyRows.length <= 7
                      ? formatWeekdayShortYmd(day.date)
                      : day.date.slice(8, 10);

                  return (
                    <Pressable
                      key={day.date}
                      accessibilityRole="button"
                      accessibilityLabel={`${day.date}: ${day.total_calls} calls`}
                      onPress={() => setSelectedDayDate(day.date)}
                      style={[
                        styles.chartBarCol,
                        dailyRows.length > 7 && styles.chartBarColScroll,
                      ]}
                    >
                      <Text
                        style={[
                          styles.chartBarCount,
                          isSelected && styles.chartBarCountActive,
                        ]}
                      >
                        {day.total_calls > 0 ? day.total_calls : ''}
                      </Text>
                      <View style={styles.chartBarTrack}>
                        <View
                          style={[
                            styles.chartBarFill,
                            {
                              height: barHeight,
                              backgroundColor:
                                day.total_calls === 0
                                  ? colors.border
                                  : isSelected
                                    ? colors.primary
                                    : colors.accent,
                              opacity:
                                day.total_calls === 0
                                  ? 0.55
                                  : isSelected
                                    ? 1
                                    : 0.55,
                            },
                          ]}
                        />
                      </View>
                      <Text
                        style={[
                          styles.chartBarLabel,
                          isSelected && styles.chartBarLabelActive,
                        ]}
                        numberOfLines={1}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {/* Call Outcomes Breakdown Card */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionCardHeader}>
              <Text style={styles.sectionCardTitle}>Call Outcomes Breakdown</Text>
              <Text style={styles.sectionCardHint}>
                {calls?.total_calls ?? 0} total
              </Text>
            </View>

            {(calls?.by_outcome ?? []).length === 0 ? (
              <View style={styles.emptyBox}>
                <Text style={styles.emptyTitle}>No calls in this period</Text>
                <Text style={styles.emptySubtitle}>
                  Calls you log during this date range will appear here with exact counts and duration.
                </Text>
              </View>
            ) : (
              <View style={styles.outcomeList}>
                {(calls?.by_outcome ?? []).map((item) => {
                  const accent = resolveOutcomeAccentColor(
                    item.outcome_code,
                    colors
                  );
                  return (
                    <View key={item.outcome_code} style={styles.outcomeRowWrap}>
                      <View style={styles.outcomeRowTop}>
                        <View style={styles.outcomeNameGroup}>
                          <View
                            style={[
                              styles.outcomeSwatch,
                              { backgroundColor: accent },
                            ]}
                          />
                          <Text style={styles.outcomeName} numberOfLines={1}>
                            {item.outcome_label}
                          </Text>
                        </View>
                        <View style={styles.outcomeRightGroup}>
                          <Text style={styles.outcomeDuration}>
                            {formatDurationSeconds(item.total_duration_seconds)}
                          </Text>
                          <Text style={styles.outcomeCountText}>
                            {item.count} ({item.percentage}%)
                          </Text>
                        </View>
                      </View>
                      <View style={styles.outcomeProgressTrack}>
                        <View
                          style={[
                            styles.outcomeProgressFill,
                            {
                              width: `${Math.max(4, item.percentage)}%`,
                              backgroundColor: accent,
                            },
                          ]}
                        />
                      </View>
                    </View>
                  );
                })}
              </View>
            )}
          </View>

          {/* Follow-Up & Conversion Activity Card */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionCardHeader}>
              <Text style={styles.sectionCardTitle}>
                Follow-Ups &amp; Admissions
              </Text>
              <Text style={styles.sectionCardHint}>In selected period</Text>
            </View>

            <View style={styles.activityGrid}>
              <View style={styles.activityRow}>
                <View style={styles.activityTile}>
                  <Text
                    style={[styles.activityValue, { color: colors.primary }]}
                  >
                    {activity?.followups_scheduled ?? 0}
                  </Text>
                  <Text style={styles.activityLabel} numberOfLines={2}>
                    Follow-Ups Scheduled
                  </Text>
                </View>

                <View style={styles.activityTile}>
                  <Text
                    style={[styles.activityValue, { color: colors.success }]}
                  >
                    {activity?.followups_completed ?? 0}
                  </Text>
                  <Text style={styles.activityLabel} numberOfLines={2}>
                    Follow-Ups Completed
                  </Text>
                </View>
              </View>

              <View style={styles.activityRow}>
                <View style={styles.activityTile}>
                  <Text
                    style={[styles.activityValue, { color: colors.warning }]}
                  >
                    {activity?.external_leads_added ?? 0}
                  </Text>
                  <Text style={styles.activityLabel} numberOfLines={2}>
                    External Leads Added
                  </Text>
                </View>

                <View style={styles.activityTile}>
                  <Text
                    style={[styles.activityValue, { color: colors.success }]}
                  >
                    {activity?.admissions_count ?? 0}
                  </Text>
                  <Text style={styles.activityLabel} numberOfLines={2}>
                    Confirmed Admissions
                  </Text>
                </View>
              </View>
            </View>
          </View>
        </View>
      </ScrollView>

      <DateRangePickerModal
        visible={pickerVisible}
        initialFrom={customRange.dateFrom}
        initialTo={customRange.dateTo}
        maxDateYmd={effectiveMaxDate}
        onClose={() => setPickerVisible(false)}
        onConfirm={(range) => {
          setCustomRange(range);
          setPreset('custom');
          setPickerVisible(false);
        }}
      />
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
      paddingHorizontal: 16,
      paddingVertical: 12,
      backgroundColor: colors.surface,
      borderBottomWidth: 1,
      borderBottomColor: colors.borderSubtle,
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
      fontWeight: '600',
      color: colors.muted,
      marginTop: 2,
    },
    headerSpacer: {
      width: 40,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scrollContent: {
      paddingTop: 14,
      paddingBottom: 36,
    },
    responsiveContainer: {
      width: '100%',
      alignSelf: 'center',
      gap: 14,
    },
    filterTrack: {
      flexDirection: 'row',
      backgroundColor: colors.surface,
      borderRadius: 14,
      padding: 4,
      gap: 4,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    filterPill: {
      flex: 1,
      paddingVertical: 9,
      paddingHorizontal: 6,
      borderRadius: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    filterPillActive: {
      backgroundColor: colors.primary,
    },
    filterPillText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.secondary,
    },
    filterPillTextActive: {
      color: colors.onPrimary,
      fontWeight: '800',
    },
    customBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      backgroundColor: colors.accentSoft,
      borderRadius: 14,
      paddingHorizontal: 14,
      paddingVertical: 11,
      borderWidth: 1,
      borderColor: colors.border,
    },
    customBannerLeft: {
      flex: 1,
      minWidth: 0,
    },
    customBannerEyebrow: {
      fontSize: 10,
      fontWeight: '800',
      color: colors.primary,
      letterSpacing: 0.5,
    },
    customBannerValue: {
      fontSize: 13.5,
      fontWeight: '800',
      color: colors.text,
      marginTop: 2,
    },
    customChangePill: {
      backgroundColor: colors.surface,
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
    },
    customChangePillText: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.primary,
    },
    errorWrap: {
      marginVertical: 2,
    },
    heroCard: {
      backgroundColor: colors.surface,
      borderRadius: 20,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
      gap: 14,
      shadowColor: colors.shadow,
      shadowOpacity: 0.05,
      shadowRadius: 10,
      shadowOffset: { width: 0, height: 3 },
      elevation: 2,
    },
    heroPrimaryRow: {
      flexDirection: 'row',
      alignItems: 'stretch',
      gap: 12,
    },
    heroPrimaryCol: {
      flex: 1,
      minWidth: 0,
    },
    heroDivider: {
      width: 1,
      backgroundColor: colors.borderSubtle,
    },
    heroEyebrow: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.muted,
      letterSpacing: 0.5,
    },
    heroBigValue: {
      fontSize: 28,
      fontWeight: '800',
      marginTop: 4,
      fontVariant: ['tabular-nums'],
    },
    heroSubMeta: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 3,
    },
    secondaryMetricsRow: {
      flexDirection: 'row',
      gap: 8,
    },
    secondaryMetricTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      paddingHorizontal: 10,
      paddingVertical: 10,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    secondaryMetricLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    secondaryMetricValue: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.text,
      marginTop: 4,
      fontVariant: ['tabular-nums'],
    },
    connectBox: {
      backgroundColor: colors.background,
      borderRadius: 12,
      padding: 11,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
      gap: 8,
    },
    connectLabelRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      gap: 8,
    },
    connectStatText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    connectBarTrack: {
      height: 8,
      borderRadius: 999,
      backgroundColor: colors.surfaceMuted,
      flexDirection: 'row',
      overflow: 'hidden',
      gap: 2,
    },
    connectBarSeg: {
      height: '100%',
      borderRadius: 999,
    },
    sectionCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
      gap: 12,
    },
    sectionCardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    sectionCardTitle: {
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
    },
    sectionCardHint: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    dayHighlightPill: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 9,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    dayHighlightDate: {
      fontSize: 13,
      fontWeight: '800',
      color: colors.primary,
    },
    dayHighlightMetrics: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    chartBarsContainer: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      paddingTop: 8,
      gap: 6,
    },
    chartBarsFullWidth: {
      width: '100%',
      justifyContent: 'space-between',
    },
    chartBarCol: {
      flex: 1,
      alignItems: 'center',
      gap: 4,
    },
    chartBarColScroll: {
      flex: 0,
      width: 36,
    },
    chartBarCount: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.muted,
      minHeight: 15,
      fontVariant: ['tabular-nums'],
    },
    chartBarCountActive: {
      color: colors.primary,
      fontWeight: '800',
    },
    chartBarTrack: {
      height: 96,
      width: 22,
      borderRadius: 8,
      backgroundColor: colors.surfaceMuted,
      justifyContent: 'flex-end',
      overflow: 'hidden',
    },
    chartBarFill: {
      width: '100%',
      borderRadius: 8,
    },
    chartBarLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    chartBarLabelActive: {
      color: colors.primary,
      fontWeight: '800',
    },
    outcomeList: {
      gap: 12,
    },
    outcomeRowWrap: {
      gap: 6,
    },
    outcomeRowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    outcomeNameGroup: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    outcomeSwatch: {
      width: 10,
      height: 10,
      borderRadius: 5,
      flexShrink: 0,
    },
    outcomeName: {
      fontSize: 13.5,
      fontWeight: '700',
      color: colors.text,
    },
    outcomeRightGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      flexShrink: 0,
    },
    outcomeDuration: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
      fontVariant: ['tabular-nums'],
    },
    outcomeCountText: {
      fontSize: 13,
      fontWeight: '800',
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    outcomeProgressTrack: {
      height: 7,
      borderRadius: 999,
      backgroundColor: colors.surfaceMuted,
      overflow: 'hidden',
    },
    outcomeProgressFill: {
      height: '100%',
      borderRadius: 999,
    },
    emptyBox: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 14,
      padding: 18,
      alignItems: 'center',
      gap: 4,
    },
    emptyTitle: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.text,
    },
    emptySubtitle: {
      fontSize: 12.5,
      color: colors.muted,
      textAlign: 'center',
      lineHeight: 18,
    },
    activityGrid: {
      gap: 10,
    },
    activityRow: {
      flexDirection: 'row',
      gap: 10,
    },
    activityTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 14,
      paddingHorizontal: 13,
      paddingVertical: 12,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    activityValue: {
      fontSize: 22,
      fontWeight: '800',
      fontVariant: ['tabular-nums'],
    },
    activityLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.secondary,
      marginTop: 4,
    },
    pressed: {
      opacity: 0.78,
    },
  });
