import React, { useCallback, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AppUpdateHomeBanner } from '../../components/AppUpdateCard.tsx';
import { BrandLogo } from '../../components/BrandLogo.tsx';
import { ErrorBanner } from '../../components/ErrorBanner.tsx';
import { LeadStatusBadge } from '../../components/LeadStatusBadge.tsx';
import { APP_NAME } from '../../constants/config.ts';
import type { AppColors } from '../../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../../context/AppThemeContext.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { useAutoDialer } from '../../context/AutoDialerContext.tsx';
import {
  fetchMyAdmissionsSummary,
  formatInrAmount,
} from '../../services/admissions.ts';
import { openNativeDialer } from '../../services/dialer.ts';
import { fetchEmployeeWorkspaceSummary } from '../../services/workspace.ts';
import type { EmployeeAdmissionsSummary, EmployeeLead } from '../../types/index.ts';
import { formatRelativeTime, getInitials } from '../../utils/format.ts';
import { useResponsiveLayout } from '../../utils/responsive.ts';

function getFallbackGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

interface DashboardStats {
  greeting: string;
  totalAssigned: number;
  newCount: number;
  contactedCount: number;
  interestedCount: number;
  newPct: number;
  contactedPct: number;
  interestedPct: number;
  overdueFollowUps: number;
  todayFollowUps: number;
  totalCallsLogged: number;
  recentLeads: EmployeeLead[];
}

