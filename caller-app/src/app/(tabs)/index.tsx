import React, { useCallback, useRef, useState } from 'react';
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
import { PerformanceSummaryCard } from '../../components/PerformanceSummaryCard.tsx';
import { APP_NAME } from '../../constants/config.ts';
import type { AppColors } from '../../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../../context/AppThemeContext.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { useAutoDialer } from '../../context/AutoDialerContext.tsx';
import { ApiError } from '../../services/api.ts';
import {
  fetchMyAdmissionsSummary,
  formatInrAmount,
} from '../../services/admissions.ts';
import { openNativeDialer } from '../../services/dialer.ts';
import { getLastLeadMutationAt } from '../../services/leads.ts';
import {
  fetchMyRecognitionSummary,
  formatPointsCount,
} from '../../services/recognition.ts';
import { fetchEmployeeWorkspaceSummary } from '../../services/workspace.ts';
import type {
  EmployeeAdmissionsSummary,
  EmployeeLead,
  EmployeeRecognitionSummary,
} from '../../types/index.ts';
import { getDesignationBadgeTheme } from '../../utils/designation.ts';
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
  notInterestedCount: number;
  convertedCount: number;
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
  const { horizontalPadding, contentMaxWidth, isCompact } = useResponsiveLayout();

  const [stats, setStats] = useState<DashboardStats>({
    greeting: getFallbackGreeting(),
    totalAssigned: 0,
    newCount: 0,
    contactedCount: 0,
    interestedCount: 0,
    notInterestedCount: 0,
    convertedCount: 0,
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
  const [recognitionSummary, setRecognitionSummary] =
    useState<EmployeeRecognitionSummary | null>(null);
  const [serverDateYmd, setServerDateYmd] = useState<string>('');
  const [performanceRefreshSignal, setPerformanceRefreshSignal] = useState(0);
  const lastLoadedAtRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);

  const loadDashboard = useCallback(async (isPullRefresh = false) => {
    const now = Date.now();
    const hasFreshLeadMutation = getLastLeadMutationAt() > lastLoadedAtRef.current;
    if (
      !isPullRefresh &&
      !hasFreshLeadMutation &&
      lastLoadedAtRef.current > 0 &&
      now - lastLoadedAtRef.current < 15_000
    ) {
      return;
    }

    if (isPullRefresh) {
      setRefreshing(true);
    } else if (!hasLoadedOnceRef.current) {
      setLoading(true);
    }
    setError(null);

    try {
      const [summary, admissionsData, recognitionData] = await Promise.all([
        fetchEmployeeWorkspaceSummary(),
        fetchMyAdmissionsSummary().catch(() => null),
        fetchMyRecognitionSummary().catch(() => null),
      ]);

      hasLoadedOnceRef.current = true;
      lastLoadedAtRef.current = Date.now();

      if (admissionsData) {
        setAdmissionSummary(admissionsData);
      }
      if (recognitionData) {
        setRecognitionSummary(recognitionData);
      }

      if (summary.server_date) {
        setServerDateYmd(summary.server_date);
      }
      if (isPullRefresh || hasFreshLeadMutation) {
        setPerformanceRefreshSignal((n) => n + 1);
      }

      setStats({
        greeting: summary.greeting || getFallbackGreeting(),
        totalAssigned: summary.leads.total_assigned,
        newCount: summary.leads.new_count,
        contactedCount: summary.leads.contacted_count,
        interestedCount: summary.leads.interested_count,
        notInterestedCount: summary.leads.not_interested_count,
        convertedCount: summary.leads.converted_count,
        newPct: summary.leads.pipeline_percentages.new_pct,
        contactedPct: summary.leads.pipeline_percentages.contacted_pct,
        interestedPct: summary.leads.pipeline_percentages.interested_pct,
        overdueFollowUps: summary.follow_ups.overdue_count,
        todayFollowUps: summary.follow_ups.today_count,
        totalCallsLogged: summary.calls.total_calls,
        recentLeads: summary.recent_leads,
      });
    } catch (err) {
      if (err instanceof ApiError && err.isRateLimited) {
        lastLoadedAtRef.current = Date.now();
      }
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

  const displayName = user?.full_name?.trim() || user?.username || 'Caller';
  const initials = getInitials(user?.full_name, user?.username);
  const designationBadge = getDesignationBadgeTheme(
    user?.designation,
    user?.username,
    mode
  );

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
  const totalAdmissionsCount = admissionSummary?.total_admissions ?? 0;
  const totalWalletBalance = formatInrAmount(
    admissionSummary?.total_caller_amount ?? '0.00'
  );
  const paidWalletBalance = formatInrAmount(
    admissionSummary?.paid_caller_amount ?? '0.00'
  );
  const pendingWalletBalance = formatInrAmount(
    admissionSummary?.pending_caller_amount ?? '0.00'
  );
  const totalStars = recognitionSummary?.total_stars ?? 0;
  const totalPoints = recognitionSummary?.total_points ?? 0;
  const badgeTier = recognitionSummary?.badge_tier || 'Member';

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

          {/* Clean Top Bar */}
          <View style={styles.topBar}>
            <View style={styles.brandRow}>
              <BrandLogo
                size={isCompact ? 36 : 40}
                accessibilityLabel="IQRA TCS logo"
              />
              <View style={styles.brandTextCol}>
                <Text style={styles.appBrandText} numberOfLines={1}>
                  {APP_NAME}
                </Text>
                <Text
                  style={[
                    styles.greetingText,
                    isCompact && styles.greetingTextCompact,
                  ]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.82}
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

          {/* Employee Profile, Wallet & Auto Dialer Hero Card */}
          <View style={styles.heroCard}>
            {/* Profile Identity Row (clean — no phone/email clutter) */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open employee account profile"
              onPress={() => router.push('/(tabs)/account')}
              style={({ pressed }) => [
                styles.profileHeaderPress,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.avatarWrapper}>
                <View style={styles.avatarCircle}>
                  <Text style={styles.avatarText}>{initials}</Text>
                </View>
                <View style={styles.onlineStatusDot} />
              </View>

              <View style={styles.identityTextCol}>
                <Text style={styles.employeeName} numberOfLines={1}>
                  {displayName}
                </Text>
                <View style={styles.roleSubRow}>
                  <View
                    style={[
                      styles.designationBadge,
                      {
                        backgroundColor: designationBadge.bg,
                        borderColor: designationBadge.border,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.designationDot,
                        { backgroundColor: designationBadge.dot },
                      ]}
                    />
                    <Text
                      style={[
                        styles.designationBadgeText,
                        { color: designationBadge.text },
                      ]}
                      numberOfLines={1}
                    >
                      {designationBadge.label}
                    </Text>
                  </View>
                </View>
              </View>

              <Text style={styles.profileChevron}>›</Text>
            </Pressable>

            {/* Wallet & Recognition Summary Strip (replaces phone/email) */}
            <View style={styles.walletStrip}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Admission Wallet"
                onPress={() => router.push('/admissions')}
                style={({ pressed }) => [
                  styles.walletTile,
                  pressed && styles.buttonPressed,
                ]}
              >
                <View style={styles.walletTileTop}>
                  <Text style={styles.walletTileEyebrow} numberOfLines={1}>
                    ADMISSION WALLET
                  </Text>
                  <Text style={styles.walletTileArrow}>›</Text>
                </View>
                <View style={styles.walletValueRow}>
                  <Text
                    style={[styles.walletTileValue, { color: colors.primary }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.72}
                  >
                    {totalWalletBalance}
                  </Text>
                </View>
                <Text style={styles.walletTileSub} numberOfLines={1}>
                  {totalAdmissionsCount}{' '}
                  {totalAdmissionsCount === 1 ? 'Admission' : 'Admissions'}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Stars and Points"
                onPress={() => router.push('/recognition')}
                style={({ pressed }) => [
                  styles.walletTile,
                  pressed && styles.buttonPressed,
                ]}
              >
                <View style={styles.walletTileTop}>
                  <Text style={styles.walletTileEyebrow} numberOfLines={1}>
                    POINTS &amp; STARS
                  </Text>
                  <Text style={styles.walletTileArrow}>›</Text>
                </View>
                <View style={styles.walletValueRow}>
                  <Text
                    style={[styles.walletTileValue, styles.walletPointsValue, { color: colors.text }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.72}
                  >
                    {formatPointsCount(totalPoints)}
                  </Text>
                  <View style={styles.starInlinePill}>
                    <Text style={styles.starInlineText}>★ {totalStars}</Text>
                  </View>
                </View>
                <Text style={styles.walletTileSub} numberOfLines={1}>
                  {badgeTier}
                </Text>
              </Pressable>
            </View>

            {/* Integrated Auto Dialer Launch Footer */}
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
                  <Text style={styles.dialerDeckTitle} numberOfLines={1}>
                    {hasActiveOrPausedSession
                      ? `Auto Dialer ${dialerSession?.status === 'paused' ? 'Paused' : 'Active'}`
                      : 'Auto Dialer'}
                  </Text>
                </View>
                <View style={styles.dialerCountPill}>
                  <Text style={styles.dialerDeckCount} numberOfLines={1}>
                    {hasActiveOrPausedSession
                      ? `${dialerProgress.completedCount}/${dialerProgress.totalQueued} Done`
                      : `${stats.newCount} Pending`}
                  </Text>
                </View>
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
                <Text style={styles.autoDialerLaunchBtnText} numberOfLines={1}>
                  {hasActiveOrPausedSession
                    ? `Resume Auto Dialer (${dialerProgress.remainingCount} Left)`
                    : 'Start Auto Dialer'}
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
                  PENDING CALL LOG
                </Text>
                <Text style={styles.dialerBannerTitle} numberOfLines={1}>
                  Finish logging call for {dialerSession.activeAttemptDraft.leadName}
                </Text>
                <Text style={styles.dialerBannerSubtext} numberOfLines={1}>
                  {dialerSession.activeAttemptDraft.normalizedPhone} · Tap to save outcome
                </Text>
              </View>
              <Text style={styles.dialerBannerChevron}>›</Text>
            </Pressable>
          ) : null}

          {/* Today's Calling & Follow-Up Queue */}
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Calling &amp; Follow-Up Queue</Text>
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

          {/* Interactive Caller Performance Widget (Today / Yesterday / Last 7d / Custom) */}
          <PerformanceSummaryCard
            refreshSignal={performanceRefreshSignal}
            serverDateYmd={serverDateYmd || undefined}
          />

          {/* Quick Access: Institute Fee Structure Directory */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open Institute Fee Structure"
            onPress={() => router.push('/fee-structure')}
            style={({ pressed }) => [
              styles.feeDirectoryCard,
              pressed && styles.buttonPressed,
            ]}
          >
            <View style={styles.feeDirectoryIconBox}>
              <Text style={styles.feeDirectoryIconText}>₹</Text>
            </View>
            <View style={styles.feeDirectoryTextCol}>
              <Text style={styles.feeDirectoryTitle} numberOfLines={1}>
                Institute Fee Structure
              </Text>
              <Text style={styles.feeDirectorySubtitle} numberOfLines={2}>
                View all partner institutes, available courses &amp; course-wise fees anytime
              </Text>
            </View>
            <View style={styles.paymentLedgerPill}>
              <Text style={styles.paymentLedgerPillText}>Explore ›</Text>
            </View>
          </Pressable>

          {/* Responsive Admission Payments Breakdown Card */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="View My Admissions Payment Ledger"
            onPress={() => router.push('/admissions')}
            style={({ pressed }) => [
              styles.paymentCard,
              pressed && styles.buttonPressed,
            ]}
          >
            <View style={styles.paymentHeaderRow}>
              <View style={styles.paymentTitleCol}>
                <Text style={styles.paymentCardTitle} numberOfLines={1}>
                  Admission Payments
                </Text>
                <Text style={styles.paymentCardSubtitle} numberOfLines={1}>
                  {totalAdmissionsCount}{' '}
                  {totalAdmissionsCount === 1
                    ? 'confirmed admission'
                    : 'confirmed admissions'}
                </Text>
              </View>
              <View style={styles.paymentLedgerPill}>
                <Text style={styles.paymentLedgerPillText}>Ledger ›</Text>
              </View>
            </View>

            <View style={styles.paymentGrid}>
              <View style={styles.paymentMetricTile}>
                <Text style={styles.paymentMetricLabel} numberOfLines={1}>
                  Credited
                </Text>
                <Text
                  style={[styles.paymentMetricValue, { color: colors.primary }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {totalWalletBalance}
                </Text>
              </View>

              <View style={styles.paymentMetricTile}>
                <Text style={styles.paymentMetricLabel} numberOfLines={1}>
                  Paid ({admissionSummary?.paid_count ?? 0})
                </Text>
                <Text
                  style={[styles.paymentMetricValue, { color: colors.success }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {paidWalletBalance}
                </Text>
              </View>

              <View style={styles.paymentMetricTile}>
                <Text style={styles.paymentMetricLabel} numberOfLines={1}>
                  Pending ({admissionSummary?.pending_count ?? 0})
                </Text>
                <Text
                  style={[styles.paymentMetricValue, { color: colors.warning }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                >
                  {pendingWalletBalance}
                </Text>
              </View>
            </View>
          </Pressable>

          {/* Assigned Leads Summary */}
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Assigned Leads</Text>
            <View style={styles.sectionHeaderActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Add External Lead"
                onPress={() => router.push('/add-lead')}
                style={({ pressed }) => [
                  styles.addLeadInlinePill,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.addLeadInlinePillText}>+ Add Lead</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/(tabs)/leads')}
              >
                <Text style={styles.viewAllLink}>Open Queue ›</Text>
              </Pressable>
            </View>
          </View>

          {stats.totalAssigned > 0 ? (
            <View style={styles.pipelineStripCard}>
              <View style={styles.pipelineHeaderRow}>
                <Text style={styles.pipelineTitle}>Pipeline Distribution</Text>
                <Text style={styles.pipelineCountText}>
                  {stats.totalAssigned} total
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
                    New {newPct}%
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
                    Contacted {contactedPct}%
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
                    Interested {interestedPct}%
                  </Text>
                </View>
              </View>
            </View>
          ) : null}

          {/* Clean 2x2 Responsive Lead Summary Cards */}
          <View style={styles.leadGridWrap}>
            <View style={styles.leadGridRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/(tabs)/leads')}
                style={({ pressed }) => [
                  styles.statCard,
                  pressed && styles.buttonPressed,
                ]}
              >
                <View style={styles.statCardHeader}>
                  <Text style={styles.statValue}>{stats.totalAssigned}</Text>
                  <Text style={styles.statCardArrow}>›</Text>
                </View>
                <Text style={styles.statLabel} numberOfLines={1}>
                  Total Assigned
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/(tabs)/leads')}
                style={({ pressed }) => [
                  styles.statCard,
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
                <Text style={styles.statLabel} numberOfLines={1}>
                  New Leads
                </Text>
              </Pressable>
            </View>

            <View style={styles.leadGridRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/(tabs)/leads')}
                style={({ pressed }) => [
                  styles.statCard,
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
                <Text style={styles.statLabel} numberOfLines={1}>
                  Contacted
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/(tabs)/leads')}
                style={({ pressed }) => [
                  styles.statCard,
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
                <Text style={styles.statLabel} numberOfLines={1}>
                  Interested
                </Text>
              </Pressable>
            </View>

            {stats.notInterestedCount > 0 || stats.convertedCount > 0 ? (
              <View style={styles.closedLeadsFooterRow}>
                <Text style={styles.closedLeadsFooterText}>
                  Not Interested: {stats.notInterestedCount} · Converted:{' '}
                  {stats.convertedCount}
                </Text>
              </View>
            ) : null}
          </View>

          {/* Recently Updated Leads */}
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Recent Leads</Text>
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
                        <Text style={styles.leadPreviewName} numberOfLines={1}>
                          {lead.name}
                        </Text>
                        <Text style={styles.leadPreviewPhone} numberOfLines={1}>
                          {lead.phone}
                        </Text>
                      </View>
                      <LeadStatusBadge status={lead.status} compact />
                    </View>

                    <View style={styles.leadPreviewFooter}>
                      <View style={styles.leadPreviewPillsRow}>
                        {lead.is_external ? (
                          <View style={styles.externalLeadPill}>
                            <Text style={styles.externalLeadPillText}>External</Text>
                          </View>
                        ) : null}
                        <View style={styles.coursePill}>
                          <Text style={styles.leadPreviewCourse} numberOfLines={1}>
                            {lead.course_interest || 'General Enquiry'}
                          </Text>
                        </View>
                      </View>
                      <Text style={styles.leadPreviewTime}>
                        {formatRelativeTime(lead.updated_at || lead.created_at)}
                      </Text>
                    </View>
                  </Pressable>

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
      paddingTop: 10,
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
      marginBottom: 14,
      gap: 10,
    },
    brandRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      flex: 1,
      minWidth: 0,
    },
    brandTextCol: {
      flex: 1,
      minWidth: 0,
    },
    appBrandText: {
      fontSize: 10.5,
      fontWeight: '800',
      letterSpacing: 1,
      color: colors.primary,
      textTransform: 'uppercase',
    },
    greetingText: {
      fontSize: 20,
      fontWeight: '800',
      color: colors.text,
      marginTop: 1,
    },
    greetingTextCompact: {
      fontSize: 18,
    },
    topActionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      flexShrink: 0,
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
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 999,
      backgroundColor: colors.dangerSoft,
    },
    logoutPillText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.danger,
    },
    heroCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 18,
      overflow: 'hidden',
    },
    profileHeaderPress: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 16,
      paddingTop: 15,
      paddingBottom: 13,
    },
    avatarWrapper: {
      position: 'relative',
      flexShrink: 0,
    },
    avatarCircle: {
      width: 46,
      height: 46,
      borderRadius: 23,
      backgroundColor: colors.primaryDark,
      alignItems: 'center',
      justifyContent: 'center',
    },
    onlineStatusDot: {
      position: 'absolute',
      bottom: 0,
      right: 0,
      width: 12,
      height: 12,
      borderRadius: 6,
      backgroundColor: colors.success,
      borderWidth: 2,
      borderColor: colors.surface,
    },
    avatarText: {
      color: '#FFFFFF',
      fontSize: 16.5,
      fontWeight: '800',
    },
    identityTextCol: {
      flex: 1,
      minWidth: 0,
    },
    roleSubRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      marginTop: 4,
      flexWrap: 'wrap',
    },
    employeeName: {
      fontSize: 16.5,
      fontWeight: '800',
      color: colors.text,
    },
    designationBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 3.5,
      borderRadius: 999,
      borderWidth: 1,
      maxWidth: '100%',
    },
    designationDot: {
      width: 6.5,
      height: 6.5,
      borderRadius: 3.5,
      flexShrink: 0,
    },
    designationBadgeText: {
      fontSize: 11.5,
      fontWeight: '700',
      letterSpacing: 0.2,
      flexShrink: 1,
    },
    profileChevron: {
      fontSize: 20,
      fontWeight: '600',
      color: colors.muted,
      flexShrink: 0,
    },
    walletStrip: {
      flexDirection: 'row',
      gap: 10,
      paddingHorizontal: 14,
      paddingBottom: 14,
    },
    walletTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 13,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    walletTileTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 4,
    },
    walletTileEyebrow: {
      flex: 1,
      minWidth: 0,
      fontSize: 10,
      fontWeight: '800',
      letterSpacing: 0.45,
      color: colors.muted,
    },
    walletTileArrow: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.muted,
      flexShrink: 0,
    },
    walletValueRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginTop: 5,
      minHeight: 24,
    },
    walletTileValue: {
      fontSize: 17.5,
      fontWeight: '800',
      fontVariant: ['tabular-nums'],
    },
    walletPointsValue: {
      flexShrink: 1,
      minWidth: 0,
    },
    starInlinePill: {
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 999,
      flexShrink: 0,
    },
    starInlineText: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.warning,
      fontVariant: ['tabular-nums'],
    },
    walletTileSub: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.secondary,
      marginTop: 3,
    },
    dialerDeckStrip: {
      backgroundColor: colors.surfaceMuted,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingHorizontal: 14,
      paddingVertical: 12,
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
      minWidth: 0,
    },
    dialerLiveDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      flexShrink: 0,
    },
    dialerDeckTitle: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
      flexShrink: 1,
    },
    dialerCountPill: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 9,
      paddingVertical: 3,
      borderRadius: 999,
      flexShrink: 0,
    },
    dialerDeckCount: {
      fontSize: 11.5,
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
      paddingVertical: 12,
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
      marginBottom: 14,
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
      minWidth: 0,
    },
    dialerBannerEyebrowWarning: {
      fontSize: 10.5,
      fontWeight: '800',
      color: colors.warning,
      letterSpacing: 0.5,
    },
    dialerBannerTitle: {
      fontSize: 14,
      fontWeight: '800',
      color: colors.text,
      marginTop: 2,
    },
    dialerBannerSubtext: {
      fontSize: 12,
      color: colors.secondary,
      marginTop: 2,
    },
    dialerBannerChevron: {
      fontSize: 20,
      fontWeight: '700',
      color: colors.warning,
      flexShrink: 0,
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 10,
      marginTop: 2,
      gap: 8,
    },
    sectionTitle: {
      flex: 1,
      minWidth: 0,
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
    },
    viewAllLink: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.primary,
      flexShrink: 0,
    },
    statsRowThree: {
      flexDirection: 'row',
      gap: 10,
      marginBottom: 18,
    },
    statCardCompact: {
      flex: 1,
      minWidth: 0,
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
    paymentCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 15,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 18,
    },
    paymentHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      marginBottom: 12,
    },
    paymentTitleCol: {
      flex: 1,
      minWidth: 0,
    },
    paymentCardTitle: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.text,
    },
    paymentCardSubtitle: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
      fontWeight: '500',
    },
    paymentLedgerPill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: 999,
      flexShrink: 0,
    },
    paymentLedgerPillText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
    },
    paymentGrid: {
      flexDirection: 'row',
      gap: 8,
    },
    paymentMetricTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      paddingVertical: 10,
      paddingHorizontal: 8,
      alignItems: 'center',
    },
    paymentMetricLabel: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    paymentMetricValue: {
      fontSize: 15.5,
      fontWeight: '800',
      marginTop: 4,
      fontVariant: ['tabular-nums'],
    },
    pipelineStripCard: {
      backgroundColor: colors.surface,
      borderRadius: 14,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 10,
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
    leadGridWrap: {
      gap: 10,
      marginBottom: 18,
    },
    leadGridRow: {
      flexDirection: 'row',
      gap: 10,
    },
    statCard: {
      flex: 1,
      minWidth: 0,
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
    emptyCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 20,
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
      marginTop: 5,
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
      flexShrink: 0,
    },
    leadInitialsText: {
      fontSize: 13.5,
      fontWeight: '800',
      color: colors.primary,
    },
    leadHeaderTitleCol: {
      flex: 1,
      minWidth: 0,
    },
    leadPreviewName: {
      fontSize: 15.5,
      fontWeight: '700',
      color: colors.text,
    },
    leadPreviewPhone: {
      fontSize: 13,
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
    sectionHeaderActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      flexShrink: 0,
    },
    addLeadInlinePill: {
      backgroundColor: colors.successSoft,
      paddingHorizontal: 10,
      paddingVertical: 4.5,
      borderRadius: 999,
    },
    addLeadInlinePillText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.success,
    },
    leadPreviewPillsRow: {
      flexDirection: 'row',
      alignItems: 'center',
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
    coursePill: {
      backgroundColor: colors.surfaceMuted,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 8,
      flexShrink: 1,
      minWidth: 0,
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
    closedLeadsFooterRow: {
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: colors.surfaceMuted,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
      alignItems: 'center',
    },
    closedLeadsFooterText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    buttonPressed: {
      opacity: 0.8,
    },
    feeDirectoryCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 16,
    },
    feeDirectoryIconBox: {
      width: 42,
      height: 42,
      borderRadius: 12,
      backgroundColor: colors.successSoft,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    feeDirectoryIconText: {
      fontSize: 20,
      fontWeight: '800',
      color: colors.success,
    },
    feeDirectoryTextCol: {
      flex: 1,
      minWidth: 0,
    },
    feeDirectoryTitle: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.text,
    },
    feeDirectorySubtitle: {
      fontSize: 12,
      lineHeight: 16.5,
      color: colors.muted,
      marginTop: 2,
    },
  });
