import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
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
  type FeeStreamFilter,
  fetchInstitutesCatalog,
  filterInstitutesCatalog,
  formatCourseFeeInr,
  getCachedInstitutesCatalog,
} from '../services/institutes.ts';
import type { InstituteItem } from '../types/index.ts';
import { useResponsiveLayout } from '../utils/responsive.ts';

const STREAM_FILTERS: { key: FeeStreamFilter; label: string }[] = [
  { key: 'ALL', label: 'All Streams' },
  { key: 'SCIENCE', label: 'Science' },
  { key: 'COMMERCE', label: 'Commerce' },
  { key: 'ARTS', label: 'Arts' },
];

export default function InstituteFeeStructureScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { horizontalPadding, contentMaxWidth } = useResponsiveLayout();

  const [institutes, setInstitutes] = useState<InstituteItem[]>(
    () => getCachedInstitutesCatalog() ?? []
  );
  const [loading, setLoading] = useState<boolean>(
    () => getCachedInstitutesCatalog() === null
  );
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [streamFilter, setStreamFilter] = useState<FeeStreamFilter>('ALL');
  const [collapsedIds, setCollapsedIds] = useState<Record<number, boolean>>({});

  const loadCatalog = useCallback(async (forceRefresh = false) => {
    if (!forceRefresh && getCachedInstitutesCatalog() === null) {
      setLoading(true);
    }
    setError(null);
    try {
      const data = await fetchInstitutesCatalog(undefined, { forceRefresh });
      setInstitutes(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not load institute fee structures. Pull down to retry.'
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog]);

  const handleRefresh = () => {
    setRefreshing(true);
    void loadCatalog(true);
  };

  const filteredInstitutes = useMemo(
    () => filterInstitutesCatalog(institutes, searchQuery, streamFilter),
    [institutes, searchQuery, streamFilter]
  );

  const totalMatchingCourses = useMemo(
    () =>
      filteredInstitutes.reduce((sum, inst) => sum + inst.courses.length, 0),
    [filteredInstitutes]
  );

  const toggleInstituteExpand = (instituteId: number) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [instituteId]: !prev[instituteId],
    }));
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      {/* Top Bar */}
      <View style={styles.headerBar}>
        <AnimatedBackButton fallbackHref="/(tabs)" />
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            Institute Fee Structure
          </Text>
          <Text style={styles.headerSubtitle} numberOfLines={1}>
            All partner institutes, courses &amp; course-wise fees
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh Fee Structures"
          onPress={handleRefresh}
          style={({ pressed }) => [
            styles.refreshPill,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.refreshPillText}>↻</Text>
        </Pressable>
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
            onRefresh={handleRefresh}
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
          {/* Search & Stream Filter Card */}
          <View style={styles.searchCard}>
            <View style={styles.searchInputWrap}>
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search institute, location, or course name…"
                placeholderTextColor={colors.placeholder}
                style={styles.searchInput}
                returnKeyType="search"
              />
              {searchQuery ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Clear search"
                  onPress={() => setSearchQuery('')}
                  hitSlop={8}
                  style={styles.clearSearchBtn}
                >
                  <Text style={styles.clearSearchText}>×</Text>
                </Pressable>
              ) : null}
            </View>

            <View style={styles.filterChipsRow}>
              {STREAM_FILTERS.map((item) => {
                const active = streamFilter === item.key;
                return (
                  <Pressable
                    key={item.key}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setStreamFilter(item.key)}
                    style={[
                      styles.filterChip,
                      active && styles.filterChipActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterChipText,
                        active && styles.filterChipTextActive,
                      ]}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.summaryStrip}>
              <Text style={styles.summaryStripText}>
                {filteredInstitutes.length}{' '}
                {filteredInstitutes.length === 1 ? 'Institute' : 'Institutes'} ·{' '}
                {totalMatchingCourses}{' '}
                {totalMatchingCourses === 1 ? 'Course' : 'Courses'}
              </Text>
            </View>
          </View>

          {error ? (
            <View style={styles.bannerWrap}>
              <ErrorBanner
                message={error}
                actionLabel="Retry"
                onAction={() => void loadCatalog(true)}
              />
            </View>
          ) : null}

          {loading ? (
            <View style={styles.loadingState}>
              <ActivityIndicator size="large" color={colors.primary} />
              <Text style={styles.loadingStateText}>
                Loading institutes and fee structures…
              </Text>
            </View>
          ) : filteredInstitutes.length === 0 ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>
                {institutes.length === 0
                  ? 'No Institutes Available Yet'
                  : 'No Matching Institutes or Courses'}
              </Text>
              <Text style={styles.emptySubtitle}>
                {institutes.length === 0
                  ? 'Once your administrator adds institutes and uploads course fee structures in the CRM, they will appear here automatically.'
                  : 'Try clearing your search keyword or switching to All Streams.'}
              </Text>
            </View>
          ) : (
            filteredInstitutes.map((inst) => {
              const isCollapsed = Boolean(collapsedIds[inst.id]);
              return (
                <View key={inst.id} style={styles.instituteCard}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => toggleInstituteExpand(inst.id)}
                    style={({ pressed }) => [
                      styles.instituteHeader,
                      pressed && styles.pressed,
                    ]}
                  >
                    <View style={styles.instituteHeaderLeft}>
                      <Text style={styles.instituteName}>{inst.name}</Text>
                      <View style={styles.instituteMetaRow}>
                        {inst.location ? (
                          <Text style={styles.instituteLocation}>
                            {inst.location}
                          </Text>
                        ) : null}
                        {inst.code ? (
                          <View style={styles.codePill}>
                            <Text style={styles.codePillText}>{inst.code}</Text>
                          </View>
                        ) : null}
                      </View>
                      {inst.description ? (
                        <Text style={styles.instituteDesc} numberOfLines={2}>
                          {inst.description}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.instituteHeaderRight}>
                      <View style={styles.courseCountBadge}>
                        <Text style={styles.courseCountBadgeText}>
                          {inst.courses.length}{' '}
                          {inst.courses.length === 1 ? 'Course' : 'Courses'}
                        </Text>
                      </View>
                      <Text style={styles.expandArrow}>
                        {isCollapsed ? '▸' : '▾'}
                      </Text>
                    </View>
                  </Pressable>

                  {!isCollapsed ? (
                    <View style={styles.coursesListWrap}>
                      {inst.courses.length === 0 ? (
                        <Text style={styles.noCoursesText}>
                          No courses added for this institute yet.
                        </Text>
                      ) : (
                        inst.courses.map((course, idx) => {
                          const totalFeeValue =
                            course.effective_total_fee ?? course.total_fee;
                          const breakdownItems: {
                            label: string;
                            value: string;
                          }[] = [];
                          if (course.tuition_fee !== null) {
                            breakdownItems.push({
                              label: 'Tuition',
                              value: formatCourseFeeInr(course.tuition_fee),
                            });
                          }
                          if (course.admission_fee !== null) {
                            breakdownItems.push({
                              label: 'Admission',
                              value: formatCourseFeeInr(course.admission_fee),
                            });
                          }
                          if (course.hostel_fee !== null) {
                            breakdownItems.push({
                              label: 'Hostel',
                              value: formatCourseFeeInr(course.hostel_fee),
                            });
                          }
                          if (course.other_fee !== null) {
                            breakdownItems.push({
                              label: 'Other',
                              value: formatCourseFeeInr(course.other_fee),
                            });
                          }

                          return (
                            <View
                              key={course.id}
                              style={[
                                styles.courseCard,
                                idx === inst.courses.length - 1 &&
                                  styles.courseCardLast,
                              ]}
                            >
                              <View style={styles.courseTopRow}>
                                <View style={styles.courseTitleCol}>
                                  <Text style={styles.courseName}>
                                    {course.name}
                                  </Text>
                                  <View style={styles.courseTagsRow}>
                                    {course.duration ? (
                                      <View style={styles.tagPill}>
                                        <Text style={styles.tagPillText}>
                                          {course.duration}
                                        </Text>
                                      </View>
                                    ) : null}
                                    {course.stream ? (
                                      <View style={styles.streamTagPill}>
                                        <Text style={styles.streamTagPillText}>
                                          {course.stream}
                                        </Text>
                                      </View>
                                    ) : null}
                                  </View>
                                </View>

                                <View style={styles.totalFeeBox}>
                                  <Text style={styles.totalFeeLabel}>
                                    TOTAL FEE
                                  </Text>
                                  <Text
                                    style={styles.totalFeeValue}
                                    numberOfLines={1}
                                    adjustsFontSizeToFit
                                    minimumFontScale={0.78}
                                  >
                                    {formatCourseFeeInr(totalFeeValue)}
                                  </Text>
                                </View>
                              </View>

                              {breakdownItems.length > 0 ? (
                                <View style={styles.breakdownGrid}>
                                  {breakdownItems.map((b) => (
                                    <View
                                      key={b.label}
                                      style={styles.breakdownItem}
                                    >
                                      <Text style={styles.breakdownLabel}>
                                        {b.label}
                                      </Text>
                                      <Text style={styles.breakdownValue}>
                                        {b.value}
                                      </Text>
                                    </View>
                                  ))}
                                </View>
                              ) : null}

                              {course.eligibility ? (
                                <View style={styles.metaNoteRow}>
                                  <Text style={styles.metaNoteLabel}>
                                    Eligibility:{' '}
                                  </Text>
                                  <Text style={styles.metaNoteValue}>
                                    {course.eligibility}
                                  </Text>
                                </View>
                              ) : null}

                              {course.fee_structure_details ? (
                                <View style={styles.detailsBox}>
                                  <Text style={styles.detailsBoxTitle}>
                                    Fee Structure &amp; Installment Notes
                                  </Text>
                                  <Text style={styles.detailsBoxText}>
                                    {course.fee_structure_details}
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                          );
                        })
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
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
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      backgroundColor: colors.background,
    },
    headerCenter: {
      flex: 1,
      alignItems: 'center',
      paddingHorizontal: 10,
    },
    headerTitle: {
      fontSize: 17,
      fontWeight: '800',
      color: colors.text,
    },
    headerSubtitle: {
      fontSize: 11.5,
      color: colors.muted,
      marginTop: 2,
    },
    refreshPill: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    refreshPillText: {
      fontSize: 18,
      fontWeight: '700',
      color: colors.primary,
    },
    scrollContent: {
      paddingTop: 14,
      paddingBottom: 42,
    },
    responsiveContainer: {
      width: '100%',
      alignSelf: 'center',
    },
    searchCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 14,
    },
    searchInputWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingHorizontal: 12,
    },
    searchInput: {
      flex: 1,
      paddingVertical: 10,
      fontSize: 14,
      color: colors.text,
    },
    clearSearchBtn: {
      paddingHorizontal: 4,
    },
    clearSearchText: {
      fontSize: 20,
      color: colors.muted,
      fontWeight: '700',
    },
    filterChipsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 10,
    },
    filterChip: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
    },
    filterChipActive: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    filterChipText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    filterChipTextActive: {
      color: colors.onPrimary,
      fontWeight: '700',
    },
    summaryStrip: {
      marginTop: 10,
      paddingTop: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    summaryStripText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.muted,
    },
    bannerWrap: {
      marginBottom: 14,
    },
    loadingState: {
      paddingVertical: 48,
      alignItems: 'center',
      gap: 12,
    },
    loadingStateText: {
      fontSize: 13.5,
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
      fontWeight: '800',
      color: colors.text,
      textAlign: 'center',
    },
    emptySubtitle: {
      fontSize: 13,
      lineHeight: 19,
      color: colors.muted,
      textAlign: 'center',
      marginTop: 6,
    },
    instituteCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 14,
      overflow: 'hidden',
    },
    instituteHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 10,
      padding: 15,
      backgroundColor: colors.surface,
    },
    instituteHeaderLeft: {
      flex: 1,
      minWidth: 0,
    },
    instituteName: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.text,
    },
    instituteMetaRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
      marginTop: 4,
    },
    instituteLocation: {
      fontSize: 12.5,
      color: colors.muted,
      fontWeight: '600',
    },
    codePill: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: 6,
      backgroundColor: colors.surfaceMuted,
    },
    codePillText: {
      fontSize: 10.5,
      fontWeight: '700',
      color: colors.secondary,
    },
    instituteDesc: {
      fontSize: 12.5,
      color: colors.muted,
      marginTop: 5,
      lineHeight: 17,
    },
    instituteHeaderRight: {
      alignItems: 'flex-end',
      gap: 6,
    },
    courseCountBadge: {
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
    },
    courseCountBadgeText: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.primary,
    },
    expandArrow: {
      fontSize: 16,
      color: colors.muted,
      fontWeight: '700',
    },
    coursesListWrap: {
      borderTopWidth: 1,
      borderTopColor: colors.border,
      paddingHorizontal: 14,
      paddingVertical: 10,
      backgroundColor: colors.background,
    },
    noCoursesText: {
      fontSize: 13,
      color: colors.muted,
      paddingVertical: 8,
    },
    courseCard: {
      backgroundColor: colors.surface,
      borderRadius: 13,
      padding: 13,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 10,
    },
    courseCardLast: {
      marginBottom: 2,
    },
    courseTopRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 10,
    },
    courseTitleCol: {
      flex: 1,
      minWidth: 0,
    },
    courseName: {
      fontSize: 14.5,
      fontWeight: '800',
      color: colors.text,
    },
    courseTagsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      marginTop: 6,
    },
    tagPill: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: colors.surfaceMuted,
    },
    tagPillText: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.secondary,
    },
    streamTagPill: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
    },
    streamTagPillText: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.primary,
    },
    totalFeeBox: {
      backgroundColor: colors.successSoft,
      borderRadius: 10,
      paddingHorizontal: 10,
      paddingVertical: 6,
      alignItems: 'flex-end',
      minWidth: 92,
      maxWidth: 135,
    },
    totalFeeLabel: {
      fontSize: 9.5,
      fontWeight: '800',
      color: colors.success,
      letterSpacing: 0.4,
    },
    totalFeeValue: {
      fontSize: 14.5,
      fontWeight: '800',
      color: colors.success,
      marginTop: 1,
    },
    breakdownGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 10,
      paddingTop: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    breakdownItem: {
      minWidth: '45%',
      flexGrow: 1,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    breakdownLabel: {
      fontSize: 10.5,
      fontWeight: '600',
      color: colors.muted,
    },
    breakdownValue: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
      marginTop: 1,
    },
    metaNoteRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      marginTop: 8,
    },
    metaNoteLabel: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.secondary,
    },
    metaNoteValue: {
      fontSize: 12,
      color: colors.muted,
      flexShrink: 1,
    },
    detailsBox: {
      marginTop: 8,
      padding: 10,
      borderRadius: 10,
      backgroundColor: colors.surfaceMuted,
    },
    detailsBoxTitle: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.secondary,
      marginBottom: 3,
    },
    detailsBoxText: {
      fontSize: 12.5,
      lineHeight: 18,
      color: colors.text,
    },
    pressed: {
      opacity: 0.8,
    },
  });
