import React, { useCallback, useEffect, useState } from 'react';
import { useFocusEffect } from 'expo-router';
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
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import {
  attachManualRecordingToCall,
  clearSelectedRecordingFolder,
  getRecordingSyncSnapshot,
  openDeviceCallRecordingSettings,
  requestAndroidAudioReadPermission,
  retryRecordingSyncJob,
  runOutgoingRecordingSyncPass,
  selectRecordingFolderForUser,
  subscribeRecordingSync,
  triggerBatchStorageCleanup,
  updateRecordingSyncSettings,
  type RecordingSyncSnapshot,
} from '../services/recordingSyncEngine.ts';
import type { RecordingSyncJob } from '../types/index.ts';
import { formatDateTime, formatDurationSeconds } from '../utils/format.ts';
import { useResponsiveLayout } from '../utils/responsive.ts';

function formatFileSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getJobStatusVisual(
  job: RecordingSyncJob,
  colors: AppColors
): { label: string; bg: string; fg: string } {
  if (job.status === 'uploaded') {
    if (job.deviceCleanupState === 'deleted') {
      return {
        label: 'Synced · Phone Freed',
        bg: colors.successSoft,
        fg: colors.success,
      };
    }
    if (job.deviceCleanupState === 'requires_confirmation') {
      return {
        label: 'Synced · Tap to Free',
        bg: colors.warningSoft,
        fg: colors.warning,
      };
    }
    return {
      label: 'Synced to CRM',
      bg: colors.successSoft,
      fg: colors.success,
    };
  }
  if (job.status === 'uploading') {
    return {
      label: 'Uploading…',
      bg: colors.accentSoft,
      fg: colors.primary,
    };
  }
  if (job.status === 'pending') {
    return {
      label: 'Searching Audio…',
      bg: colors.accentSoft,
      fg: colors.primary,
    };
  }
  if (job.status === 'unmatched') {
    return {
      label: 'Not Found Yet',
      bg: colors.warningSoft,
      fg: colors.warning,
    };
  }
  return {
    label: 'Sync Failed',
    bg: colors.dangerSoft,
    fg: colors.danger,
  };
}

