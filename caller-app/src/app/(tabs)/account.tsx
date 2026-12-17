import React, { useCallback, useRef, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AppUpdateCard } from '../../components/AppUpdateCard.tsx';
import { BrandLogo } from '../../components/BrandLogo.tsx';
import { APP_NAME, APP_VERSION } from '../../constants/config.ts';
import {
  SUPPORT_EMAIL_CONTACTS,
  type SupportEmailContact,
} from '../../constants/support.ts';
import type { AppColors } from '../../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../../context/AppThemeContext.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import {
  fetchMyAdmissionsSummary,
  formatInrAmount,
} from '../../services/admissions.ts';
import { formatRoleDisplay } from '../../services/auth.ts';
import { fetchPeerAppreciationStatus } from '../../services/peerAppreciation.ts';
import {
  fetchMyRecognitionSummary,
  formatPointsCount,
} from '../../services/recognition.ts';
import {
  getRecordingSyncSnapshot,
  type RecordingSyncSnapshot,
} from '../../services/recordingSyncEngine.ts';
import type {
  EmployeeAdmissionsSummary,
  EmployeeRecognitionSummary,
  PeerAppreciationStatusResponse,
} from '../../types/index.ts';
import {
  formatDateTime,
  formatShortDate,
  getInitials,
} from '../../utils/format.ts';
import { useResponsiveLayout } from '../../utils/responsive.ts';
import { openSupportEmailInGmail } from '../../utils/supportEmail.ts';

function ProfileDetailRow({
  label,
  value,
  colors,
  isLast = false,
}: {
  label: string;
  value: string;
  colors: AppColors;
  isLast?: boolean;
}) {
  return (
    <View
      style={[
        detailStyles.row,
        !isLast && {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: colors.border,
        },
      ]}
    >
      <Text style={[detailStyles.label, { color: colors.muted }]}>{label}</Text>
      <Text style={[detailStyles.value, { color: colors.text }]} selectable>
        {value || '—'}
      </Text>
    </View>
  );
}

const detailStyles = StyleSheet.create({
  row: {
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  label: {
    fontSize: 13.5,
    fontWeight: '600',
    flexShrink: 1,
    maxWidth: '46%',
  },
  value: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'right',
  },
});

