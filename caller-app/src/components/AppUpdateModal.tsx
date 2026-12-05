import React, { useEffect, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  AppState,
  InteractionManager,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { useAutoDialer } from '../context/AutoDialerContext.tsx';
import {
  checkForAppUpdate,
  dismissOptionalUpdateModal,
  downloadAndInstallAppUpdate,
  formatMegabytes,
  getAppUpdateState,
  isUpdateAvailable,
  isUpdateRequired,
  openAndroidUpdatePermissionSettings,
  reconcileUpdateOnAppForeground,
  subscribeToAppUpdates,
  triggerCapturedApkInstall,
} from '../services/appUpdater.ts';
import { BrandLogo } from './BrandLogo.tsx';

/**
 * Global In-App Update coordinator & modal sheet.
 * - Automatically checks for published updates on sign-in and foreground return.
 * - Downloads the signed APK directly inside IQRA TCS with real-time progress.
 * - Verifies SHA-256 + package ID + signing certificate and opens Android's native update prompt.
 * - Never interrupts an active Auto Dialer countdown or phone call.
 */
export function AppUpdateModal() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { session: dialerSession } = useAutoDialer();
  const state = useSyncExternalStore(
    subscribeToAppUpdates,
    getAppUpdateState,
    getAppUpdateState
  );

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const interactionTask = InteractionManager.runAfterInteractions(() => {
      timeoutId = setTimeout(() => {
        void checkForAppUpdate({ silent: true });
      }, 1200);
    });

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void reconcileUpdateOnAppForeground().then(() =>
          checkForAppUpdate({ silent: true })
        );
      }
    });
    return () => {
      interactionTask.cancel();
      if (timeoutId) clearTimeout(timeoutId);
      sub.remove();
    };
  }, []);

  if (Platform.OS !== 'android') {
    return null;
  }

  const activeCallAttemptState = dialerSession?.activeAttemptDraft?.attemptState;
  const isCallInProgress =
    activeCallAttemptState === 'COUNTDOWN' ||
    activeCallAttemptState === 'CALL_INITIATED' ||
    activeCallAttemptState === 'RINGING' ||
    activeCallAttemptState === 'OFFHOOK';

  const available = isUpdateAvailable(state.installed, state.release);
  const required = isUpdateRequired(state.installed, state.release);
  const visible =
    available &&
    Boolean(state.release) &&
    (state.modalVisible || required) &&
    !isCallInProgress;

  if (!visible || !state.release) {
    return null;
  }

  const release = state.release;
  const pct =
    state.progress !== null ? Math.round(state.progress * 100) : null;
  const isDownloading = state.status === 'downloading';
  const isInstalling = state.status === 'installing';
  const isBusy = isDownloading || isInstalling;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (!required && !isBusy) {
          dismissOptionalUpdateModal();
        }
      }}
    >
      <View style={styles.backdrop}>
        <View style={styles.sheetCard}>
          <View style={styles.topHeaderRow}>
            <BrandLogo size={42} accessibilityLabel="IQRA TCS logo" />
            <View style={styles.headerTextCol}>
              <View
                style={[
                  styles.badgePill,
                  required ? styles.badgeRequired : styles.badgeOptional,
                ]}
              >
                <Text
                  style={[
                    styles.badgePillText,
                    required
                      ? styles.badgeRequiredText
                      : styles.badgeOptionalText,
                  ]}
                >
                  {required ? 'REQUIRED APP UPDATE' : 'IN-APP UPDATE AVAILABLE'}
                </Text>
              </View>
              <Text style={styles.titleText}>
                Update IQRA TCS to v{release.version}
              </Text>
            </View>
          </View>

          <View style={styles.versionCompareStrip}>
            <View style={styles.versionCol}>
              <Text style={styles.versionColLabel}>Current</Text>
              <Text style={styles.versionColValue}>
                v{state.installed?.version ?? '1.0.0'} (
                {state.installed?.versionCode ?? 1})
              </Text>
            </View>
            <Text style={styles.arrowSymbol}>→</Text>
            <View style={styles.versionCol}>
              <Text style={styles.versionColLabel}>New Release</Text>
              <Text style={[styles.versionColValue, { color: colors.primary }]}>
                v{release.version} ({release.versionCode})
              </Text>
            </View>
            <View style={styles.sizePill}>
              <Text style={styles.sizePillText}>
                {formatMegabytes(release.fileSizeBytes)}
              </Text>
            </View>
          </View>

          {release.releaseNotes.length > 0 ? (
            <View style={styles.notesBlock}>
              <Text style={styles.notesHeading}>What’s New</Text>
              <ScrollView
                style={styles.notesScroll}
                showsVerticalScrollIndicator={false}
              >
                {release.releaseNotes.map((note, idx) => (
                  <Text key={idx} style={styles.noteItem}>
                    • {note}
                  </Text>
                ))}
              </ScrollView>
            </View>
          ) : (
            <Text style={styles.defaultSummaryText}>
              Download and install this verified IQRA TCS release directly inside
              the app. Your account session and call data remain intact.
            </Text>
          )}

          {isDownloading ? (
            <View style={styles.progressContainer}>
              <View style={styles.progressTopRow}>
                <Text style={styles.progressTitle}>
                  {pct !== null ? `Downloading… ${pct}%` : 'Downloading…'}
                </Text>
                <Text style={styles.progressSizeText}>
                  {formatMegabytes(state.bytesWritten)} /{' '}
                  {formatMegabytes(state.totalBytes)}
                </Text>
              </View>
              <View style={styles.progressBarTrack}>
                <View
                  style={[
                    styles.progressBarFill,
                    { width: `${pct !== null ? pct : 15}%` },
                  ]}
                />
              </View>
              <Text style={styles.progressHint}>
                Verifying SHA-256 checksum & official IQRA signature…
              </Text>
            </View>
          ) : null}

          {state.error ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{state.error}</Text>
            </View>
          ) : state.statusMessage ? (
            <View style={styles.infoBox}>
              <Text style={styles.infoText}>{state.statusMessage}</Text>
            </View>
          ) : null}

          <View style={styles.buttonStack}>
            {state.status === 'permission_required' ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void openAndroidUpdatePermissionSettings()}
                style={({ pressed }) => [
                  styles.primaryButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.primaryButtonText}>
                  Allow In-App Updates
                </Text>
              </Pressable>
            ) : state.cachedFilePath ? (
              <Pressable
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void triggerCapturedApkInstall()}
                style={({ pressed }) => [
                  styles.primaryButton,
                  isBusy && styles.buttonDisabled,
                  pressed && styles.buttonPressed,
                ]}
              >
                {isInstalling ? (
                  <ActivityIndicator size="small" color={colors.onPrimary} />
                ) : (
                  <Text style={styles.primaryButtonText}>Install Update Now</Text>
                )}
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void downloadAndInstallAppUpdate()}
                style={({ pressed }) => [
                  styles.primaryButton,
                  isBusy && styles.buttonDisabled,
                  pressed && styles.buttonPressed,
                ]}
              >
                {isDownloading ? (
                  <ActivityIndicator size="small" color={colors.onPrimary} />
                ) : (
                  <Text style={styles.primaryButtonText}>
                    {state.status === 'error' ? 'Retry Update' : 'Update Now'}
                  </Text>
                )}
              </Pressable>
            )}

            {!required && !isDownloading ? (
              <Pressable
                accessibilityRole="button"
                disabled={isInstalling}
                onPress={() => dismissOptionalUpdateModal()}
                style={({ pressed }) => [
                  styles.laterButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.laterButtonText}>Later</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(9, 16, 29, 0.62)',
      justifyContent: 'center',
      alignItems: 'center',
      paddingHorizontal: 20,
    },
    sheetCard: {
      width: '100%',
      maxWidth: 420,
      backgroundColor: colors.surface,
      borderRadius: 22,
      padding: 20,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 14,
    },
    topHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    headerTextCol: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    badgePill: {
      alignSelf: 'flex-start',
      paddingHorizontal: 9,
      paddingVertical: 3,
      borderRadius: 999,
    },
    badgeOptional: {
      backgroundColor: colors.accentSoft,
    },
    badgeRequired: {
      backgroundColor: colors.dangerSoft,
    },
    badgePillText: {
      fontSize: 10.5,
      fontWeight: '800',
      letterSpacing: 0.4,
    },
    badgeOptionalText: {
      color: colors.primary,
    },
    badgeRequiredText: {
      color: colors.danger,
    },
    titleText: {
      fontSize: 18,
      fontWeight: '800',
      color: colors.text,
    },
    versionCompareStrip: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.surfaceMuted,
      borderRadius: 14,
      paddingHorizontal: 12,
      paddingVertical: 10,
      gap: 8,
    },
    versionCol: {
      gap: 1,
    },
    versionColLabel: {
      fontSize: 11,
      color: colors.muted,
      fontWeight: '600',
    },
    versionColValue: {
      fontSize: 13,
      fontWeight: '800',
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    arrowSymbol: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.muted,
    },
    sizePill: {
      backgroundColor: colors.surface,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
    },
    sizePillText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.primary,
      fontVariant: ['tabular-nums'],
    },
    defaultSummaryText: {
      fontSize: 13.5,
      color: colors.muted,
      lineHeight: 19,
    },
    notesBlock: {
      gap: 6,
    },
    notesHeading: {
      fontSize: 13.5,
      fontWeight: '700',
      color: colors.text,
    },
    notesScroll: {
      maxHeight: 120,
    },
    noteItem: {
      fontSize: 13,
      color: colors.muted,
      lineHeight: 19,
      marginBottom: 3,
    },
    progressContainer: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      padding: 12,
      gap: 6,
    },
    progressTopRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 6,
    },
    progressTitle: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.primary,
    },
    progressSizeText: {
      fontSize: 12,
      color: colors.muted,
      fontVariant: ['tabular-nums'],
    },
    progressBarTrack: {
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.border,
      overflow: 'hidden',
    },
    progressBarFill: {
      height: '100%',
      borderRadius: 4,
      backgroundColor: colors.primary,
    },
    progressHint: {
      fontSize: 11.5,
      color: colors.muted,
    },
    errorBox: {
      backgroundColor: colors.dangerSoft,
      borderRadius: 12,
      padding: 11,
      borderWidth: 1,
      borderColor: colors.danger,
    },
    errorText: {
      color: colors.danger,
      fontSize: 12.5,
      lineHeight: 18,
    },
    infoBox: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      padding: 11,
    },
    infoText: {
      color: colors.text,
      fontSize: 12.5,
      lineHeight: 18,
    },
    buttonStack: {
      gap: 8,
      marginTop: 2,
    },
    primaryButton: {
      backgroundColor: colors.primary,
      borderRadius: 14,
      minHeight: 48,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 16,
    },
    primaryButtonText: {
      color: colors.onPrimary,
      fontSize: 15,
      fontWeight: '800',
    },
    laterButton: {
      borderRadius: 12,
      minHeight: 42,
      alignItems: 'center',
      justifyContent: 'center',
    },
    laterButtonText: {
      color: colors.muted,
      fontSize: 14,
      fontWeight: '700',
    },
    buttonDisabled: {
      opacity: 0.65,
    },
    buttonPressed: {
      opacity: 0.8,
    },
  });
