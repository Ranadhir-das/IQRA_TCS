import React, { useCallback, useEffect, useRef, useState } from 'react';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorBanner } from '../../components/ErrorBanner.tsx';
import { LeadStatusBadge } from '../../components/LeadStatusBadge.tsx';
import { LEAD_STATUS_FILTERS } from '../../constants/leads.ts';
import type { AppColors } from '../../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../../context/AppThemeContext.tsx';
import { useAutoDialer } from '../../context/AutoDialerContext.tsx';
import { useAssignedLeads } from '../../hooks/useAssignedLeads.ts';
import { useDebouncedValue } from '../../hooks/useDebouncedValue.ts';
import { openNativeDialer } from '../../services/dialer.ts';
import { getLastLeadMutationAt } from '../../services/leads.ts';
import type {
  EmployeeLead,
  LeadSourceFilter,
  LeadStatus,
} from '../../types/index.ts';
import { formatRelativeTime, getInitials } from '../../utils/format.ts';
import { useResponsiveLayout } from '../../utils/responsive.ts';

const VALID_STATUS_PARAMS = new Set([
  'ALL',
  'NEW',
  'CONTACTED',
  'INTERESTED',
  'NOT_INTERESTED',
  'CONVERTED',
]);

export default function AssignedLeadsScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { session: dialerSession, progress: dialerProgress } = useAutoDialer();
  const params = useLocalSearchParams<{ status?: string }>();
  const { horizontalPadding, contentMaxWidth, isCompact } =
    useResponsiveLayout();

  const [searchInput, setSearchInput] = useState('');
  const [sourceFilter, setSourceFilter] = useState<LeadSourceFilter>('ALL');
  const [statusFilter, setStatusFilter] = useState<LeadStatus | 'ALL'>(() => {
    const incoming = params.status?.toUpperCase();
    if (incoming && VALID_STATUS_PARAMS.has(incoming)) {
      return incoming as LeadStatus | 'ALL';
    }
    return 'ALL';
  });

  useEffect(() => {
    const incoming = params.status?.toUpperCase();
    if (incoming && VALID_STATUS_PARAMS.has(incoming)) {
      setStatusFilter(incoming as LeadStatus | 'ALL');
    }
  }, [params.status]);

  const debouncedSearch = useDebouncedValue(searchInput, 300);

  const {
    leads,
    totalCount,
    loading,
    refreshing,
    loadingMore,
    error,
    hasNextPage,
    refresh,
    loadNextPage,
  } = useAssignedLeads({
    search: debouncedSearch,
    statusFilter,
    sourceFilter,
  });

  const lastMutationSeenRef = useRef(getLastLeadMutationAt());

  useFocusEffect(
    useCallback(() => {
      const latestMutation = getLastLeadMutationAt();
      if (latestMutation > lastMutationSeenRef.current) {
        lastMutationSeenRef.current = latestMutation;
        void refresh();
      }
    }, [refresh])
  );

  const hasActiveFilters =
    Boolean(searchInput.trim()) ||
    statusFilter !== 'ALL' ||
    sourceFilter !== 'ALL';

  const clearFilters = () => {
    setSearchInput('');
    setStatusFilter('ALL');
    setSourceFilter('ALL');
  };

  const handleQuickCall = useCallback(async (item: EmployeeLead) => {
    try {
      const res = await openNativeDialer(item.phone);
      router.push({
        pathname: '/log-call',
        params: {
          leadId: String(item.id),
          leadName: item.name,
          leadPhone: res.normalizedPhone,
          dialerOpenedAt: res.openedAtIso,
        },
      });
    } catch (err) {
      Alert.alert(
        'Cannot Place Call',
        err instanceof Error ? err.message : 'Invalid phone number.'
      );
    }
  }, []);

  const renderLeadItem = useCallback(({ item }: { item: EmployeeLead }) => (
    <View style={styles.leadCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`View details for ${item.name}`}
        onPress={() =>
          router.push({
            pathname: '/lead-details',
            params: { id: String(item.id) },
          })
        }
        style={({ pressed }) => [
          styles.leadCardBody,
          pressed && styles.leadCardPressed,
        ]}
      >
        <View style={styles.cardHeaderRow}>
          <View style={styles.avatarBadge}>
            <Text style={styles.avatarBadgeText}>{getInitials(item.name)}</Text>
          </View>
          <View style={styles.titleBlock}>
            <Text style={styles.leadName} numberOfLines={2}>
              {item.name}
            </Text>
            <View style={styles.phoneRow}>
              <Text style={styles.primaryPhone}>{item.phone}</Text>
              {item.alternate_phone ? (
                <Text style={styles.altPhone} numberOfLines={1}>
                  · Alt: {item.alternate_phone}
                </Text>
              ) : null}
            </View>
          </View>
          <LeadStatusBadge status={item.status} compact />
        </View>

        <View style={styles.metaRow}>
          <View style={styles.metaPillsWrap}>
            {item.is_external ? (
              <View style={styles.externalLeadPill}>
                <Text style={styles.externalLeadPillText}>External Lead</Text>
              </View>
            ) : null}
            <View style={styles.coursePill}>
              <Text style={styles.coursePillText} numberOfLines={1}>
                {item.course_interest || 'General Enquiry'}
              </Text>
            </View>
          </View>
          <Text style={styles.timestampText}>
            Updated {formatRelativeTime(item.updated_at || item.created_at)}
          </Text>
        </View>

        {item.enquiry_details ? (
          <View style={styles.enquiryBox}>
            <Text style={styles.enquirySnippet} numberOfLines={2}>
              {item.enquiry_details}
            </Text>
          </View>
        ) : null}
      </Pressable>

      {/* Interactive Quick Actions Strip */}
      <View style={styles.quickActionsBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Call ${item.name}`}
          onPress={() => void handleQuickCall(item)}
          style={({ pressed }) => [
            styles.quickCallBtn,
            pressed && styles.leadCardPressed,
          ]}
        >
          <Text
            style={styles.quickCallBtnText}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.8}
          >
            ✆ Call
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Log call for ${item.name}`}
          onPress={() =>
            router.push({
              pathname: '/log-call',
              params: {
                leadId: String(item.id),
                leadName: item.name,
                leadPhone: item.phone,
              },
            })
          }
          style={({ pressed }) => [
            styles.quickActionBtn,
            pressed && styles.leadCardPressed,
          ]}
        >
          <Text
            style={styles.quickActionBtnText}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.8}
          >
            Log Call
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Schedule follow-up for ${item.name}`}
          onPress={() =>
            router.push({
              pathname: '/schedule-followup',
              params: {
                mode: 'create',
                leadId: String(item.id),
                leadName: item.name,
              },
            })
          }
          style={({ pressed }) => [
            styles.quickActionBtn,
            pressed && styles.leadCardPressed,
          ]}
        >
          <Text
            style={styles.quickActionBtnText}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.8}
          >
            Follow-Up
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open lead ${item.name}`}
          onPress={() =>
            router.push({
              pathname: '/lead-details',
              params: { id: String(item.id) },
            })
          }
          style={({ pressed }) => [
            styles.quickDetailsBtn,
            pressed && styles.leadCardPressed,
          ]}
        >
          <Text
            style={styles.quickDetailsBtnText}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.8}
          >
            Details ›
          </Text>
        </Pressable>
      </View>
    </View>
  ), [handleQuickCall, styles]);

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
            <View style={styles.titleCol}>
              <Text
                style={[
                  styles.screenTitle,
                  isCompact && styles.screenTitleCompact,
                ]}
              >
                Assigned Leads
              </Text>
              <Text style={styles.screenSubtitle}>
                {loading && leads.length === 0
                  ? 'Loading your assigned leads…'
                  : `${totalCount} ${totalCount === 1 ? 'lead' : 'leads'} matching`}
              </Text>
            </View>
            <View style={styles.headerActionsRow}>
              {hasActiveFilters ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={clearFilters}
                  style={styles.resetButton}
                >
                  <Text style={styles.resetButtonText}>Reset</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Add External Lead"
                onPress={() => router.push('/add-lead')}
                style={styles.addLeadHeaderBtn}
              >
                <Text style={styles.addLeadHeaderBtnText}>+ Add Lead</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Auto Dialer"
                onPress={() => router.push('/auto-dialer')}
                style={styles.autoDialerHeaderBtn}
              >
                <Text style={styles.autoDialerHeaderBtnText}>
                  {dialerSession &&
                  (dialerSession.status === 'active' ||
                    dialerSession.status === 'paused')
                    ? `Auto Dialer (${dialerProgress.remainingCount})`
                    : 'Auto Dialer'}
                </Text>
              </Pressable>
            </View>
          </View>

          {/* Search Input */}
          <View style={styles.searchBox}>
            <Text style={styles.searchIconGlyph}>⌕</Text>
            <TextInput
              value={searchInput}
              onChangeText={setSearchInput}
              placeholder="Search by name, phone, or email…"
              placeholderTextColor={colors.placeholder}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              style={styles.searchInput}
            />
            {searchInput ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                onPress={() => setSearchInput('')}
                style={styles.clearSearchButton}
              >
                <Text style={styles.clearSearchText}>✕</Text>
              </Pressable>
            ) : null}
          </View>

          {/* Status Filter Chips */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterChipsRow}
          >
            {LEAD_STATUS_FILTERS.map((filterItem) => {
              const selected = statusFilter === filterItem.id;
              return (
                <Pressable
                  key={filterItem.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setStatusFilter(filterItem.id as LeadStatus | 'ALL')}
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
                    {filterItem.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {/* Source Filter Strip (All / CRM / External) */}
          <View style={styles.sourceFilterRow}>
            {(
              [
                { id: 'ALL', label: 'All Sources' },
                { id: 'CRM', label: 'CRM Leads' },
                { id: 'EXTERNAL', label: 'External Leads' },
              ] as const
            ).map((opt) => {
              const selected = sourceFilter === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setSourceFilter(opt.id)}
                  style={[
                    styles.sourceFilterPill,
                    selected && styles.sourceFilterPillSelected,
                  ]}
                >
                  <Text
                    style={[
                      styles.sourceFilterPillText,
                      selected && styles.sourceFilterPillTextSelected,
                    ]}
                    numberOfLines={1}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>

      {error ? (
        <View
          style={[
            styles.errorWrap,
            { paddingHorizontal: horizontalPadding },
          ]}
        >
          <ErrorBanner
            message={error}
            actionLabel="Retry"
            onAction={() => void refresh()}
          />
        </View>
      ) : null}

      {loading && leads.length === 0 ? (
        <View style={styles.centerState}>
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={styles.centerStateSubtitle}>
            Loading assigned leads…
          </Text>
        </View>
      ) : (
        <FlatList
          data={leads}
          keyExtractor={(item) => String(item.id)}
          renderItem={renderLeadItem}
          initialNumToRender={8}
          maxToRenderPerBatch={8}
          windowSize={5}
          removeClippedSubviews
          contentContainerStyle={[
            leads.length === 0 ? styles.emptyListContent : styles.listContent,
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
              onRefresh={() => void refresh()}
              tintColor={colors.primary}
            />
          }
          onEndReachedThreshold={0.35}
          onEndReached={() => {
            if (hasNextPage) {
              void loadNextPage();
            }
          }}
          ListEmptyComponent={
            <View style={styles.centerState}>
              <Text style={styles.centerStateTitle}>
                {hasActiveFilters
                  ? 'No matching assigned leads'
                  : 'No leads assigned to you yet'}
              </Text>
              <Text style={styles.centerStateSubtitle}>
                {hasActiveFilters
                  ? 'Try adjusting your search query or status filter.'
                  : 'When an administrator assigns leads to your account, they will appear here.'}
              </Text>
              {hasActiveFilters ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={clearFilters}
                  style={styles.emptyActionBtn}
                >
                  <Text style={styles.emptyActionBtnText}>Clear Filters</Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => router.push('/add-lead')}
                  style={styles.emptyActionBtn}
                >
                  <Text style={styles.emptyActionBtnText}>+ Add External Lead</Text>
                </Pressable>
              )}
            </View>
          }
          ListFooterComponent={
            loadingMore ? (
              <View style={styles.footerLoader}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={styles.footerLoaderText}>Loading more leads…</Text>
              </View>
            ) : leads.length > 0 ? (
              <Text style={styles.footerCountText}>
                Showing {leads.length} of {totalCount} assigned{' '}
                {totalCount === 1 ? 'lead' : 'leads'}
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
      backgroundColor: colors.background,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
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
      marginBottom: 12,
      gap: 8,
    },
    titleCol: {
      flex: 1,
      minWidth: 140,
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
    resetButton: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
    },
    resetButtonText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    headerActionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      flexShrink: 0,
      gap: 8,
    },
    addLeadHeaderBtn: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 999,
      backgroundColor: colors.success,
    },
    addLeadHeaderBtnText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: '#FFFFFF',
    },
    autoDialerHeaderBtn: {
      paddingHorizontal: 13,
      paddingVertical: 7,
      borderRadius: 999,
      backgroundColor: colors.primary,
    },
    autoDialerHeaderBtnText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.onPrimary,
    },
    searchBox: {
      position: 'relative',
      justifyContent: 'center',
      marginBottom: 10,
    },
    searchIconGlyph: {
      position: 'absolute',
      left: 13,
      zIndex: 2,
      fontSize: 17,
      color: colors.muted,
    },
    searchInput: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingLeft: 36,
      paddingRight: 40,
      paddingVertical: 11,
      fontSize: 14.5,
      color: colors.text,
    },
    clearSearchButton: {
      position: 'absolute',
      right: 8,
      width: 30,
      height: 30,
      alignItems: 'center',
      justifyContent: 'center',
    },
    clearSearchText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.muted,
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
    sourceFilterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginTop: 8,
    },
    sourceFilterPill: {
      flex: 1,
      paddingHorizontal: 8,
      paddingVertical: 6,
      borderRadius: 10,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sourceFilterPillSelected: {
      backgroundColor: colors.warningSoft,
      borderColor: colors.warning,
    },
    sourceFilterPillText: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    sourceFilterPillTextSelected: {
      color: colors.warning,
      fontWeight: '800',
    },
    metaPillsWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 6,
      flex: 1,
      minWidth: 0,
    },
    externalLeadPill: {
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 8,
      paddingVertical: 3.5,
      borderRadius: 7,
      flexShrink: 0,
    },
    externalLeadPillText: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.warning,
    },
    errorWrap: {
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
    leadCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    leadCardBody: {
      padding: 15,
    },
    leadCardPressed: {
      opacity: 0.82,
    },
    cardHeaderRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 11,
    },
    avatarBadge: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 1,
      flexShrink: 0,
    },
    avatarBadgeText: {
      fontSize: 14,
      fontWeight: '800',
      color: colors.primary,
    },
    titleBlock: {
      flex: 1,
      minWidth: 0,
    },
    leadName: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.text,
    },
    phoneRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 6,
      marginTop: 3,
    },
    primaryPhone: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.secondary,
      fontVariant: ['tabular-nums'],
    },
    altPhone: {
      fontSize: 12.5,
      color: colors.muted,
      flexShrink: 1,
      fontVariant: ['tabular-nums'],
    },
    metaRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: 11,
      gap: 8,
    },
    coursePill: {
      backgroundColor: colors.surfaceMuted,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 8,
      flexShrink: 1,
      minWidth: 0,
    },
    coursePillText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.secondary,
    },
    timestampText: {
      fontSize: 12,
      color: colors.muted,
    },
    enquiryBox: {
      marginTop: 10,
      paddingLeft: 10,
      borderLeftWidth: 2.5,
      borderLeftColor: colors.border,
    },
    enquirySnippet: {
      fontSize: 13,
      lineHeight: 18,
      color: colors.muted,
    },
    quickActionsBar: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surfaceMuted,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    quickCallBtn: {
      flex: 1,
      minWidth: 0,
      paddingVertical: 10,
      paddingHorizontal: 4,
      alignItems: 'center',
      justifyContent: 'center',
      borderRightWidth: StyleSheet.hairlineWidth,
      borderRightColor: colors.border,
    },
    quickCallBtnText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.success,
    },
    quickActionBtn: {
      flex: 1.05,
      minWidth: 0,
      paddingVertical: 10,
      paddingHorizontal: 4,
      alignItems: 'center',
      justifyContent: 'center',
      borderRightWidth: StyleSheet.hairlineWidth,
      borderRightColor: colors.border,
    },
    quickActionBtnText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    quickDetailsBtn: {
      flex: 0.95,
      minWidth: 0,
      paddingVertical: 10,
      paddingHorizontal: 4,
      alignItems: 'center',
      justifyContent: 'center',
    },
    quickDetailsBtnText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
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
    emptyActionBtn: {
      marginTop: 16,
      backgroundColor: colors.primary,
      paddingHorizontal: 18,
      paddingVertical: 11,
      borderRadius: 10,
    },
    emptyActionBtnText: {
      color: colors.onPrimary,
      fontSize: 13.5,
      fontWeight: '700',
    },
    footerLoader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      paddingVertical: 16,
    },
    footerLoaderText: {
      fontSize: 13,
      color: colors.muted,
    },
    footerCountText: {
      textAlign: 'center',
      fontSize: 12.5,
      color: colors.muted,
      paddingVertical: 14,
    },
  });