export default function RecordingSyncScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { user } = useAuth();
  const { horizontalPadding, contentMaxWidth } = useResponsiveLayout();

  const [snapshot, setSnapshot] = useState<RecordingSyncSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const userId = user?.id ?? 0;

  const loadSnapshot = useCallback(async () => {
    if (!userId) return;
    try {
      const next = await getRecordingSyncSnapshot(userId);
      setSnapshot(next);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useFocusEffect(
    useCallback(() => {
      void loadSnapshot();
    }, [loadSnapshot])
  );

  useEffect(() => {
    const unsubscribe = subscribeRecordingSync(() => {
      void loadSnapshot();
    });
    return unsubscribe;
  }, [loadSnapshot]);

  const handleRefresh = async () => {
    if (!userId) return;
    setRefreshing(true);
    try {
      await runOutgoingRecordingSyncPass(userId);
      await loadSnapshot();
    } finally {
      setRefreshing(false);
    }
  };

  const handleEnableAudioPermission = async () => {
    if (!userId) return;
    setBusyAction('perm');
    try {
      const granted = await requestAndroidAudioReadPermission();
      if (granted) {
        await updateRecordingSyncSettings(userId, { autoSyncEnabled: true });
        await runOutgoingRecordingSyncPass(userId);
      } else {
        Alert.alert(
          'Audio Permission Needed',
          'Please allow Music & Audio access so IQRA TCS can automatically find and sync your outgoing call recordings.'
        );
      }
      await loadSnapshot();
    } finally {
      setBusyAction(null);
    }
  };

  const handlePickFolder = async () => {
    if (!userId) return;
    setBusyAction('folder');
    try {
      const result = await selectRecordingFolderForUser(userId);
      if (!result.cancelled) {
        Alert.alert(
          result.writable ? 'Silent Auto-Cleanup Ready' : 'Recording Folder Linked',
          result.writable
            ? `Linked "${result.folderName}" with write access. Outgoing call recordings will automatically upload to CRM and delete themselves from your phone after verified sync.`
            : `Linked "${result.folderName}" for reading. Your device granted read-only access, so Android may ask once to remove synced files.`
        );
      }
      await loadSnapshot();
    } catch (err) {
      Alert.alert(
        'Folder Selection Failed',
        err instanceof Error ? err.message : 'Could not link call recording folder.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearFolder = () => {
    if (!userId) return;
    Alert.alert(
      'Disconnect Recording Folder',
      'Remove the linked Call Recordings folder? IQRA TCS will fall back to standard Audio access.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Disconnect',
          style: 'destructive',
          onPress: () => {
            void clearSelectedRecordingFolder(userId).then(loadSnapshot);
          },
        },
      ]
    );
  };

  const handleSyncNow = async () => {
    if (!userId) return;
    setBusyAction('sync');
    try {
      await runOutgoingRecordingSyncPass(userId);
      await loadSnapshot();
    } finally {
      setBusyAction(null);
    }
  };

  const handleBatchCleanup = async () => {
    if (!userId) return;
    setBusyAction('cleanup');
    try {
      const res = await triggerBatchStorageCleanup(userId);
      await loadSnapshot();
      if (!res.cancelled && res.deletedCount > 0) {
        Alert.alert(
          'Phone Storage Freed',
          `Removed ${res.deletedCount} synced recording ${res.deletedCount === 1 ? 'file' : 'files'} from your device.`
        );
      }
    } catch (err) {
      Alert.alert(
        'Storage Cleanup Error',
        err instanceof Error ? err.message : 'Unable to delete synced recordings.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleManualAttach = async (job: RecordingSyncJob) => {
    if (!userId) return;
    setBusyAction(`attach:${job.callId}`);
    try {
      const res = await attachManualRecordingToCall({
        userId,
        callId: job.callId,
        leadId: job.leadId,
        leadName: job.leadName,
        leadPhone: job.leadPhone,
        startedAtIso: job.startedAtIso,
        endedAtIso: job.endedAtIso,
        durationSeconds: job.durationSeconds,
      });
      await loadSnapshot();
      if (!res.cancelled) {
        Alert.alert(res.uploaded ? 'Recording Synced' : 'Upload Failed', res.message);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetryJob = async (job: RecordingSyncJob) => {
    if (!userId) return;
    setBusyAction(`retry:${job.callId}`);
    try {
      await retryRecordingSyncJob(userId, job.callId);
      await loadSnapshot();
    } finally {
      setBusyAction(null);
    }
  };

  const isReadyToSync = Boolean(
    snapshot && (snapshot.folderGranted || snapshot.audioPermissionGranted)
  );
  const pendingCleanupCount = snapshot?.pendingCleanupUris.length ?? 0;

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.headerBar}>
        <AnimatedBackButton fallbackHref="/(tabs)/account" />
        <Text style={styles.headerTitle}>Call Recording Sync</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Sync recordings now"
          disabled={busyAction === 'sync' || Boolean(snapshot?.syncing)}
          onPress={() => void handleSyncNow()}
          style={({ pressed }) => [
            styles.headerActionBtn,
            pressed && styles.pressed,
          ]}
        >
          {busyAction === 'sync' || snapshot?.syncing ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <Text style={styles.headerActionText}>Sync Now</Text>
          )}
        </Pressable>
      </View>

      {loading || !snapshot ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingHorizontal: horizontalPadding },
          ]}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void handleRefresh()}
              tintColor={colors.primary}
            />
          }
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.container, { maxWidth: contentMaxWidth }]}>
            {/* Pending Phone Storage Cleanup Banner (Android 11+ MediaStore Batch Delete) */}
            {pendingCleanupCount > 0 ? (
              <View style={styles.cleanupBanner}>
                <Text style={styles.cleanupBannerTitle}>
                  Free Phone Storage ({pendingCleanupCount}{' '}
                  {pendingCleanupCount === 1 ? 'synced file' : 'synced files'})
                </Text>
                <Text style={styles.cleanupBannerText}>
                  These outgoing call recordings are safely saved on the IQRA server.
                  Tap once to remove them from your phone and reclaim storage.
                </Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={busyAction === 'cleanup'}
                  onPress={() => void handleBatchCleanup()}
                  style={({ pressed }) => [
                    styles.cleanupBtn,
                    pressed && styles.pressed,
                  ]}
                >
                  {busyAction === 'cleanup' ? (
                    <ActivityIndicator size="small" color="#FFFFFF" />
                  ) : (
                    <Text style={styles.cleanupBtnText}>
                      Remove {pendingCleanupCount} Synced{' '}
                      {pendingCleanupCount === 1 ? 'File' : 'Files'} from Phone
                    </Text>
                  )}
                </Pressable>
              </View>
            ) : null}

            {/* Outgoing-Only Privacy & Storage Overview */}
            <View style={styles.card}>
              <View style={styles.cardHeaderRow}>
                <Text style={styles.cardTitle}>Outgoing CRM Recording Sync</Text>
                <View
                  style={[
                    styles.statusPill,
                    {
                      backgroundColor: isReadyToSync
                        ? colors.successSoft
                        : colors.warningSoft,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.statusPillText,
                      {
                        color: isReadyToSync ? colors.success : colors.warning,
                      },
                    ]}
                  >
                    {isReadyToSync ? 'READY' : 'SETUP NEEDED'}
                  </Text>
                </View>
              </View>
              <Text style={styles.cardSubtitle}>
                Only recordings matching your logged outgoing IQRA lead calls are
                synced to the CRM. Incoming personal calls are never scanned or
                uploaded.
              </Text>

              <View style={styles.switchRow}>
                <View style={styles.flexOne}>
                  <Text style={styles.rowTitle}>Auto-Sync Outgoing Calls</Text>
                  <Text style={styles.rowSub}>
                    Automatically match and upload recordings after logging a call
                  </Text>
                </View>
                <Switch
                  value={snapshot.config.autoSyncEnabled}
                  onValueChange={(value) => {
                    void updateRecordingSyncSettings(userId, {
                      autoSyncEnabled: value,
                    }).then(loadSnapshot);
                  }}
                  trackColor={{ false: colors.border, true: colors.primary }}
                />
              </View>

              <View style={[styles.switchRow, styles.rowDivider]}>
                <View style={styles.flexOne}>
                  <Text style={styles.rowTitle}>
                    Auto-Delete from Phone After Sync
                  </Text>
                  <Text style={styles.rowSub}>
                    Deletes the phone copy ONLY after the server verifies full
                    receipt (SHA-256), keeping your phone storage free.
                  </Text>
                </View>
                <Switch
                  value={snapshot.config.deleteAfterSync}
                  onValueChange={(value) => {
                    void updateRecordingSyncSettings(userId, {
                      deleteAfterSync: value,
                    }).then(loadSnapshot);
                  }}
                  trackColor={{ false: colors.border, true: colors.success }}
                />
              </View>
            </View>

            {/* Step-by-Step Android Access & Silent Auto-Delete Setup */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Device Access &amp; Storage Cleanup</Text>

              {/* Step 1: Audio Read Access */}
              <View style={styles.accessBlock}>
                <View style={styles.accessHeader}>
                  <Text style={[styles.rowTitle, styles.accessTitle]}>
                    1. Audio Read Permission
                  </Text>
                  <Text
                    style={[
                      styles.accessStateText,
                      {
                        color: snapshot.audioPermissionGranted
                          ? colors.success
                          : colors.warning,
                      },
                    ]}
                  >
                    {snapshot.audioPermissionGranted ? 'Granted ✓' : 'Not Granted'}
                  </Text>
                </View>
                <Text style={styles.rowSub}>
                  Allows zero-configuration detection of call recordings saved by
                  your phone dialer.
                </Text>
                {!snapshot.audioPermissionGranted ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busyAction === 'perm'}
                    onPress={() => void handleEnableAudioPermission()}
                    style={({ pressed }) => [
                      styles.primaryBtn,
                      pressed && styles.pressed,
                    ]}
                  >
                    {busyAction === 'perm' ? (
                      <ActivityIndicator size="small" color={colors.onPrimary} />
                    ) : (
                      <Text style={styles.primaryBtnText}>
                        Allow Call Recording Audio Access
                      </Text>
                    )}
                  </Pressable>
                ) : null}
              </View>

              {/* Step 2: Recommended SAF Folder for Silent Auto-Delete */}
              <View style={[styles.accessBlock, styles.rowDivider]}>
                <View style={styles.accessHeader}>
                  <Text style={[styles.rowTitle, styles.accessTitle]}>
                    2. Recording Folder (Silent Auto-Delete)
                  </Text>
                  <Text
                    style={[
                      styles.accessStateText,
                      {
                        color:
                          snapshot.folderGranted && snapshot.folderWritable
                            ? colors.success
                            : snapshot.folderGranted
                              ? colors.primary
                              : colors.muted,
                      },
                    ]}
                  >
                    {snapshot.folderGranted && snapshot.folderWritable
                      ? 'Auto-Cleanup ✓'
                      : snapshot.folderGranted
                        ? 'Read Only'
                        : 'Recommended'}
                  </Text>
                </View>
                <Text style={styles.rowSub}>
                  {snapshot.folderGranted
                    ? `Linked folder: ${snapshot.config.folderName || 'Call Recordings'}.`
                    : `Recommended: link your phone's "${snapshot.deviceProfile?.suggestedRelativePath || 'Recordings/Call'}" folder so synced files auto-delete silently without Android popups.`}
                </Text>
                <View style={styles.btnRow}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busyAction === 'folder'}
                    onPress={() => void handlePickFolder()}
                    style={({ pressed }) => [
                      snapshot.folderGranted
                        ? styles.secondaryBtn
                        : styles.primaryBtn,
                      styles.flexOne,
                      pressed && styles.pressed,
                    ]}
                  >
                    {busyAction === 'folder' ? (
                      <ActivityIndicator
                        size="small"
                        color={
                          snapshot.folderGranted ? colors.primary : colors.onPrimary
                        }
                      />
                    ) : (
                      <Text
                        style={
                          snapshot.folderGranted
                            ? styles.secondaryBtnText
                            : styles.primaryBtnText
                        }
                      >
                        {snapshot.folderGranted
                          ? 'Change Folder'
                          : 'Select Call Recording Folder'}
                      </Text>
                    )}
                  </Pressable>
                  {snapshot.folderGranted ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={handleClearFolder}
                      style={({ pressed }) => [
                        styles.dangerOutlineBtn,
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text style={styles.dangerOutlineText}>Unlink</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            </View>

            {/* Phone Dialer Setup Hint */}
            {snapshot.deviceProfile ? (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>
                  Phone Dialer Tip ({snapshot.deviceProfile.manufacturer})
                </Text>
                <Text style={styles.cardSubtitle}>
                  {snapshot.deviceProfile.setupHint}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void openDeviceCallRecordingSettings()}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.secondaryBtnText}>
                    Open Phone Dialer Settings
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {/* Recent Outgoing Call Recording Sync Queue */}
            <View style={styles.card}>
              <View style={styles.cardHeaderRow}>
                <Text style={styles.cardTitle}>Recent Outgoing Call Sync</Text>
                <Text style={styles.countText}>
                  {snapshot.jobs.length} tracked
                </Text>
              </View>

              {snapshot.jobs.length === 0 ? (
                <Text style={styles.emptyText}>
                  No outgoing calls queued yet. Every time you log an outgoing
                  lead call, IQRA TCS will automatically detect, upload, and clean
                  up its recording here.
                </Text>
              ) : (
                snapshot.jobs.map((job, idx) => {
                  const visual = getJobStatusVisual(job, colors);
                  const isBusy =
                    busyAction === `attach:${job.callId}` ||
                    busyAction === `retry:${job.callId}`;

                  return (
                    <View
                      key={job.callId}
                      style={[
                        styles.jobRow,
                        idx > 0 && styles.rowDivider,
                      ]}
                    >
                      <View style={styles.jobTopRow}>
                        <View style={styles.flexOne}>
                          <Text style={styles.jobLeadName} numberOfLines={1}>
                            {job.leadName || `Lead #${job.leadId}`}
                          </Text>
                          <Text style={styles.jobMeta}>
                            Call #{job.callId} ·{' '}
                            {formatDurationSeconds(job.durationSeconds)} ·{' '}
                            {formatDateTime(job.startedAtIso)}
                          </Text>
                        </View>
                        <View
                          style={[
                            styles.statusPill,
                            { backgroundColor: visual.bg },
                          ]}
                        >
                          <Text
                            style={[
                              styles.statusPillText,
                              { color: visual.fg },
                            ]}
                          >
                            {visual.label}
                          </Text>
                        </View>
                      </View>

                      {job.matchedFileName ? (
                        <Text style={styles.fileMeta} numberOfLines={1}>
                          File: {job.matchedFileName}
                          {job.matchedFileSize
                            ? ` (${formatFileSize(job.matchedFileSize)})`
                            : ''}
                        </Text>
                      ) : null}

                      {job.lastError ? (
                        <Text style={styles.errorText}>{job.lastError}</Text>
                      ) : null}

                      {job.status !== 'uploaded' ? (
                        <View style={styles.jobActionRow}>
                          <Pressable
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => void handleRetryJob(job)}
                            style={({ pressed }) => [
                              styles.smallOutlineBtn,
                              pressed && styles.pressed,
                            ]}
                          >
                            <Text style={styles.smallOutlineText}>
                              Rescan
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => void handleManualAttach(job)}
                            style={({ pressed }) => [
                              styles.smallPrimaryBtn,
                              pressed && styles.pressed,
                            ]}
                          >
                            {busyAction === `attach:${job.callId}` ? (
                              <ActivityIndicator
                                size="small"
                                color={colors.onPrimary}
                              />
                            ) : (
                              <Text style={styles.smallPrimaryText}>
                                Attach Audio Manually
                              </Text>
                            )}
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  );
                })
              )}
            </View>
          </View>
        </ScrollView>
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
    headerBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      backgroundColor: colors.surface,
    },
    headerTitle: {
      flex: 1,
      minWidth: 0,
      textAlign: 'center',
      marginHorizontal: 8,
      fontSize: 16.5,
      fontWeight: '800',
      color: colors.text,
    },
    headerActionBtn: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
      minWidth: 74,
      alignItems: 'center',
      flexShrink: 0,
    },
    headerActionText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    centerBox: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scrollContent: {
      paddingTop: 14,
      paddingBottom: 42,
    },
    container: {
      width: '100%',
      alignSelf: 'center',
    },
    cleanupBanner: {
      backgroundColor: colors.warningSoft,
      borderWidth: 1,
      borderColor: colors.warning,
      borderRadius: 16,
      padding: 15,
      marginBottom: 14,
    },
    cleanupBannerTitle: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.text,
    },
    cleanupBannerText: {
      fontSize: 13,
      lineHeight: 18,
      color: colors.secondary,
      marginTop: 4,
      marginBottom: 12,
    },
    cleanupBtn: {
      backgroundColor: colors.warning,
      borderRadius: 12,
      paddingVertical: 11,
      alignItems: 'center',
    },
    cleanupBtnText: {
      color: '#FFFFFF',
      fontSize: 13.5,
      fontWeight: '800',
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 14,
    },
    cardHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 6,
    },
    cardTitle: {
      flex: 1,
      minWidth: 0,
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
    },
    cardSubtitle: {
      fontSize: 13,
      lineHeight: 19,
      color: colors.muted,
      marginBottom: 12,
    },
    statusPill: {
      paddingHorizontal: 9,
      paddingVertical: 3.5,
      borderRadius: 999,
      flexShrink: 0,
    },
    statusPillText: {
      fontSize: 11,
      fontWeight: '800',
    },
    switchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      paddingVertical: 10,
    },
    rowDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      marginTop: 4,
      paddingTop: 12,
    },
    flexOne: {
      flex: 1,
      minWidth: 0,
    },
    rowTitle: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.text,
    },
    rowSub: {
      fontSize: 12.5,
      lineHeight: 17.5,
      color: colors.muted,
      marginTop: 2,
    },
    accessBlock: {
      paddingVertical: 8,
    },
    accessHeader: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    accessTitle: {
      flex: 1,
      minWidth: 160,
    },
    accessStateText: {
      fontSize: 12,
      fontWeight: '800',
      flexShrink: 0,
    },
    btnRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 10,
      marginTop: 10,
    },
    primaryBtn: {
      backgroundColor: colors.primary,
      borderRadius: 12,
      paddingVertical: 11,
      paddingHorizontal: 14,
      alignItems: 'center',
      marginTop: 10,
    },
    primaryBtnText: {
      color: colors.onPrimary,
      fontSize: 13.5,
      fontWeight: '700',
    },
    secondaryBtn: {
      backgroundColor: colors.accentSoft,
      borderRadius: 12,
      paddingVertical: 11,
      paddingHorizontal: 14,
      alignItems: 'center',
      marginTop: 4,
    },
    secondaryBtnText: {
      color: colors.primary,
      fontSize: 13.5,
      fontWeight: '700',
    },
    dangerOutlineBtn: {
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: 12,
      paddingVertical: 11,
      paddingHorizontal: 14,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 4,
    },
    dangerOutlineText: {
      color: colors.danger,
      fontSize: 13,
      fontWeight: '700',
    },
    countText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.muted,
      flexShrink: 0,
    },
    emptyText: {
      fontSize: 13,
      lineHeight: 19,
      color: colors.muted,
      marginTop: 4,
    },
    jobRow: {
      paddingVertical: 10,
    },
    jobTopRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 8,
    },
    jobLeadName: {
      fontSize: 14.5,
      fontWeight: '700',
      color: colors.text,
    },
    jobMeta: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    fileMeta: {
      fontSize: 12,
      color: colors.secondary,
      marginTop: 5,
    },
    errorText: {
      fontSize: 12,
      color: colors.danger,
      marginTop: 4,
    },
    jobActionRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 9,
    },
    smallOutlineBtn: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 10,
      paddingVertical: 7,
      paddingHorizontal: 12,
    },
    smallOutlineText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.secondary,
    },
    smallPrimaryBtn: {
      backgroundColor: colors.primary,
      borderRadius: 10,
      paddingVertical: 7,
      paddingHorizontal: 12,
      minWidth: 140,
      alignItems: 'center',
    },
    smallPrimaryText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.onPrimary,
    },
    pressed: {
      opacity: 0.78,
    },
  });