export default function EmployeeHomeScreen() {
  const styles = useAppStyles(createStyles);
  const { colors, mode, toggleTheme } = useAppTheme();
  const { user, refreshProfile, signOut } = useAuth();
  const { session: dialerSession, progress: dialerProgress } = useAutoDialer();
  const { horizontalPadding, contentMaxWidth, isCompact, twoColBasis } =
    useResponsiveLayout();

  const [stats, setStats] = useState<DashboardStats>({
    greeting: getFallbackGreeting(),
    totalAssigned: 0,
    newCount: 0,
    contactedCount: 0,
    interestedCount: 0,
    newPct: 0,
    contactedPct: 0,
    interestedPct: 0,
    overdueFollowUps: 0,
    todayFollowUps: 0,
    totalCallsLogged: 0,
    recentLeads: [],
  });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [admissionSummary, setAdmissionSummary] =
    useState<EmployeeAdmissionsSummary | null>(null);

  const loadDashboard = useCallback(async (isPullRefresh = false) => {
    if (isPullRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);

    try {
      const [summary, admissionsData] = await Promise.all([
        fetchEmployeeWorkspaceSummary(),
        fetchMyAdmissionsSummary().catch(() => null),
      ]);

      if (admissionsData) {
        setAdmissionSummary(admissionsData);
      }

      setStats({
        greeting: summary.greeting || getFallbackGreeting(),
        totalAssigned: summary.leads.total_assigned,
        newCount: summary.leads.new_count,
        contactedCount: summary.leads.contacted_count,
        interestedCount: summary.leads.interested_count,
        newPct: summary.leads.pipeline_percentages.new_pct,
        contactedPct: summary.leads.pipeline_percentages.contacted_pct,
        interestedPct: summary.leads.pipeline_percentages.interested_pct,
        overdueFollowUps: summary.follow_ups.overdue_count,
        todayFollowUps: summary.follow_ups.today_count,
        totalCallsLogged: summary.calls.total_calls,
        recentLeads: summary.recent_leads,
      });
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Unable to load dashboard summary. Pull down to retry.';
      setError(message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadDashboard(false);
    }, [loadDashboard])
  );

  const handlePullRefresh = async () => {
    await Promise.all([refreshProfile(), loadDashboard(true)]);
  };

  const confirmLogout = () => {
    Alert.alert('Sign Out', 'Are you sure you want to sign out of IQRA TCS?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign Out',
        style: 'destructive',
        onPress: () => {
          void signOut().then(() => {
            router.replace('/login');
          });
        },
      },
    ]);
  };

  const handleQuickDial = async (lead: EmployeeLead) => {
    try {
      const res = await openNativeDialer(lead.phone);
      router.push({
        pathname: '/log-call',
        params: {
          leadId: String(lead.id),
          leadName: lead.name,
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
  };

  const displayName = user?.full_name?.trim() || user?.username || 'Employee';
  const initials = getInitials(user?.full_name, user?.username);

  const hasActiveOrPausedSession =
    Boolean(dialerSession) &&
    (dialerSession?.status === 'active' || dialerSession?.status === 'paused');

  const dialerProgressRatio =
    dialerProgress.totalQueued > 0
      ? Math.min(
          1,
          (dialerProgress.completedCount + dialerProgress.skippedCount) /
            dialerProgress.totalQueued
        )
      : 0;

  const { newPct, contactedPct, interestedPct } = stats;

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingHorizontal: horizontalPadding },
        ]}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handlePullRefresh()}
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
          <AppUpdateHomeBanner />

          {/* Top Brand & Utility Bar */}
          <View style={styles.topBar}>
            <View style={styles.brandRow}>
              <BrandLogo size={isCompact ? 38 : 44} accessibilityLabel="IQRA TCS logo" />
              <View>
                <Text style={styles.appBrandText}>{APP_NAME}</Text>
                <Text
                  style={[
                    styles.greetingText,
                    isCompact && styles.greetingTextCompact,
                  ]}
                >
                  {stats.greeting}
                </Text>
              </View>
            </View>

            <View style={styles.topActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  mode === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
                }
                onPress={toggleTheme}
                style={({ pressed }) => [
                  styles.themeToggleBtn,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.themeToggleText}>
                  {mode === 'dark' ? '☀' : '☾'}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Sign Out"
                onPress={confirmLogout}
                style={({ pressed }) => [
                  styles.logoutPill,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.logoutPillText}>Sign Out</Text>
              </Pressable>
            </View>
          </View>

          {/* Employee Identity & Auto Dialer Command Card */}
          <View style={styles.heroDeckCard}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="View employee account details"
              onPress={() => router.push('/(tabs)/account')}
              style={({ pressed }) => [
                styles.identityCardInner,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.identityHeader}>
                <View style={styles.avatarWrapper}>
                  <View style={styles.avatarCircle}>
                    <Text style={styles.avatarText}>{initials}</Text>
                  </View>
                  <View style={styles.onlineStatusDot} />
                </View>

                <View style={styles.identityTextCol}>
                  <View style={styles.nameBadgeRow}>
                    <Text style={styles.employeeName} numberOfLines={1}>
                      {displayName}
                    </Text>
                    <View style={styles.roleBadge}>
                      <Text style={styles.roleBadgeText}>
                        {user?.role || 'EMPLOYEE'}
                      </Text>
                    </View>
                  </View>
                  <Text style={styles.employeeSubtext} numberOfLines={1}>
                    @{user?.username}
                    {user?.designation ? ` · ${user.designation}` : ''}
                  </Text>
                  {user?.email || user?.phone ? (
                    <Text style={styles.employeeContactText} numberOfLines={1}>
                      {[user?.phone, user?.email].filter(Boolean).join(' · ')}
                    </Text>
                  ) : null}
                </View>
                <Text style={styles.profileChevron}>›</Text>
              </View>
            </Pressable>

            {/* Integrated Auto Dialer Launch Deck */}
            <View style={styles.dialerDeckStrip}>
              <View style={styles.dialerDeckMetaRow}>
                <View style={styles.dialerDeckTitleGroup}>
                  <View
                    style={[
                      styles.dialerLiveDot,
                      {
                        backgroundColor: hasActiveOrPausedSession
                          ? colors.success
                          : colors.primary,
                      },
                    ]}
                  />
                  <Text style={styles.dialerDeckTitle}>
                    {hasActiveOrPausedSession
                      ? `Auto Dialer ${dialerSession?.status === 'paused' ? 'Paused' : 'Active'}`
                      : 'Semi-Automatic Auto Dialer'}
                  </Text>
                </View>
                <Text style={styles.dialerDeckCount}>
                  {hasActiveOrPausedSession
                    ? `${dialerProgress.completedCount}/${dialerProgress.totalQueued} Done`
                    : `${stats.totalAssigned} Eligible`}
                </Text>
              </View>

              {hasActiveOrPausedSession ? (
                <View style={styles.dialerMiniProgressTrack}>
                  <View
                    style={[
                      styles.dialerMiniProgressFill,
                      { width: `${Math.round(dialerProgressRatio * 100)}%` },
                    ]}
                  />
                </View>
              ) : null}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  hasActiveOrPausedSession
                    ? 'Resume Auto Dialer'
                    : 'Start Auto Dialer'
                }
                onPress={() => router.push('/auto-dialer')}
                style={({ pressed }) => [
                  styles.autoDialerLaunchBtn,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.autoDialerLaunchBtnText}>
                  {hasActiveOrPausedSession
                    ? `Resume Auto Dialer (${dialerProgress.remainingCount} Remaining)`
                    : 'Start Semi-Automatic Auto Dialer'}
                </Text>
              </Pressable>
            </View>
          </View>

          {error ? (
            <View style={styles.bannerWrap}>
              <ErrorBanner
                message={error}
                actionLabel="Retry"
                onAction={() => void loadDashboard(false)}
              />
            </View>
          ) : null}

          {/* Interrupted Call Recovery Banner */}
          {dialerSession?.activeAttemptDraft ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Resume Pending Auto Dialer Call Log"
              onPress={() => router.push('/auto-dialer')}
              style={({ pressed }) => [
                styles.dialerResumeBannerWarning,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.dialerBannerTextCol}>
                <Text style={styles.dialerBannerEyebrowWarning}>
                  INTERRUPTED CALL RECOVERY
                </Text>
                <Text style={styles.dialerBannerTitle}>
                  Finish logging call for {dialerSession.activeAttemptDraft.leadName}
                </Text>
                <Text style={styles.dialerBannerSubtext}>
                  {dialerSession.activeAttemptDraft.normalizedPhone} · Tap to resume and save outcome
                </Text>
              </View>
              <Text style={styles.dialerBannerChevron}>›</Text>
            </Pressable>
          ) : null}

          {/* Calling & Follow-Up Queue Priority Cards */}
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Calling & Follow-Up Queue</Text>
            {loading && !refreshing ? (
              <ActivityIndicator size="small" color={colors.primary} />
            ) : null}
          </View>

          <View style={styles.statsRowThree}>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({
                  pathname: '/(tabs)/follow-ups',
                  params: { bucket: 'OVERDUE' },
                })
              }
              style={({ pressed }) => [
                styles.statCardCompact,
                pressed && styles.buttonPressed,
              ]}
            >
              <View
                style={[
                  styles.statTopAccent,
                  { backgroundColor: colors.danger },
                ]}
              />
              <Text style={[styles.statValue, { color: colors.danger }]}>
                {stats.overdueFollowUps}
              </Text>
              <Text style={styles.statLabel} numberOfLines={1}>
                Overdue
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({
                  pathname: '/(tabs)/follow-ups',
                  params: { bucket: 'TODAY' },
                })
              }
              style={({ pressed }) => [
                styles.statCardCompact,
                pressed && styles.buttonPressed,
              ]}
            >
              <View
                style={[
                  styles.statTopAccent,
                  { backgroundColor: colors.warning },
                ]}
              />
              <Text style={[styles.statValue, { color: colors.warning }]}>
                {stats.todayFollowUps}
              </Text>
              <Text style={styles.statLabel} numberOfLines={1}>
                Due Today
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/(tabs)/history')}
              style={({ pressed }) => [
                styles.statCardCompact,
                pressed && styles.buttonPressed,
              ]}
            >
              <View
                style={[
                  styles.statTopAccent,
                  { backgroundColor: colors.primary },
                ]}
              />
              <Text style={[styles.statValue, { color: colors.primary }]}>
                {stats.totalCallsLogged}
              </Text>
              <Text style={styles.statLabel} numberOfLines={1}>
                My Calls
              </Text>
            </Pressable>
          </View>

          {/* Admissions & Caller Earnings Summary Card */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="View My Admissions and Credited Earnings"
            onPress={() => router.push('/admissions')}
            style={({ pressed }) => [
              styles.admissionsQuickCard,
              pressed && styles.buttonPressed,
            ]}
          >
            <View style={styles.admissionsQuickHeader}>
              <View>
                <Text style={styles.admissionsQuickEyebrow}>
                  MY ADMISSIONS &amp; CREDITED AMOUNT
                </Text>
                <Text style={styles.admissionsQuickTotal}>
                  {formatInrAmount(admissionSummary?.total_caller_amount ?? '0.00')}
                </Text>
              </View>
              <View style={styles.admissionsQuickRight}>
                <View style={styles.admissionsCountBadge}>
                  <Text style={styles.admissionsCountBadgeText}>
                    {admissionSummary?.total_admissions ?? 0}{' '}
                    {admissionSummary?.total_admissions === 1
                      ? 'Admission'
                      : 'Admissions'}
                  </Text>
                </View>
                <Text style={styles.admissionsQuickLink}>View ledger ›</Text>
              </View>
            </View>
            <View style={styles.admissionsQuickFooter}>
              <Text style={styles.admissionsQuickPaid}>
                Paid: {formatInrAmount(admissionSummary?.paid_caller_amount ?? '0.00')}
              </Text>
              <Text style={styles.admissionsQuickDot}>·</Text>
              <Text style={styles.admissionsQuickPending}>
                Pending: {formatInrAmount(admissionSummary?.pending_caller_amount ?? '0.00')}
              </Text>
            </View>
          </Pressable>

          {/* Assigned Leads Summary & Interactive Pipeline Distribution */}
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Assigned Leads Summary</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/(tabs)/leads')}
            >
              <Text style={styles.viewAllLink}>Open Queue ›</Text>
            </Pressable>
          </View>

          {/* Visual Lead Pipeline Breakdown Strip */}
          {stats.totalAssigned > 0 ? (
            <View style={styles.pipelineStripCard}>
              <View style={styles.pipelineHeaderRow}>
                <Text style={styles.pipelineTitle}>Active Pipeline Distribution</Text>
                <Text style={styles.pipelineCountText}>
                  {stats.totalAssigned} total leads
                </Text>
              </View>
              <View style={styles.pipelineBarTrack}>
                {stats.newCount > 0 ? (
                  <View
                    style={[
                      styles.pipelineSegment,
                      {
                        flex: Math.max(1, stats.newCount),
                        backgroundColor: colors.primary,
                      },
                    ]}
                  />
                ) : null}
                {stats.contactedCount > 0 ? (
                  <View
                    style={[
                      styles.pipelineSegment,
                      {
                        flex: Math.max(1, stats.contactedCount),
                        backgroundColor: colors.warning,
                      },
                    ]}
                  />
                ) : null}
                {stats.interestedCount > 0 ? (
                  <View
                    style={[
                      styles.pipelineSegment,
                      {
                        flex: Math.max(1, stats.interestedCount),
                        backgroundColor: colors.success,
                      },
                    ]}
                  />
                ) : null}
              </View>
              <View style={styles.pipelineLegendRow}>
                <View style={styles.pipelineLegendItem}>
                  <View
                    style={[
                      styles.pipelineLegendDot,
                      { backgroundColor: colors.primary },
                    ]}
                  />
                  <Text style={styles.pipelineLegendText}>
                    New ({newPct}%)
                  </Text>
                </View>
                <View style={styles.pipelineLegendItem}>
                  <View
                    style={[
                      styles.pipelineLegendDot,
                      { backgroundColor: colors.warning },
                    ]}
                  />
                  <Text style={styles.pipelineLegendText}>
                    Contacted ({contactedPct}%)
                  </Text>
                </View>
                <View style={styles.pipelineLegendItem}>
                  <View
                    style={[
                      styles.pipelineLegendDot,
                      { backgroundColor: colors.success },
                    ]}
                  />
                  <Text style={styles.pipelineLegendText}>
                    Interested ({interestedPct}%)
                  </Text>
                </View>
              </View>
            </View>
          ) : null}

          <View style={styles.statsGrid}>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({ pathname: '/(tabs)/leads', params: { status: 'ALL' } })
              }
              style={({ pressed }) => [
                styles.statCard,
                { flexBasis: twoColBasis },
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.statCardHeader}>
                <Text style={styles.statValue}>{stats.totalAssigned}</Text>
                <Text style={styles.statCardArrow}>›</Text>
              </View>
              <Text style={styles.statLabel}>Total Assigned</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({ pathname: '/(tabs)/leads', params: { status: 'NEW' } })
              }
              style={({ pressed }) => [
                styles.statCard,
                { flexBasis: twoColBasis },
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.statCardHeader}>
                <Text style={[styles.statValue, { color: colors.primary }]}>
                  {stats.newCount}
                </Text>
                <Text style={[styles.statCardArrow, { color: colors.primary }]}>
                  ›
                </Text>
              </View>
              <Text style={styles.statLabel}>New Leads</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({
                  pathname: '/(tabs)/leads',
                  params: { status: 'CONTACTED' },
                })
              }
              style={({ pressed }) => [
                styles.statCard,
                { flexBasis: twoColBasis },
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.statCardHeader}>
                <Text style={[styles.statValue, { color: colors.info }]}>
                  {stats.contactedCount}
                </Text>
                <Text style={[styles.statCardArrow, { color: colors.info }]}>
                  ›
                </Text>
              </View>
              <Text style={styles.statLabel}>Contacted</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({
                  pathname: '/(tabs)/leads',
                  params: { status: 'INTERESTED' },
                })
              }
              style={({ pressed }) => [
                styles.statCard,
                { flexBasis: twoColBasis },
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.statCardHeader}>
                <Text style={[styles.statValue, { color: colors.success }]}>
                  {stats.interestedCount}
                </Text>
                <Text style={[styles.statCardArrow, { color: colors.success }]}>
                  ›
                </Text>
              </View>
              <Text style={styles.statLabel}>Interested</Text>
            </Pressable>
          </View>

          <View style={styles.quickActionRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/(tabs)/leads')}
              style={({ pressed }) => [
                styles.primaryActionBtn,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.primaryActionBtnText}>Assigned Leads</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/(tabs)/follow-ups')}
              style={({ pressed }) => [
                styles.secondaryActionBtn,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.secondaryActionBtnText}>My Follow-Ups</Text>
            </Pressable>
          </View>

          {/* Recent Assigned Leads Preview with Interactive Quick Actions */}
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Recently Updated Leads</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/(tabs)/leads')}
            >
              <Text style={styles.viewAllLink}>View All ›</Text>
            </Pressable>
          </View>

          {loading && stats.recentLeads.length === 0 ? (
            <View style={styles.emptyCard}>
              <ActivityIndicator size="small" color={colors.primary} />
              <Text style={styles.emptyCardSubtitle}>Loading assigned leads…</Text>
            </View>
          ) : stats.recentLeads.length === 0 ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyCardTitle}>No assigned leads yet</Text>
              <Text style={styles.emptyCardSubtitle}>
                Leads assigned to your account by an administrator will appear here.
              </Text>
            </View>
          ) : (
            <View style={styles.recentList}>
              {stats.recentLeads.map((lead) => (
                <View key={lead.id} style={styles.leadPreviewCard}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Open lead ${lead.name}`}
                    onPress={() =>
                      router.push({
                        pathname: '/lead-details',
                        params: { id: String(lead.id) },
                      })
                    }
                    style={({ pressed }) => [
                      styles.leadPreviewBody,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <View style={styles.leadPreviewHeader}>
                      <View style={styles.leadInitialsBadge}>
                        <Text style={styles.leadInitialsText}>
                          {getInitials(lead.name)}
                        </Text>
                      </View>
                      <View style={styles.leadHeaderTitleCol}>
                        <Text style={styles.leadPreviewName} numberOfLines={2}>
                          {lead.name}
                        </Text>
                        <Text style={styles.leadPreviewPhone}>{lead.phone}</Text>
                      </View>
                      <LeadStatusBadge status={lead.status} compact />
                    </View>

                    <View style={styles.leadPreviewFooter}>
                      <View style={styles.coursePill}>
                        <Text style={styles.leadPreviewCourse} numberOfLines={1}>
                          {lead.course_interest || 'General Enquiry'}
                        </Text>
                      </View>
                      <Text style={styles.leadPreviewTime}>
                        {formatRelativeTime(lead.updated_at || lead.created_at)}
                      </Text>
                    </View>
                  </Pressable>

                  {/* Interactive Quick Action Strip */}
                  <View style={styles.leadQuickActionsRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Quick call ${lead.name}`}
                      onPress={() => void handleQuickDial(lead)}
                      style={({ pressed }) => [
                        styles.leadQuickCallBtn,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Text style={styles.leadQuickCallText}>✆ Call</Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Log outcome for ${lead.name}`}
                      onPress={() =>
                        router.push({
                          pathname: '/log-call',
                          params: {
                            leadId: String(lead.id),
                            leadName: lead.name,
                            leadPhone: lead.phone,
                          },
                        })
                      }
                      style={({ pressed }) => [
                        styles.leadQuickActionBtn,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Text style={styles.leadQuickActionText}>Log Outcome</Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`View details for ${lead.name}`}
                      onPress={() =>
                        router.push({
                          pathname: '/lead-details',
                          params: { id: String(lead.id) },
                        })
                      }
                      style={({ pressed }) => [
                        styles.leadQuickDetailsBtn,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Text style={styles.leadQuickDetailsText}>Details ›</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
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
    scrollContent: {
      paddingTop: 12,
      paddingBottom: 112,
    },
    responsiveContainer: {
      width: '100%',
      alignSelf: 'center',
    },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 16,
      gap: 8,
    },
    brandRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      flex: 1,
    },
    appBrandText: {
      fontSize: 11.5,
      fontWeight: '800',
      letterSpacing: 1,
      color: colors.primary,
      textTransform: 'uppercase',
    },
    greetingText: {
      fontSize: 22,
      fontWeight: '800',
      color: colors.text,
      marginTop: 1,
    },
    greetingTextCompact: {
      fontSize: 19,
    },
    topActionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    themeToggleBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    themeToggleText: {
      fontSize: 16,
      color: colors.secondary,
    },
    logoutPill: {
      paddingHorizontal: 13,
      paddingVertical: 8,
      borderRadius: 999,
      backgroundColor: colors.dangerSoft,
    },
    logoutPillText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.danger,
    },
    heroDeckCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 18,
      overflow: 'hidden',
      elevation: 2,
      shadowColor: colors.shadow,
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.05,
      shadowRadius: 8,
    },
    identityCardInner: {
      padding: 16,
    },
    identityHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    avatarWrapper: {
      position: 'relative',
    },
    avatarCircle: {
      width: 52,
      height: 52,
      borderRadius: 26,
      backgroundColor: colors.primaryDark,
      alignItems: 'center',
      justifyContent: 'center',
    },
    onlineStatusDot: {
      position: 'absolute',
      bottom: 1,
      right: 1,
      width: 13,
      height: 13,
      borderRadius: 6.5,
      backgroundColor: colors.success,
      borderWidth: 2,
      borderColor: colors.surface,
    },
    avatarText: {
      color: '#FFFFFF',
      fontSize: 18,
      fontWeight: '800',
    },
    identityTextCol: {
      flex: 1,
    },
    nameBadgeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      flexWrap: 'wrap',
    },
    employeeName: {
      fontSize: 17,
      fontWeight: '700',
      color: colors.text,
      flexShrink: 1,
    },
    roleBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
    },
    roleBadgeText: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.primary,
    },
    employeeSubtext: {
      fontSize: 13,
      color: colors.secondary,
      marginTop: 2,
    },
    employeeContactText: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    profileChevron: {
      fontSize: 22,
      fontWeight: '600',
      color: colors.muted,
    },
    dialerDeckStrip: {
      backgroundColor: colors.surfaceMuted,
      borderTopWidth: 1,
      borderTopColor: colors.border,
      padding: 14,
      gap: 10,
    },
    dialerDeckMetaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    dialerDeckTitleGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      flex: 1,
    },
    dialerLiveDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    dialerDeckTitle: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.secondary,
    },
    dialerDeckCount: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
      fontVariant: ['tabular-nums'],
    },
    dialerMiniProgressTrack: {
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.border,
      overflow: 'hidden',
    },
    dialerMiniProgressFill: {
      height: '100%',
      borderRadius: 3,
      backgroundColor: colors.success,
    },
    autoDialerLaunchBtn: {
      backgroundColor: colors.success,
      borderRadius: 12,
      paddingVertical: 13,
      paddingHorizontal: 14,
      alignItems: 'center',
      justifyContent: 'center',
    },
    autoDialerLaunchBtnText: {
      color: '#FFFFFF',
      fontSize: 14,
      fontWeight: '800',
    },
    bannerWrap: {
      marginBottom: 16,
    },
    dialerResumeBanner: {
      backgroundColor: colors.accentSoft,
      borderWidth: 1,
      borderColor: colors.primary,
      borderRadius: 14,
      padding: 14,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      marginBottom: 16,
    },
    dialerResumeBannerWarning: {
      backgroundColor: colors.warningSoft,
      borderWidth: 1,
      borderColor: colors.warning,
      borderRadius: 14,
      padding: 14,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      marginBottom: 16,
    },
    dialerBannerTextCol: {
      flex: 1,
    },
    dialerBannerEyebrow: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.primary,
      letterSpacing: 0.5,
    },
    dialerBannerEyebrowWarning: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.warning,
      letterSpacing: 0.5,
    },
    dialerBannerTitle: {
      fontSize: 14.5,
      fontWeight: '800',
      color: colors.text,
      marginTop: 2,
    },
    dialerBannerSubtext: {
      fontSize: 12.5,
      color: colors.secondary,
      marginTop: 2,
    },
    dialerBannerChevron: {
      fontSize: 22,
      fontWeight: '700',
      color: colors.primary,
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 10,
      marginTop: 4,
    },
    sectionTitle: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.text,
    },
    viewAllLink: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.primary,
    },
    statsRowThree: {
      flexDirection: 'row',
      gap: 10,
      marginBottom: 18,
    },
    statCardCompact: {
      flex: 1,
      backgroundColor: colors.surface,
      borderRadius: 14,
      paddingVertical: 14,
      paddingHorizontal: 8,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      position: 'relative',
      overflow: 'hidden',
    },
    statTopAccent: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: 3.5,
    },
    pipelineStripCard: {
      backgroundColor: colors.surface,
      borderRadius: 14,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 12,
    },
    pipelineHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 8,
    },
    pipelineTitle: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.secondary,
    },
    pipelineCountText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
      fontVariant: ['tabular-nums'],
    },
    pipelineBarTrack: {
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.surfaceMuted,
      flexDirection: 'row',
      overflow: 'hidden',
      gap: 2,
    },
    pipelineSegment: {
      height: '100%',
      borderRadius: 4,
    },
    pipelineLegendRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 8,
    },
    pipelineLegendItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    pipelineLegendDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
    },
    pipelineLegendText: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.muted,
      fontVariant: ['tabular-nums'],
    },
    statsGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 10,
      marginBottom: 14,
    },
    statCard: {
      flexGrow: 1,
      backgroundColor: colors.surface,
      borderRadius: 14,
      paddingVertical: 14,
      paddingHorizontal: 14,
      borderWidth: 1,
      borderColor: colors.border,
    },
    statCardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    statCardArrow: {
      fontSize: 18,
      fontWeight: '600',
      color: colors.muted,
    },
    statValue: {
      fontSize: 22,
      fontWeight: '800',
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    statLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 4,
    },
    quickActionRow: {
      flexDirection: 'row',
      gap: 10,
      marginBottom: 20,
    },
    primaryActionBtn: {
      flex: 1,
      backgroundColor: colors.primary,
      borderRadius: 12,
      paddingVertical: 13,
      alignItems: 'center',
      justifyContent: 'center',
    },
    primaryActionBtnText: {
      color: colors.onPrimary,
      fontSize: 13.5,
      fontWeight: '700',
    },
    secondaryActionBtn: {
      flex: 1,
      backgroundColor: colors.surface,
      borderRadius: 12,
      paddingVertical: 13,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: colors.border,
    },
    secondaryActionBtnText: {
      color: colors.text,
      fontSize: 13.5,
      fontWeight: '600',
    },
    emptyCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 22,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
    },
    emptyCardTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    emptyCardSubtitle: {
      fontSize: 13,
      color: colors.muted,
      textAlign: 'center',
      marginTop: 6,
      lineHeight: 18,
    },
    recentList: {
      gap: 12,
    },
    leadPreviewCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    leadPreviewBody: {
      padding: 14,
    },
    leadPreviewHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 10,
    },
    leadInitialsBadge: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 1,
    },
    leadInitialsText: {
      fontSize: 13.5,
      fontWeight: '800',
      color: colors.primary,
    },
    leadHeaderTitleCol: {
      flex: 1,
    },
    leadPreviewName: {
      fontSize: 15.5,
      fontWeight: '700',
      color: colors.text,
    },
    leadPreviewPhone: {
      fontSize: 13.5,
      fontWeight: '600',
      color: colors.secondary,
      marginTop: 2,
      fontVariant: ['tabular-nums'],
    },
    leadPreviewFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: 10,
      gap: 8,
    },
    coursePill: {
      backgroundColor: colors.surfaceMuted,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 8,
      maxWidth: '68%',
    },
    leadPreviewCourse: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.secondary,
    },
    leadPreviewTime: {
      fontSize: 12,
      color: colors.muted,
    },
    leadQuickActionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: colors.surfaceMuted,
    },
    leadQuickCallBtn: {
      flex: 1,
      paddingVertical: 10,
      alignItems: 'center',
      justifyContent: 'center',
      borderRightWidth: StyleSheet.hairlineWidth,
      borderRightColor: colors.border,
    },
    leadQuickCallText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.success,
    },
    leadQuickActionBtn: {
      flex: 1.15,
      paddingVertical: 10,
      alignItems: 'center',
      justifyContent: 'center',
      borderRightWidth: StyleSheet.hairlineWidth,
      borderRightColor: colors.border,
    },
    leadQuickActionText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    leadQuickDetailsBtn: {
      flex: 0.9,
      paddingVertical: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    leadQuickDetailsText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    buttonPressed: {
      opacity: 0.8,
    },
    admissionsQuickCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 15,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 18,
    },
    admissionsQuickHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 10,
    },
    admissionsQuickEyebrow: {
      fontSize: 11,
      fontWeight: '700',
      letterSpacing: 0.5,
      color: colors.muted,
    },
    admissionsQuickTotal: {
      fontSize: 22,
      fontWeight: '800',
      color: colors.primary,
      marginTop: 2,
    },
    admissionsQuickRight: {
      alignItems: 'flex-end',
      gap: 6,
    },
    admissionsCountBadge: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
    },
    admissionsCountBadgeText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.primary,
    },
    admissionsQuickLink: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
    },
    admissionsQuickFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginTop: 10,
      paddingTop: 9,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    admissionsQuickPaid: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.success,
    },
    admissionsQuickDot: {
      fontSize: 12.5,
      color: colors.muted,
    },
    admissionsQuickPending: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.warning,
    },
  });