export default function EmployeeAccountScreen() {
  const styles = useAppStyles(createStyles);
  const { colors, mode, toggleTheme } = useAppTheme();
  const { user, refreshProfile, signOut } = useAuth();
  const { horizontalPadding, contentMaxWidth, isCompact } =
    useResponsiveLayout();

  const [refreshing, setRefreshing] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [peerStatus, setPeerStatus] =
    useState<PeerAppreciationStatusResponse | null>(null);
  const [admissionSummary, setAdmissionSummary] =
    useState<EmployeeAdmissionsSummary | null>(null);
  const [recognitionSummary, setRecognitionSummary] =
    useState<EmployeeRecognitionSummary | null>(null);
  const [recordingSnapshot, setRecordingSnapshot] =
    useState<RecordingSyncSnapshot | null>(null);
  const lastFetchedAtRef = useRef(0);

  const loadPeerStatus = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && lastFetchedAtRef.current > 0 && now - lastFetchedAtRef.current < 15_000) {
      return;
    }
    try {
      const [peerData, admData, recogData, recSnap] = await Promise.all([
        fetchPeerAppreciationStatus().catch(() => null),
        fetchMyAdmissionsSummary().catch(() => null),
        fetchMyRecognitionSummary().catch(() => null),
        user?.id ? getRecordingSyncSnapshot(user.id).catch(() => null) : Promise.resolve(null),
      ]);
      lastFetchedAtRef.current = Date.now();
      if (peerData) setPeerStatus(peerData);
      if (admData) setAdmissionSummary(admData);
      if (recogData) setRecognitionSummary(recogData);
      if (recSnap) setRecordingSnapshot(recSnap);
    } catch {
      // Ignore silent load errors on Account tab
    }
  }, [user?.id]);

  useFocusEffect(
    useCallback(() => {
      void loadPeerStatus(false);
    }, [loadPeerStatus])
  );

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshProfile(), loadPeerStatus(true)]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleSupportEmailPress = async (contact: SupportEmailContact) => {
    const bodyLines = [
      `Caller: ${user?.full_name?.trim() || user?.username || 'Caller'} (@${user?.username || 'unknown'})`,
      `App Version: ${APP_NAME} v${APP_VERSION}`,
      '',
      'Please describe your query below:',
      '',
    ];
    const result = await openSupportEmailInGmail({
      email: contact.email,
      subject: contact.defaultSubject,
      body: bodyLines.join('\n'),
    });

    if (!result.opened) {
      if (result.reason === 'not_configured') {
        Alert.alert(
          'Support Email Pending',
          `${contact.title} email has not been configured yet.`
        );
      } else {
        Alert.alert(
          'Could Not Open Gmail',
          `Please ensure Gmail or an email app is installed and contact ${contact.email}.`
        );
      }
    }
  };

  const handleSignOut = () => {
    Alert.alert(
      'Sign Out',
      'Are you sure you want to sign out of your IQRA TCS account?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Sign Out',
          style: 'destructive',
          onPress: () => {
            setSigningOut(true);
            void signOut()
              .then(() => {
                router.replace('/login');
              })
              .finally(() => {
                setSigningOut(false);
              });
          },
        },
      ]
    );
  };

  const displayName = user?.full_name?.trim() || user?.username || 'Employee';
  const initials = getInitials(user?.full_name, user?.username);

  const peerProgressRatio =
    peerStatus && peerStatus.total_eligible_peers > 0
      ? Math.min(
          1,
          peerStatus.completed_count / peerStatus.total_eligible_peers
        )
      : 0;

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
            onRefresh={() => void handleRefresh()}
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
          <Text
            style={[
              styles.screenTitle,
              isCompact && styles.screenTitleCompact,
            ]}
          >
            My Account
          </Text>

          {/* Identity Hero Card */}
          <View style={styles.profileCard}>
            <View style={styles.avatarRing}>
              <View style={styles.avatarLarge}>
                <Text style={styles.avatarLargeText}>{initials}</Text>
              </View>
              <View style={styles.onlineIndicatorDot} />
            </View>
            <Text style={styles.profileName}>{displayName}</Text>
            <Text style={styles.profileUsername}>
              @{user?.username}
              {user?.designation ? ` · ${user.designation}` : ''}
            </Text>
            <View style={styles.badgesRow}>
              <View style={styles.rolePill}>
                <Text style={styles.rolePillText}>
                  {formatRoleDisplay(user?.role)}
                </Text>
              </View>
              <View style={styles.activePill}>
                <View style={styles.activeDot} />
                <Text style={styles.activePillText}>
                  {user?.is_active ? 'Active' : 'Inactive'}
                </Text>
              </View>
            </View>

            {/* Profile Hero Stars & Points Strip */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="View Stars and Points Recognition"
              onPress={() => router.push('/recognition')}
              style={({ pressed }) => [
                styles.profileAwardsStrip,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.profileStarPill}>
                <Text style={styles.profileStarPillText}>
                  ★ {recognitionSummary?.total_stars ?? 0}{' '}
                  {recognitionSummary?.total_stars === 1 ? 'Star' : 'Stars'}
                </Text>
              </View>
              <View style={styles.profilePointsPill}>
                <Text style={styles.profilePointsPillText}>
                  {formatPointsCount(recognitionSummary?.total_points ?? 0)}
                </Text>
              </View>
            </Pressable>
          </View>

          {/* Admin Stars & Points Recognition Card */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionHeaderWithBadge}>
              <Text style={styles.sectionCardTitleNoMargin}>
                Stars &amp; Points Recognition
              </Text>
              <View style={styles.starTierPill}>
                <Text style={styles.starTierPillText}>
                  {recognitionSummary?.badge_tier ?? 'New Member'}
                </Text>
              </View>
            </View>

            <View style={styles.peerHighlightGrid}>
              <View style={styles.peerHighlightTile}>
                <Text style={[styles.peerHighlightValue, { color: colors.warning }]}>
                  ★ {recognitionSummary?.total_stars ?? 0}
                </Text>
                <Text style={styles.peerHighlightLabel}>Total Stars</Text>
              </View>
              <View style={styles.peerHighlightTile}>
                <Text style={styles.peerHighlightValue}>
                  {formatPointsCount(recognitionSummary?.total_points ?? 0)}
                </Text>
                <Text style={styles.peerHighlightLabel}>Total Points</Text>
              </View>
            </View>

            <ProfileDetailRow
              label="This Month (IST)"
              value={`★ ${recognitionSummary?.this_month_stars ?? 0} · ${formatPointsCount(recognitionSummary?.this_month_points ?? 0)}`}
              colors={colors}
            />

            {recognitionSummary?.recent_awards?.[0] ? (
              <ProfileDetailRow
                label="Latest Recognition"
                value={
                  recognitionSummary.recent_awards[0].title ||
                  recognitionSummary.recent_awards[0].reason ||
                  recognitionSummary.recent_awards[0].category_display
                }
                colors={colors}
              />
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open Stars and Points History"
              onPress={() => router.push('/recognition')}
              style={({ pressed }) => [
                styles.actionRowButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.flexOne}>
                <Text style={styles.preferenceTitle}>
                  View Stars &amp; Points History
                </Text>
                <Text style={styles.preferenceSubtext}>
                  {recognitionSummary?.awards_count ?? 0} admin recognition{' '}
                  {recognitionSummary?.awards_count === 1 ? 'award' : 'awards'} received
                </Text>
              </View>
              <Text style={styles.chevronText}>›</Text>
            </Pressable>
          </View>

          {/* My Admissions & Credited Payouts Card */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionHeaderWithBadge}>
              <Text style={styles.sectionCardTitleNoMargin}>
                Admissions &amp; Incentives
              </Text>
              <View style={styles.cyclePill}>
                <Text style={styles.cyclePillText}>
                  {admissionSummary?.total_admissions ?? 0} Confirmed
                </Text>
              </View>
            </View>

            <View style={styles.peerHighlightGrid}>
              <View style={styles.peerHighlightTile}>
                <Text style={styles.peerHighlightValue}>
                  {formatInrAmount(admissionSummary?.total_caller_amount ?? '0.00')}
                </Text>
                <Text style={styles.peerHighlightLabel}>Total Credited</Text>
              </View>
              <View style={styles.peerHighlightTile}>
                <Text style={[styles.peerHighlightValue, { color: colors.success }]}>
                  {formatInrAmount(admissionSummary?.paid_caller_amount ?? '0.00')}
                </Text>
                <Text style={styles.peerHighlightLabel}>
                  Paid ({admissionSummary?.paid_count ?? 0})
                </Text>
              </View>
            </View>

            <ProfileDetailRow
              label="Pending Payout"
              value={`${formatInrAmount(admissionSummary?.pending_caller_amount ?? '0.00')} (${admissionSummary?.pending_count ?? 0})`}
              colors={colors}
            />

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open My Admissions Ledger"
              onPress={() => router.push('/admissions')}
              style={({ pressed }) => [
                styles.actionRowButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.flexOne}>
                <Text style={styles.preferenceTitle}>
                  View My Admissions &amp; Payouts
                </Text>
                <Text style={styles.preferenceSubtext}>
                  Verified student admissions credited to your account
                </Text>
              </View>
              <Text style={styles.chevronText}>›</Text>
            </Pressable>
          </View>

          {/* Monthly Peer Appreciation Interactive Summary Card */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionHeaderWithBadge}>
              <Text style={styles.sectionCardTitleNoMargin}>
                Monthly Peer Appreciation
              </Text>
              {peerStatus?.month_label ? (
                <View style={styles.cyclePill}>
                  <Text style={styles.cyclePillText}>
                    {peerStatus.month_label}
                  </Text>
                </View>
              ) : null}
            </View>

            <View style={styles.peerHighlightGrid}>
              <View style={styles.peerHighlightTile}>
                <Text style={styles.peerHighlightValue}>
                  {peerStatus
                    ? peerStatus.received_appreciation.average_score !== null
                      ? `${peerStatus.received_appreciation.average_score.toFixed(1)} / 10`
                      : '—'
                    : '…'}
                </Text>
                <Text style={styles.peerHighlightLabel}>
                  Received Avg ({peerStatus?.received_appreciation.review_count ?? 0}{' '}
                  {peerStatus?.received_appreciation.review_count === 1
                    ? 'review'
                    : 'reviews'})
                </Text>
              </View>

              <View style={styles.peerHighlightTile}>
                <Text
                  style={[
                    styles.peerHighlightValue,
                    {
                      color: peerStatus?.is_completed
                        ? colors.success
                        : colors.primary,
                    },
                  ]}
                >
                  {peerStatus
                    ? `${peerStatus.completed_count} / ${peerStatus.total_eligible_peers}`
                    : '…'}
                </Text>
                <Text style={styles.peerHighlightLabel}>
                  {peerStatus?.is_completed
                    ? 'Cycle Completed'
                    : `${peerStatus?.remaining_count ?? 0} Pending`}
                </Text>
              </View>
            </View>

            {peerStatus && peerStatus.total_eligible_peers > 0 ? (
              <View style={styles.peerProgressTrack}>
                <View
                  style={[
                    styles.peerProgressFill,
                    {
                      width: `${Math.round(peerProgressRatio * 100)}%`,
                      backgroundColor: peerStatus.is_completed
                        ? colors.success
                        : colors.primary,
                    },
                  ]}
                />
              </View>
            ) : null}

            <ProfileDetailRow
              label="Current Review Cycle"
              value={peerStatus?.month_label || peerStatus?.month || 'Loading…'}
              colors={colors}
            />
            <ProfileDetailRow
              label="Completion Status"
              value={
                peerStatus
                  ? peerStatus.is_completed
                    ? `Completed (${peerStatus.completed_count}/${peerStatus.total_eligible_peers})`
                    : `${peerStatus.remaining_count} of ${peerStatus.total_eligible_peers} remaining`
                  : 'Loading…'
              }
              colors={colors}
            />
            <ProfileDetailRow
              label="Given Reviews"
              value={
                peerStatus ? `${peerStatus.completed_count} submitted` : '—'
              }
              colors={colors}
            />

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open Peer Appreciation Screen"
              onPress={() => router.push('/peer-appreciation')}
              style={({ pressed }) => [
                styles.actionRowButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.flexOne}>
                <Text style={styles.preferenceTitle}>
                  {peerStatus?.has_pending
                    ? 'Complete Monthly Peer Appreciation'
                    : 'View Peer Appreciation Details'}
                </Text>
                <Text style={styles.preferenceSubtext}>
                  Rate Collaboration & Support (1–10) · Aggregate received summary
                </Text>
              </View>
              <Text style={styles.chevronText}>›</Text>
            </Pressable>
          </View>

          {/* Employee Information */}
          <View style={styles.sectionCard}>
            <Text style={styles.sectionCardTitle}>Profile Information</Text>
            <ProfileDetailRow
              label="Full Name"
              value={user?.full_name || '—'}
              colors={colors}
            />
            <ProfileDetailRow
              label="Username"
              value={user?.username || '—'}
              colors={colors}
            />
            <ProfileDetailRow
              label="Role"
              value={formatRoleDisplay(user?.role)}
              colors={colors}
            />
            <ProfileDetailRow
              label="Designation"
              value={user?.designation || 'Not specified'}
              colors={colors}
            />
            <ProfileDetailRow
              label="Phone"
              value={user?.phone || 'Not provided'}
              colors={colors}
            />
            <ProfileDetailRow
              label="Email"
              value={user?.email || 'Not provided'}
              colors={colors}
            />
            <ProfileDetailRow
              label="Joined"
              value={formatShortDate(user?.date_joined)}
              colors={colors}
            />
            <ProfileDetailRow
              label="Last Sign-In"
              value={formatDateTime(user?.last_login)}
              colors={colors}
              isLast
            />
          </View>

          {/* Preferences & Security */}
          <View style={styles.sectionCard}>
            <Text style={styles.sectionCardTitle}>Security & Preferences</Text>

            <View style={styles.preferenceRow}>
              <View style={styles.flexOne}>
                <Text style={styles.preferenceTitle}>Dark Mode</Text>
                <Text style={styles.preferenceSubtext}>
                  Current theme: {mode === 'dark' ? 'Dark' : 'Light'}
                </Text>
              </View>
              <Switch
                value={mode === 'dark'}
                onValueChange={toggleTheme}
                trackColor={{ false: colors.border, true: colors.primary }}
              />
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open Institute Fee Structure"
              onPress={() => router.push('/fee-structure')}
              style={({ pressed }) => [
                styles.actionRowButton,
                styles.actionRowDivider,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.flexOne}>
                <Text style={styles.preferenceTitle}>
                  Institute Fee Structure
                </Text>
                <Text style={styles.preferenceSubtext}>
                  Browse all partner institutes, courses &amp; fee structures
                </Text>
              </View>
              <Text style={styles.chevronText}>›</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open Call Recording Sync Settings"
              onPress={() => router.push('/recording-sync')}
              style={({ pressed }) => [
                styles.actionRowButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.flexOne}>
                <Text style={styles.preferenceTitle}>
                  Call Recording Sync &amp; Storage
                </Text>
                <Text style={styles.preferenceSubtext}>
                  {recordingSnapshot
                    ? recordingSnapshot.pendingCleanupUris.length > 0
                      ? `${recordingSnapshot.pendingCleanupUris.length} synced file(s) ready to free from phone storage`
                      : recordingSnapshot.folderGranted && recordingSnapshot.folderWritable
                        ? 'Auto-sync & silent post-sync cleanup active'
                        : recordingSnapshot.audioPermissionGranted
                          ? 'Outgoing call recording auto-sync active'
                          : 'Tap to enable outgoing call recording sync'
                    : 'Auto-sync outgoing CRM call audio & free phone storage'}
                </Text>
              </View>
              <Text style={styles.chevronText}>›</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/change-password')}
              style={({ pressed }) => [
                styles.actionRowButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <View style={styles.flexOne}>
                <Text style={styles.preferenceTitle}>Change Password</Text>
                <Text style={styles.preferenceSubtext}>
                  Update your IQRA TCS account password
                </Text>
              </View>
              <Text style={styles.chevronText}>›</Text>
            </Pressable>
          </View>

          {/* In-App Updates */}
          <AppUpdateCard />

          {/* Application Metadata */}
          <View style={styles.sectionCard}>
            <View style={styles.appInfoBrandHeader}>
              <BrandLogo size={36} accessibilityLabel="IQRA TCS logo" />
              <Text style={styles.sectionCardTitleNoMargin}>
                Application Info
              </Text>
            </View>
            <ProfileDetailRow label="App" value={APP_NAME} colors={colors} />
            <ProfileDetailRow
              label="Version"
              value={APP_VERSION}
              colors={colors}
            />
            <ProfileDetailRow
              label="Security"
              value="Encrypted Session"
              colors={colors}
              isLast
            />
          </View>

          {/* Support Section — Direct Gmail Links */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionHeaderWithBadge}>
              <Text style={styles.sectionCardTitleNoMargin}>Support</Text>
              <View style={styles.gmailBadge}>
                <Text style={styles.gmailBadgeText}>Opens Gmail</Text>
              </View>
            </View>
            <Text style={styles.supportIntroText}>
              Tap any support desk below to compose an email directly in Gmail.
            </Text>

            {SUPPORT_EMAIL_CONTACTS.map((contact, idx) => {
              const isLast = idx === SUPPORT_EMAIL_CONTACTS.length - 1;
              const trimmedEmail = contact.email.trim();
              return (
                <Pressable
                  key={contact.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Email ${contact.title} via Gmail`}
                  onPress={() => void handleSupportEmailPress(contact)}
                  style={({ pressed }) => [
                    styles.supportEmailRow,
                    !isLast && styles.actionRowDivider,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <View style={styles.supportIconCircle}>
                    <Text style={styles.supportIconText}>✉</Text>
                  </View>
                  <View style={styles.flexOne}>
                    <Text style={styles.preferenceTitle}>{contact.title}</Text>
                    <Text
                      style={
                        trimmedEmail
                          ? styles.supportEmailAddress
                          : styles.preferenceSubtext
                      }
                      numberOfLines={1}
                    >
                      {trimmedEmail || 'Email not configured yet'}
                    </Text>
                    <Text style={styles.supportEmailDesc} numberOfLines={1}>
                      {contact.description}
                    </Text>
                  </View>
                  <Text style={styles.chevronText}>›</Text>
                </Pressable>
              );
            })}
          </View>

          {/* Sign Out */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Sign Out"
            disabled={signingOut}
            onPress={handleSignOut}
            style={({ pressed }) => [
              styles.signOutButton,
              pressed && styles.buttonPressed,
            ]}
          >
            {signingOut ? (
              <ActivityIndicator size="small" color={colors.danger} />
            ) : (
              <Text style={styles.signOutButtonText}>Sign Out</Text>
            )}
          </Pressable>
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
      paddingTop: 14,
      paddingBottom: 116,
    },
    responsiveContainer: {
      width: '100%',
      alignSelf: 'center',
    },
    screenTitle: {
      fontSize: 22,
      fontWeight: '800',
      color: colors.text,
      marginBottom: 14,
    },
    screenTitleCompact: {
      fontSize: 19,
    },
    profileCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 20,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      marginBottom: 16,
    },
    avatarRing: {
      position: 'relative',
      padding: 3,
      borderRadius: 40,
      borderWidth: 1.5,
      borderColor: colors.primary,
      marginBottom: 10,
    },
    avatarLarge: {
      width: 68,
      height: 68,
      borderRadius: 34,
      backgroundColor: colors.primaryDark,
      alignItems: 'center',
      justifyContent: 'center',
    },
    onlineIndicatorDot: {
      position: 'absolute',
      bottom: 2,
      right: 2,
      width: 15,
      height: 15,
      borderRadius: 7.5,
      backgroundColor: colors.success,
      borderWidth: 2.5,
      borderColor: colors.surface,
    },
    avatarLargeText: {
      color: '#FFFFFF',
      fontSize: 24,
      fontWeight: '800',
    },
    profileName: {
      fontSize: 19,
      fontWeight: '800',
      color: colors.text,
      textAlign: 'center',
    },
    profileUsername: {
      fontSize: 13.5,
      color: colors.muted,
      marginTop: 2,
      textAlign: 'center',
    },
    badgesRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      marginTop: 10,
    },
    rolePill: {
      paddingHorizontal: 10,
      paddingVertical: 3.5,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
    },
    rolePillText: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.primary,
    },
    activePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 3.5,
      borderRadius: 999,
      backgroundColor: colors.successSoft,
    },
    activeDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.success,
    },
    activePillText: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.success,
    },
    sectionCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      paddingHorizontal: 16,
      paddingTop: 16,
      paddingBottom: 8,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 16,
    },
    sectionHeaderWithBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 12,
    },
    cyclePill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 10,
      paddingVertical: 3.5,
      borderRadius: 999,
      flexShrink: 0,
    },
    cyclePillText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.primary,
    },
    peerHighlightGrid: {
      flexDirection: 'row',
      gap: 10,
      marginBottom: 10,
    },
    peerHighlightTile: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      paddingVertical: 10,
      paddingHorizontal: 10,
      alignItems: 'center',
    },
    peerHighlightValue: {
      fontSize: 18,
      fontWeight: '800',
      color: colors.primary,
      fontVariant: ['tabular-nums'],
    },
    peerHighlightLabel: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 3,
      textAlign: 'center',
    },
    peerProgressTrack: {
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.surfaceMuted,
      overflow: 'hidden',
      marginBottom: 8,
    },
    peerProgressFill: {
      height: '100%',
      borderRadius: 3,
    },
    sectionCardTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
      marginBottom: 6,
    },
    appInfoBrandHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginBottom: 6,
    },
    sectionCardTitleNoMargin: {
      flex: 1,
      minWidth: 0,
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    preferenceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 12,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
      gap: 12,
    },
    actionRowButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 12,
      gap: 12,
    },
    flexOne: {
      flex: 1,
      minWidth: 0,
    },
    preferenceTitle: {
      fontSize: 14.5,
      fontWeight: '600',
      color: colors.text,
    },
    preferenceSubtext: {
      fontSize: 12.5,
      color: colors.muted,
      marginTop: 2,
    },
    chevronText: {
      fontSize: 22,
      color: colors.muted,
      fontWeight: '600',
    },
    signOutButton: {
      backgroundColor: colors.dangerSoft,
      borderRadius: 14,
      paddingVertical: 14,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: colors.danger,
      minHeight: 48,
    },
    signOutButtonText: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.danger,
    },
    buttonPressed: {
      opacity: 0.78,
    },
    profileAwardsStrip: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      marginTop: 12,
      paddingTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      width: '100%',
    },
    profileStarPill: {
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 999,
    },
    profileStarPillText: {
      fontSize: 12.5,
      fontWeight: '800',
      color: colors.warning,
    },
    profilePointsPill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 999,
    },
    profilePointsPillText: {
      fontSize: 12.5,
      fontWeight: '800',
      color: colors.primary,
    },
    starTierPill: {
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 10,
      paddingVertical: 3.5,
      borderRadius: 999,
      flexShrink: 0,
    },
    starTierPillText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.warning,
    },
    actionRowDivider: {
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    gmailBadge: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 10,
      paddingVertical: 3.5,
      borderRadius: 999,
      flexShrink: 0,
    },
    gmailBadgeText: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.primary,
    },
    supportIntroText: {
      fontSize: 12.5,
      lineHeight: 17.5,
      color: colors.muted,
      marginBottom: 8,
    },
    supportEmailRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 11,
    },
    supportIconCircle: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    supportIconText: {
      fontSize: 16,
      color: colors.primary,
      fontWeight: '700',
    },
    supportEmailAddress: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.primary,
      marginTop: 1,
    },
    supportEmailDesc: {
      fontSize: 11.5,
      color: colors.muted,
      marginTop: 1,
    },
  });
