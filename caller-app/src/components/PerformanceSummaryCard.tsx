import React, { useCallback, useEffect, useRef, useState } from 'react';
import { router } from 'expo-router';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { ApiError } from '../services/api.ts';
import {
  addCalendarDays,
  fetchMyPerformance,
  formatPerformanceDateRangeLabel,
  getCachedPerformance,
  getLocalTodayYmd,
} from '../services/performance.ts';
import type {
  CallerPerformanceResponse,
  PerformancePreset,
  PerformanceQueryParams,
} from '../types/index.ts';
import { formatDurationSeconds } from '../utils/format.ts';
import { DateRangePickerModal } from './DateRangePickerModal.tsx';

export interface PerformanceSummaryCardProps {
  /** Increment to force a fresh reload (e.g. on pull-to-refresh or after a new call is logged). */
  refreshSignal: number;
  /** Authoritative server date (Asia/Kolkata YYYY-MM-DD) when known from dashboard summary. */
  serverDateYmd?: string;
}

const FILTER_OPTIONS: { id: PerformancePreset; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last_7_days', label: 'Last 7d' },
  { id: 'custom', label: 'Custom' },
];

export function resolveOutcomeAccentColor(
  outcomeCode: string,
  colors: AppColors
): string {
  const code = (outcomeCode || '').toUpperCase();
  if (code === 'INTERESTED' || code === 'CONVERTED' || code === 'ADMITTED') {
    return colors.success;
  }
  if (code === 'CALLBACK_REQUESTED' || code === 'FOLLOW_UP') {
    return colors.warning;
  }
  if (code === 'NOT_INTERESTED' || code === 'INVALID_NUMBER') {
    return colors.danger;
  }
  return colors.primary;
}

