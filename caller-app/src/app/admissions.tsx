import React, { useCallback, useEffect, useState } from 'react';
import { router } from 'expo-router';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import {
  fetchMyAdmissions,
  fetchMyAdmissionsSummary,
  formatInrAmount,
} from '../services/admissions.ts';
import type {
  AdmissionPayoutStatus,
  EmployeeAdmission,
  EmployeeAdmissionsSummary,
} from '../types/index.ts';
import { formatDateTime, formatShortDate, getInitials } from '../utils/format.ts';
import { useResponsiveLayout } from '../utils/responsive.ts';

type PayoutFilter = 'ALL' | 'PENDING' | 'PAID';

const INITIAL_SUMMARY: EmployeeAdmissionsSummary = {
  timezone: 'Asia/Kolkata',
  server_date: '',
  currency: 'INR',
  total_admissions: 0,
  cancelled_admissions: 0,
  lead_admissions: 0,
  external_admissions: 0,
  paid_count: 0,
  pending_count: 0,
  this_month_admissions: 0,
  today_admissions: 0,
  total_caller_amount: '0.00',
  paid_caller_amount: '0.00',
  pending_caller_amount: '0.00',
  this_month_caller_amount: '0.00',
  today_caller_amount: '0.00',
};

export default function EmployeeAdmissionsScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { horizontalPadding, contentMaxWidth } = useResponsiveLayout();

  const [summary, setSummary] = useState<EmployeeAdmissionsSummary>(INITIAL_SUMMARY);
  const [admissions, setAdmissions] = useState<EmployeeAdmission[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);

  const [payoutFilter, setPayoutFilter] = useState<PayoutFilter>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const loadAdmissions = useCallback(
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
        const payoutParam: AdmissionPayoutStatus | undefined =
          payoutFilter === 'ALL' ? undefined : payoutFilter;

        const [summaryData, listData] = await Promise.all([
          isLoadMore ? Promise.resolve(null) : fetchMyAdmissionsSummary(),
          fetchMyAdmissions({
            payout_status: payoutParam,
            search: debouncedSearch || undefined,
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
        setAdmissions((prev) =>
          isLoadMore ? [...prev, ...listData.results] : listData.results
        );
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load admissions. Pull down to try again.'
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    },
    [payoutFilter, debouncedSearch]
  );

  useEffect(() => {
    void loadAdmissions({ nextPage: 1 });
  }, [loadAdmissions]);

  const renderPayoutBadge = (item: EmployeeAdmission) => {
    if (item.status === 'CANCELLED' || item.payout_status === 'CANCELLED') {
      return (
        <View style={[styles.statusPill, { backgroundColor: colors.dangerSoft }]}>
          <Text style={[styles.statusPillText, { color: colors.danger }]}>
            Cancelled
          </Text>
        </View>
      );
    }
    if (item.payout_status === 'PAID') {
      return (
        <View style={[styles.statusPill, { backgroundColor: colors.successSoft }]}>
          <Text style={[styles.statusPillText, { color: colors.success }]}>
            Paid
          </Text>
        </View>
      );
    }
    return (
      <View style={[styles.statusPill, { backgroundColor: colors.warningSoft }]}>
        <Text style={[styles.statusPillText, { color: colors.warning }]}>
          Pending Payout
        </Text>
      </View>
    );
  };

  const renderAdmissionCard = ({ item }: { item: EmployeeAdmission }) => {
    const isCancelled = item.status === 'CANCELLED';
    const initials = getInitials(item.student_name);

    return (
      <Pressable
        accessibilityRole={item.lead_id ? 'button' : 'none'}
        onPress={() => {
          if (item.lead_id) {
            router.push({
              pathname: '/lead-details',
              params: { id: String(item.lead_id) },
            });
          }
        }}
        style={({ pressed }) => [
          styles.admissionCard,
          isCancelled && styles.admissionCardMuted,
          item.lead_id && pressed ? styles.cardPressed : null,
        ]}
      >
        <View style={styles.cardTopRow}>
          <View style={styles.studentAvatar}>
            <Text style={styles.studentAvatarText}>{initials}</Text>
          </View>
          <View style={styles.studentMainCol}>
            <Text style={styles.studentName} numberOfLines={1}>
              {item.student_name}
            </Text>
            <Text style={styles.studentPhone} numberOfLines={1}>
              {item.student_phone}
            </Text>
          </View>
          <View style={styles.amountBadgeCol}>
            <Text
              style={[
                styles.amountText,
                isCancelled && styles.amountTextCancelled,
              ]}
            >
              {formatInrAmount(item.caller_amount)}
            </Text>
            {renderPayoutBadge(item)}
          </View>
        </View>

        <View style={styles.tagsRow}>
          <View style={styles.tagPillPrimary}>
            <Text style={styles.tagPillPrimaryText} numberOfLines={1}>
              {item.course_name}
            </Text>
          </View>
          {item.institute_name ? (
            <View style={styles.tagPillNeutral}>
              <Text style={styles.tagPillNeutralText} numberOfLines={1}>
                {item.institute_name}
              </Text>
            </View>
          ) : null}
          <View style={styles.tagPillNeutral}>
            <Text style={styles.tagPillNeutralText}>
              {item.source_type === 'LEAD' ? 'CRM Lead' : 'Direct'}
            </Text>
          </View>
        </View>

        <View style={styles.metaRow}>
          <Text style={styles.metaText}>
            Admitted {formatShortDate(item.admission_date)}
          </Text>
          {item.paid_at ? (
            <Text style={styles.metaPaidText}>
              Paid {formatDateTime(item.paid_at)}
            </Text>
          ) : null}
        </View>

        {item.payout_reference ? (
          <Text style={styles.refText} numberOfLines={1}>
            Ref: {item.payout_reference}
          </Text>
        ) : null}

        {item.notes ? (
          <View style={styles.notesBox}>
            <Text style={styles.notesText}>{item.notes}</Text>
          </View>
        ) : null}

        <View style={styles.cardFooter}>
          <Text style={styles.footerCreditText} numberOfLines={1}>
            Verified by {item.created_by_name || 'Admin'}
          </Text>
          {item.lead_id ? (
            <Text style={styles.footerLinkText}>Open Lead ›</Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.safeArea}>
      <View style={styles.headerBar}>
        <AnimatedBackButton fallbackHref="/(tabs)" />
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>My Admissions</Text>
          <Text style={styles.headerSubtitle}>
            Verified admissions &amp; credited payout ledger
          </Text>
        </View>
        <View style={styles.headerSpacer} />
      </View>

      <FlatList
        data={admissions}
        keyExtractor={(item) => String(item.id)}
        renderItem={renderAdmissionCard}
        initialNumToRender={8}
        maxToRenderPerBatch={8}
        windowSize={5}
        removeClippedSubviews
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadAdmissions({ isRefresh: true, nextPage: 1 })}
            tintColor={colors.primary}
          />
        }
        contentContainerStyle={[
          styles.listContent,
          { paddingHorizontal: horizontalPadding },
        ]}
        ListHeaderComponent={
          <View style={[styles.responsiveContainer, { maxWidth: contentMaxWidth }]}>
            {/* Earnings & Admissions Hero Card */}
            <View style={styles.earningsHeroCard}>
              <View style={styles.earningsHeroTop}>
                <View style={styles.earningsHeroLeft}>
                  <Text style={styles.earningsEyebrow} numberOfLines={1}>
                    TOTAL CREDITED AMOUNT
                  </Text>
                  <Text
                    style={styles.earningsTotalValue}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.72}
                  >
                    {formatInrAmount(summary.total_caller_amount)}
                  </Text>
                </View>
                <View style={styles.confirmedCountPill}>
                  <Text style={styles.confirmedCountValue}>
                    {summary.total_admissions}
                  </Text>
                  <Text style={styles.confirmedCountLabel} numberOfLines={1}>
                    {summary.total_admissions === 1 ? 'Admission' : 'Admissions'}
                  </Text>
                </View>
              </View>

              <View style={styles.heroSplitGrid}>
                <View style={styles.heroSplitTile}>
                  <Text
                    style={[styles.heroSplitValue, { color: colors.success }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.72}
                  >
                    {formatInrAmount(summary.paid_caller_amount)}
                  </Text>
                  <Text style={styles.heroSplitLabel} numberOfLines={1}>
                    Paid ({summary.paid_count})
                  </Text>
                </View>
                <View style={styles.heroSplitTile}>
                  <Text
                    style={[styles.heroSplitValue, { color: colors.warning }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.72}
                  >
                    {formatInrAmount(summary.pending_caller_amount)}
                  </Text>
                  <Text style={styles.heroSplitLabel} numberOfLines={1}>
                    Pending ({summary.pending_count})
                  </Text>
                </View>
                <View style={styles.heroSplitTile}>
                  <Text
                    style={[styles.heroSplitValue, { color: colors.primary }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.72}
                  >
                    {summary.this_month_admissions}
                  </Text>
                  <Text style={styles.heroSplitLabel} numberOfLines={1}>
                    This Month
                  </Text>
                </View>
              </View>
            </View>

            {/* Payout Status Filter Chips */}
            <View style={styles.filterRow}>
              {(
                [
                  { id: 'ALL', label: `All (${summary.total_admissions})` },
                  { id: 'PENDING', label: `Pending (${summary.pending_count})` },
                  { id: 'PAID', label: `Paid (${summary.paid_count})` },
                ] as const
              ).map((tab) => {
                const selected = payoutFilter === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="button"
                    onPress={() => setPayoutFilter(tab.id)}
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

            {/* Search Input */}
            <View style={styles.searchWrap}>
              <TextInput
                value={searchInput}
                onChangeText={setSearchInput}
                placeholder="Search student, phone, course, institute..."
                placeholderTextColor={colors.placeholder}
                style={styles.searchInput}
                clearButtonMode="while-editing"
                returnKeyType="search"
              />
            </View>

            {error ? (
              <View style={styles.errorWrap}>
                <ErrorBanner
                  message={error}
                  actionLabel="Retry"
                  onAction={() => void loadAdmissions({ nextPage: 1 })}
                />
              </View>
            ) : null}

            <View style={styles.listHeaderMeta}>
              <Text style={styles.listSectionTitle}>Admission Ledger</Text>
              <Text style={styles.listCountText}>
                {totalCount} {totalCount === 1 ? 'record' : 'records'}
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
                <Text style={styles.emptyTitle}>No admissions found</Text>
                <Text style={styles.emptySubtitle}>
                  {debouncedSearch || payoutFilter !== 'ALL'
                    ? 'No admissions matched your selected filter or search query.'
                    : 'Confirmed admissions and their credited payout amounts will appear here once recorded by an administrator.'}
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
                onPress={() => void loadAdmissions({ nextPage: page + 1 })}
                style={({ pressed }) => [
                  styles.loadMoreBtn,
                  pressed && styles.cardPressed,
                ]}
              >
                {loadingMore ? (
                  <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <Text style={styles.loadMoreText}>Load more admissions</Text>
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
    earningsHeroCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 14,
    },
    earningsHeroTop: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 10,
      marginBottom: 14,
    },
    earningsHeroLeft: {
      flex: 1,
      minWidth: 0,
    },
    earningsEyebrow: {
      fontSize: 11,
      fontWeight: '700',
      letterSpacing: 0.6,
      color: colors.muted,
    },
    earningsTotalValue: {
      fontSize: 28,
      fontWeight: '800',
      color: colors.primary,
      marginTop: 2,
    },
    confirmedCountPill: {
      backgroundColor: colors.accentSoft,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 8,
      alignItems: 'center',
      flexShrink: 0,
    },
    confirmedCountValue: {
      fontSize: 18,
      fontWeight: '800',
      color: colors.primary,
    },
    confirmedCountLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.primary,
    },
    heroSplitGrid: {
      flexDirection: 'row',
      gap: 8,
    },
    heroSplitTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      paddingVertical: 10,
      paddingHorizontal: 8,
      alignItems: 'center',
    },
    heroSplitValue: {
      fontSize: 14,
      fontWeight: '700',
    },
    heroSplitLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 2,
    },
    filterRow: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      padding: 4,
      gap: 4,
      marginBottom: 10,
    },
    filterChip: {
      flex: 1,
      minWidth: 0,
      paddingVertical: 8,
      paddingHorizontal: 4,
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
    searchWrap: {
      backgroundColor: colors.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 12,
      marginBottom: 14,
    },
    searchInput: {
      height: 44,
      fontSize: 14,
      color: colors.text,
    },
    errorWrap: {
      marginBottom: 12,
    },
    listHeaderMeta: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 6,
      marginBottom: 10,
    },
    listSectionTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    listCountText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    loaderBox: {
      paddingVertical: 14,
      alignItems: 'center',
    },
    admissionCard: {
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
    admissionCardMuted: {
      opacity: 0.72,
    },
    cardPressed: {
      opacity: 0.82,
    },
    cardTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginBottom: 10,
    },
    studentAvatar: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: 10,
      flexShrink: 0,
    },
    studentAvatarText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.primary,
    },
    studentMainCol: {
      flex: 1,
      minWidth: 0,
      marginRight: 8,
    },
    studentName: {
      fontSize: 15.5,
      fontWeight: '700',
      color: colors.text,
    },
    studentPhone: {
      fontSize: 13,
      color: colors.muted,
      marginTop: 1,
    },
    amountBadgeCol: {
      alignItems: 'flex-end',
      gap: 4,
      flexShrink: 0,
    },
    amountText: {
      fontSize: 16.5,
      fontWeight: '800',
      color: colors.primary,
    },
    amountTextCancelled: {
      color: colors.muted,
      textDecorationLine: 'line-through',
    },
    statusPill: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
    },
    statusPillText: {
      fontSize: 11,
      fontWeight: '700',
    },
    tagsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      marginBottom: 10,
    },
    tagPillPrimary: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 8,
    },
    tagPillPrimaryText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.primary,
    },
    tagPillNeutral: {
      backgroundColor: colors.surfaceMuted,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 8,
    },
    tagPillNeutralText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.secondary,
    },
    metaRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 6,
      marginBottom: 6,
    },
    metaText: {
      fontSize: 12,
      color: colors.muted,
    },
    metaPaidText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.success,
    },
    refText: {
      fontSize: 12,
      color: colors.secondary,
      marginBottom: 6,
    },
    notesBox: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 8,
      padding: 9,
      marginBottom: 8,
    },
    notesText: {
      fontSize: 12.5,
      color: colors.secondary,
      lineHeight: 17,
    },
    cardFooter: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 8,
      paddingTop: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    footerCreditText: {
      fontSize: 11.5,
      color: colors.muted,
      flex: 1,
      minWidth: 0,
    },
    footerLinkText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
      flexShrink: 0,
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
