import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import {
  fetchMyRecognitionAwards,
  fetchMyRecognitionSummary,
  formatPointsCount,
} from '../services/recognition.ts';
import type {
  EmployeeRecognitionSummary,
  EmployeeRewardItem,
  RecognitionAwardType,
} from '../types/index.ts';
import { formatDateTime } from '../utils/format.ts';
import { useResponsiveLayout } from '../utils/responsive.ts';

type TypeFilter = 'ALL' | 'STARS' | 'POINTS';

const INITIAL_SUMMARY: EmployeeRecognitionSummary = {
  timezone: 'Asia/Kolkata',
  total_stars: 0,
  total_points: 0,
  this_month_stars: 0,
  this_month_points: 0,
  awards_count: 0,
  badge_tier: 'New Member',
  recent_awards: [],
};

export default function EmployeeRecognitionScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { horizontalPadding, contentMaxWidth } = useResponsiveLayout();

  const [summary, setSummary] = useState<EmployeeRecognitionSummary>(INITIAL_SUMMARY);
  const [awards, setAwards] = useState<EmployeeRewardItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);

  const [typeFilter, setTypeFilter] = useState<TypeFilter>('ALL');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRecognition = useCallback(
    async (options: { isRefresh?: boolean; nextPage?: number } = {}) => {
      const targetPage = options.nextPage ?? 1;
      const isLoadMore = targetPage > 1;

      if (options.isRefresh) {
        setRefreshing(true);
      } else if (isLoadMore) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const typeParam: RecognitionAwardType | undefined =
          typeFilter === 'ALL' ? undefined : typeFilter;

        const [summaryData, listData] = await Promise.all([
          isLoadMore ? Promise.resolve(null) : fetchMyRecognitionSummary(),
          fetchMyRecognitionAwards({
            award_type: typeParam,
            page: targetPage,
            page_size: 20,
          }),
        ]);

        if (summaryData) {
          setSummary(summaryData);
        }
        setTotalCount(listData.count);
        setPage(targetPage);
        setHasMore(Boolean(listData.next));
        setAwards((prev) =>
          isLoadMore ? [...prev, ...listData.results] : listData.results
        );
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load stars and points history.'
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    },
    [typeFilter]
  );

  useEffect(() => {
    void loadRecognition({ nextPage: 1 });
  }, [loadRecognition]);

  const renderRewardCard = ({ item }: { item: EmployeeRewardItem }) => {
    return (
      <View style={styles.rewardCard}>
        <View style={styles.rewardTopRow}>
          <View style={styles.rewardTitleCol}>
            <Text style={styles.rewardTitle} numberOfLines={1}>
              {item.title || item.category_display}
            </Text>
            <Text style={styles.rewardCategory}>{item.category_display}</Text>
          </View>
          <View style={styles.rewardBadgesCol}>
            {item.stars !== 0 ? (
              <View style={styles.starPill}>
                <Text style={styles.starPillText}>
                  {item.stars > 0 ? `+${item.stars}` : String(item.stars)} ★
                </Text>
              </View>
            ) : null}
            {item.points !== 0 ? (
              <View style={styles.pointsPill}>
                <Text style={styles.pointsPillText}>
                  {item.points > 0 ? `+${item.points}` : String(item.points)} pts
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        {item.reason ? (
          <View style={styles.reasonBox}>
            <Text style={styles.reasonText}>{item.reason}</Text>
          </View>
        ) : null}

        <View style={styles.rewardFooter}>
          <Text style={styles.footerAuthor}>
            Awarded by {item.awarded_by_name || 'Admin'}
          </Text>
          <Text style={styles.footerDate}>{formatDateTime(item.created_at)}</Text>
        </View>
      </View>
    );
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.safeArea}>
      <View style={styles.headerBar}>
        <AnimatedBackButton fallbackHref="/(tabs)/account" />
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>Stars &amp; Points</Text>
          <Text style={styles.headerSubtitle}>
            Admin recognition awards on your profile
          </Text>
        </View>
        <View style={styles.headerSpacer} />
      </View>

      <FlatList
        data={awards}
        keyExtractor={(item) => String(item.id)}
        renderItem={renderRewardCard}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadRecognition({ isRefresh: true, nextPage: 1 })}
            tintColor={colors.primary}
          />
        }
        contentContainerStyle={[
          styles.listContent,
          { paddingHorizontal: horizontalPadding },
        ]}
        ListHeaderComponent={
          <View style={[styles.responsiveContainer, { maxWidth: contentMaxWidth }]}>
            <View style={styles.heroCard}>
              <View style={styles.heroHeaderRow}>
                <Text style={styles.heroEyebrow}>RECOGNITION SUMMARY</Text>
                <View style={styles.tierPill}>
                  <Text style={styles.tierPillText}>{summary.badge_tier}</Text>
                </View>
              </View>

              <View style={styles.heroMainGrid}>
                <View style={styles.heroTile}>
                  <Text style={[styles.heroBigValue, { color: colors.warning }]}>
                    ★ {summary.total_stars}
                  </Text>
                  <Text style={styles.heroTileLabel}>Total Stars</Text>
                </View>
                <View style={styles.heroTile}>
                  <Text style={[styles.heroBigValue, { color: colors.primary }]}>
                    {formatPointsCount(summary.total_points)}
                  </Text>
                  <Text style={styles.heroTileLabel}>Total Points</Text>
                </View>
              </View>

              <View style={styles.heroSubRow}>
                <Text style={styles.heroSubText}>
                  This month: ★ {summary.this_month_stars} · {formatPointsCount(summary.this_month_points)}
                </Text>
                <Text style={styles.heroSubCount}>
                  {summary.awards_count} {summary.awards_count === 1 ? 'award' : 'awards'}
                </Text>
              </View>
            </View>

            <View style={styles.filterRow}>
              {(
                [
                  { id: 'ALL', label: 'All Awards' },
                  { id: 'STARS', label: 'Stars (★)' },
                  { id: 'POINTS', label: 'Points' },
                ] as const
              ).map((tab) => {
                const selected = typeFilter === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="button"
                    onPress={() => setTypeFilter(tab.id)}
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
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {error ? (
              <View style={styles.errorWrap}>
                <ErrorBanner
                  message={error}
                  actionLabel="Retry"
                  onAction={() => void loadRecognition({ nextPage: 1 })}
                />
              </View>
            ) : null}

            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>Award History</Text>
              <Text style={styles.sectionCount}>
                {totalCount} {totalCount === 1 ? 'entry' : 'entries'}
              </Text>
            </View>

            {loading && !refreshing ? (
              <View style={styles.loaderBox}>
                <ActivityIndicator size="small" color={colors.primary} />
              </View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          !loading ? (
            <View style={[styles.responsiveContainer, { maxWidth: contentMaxWidth }]}>
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No recognition awards yet</Text>
                <Text style={styles.emptySubtitle}>
                  Stars and points awarded by your administrator will appear on your profile and here.
                </Text>
              </View>
            </View>
          ) : null
        }
        ListFooterComponent={
          hasMore ? (
            <View style={[styles.responsiveContainer, { maxWidth: contentMaxWidth }]}>
              <Pressable
                accessibilityRole="button"
                disabled={loadingMore}
                onPress={() => void loadRecognition({ nextPage: page + 1 })}
                style={styles.loadMoreBtn}
              >
                {loadingMore ? (
                  <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <Text style={styles.loadMoreText}>Load more awards</Text>
                )}
              </Pressable>
            </View>
          ) : null
        }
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
      paddingHorizontal: 16,
      paddingVertical: 12,
      backgroundColor: colors.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    headerCenter: {
      flex: 1,
      minWidth: 0,
      marginLeft: 10,
    },
    headerTitle: {
      fontSize: 18,
      fontWeight: '700',
      color: colors.text,
    },
    headerSubtitle: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 1,
    },
    headerSpacer: {
      width: 36,
    },
    listContent: {
      paddingTop: 16,
      paddingBottom: 32,
    },
    responsiveContainer: {
      width: '100%',
      alignSelf: 'center',
    },
    heroCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 14,
    },
    heroHeaderRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: 12,
    },
    heroEyebrow: {
      fontSize: 11,
      fontWeight: '700',
      letterSpacing: 0.6,
      color: colors.muted,
    },
    tierPill: {
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
    },
    tierPillText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.warning,
    },
    heroMainGrid: {
      flexDirection: 'row',
      gap: 10,
      marginBottom: 12,
    },
    heroTile: {
      flex: 1,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 14,
      paddingVertical: 12,
      paddingHorizontal: 10,
      alignItems: 'center',
    },
    heroBigValue: {
      fontSize: 22,
      fontWeight: '800',
    },
    heroTileLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 3,
    },
    heroSubRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingTop: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    heroSubText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    heroSubCount: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    filterRow: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      padding: 4,
      gap: 4,
      marginBottom: 14,
    },
    filterChip: {
      flex: 1,
      paddingVertical: 8,
      borderRadius: 9,
      alignItems: 'center',
    },
    filterChipSelected: {
      backgroundColor: colors.surface,
    },
    filterChipText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.muted,
    },
    filterChipTextSelected: {
      color: colors.primary,
      fontWeight: '700',
    },
    errorWrap: {
      marginBottom: 12,
    },
    sectionHeader: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 6,
      marginBottom: 10,
    },
    sectionTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    sectionCount: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    loaderBox: {
      paddingVertical: 14,
      alignItems: 'center',
    },
    rewardCard: {
      width: '100%',
      maxWidth: 760,
      alignSelf: 'center',
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 15,
      marginBottom: 12,
      borderWidth: 1,
      borderColor: colors.border,
    },
    rewardTopRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
      gap: 10,
      marginBottom: 8,
    },
    rewardTitleCol: {
      flex: 1,
      minWidth: 0,
    },
    rewardTitle: {
      fontSize: 15.5,
      fontWeight: '700',
      color: colors.text,
    },
    rewardCategory: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    rewardBadgesCol: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
      flexShrink: 0,
      maxWidth: '48%',
      gap: 6,
    },
    starPill: {
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
    },
    starPillText: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.warning,
    },
    pointsPill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
    },
    pointsPillText: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.primary,
    },
    reasonBox: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 10,
      padding: 10,
      marginBottom: 10,
    },
    reasonText: {
      fontSize: 13,
      color: colors.secondary,
      lineHeight: 18,
    },
    rewardFooter: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 6,
      paddingTop: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    footerAuthor: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.muted,
    },
    footerDate: {
      fontSize: 11.5,
      color: colors.muted,
    },
    emptyCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 24,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
    },
    emptyTitle: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.text,
      marginBottom: 6,
    },
    emptySubtitle: {
      fontSize: 13.5,
      color: colors.muted,
      textAlign: 'center',
      lineHeight: 19,
    },
    loadMoreBtn: {
      backgroundColor: colors.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      paddingVertical: 12,
      alignItems: 'center',
      marginTop: 4,
    },
    loadMoreText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.primary,
    },
  });