export function PerformanceSummaryCard({
  refreshSignal,
  serverDateYmd,
}: PerformanceSummaryCardProps) {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();

  const [preset, setPreset] = useState<PerformancePreset>('today');
  const [customRange, setCustomRange] = useState<{
    dateFrom: string;
    dateTo: string;
  }>(() => {
    const today = serverDateYmd || getLocalTodayYmd();
    return {
      dateFrom: addCalendarDays(today, -6),
      dateTo: today,
    };
  });
  const [pickerVisible, setPickerVisible] = useState(false);

  const [data, setData] = useState<CallerPerformanceResponse | null>(() =>
    getCachedPerformance({ preset: 'today' })
  );
  const [loading, setLoading] = useState<boolean>(
    () => !getCachedPerformance({ preset: 'today' })
  );
  const [error, setError] = useState<string | null>(null);

  const activeControllerRef = useRef<AbortController | null>(null);
  const prevRefreshSignalRef = useRef<number>(refreshSignal);

  const activeQuery: PerformanceQueryParams =
    preset === 'custom'
      ? {
          preset: 'custom',
          date_from: customRange.dateFrom,
          date_to: customRange.dateTo,
        }
      : { preset };

  const loadPerformance = useCallback(
    async (query: PerformanceQueryParams, forceRefresh = false) => {
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;

      const cached = !forceRefresh ? getCachedPerformance(query) : null;
      if (cached) {
        setData(cached);
        setLoading(false);
        setError(null);
      } else {
        setLoading(true);
        setError(null);
      }

      try {
        const result = await fetchMyPerformance(query, {
          signal: controller.signal,
          forceRefresh,
        });
        if (controller.signal.aborted) return;
        setData(result);
        setError(null);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.isRateLimited && data) {
          return;
        }
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load performance metrics.'
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  useEffect(() => {
    const isForced = refreshSignal !== prevRefreshSignalRef.current;
    prevRefreshSignalRef.current = refreshSignal;
    void loadPerformance(activeQuery, isForced);
    return () => {
      activeControllerRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    preset,
    customRange.dateFrom,
    customRange.dateTo,
    refreshSignal,
    loadPerformance,
  ]);

  const effectiveMaxDate =
    data?.period.server_date || serverDateYmd || getLocalTodayYmd();

  const handleSelectFilter = (nextPreset: PerformancePreset) => {
    if (nextPreset === 'custom') {
      setPickerVisible(true);
      return;
    }
    setPreset(nextPreset);
  };

  const handleConfirmCustomRange = (range: {
    dateFrom: string;
    dateTo: string;
  }) => {
    setCustomRange(range);
    setPreset('custom');
    setPickerVisible(false);
  };

  const handleOpenFullReport = () => {
    router.push({
      pathname: '/performance',
      params:
        preset === 'custom'
          ? {
              preset: 'custom',
              dateFrom: customRange.dateFrom,
              dateTo: customRange.dateTo,
            }
          : { preset },
    });
  };

  const calls = data?.calls;
  const activity = data?.activity;
  const rangeLabel = data
    ? formatPerformanceDateRangeLabel(
        data.period.preset,
        data.period.date_from,
        data.period.date_to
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

  const topOutcomes = (calls?.by_outcome ?? []).slice(0, 3);

  return (
    <View style={styles.card}>
      {/* Header Row */}
      <View style={styles.headerRow}>
        <View style={styles.titleCol}>
          <View style={styles.titleLine}>
            <Text style={styles.cardTitle} numberOfLines={1}>
              My Performance
            </Text>
            {loading ? (
              <ActivityIndicator size="small" color={colors.primary} />
            ) : null}
          </View>
          <Text style={styles.rangeSubtitle} numberOfLines={1}>
            {rangeLabel}
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open full performance report"
          onPress={handleOpenFullReport}
          style={({ pressed }) => [
            styles.detailsPill,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.detailsPillText}>Full Report ›</Text>
        </Pressable>
      </View>

      {/* 4-Pill Segmented Filter Strip */}
      <View style={styles.filterTrack}>
        {FILTER_OPTIONS.map((opt) => {
          const active = preset === opt.id;
          return (
            <Pressable
              key={opt.id}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => handleSelectFilter(opt.id)}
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
                minimumFontScale={0.82}
              >
                {opt.label}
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
            styles.customRangeChip,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.customRangeChipText} numberOfLines={1}>
            Range: {formatPerformanceDateRangeLabel('custom', customRange.dateFrom, customRange.dateTo)}
          </Text>
          <Text style={styles.customRangeEditText}>Change</Text>
        </Pressable>
      ) : null}

      {error && !data ? (
        <View style={styles.errorRow}>
          <Text style={styles.errorText}>{error}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void loadPerformance(activeQuery, true)}
            style={styles.retryBtn}
          >
            <Text style={styles.retryBtnText}>Retry</Text>
          </Pressable>
        </View>
      ) : (
        <>
          {/* Clean 2x2 KPI Grid */}
          <View style={styles.kpiGrid}>
            <View style={styles.kpiRow}>
              <View style={styles.kpiTile}>
                <Text style={styles.kpiLabel} numberOfLines={1}>
                  CALLS MADE
                </Text>
                <Text
                  style={[styles.kpiValue, { color: colors.primary }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {calls?.total_calls ?? 0}
                </Text>
                <Text style={styles.kpiSub} numberOfLines={1}>
                  {calls?.unique_leads_called ?? 0}{' '}
                  {(calls?.unique_leads_called ?? 0) === 1 ? 'lead' : 'leads'}
                </Text>
              </View>

              <View style={styles.kpiTile}>
                <Text style={styles.kpiLabel} numberOfLines={1}>
                  TALK DURATION
                </Text>
                <Text
                  style={[styles.kpiValue, { color: colors.text }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.72}
                >
                  {formatDurationSeconds(calls?.total_duration_seconds ?? 0)}
                </Text>
                <Text style={styles.kpiSub} numberOfLines={1}>
                  Avg {formatDurationSeconds(calls?.average_duration_seconds ?? 0)} / call
                </Text>
              </View>
            </View>

            <View style={styles.kpiRow}>
              <View style={styles.kpiTile}>
                <Text style={styles.kpiLabel} numberOfLines={1}>
                  CONNECTED
                </Text>
                <Text
                  style={[styles.kpiValue, { color: colors.success }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {calls?.connected_calls ?? 0}
                </Text>
                <Text style={styles.kpiSub} numberOfLines={1}>
                  {calls?.connect_rate_pct ?? 0}% connect rate
                </Text>
              </View>

              <View style={styles.kpiTile}>
                <Text style={styles.kpiLabel} numberOfLines={1}>
                  INTERESTED
                </Text>
                <Text
                  style={[styles.kpiValue, { color: colors.warning }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {calls?.interested_calls ?? 0}
                </Text>
                <Text style={styles.kpiSub} numberOfLines={1}>
                  {(activity?.admissions_count ?? 0) > 0
                    ? `${activity?.admissions_count} ${(activity?.admissions_count ?? 0) === 1 ? 'admission' : 'admissions'}`
                    : `${calls?.callback_calls ?? 0} ${(calls?.callback_calls ?? 0) === 1 ? 'callback' : 'callbacks'}`}
                </Text>
              </View>
            </View>
          </View>

          {/* Compact Outcome Share Bar */}
          {(calls?.total_calls ?? 0) > 0 && topOutcomes.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={handleOpenFullReport}
              style={({ pressed }) => [
                styles.outcomeSummaryBox,
                pressed && styles.pressed,
              ]}
            >
              <View style={styles.outcomeBarTrack}>
                {(calls?.by_outcome ?? []).map((item) => (
                  <View
                    key={item.outcome_code}
                    style={[
                      styles.outcomeBarSeg,
                      {
                        flex: Math.max(1, item.count),
                        backgroundColor: resolveOutcomeAccentColor(
                          item.outcome_code,
                          colors
                        ),
                      },
                    ]}
                  />
                ))}
              </View>
              <View style={styles.outcomeLegendWrap}>
                {topOutcomes.map((item) => (
                  <View key={item.outcome_code} style={styles.outcomeLegendItem}>
                    <View
                      style={[
                        styles.outcomeDot,
                        {
                          backgroundColor: resolveOutcomeAccentColor(
                            item.outcome_code,
                            colors
                          ),
                        },
                      ]}
                    />
                    <Text style={styles.outcomeLegendText} numberOfLines={1}>
                      {item.outcome_label}: {item.count}
                    </Text>
                  </View>
                ))}
              </View>
            </Pressable>
          ) : !loading ? (
            <Text style={styles.emptyPeriodText}>
              No calls logged in this period yet.
            </Text>
          ) : null}
        </>
      )}

      <DateRangePickerModal
        visible={pickerVisible}
        initialFrom={customRange.dateFrom}
        initialTo={customRange.dateTo}
        maxDateYmd={effectiveMaxDate}
        onClose={() => setPickerVisible(false)}
        onConfirm={handleConfirmCustomRange}
      />
    </View>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 15,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
      marginBottom: 20,
      gap: 12,
      shadowColor: colors.shadow,
      shadowOpacity: 0.04,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 2 },
      elevation: 1,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    titleCol: {
      flex: 1,
      minWidth: 0,
    },
    titleLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    cardTitle: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.text,
      letterSpacing: -0.2,
    },
    rangeSubtitle: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 2,
    },
    detailsPill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: 999,
      flexShrink: 0,
    },
    detailsPillText: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.primary,
    },
    filterTrack: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      padding: 3,
      gap: 3,
    },
    filterPill: {
      flex: 1,
      paddingVertical: 7,
      paddingHorizontal: 4,
      borderRadius: 9,
      alignItems: 'center',
      justifyContent: 'center',
    },
    filterPillActive: {
      backgroundColor: colors.primary,
      shadowColor: colors.shadow,
      shadowOpacity: 0.08,
      shadowRadius: 4,
      shadowOffset: { width: 0, height: 1 },
      elevation: 1,
    },
    filterPillText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.secondary,
    },
    filterPillTextActive: {
      color: colors.onPrimary,
      fontWeight: '800',
    },
    customRangeChip: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      backgroundColor: colors.accentSoft,
      borderRadius: 10,
      paddingHorizontal: 11,
      paddingVertical: 7,
    },
    customRangeChipText: {
      flex: 1,
      minWidth: 0,
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
    },
    customRangeEditText: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.primary,
    },
    kpiGrid: {
      gap: 8,
    },
    kpiRow: {
      flexDirection: 'row',
      gap: 8,
    },
    kpiTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 13,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    kpiLabel: {
      fontSize: 10,
      fontWeight: '800',
      color: colors.muted,
      letterSpacing: 0.45,
    },
    kpiValue: {
      fontSize: 21,
      fontWeight: '800',
      marginTop: 4,
      fontVariant: ['tabular-nums'],
    },
    kpiSub: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 3,
    },
    outcomeSummaryBox: {
      backgroundColor: colors.background,
      borderRadius: 12,
      padding: 10,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
      gap: 8,
    },
    outcomeBarTrack: {
      height: 7,
      borderRadius: 999,
      backgroundColor: colors.surfaceMuted,
      flexDirection: 'row',
      overflow: 'hidden',
      gap: 2,
    },
    outcomeBarSeg: {
      height: '100%',
      borderRadius: 999,
    },
    outcomeLegendWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 10,
      rowGap: 4,
    },
    outcomeLegendItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    outcomeDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
    },
    outcomeLegendText: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    emptyPeriodText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.muted,
      textAlign: 'center',
      paddingVertical: 4,
    },
    errorRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      backgroundColor: colors.dangerSoft,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    errorText: {
      flex: 1,
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.danger,
    },
    retryBtn: {
      backgroundColor: colors.surface,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 8,
    },
    retryBtnText: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.danger,
    },
    pressed: {
      opacity: 0.78,
    },
  });
