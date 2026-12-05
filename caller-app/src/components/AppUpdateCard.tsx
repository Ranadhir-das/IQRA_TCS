import React, { useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import {
  checkForAppUpdate,
  downloadAndInstallAppUpdate,
  formatMegabytes,
  getAppUpdateState,
  isUpdateAvailable,
  isUpdateRequired,
  openAndroidUpdatePermissionSettings,
  openUpdatePromptModal,
  subscribeToAppUpdates,
  triggerCapturedApkInstall,
} from '../services/appUpdater.ts';

/**
 * Compact banner shown on the Home screen when a new update is available
 * (e.g., if the employee tapped "Later" earlier).
 */
export function AppUpdateHomeBanner() {
  const styles = useAppStyles(createStyles);
  const state = useSyncExternalStore(
    subscribeToAppUpdates,
    getAppUpdateState,
    getAppUpdateState
  );

  if (Platform.OS !== 'android') return null;
  if (!isUpdateAvailable(state.installed, state.release) || !state.release) {
    return null;
  }

  const readyToInstall = Boolean(state.cachedFilePath);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Update IQRA TCS to version ${state.release.version}`}
      onPress={() => openUpdatePromptModal()}
      style={({ pressed }) => [
        styles.homeBanner,
        pressed && styles.buttonPressed,
      ]}
    >
      <View style={styles.homeBannerBadge}>
        <Text style={styles.homeBannerBadgeText}>NEW</Text>
      </View>
      <View style={styles.flexOne}>
        <Text style={styles.homeBannerTitle} numberOfLines={1}>
          IQRA TCS v{state.release.version} Available
        </Text>
        <Text style={styles.homeBannerSubtitle} numberOfLines={1}>
          {readyToInstall
            ? 'Downloaded & verified — tap to install in-app'
            : `${formatMegabytes(state.release.fileSizeBytes)} · Tap to update inside app`}
        </Text>
      </View>
      <View style={styles.homeBannerCtaPill}>
        <Text style={styles.homeBannerCtaText}>
          {readyToInstall ? 'Install' : 'Update'}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * Full In-App Update management card displayed on the Account screen.
 */
export function AppUpdateCard() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const state = useSyncExternalStore(
    subscribeToAppUpdates,
    getAppUpdateState,
    getAppUpdateState
  );

  if (Platform.OS !== 'android') {
    return null;
  }

  const available = isUpdateAvailable(state.installed, state.release);
  const required = isUpdateRequired(state.installed, state.release);
  const isBusy =
    state.status === 'checking' ||
    state.status === 'downloading' ||
    state.status === 'installing';
  const pct =
    state.progress !== null ? Math.round(state.progress * 100) : null;

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.flexOne}>
          <Text style={styles.cardTitle}>In-App Updates</Text>
          <Text style={styles.cardSubtitle}>
            Installed:{' '}
            {state.installed
              ? `v${state.installed.version} (Build ${state.installed.versionCode})`
              : 'Detecting…'}
          </Text>
        </View>
        <View
          style={[
            styles.statusPill,
            available ? styles.statusPillHighlight : styles.statusPillSuccess,
          ]}
        >
          <Text
            style={[
              styles.statusPillText,
              available
                ? styles.statusPillTextHighlight
                : styles.statusPillTextSuccess,
            ]}
          >
            {available
              ? required
                ? 'REQUIRED'
                : `v${state.release?.version} NEW`
              : 'UP TO DATE'}
          </Text>
        </View>
      </View>

      {available && state.release ? (
        <View style={styles.releaseBox}>
          <View style={styles.releaseMetaRow}>
            <Text style={styles.releaseVersionText}>
              Latest: v{state.release.version} (Build {state.release.versionCode})
            </Text>
            <Text style={styles.releaseSizeText}>
              {formatMegabytes(state.release.fileSizeBytes)}
            </Text>
          </View>
          <Text style={styles.verifiedSubtext}>
            Official signed package · SHA-256 verified before install
          </Text>

          {state.release.releaseNotes.length > 0 ? (
            <View style={styles.notesList}>
              {state.release.releaseNotes.slice(0, 4).map((note, idx) => (
                <Text key={idx} style={styles.noteLine}>
                  • {note}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {state.status === 'downloading' ? (
        <View style={styles.progressSection}>
          <View style={styles.progressHeaderRow}>
            <Text style={styles.progressLabel}>
              {pct !== null ? `Downloading update (${pct}%)` : 'Downloading update…'}
            </Text>
            <Text style={styles.progressBytes}>
              {formatMegabytes(state.bytesWritten)} /{' '}
              {formatMegabytes(state.totalBytes)}
            </Text>
          </View>
          <View style={styles.progressTrack}>
            <View
              style={[
                styles.progressFill,
                { width: `${pct !== null ? pct : 15}%` },
              ]}
            />
          </View>
        </View>
      ) : null}

      {state.error ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>{state.error}</Text>
        </View>
      ) : state.statusMessage ? (
        <Text style={styles.statusMessageText}>{state.statusMessage}</Text>
      ) : null}

      <View style={styles.actionsCol}>
        {state.status === 'permission_required' ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => void openAndroidUpdatePermissionSettings()}
            style={({ pressed }) => [
              styles.primaryBtn,
              pressed && styles.buttonPressed,
            ]}
          >
            <Text style={styles.primaryBtnText}>Allow In-App Updates</Text>
          </Pressable>
        ) : available && state.cachedFilePath ? (
          <Pressable
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => void triggerCapturedApkInstall()}
            style={({ pressed }) => [
              styles.primaryBtn,
              isBusy && styles.btnDisabled,
              pressed && styles.buttonPressed,
            ]}
          >
            {state.status === 'installing' ? (
              <ActivityIndicator size="small" color={colors.onPrimary} />
            ) : (
              <Text style={styles.primaryBtnText}>
                Install Update v{state.release?.version}
              </Text>
            )}
          </Pressable>
        ) : available ? (
          <Pressable
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => void downloadAndInstallAppUpdate()}
            style={({ pressed }) => [
              styles.primaryBtn,
              isBusy && styles.btnDisabled,
              pressed && styles.buttonPressed,
            ]}
          >
            {state.status === 'downloading' ? (
              <ActivityIndicator size="small" color={colors.onPrimary} />
            ) : (
              <Text style={styles.primaryBtnText}>
                {state.status === 'error'
                  ? 'Retry Update Download'
                  : `Update Now (${formatMegabytes(state.release?.fileSizeBytes ?? 0)})`}
              </Text>
            )}
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          disabled={isBusy}
          onPress={() => void checkForAppUpdate({ silent: false, force: true })}
          style={({ pressed }) => [
            available ? styles.secondaryBtn : styles.primaryBtn,
            isBusy && styles.btnDisabled,
            pressed && styles.buttonPressed,
          ]}
        >
          {state.status === 'checking' ? (
            <ActivityIndicator
              size="small"
              color={available ? colors.primary : colors.onPrimary}
            />
          ) : (
            <Text
              style={
                available ? styles.secondaryBtnText : styles.primaryBtnText
              }
            >
              Check for Updates
            </Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    flexOne: {
      flex: 1,
      minWidth: 0,
    },
    homeBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      backgroundColor: colors.accentSoft,
      borderWidth: 1,
      borderColor: colors.primary,
      borderRadius: 14,
      paddingHorizontal: 12,
      paddingVertical: 10,
      marginBottom: 12,
    },
    homeBannerBadge: {
      backgroundColor: colors.primary,
      borderRadius: 6,
      paddingHorizontal: 7,
      paddingVertical: 3,
    },
    homeBannerBadgeText: {
      color: colors.onPrimary,
      fontSize: 10,
      fontWeight: '800',
      letterSpacing: 0.4,
    },
    homeBannerTitle: {
      color: colors.text,
      fontSize: 13.5,
      fontWeight: '800',
    },
    homeBannerSubtitle: {
      color: colors.muted,
      fontSize: 11.5,
      marginTop: 1,
    },
    homeBannerCtaPill: {
      backgroundColor: colors.primary,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
    },
    homeBannerCtaText: {
      color: colors.onPrimary,
      fontSize: 12,
      fontWeight: '700',
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 16,
      gap: 10,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    cardTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    cardSubtitle: {
      fontSize: 12.5,
      color: colors.muted,
      marginTop: 2,
    },
    statusPill: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
    },
    statusPillSuccess: {
      backgroundColor: colors.successSoft,
    },
    statusPillHighlight: {
      backgroundColor: colors.accentSoft,
    },
    statusPillText: {
      fontSize: 11,
      fontWeight: '800',
    },
    statusPillTextSuccess: {
      color: colors.success,
    },
    statusPillTextHighlight: {
      color: colors.primary,
    },
    releaseBox: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      padding: 12,
      gap: 4,
    },
    releaseMetaRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 6,
    },
    releaseVersionText: {
      fontSize: 13.5,
      fontWeight: '700',
      color: colors.text,
    },
    releaseSizeText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
      fontVariant: ['tabular-nums'],
    },
    verifiedSubtext: {
      fontSize: 11.5,
      color: colors.muted,
    },
    notesList: {
      marginTop: 6,
      gap: 3,
    },
    noteLine: {
      fontSize: 12.5,
      color: colors.text,
      lineHeight: 17,
    },
    progressSection: {
      gap: 6,
    },
    progressHeaderRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 6,
    },
    progressLabel: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.primary,
    },
    progressBytes: {
      fontSize: 11.5,
      color: colors.muted,
      fontVariant: ['tabular-nums'],
    },
    progressTrack: {
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.surfaceMuted,
      overflow: 'hidden',
    },
    progressFill: {
      height: '100%',
      borderRadius: 4,
      backgroundColor: colors.primary,
    },
    errorBanner: {
      backgroundColor: colors.dangerSoft,
      borderRadius: 10,
      padding: 10,
      borderWidth: 1,
      borderColor: colors.danger,
    },
    errorBannerText: {
      color: colors.danger,
      fontSize: 12.5,
      lineHeight: 17,
    },
    statusMessageText: {
      color: colors.muted,
      fontSize: 12.5,
      lineHeight: 17,
    },
    actionsCol: {
      gap: 8,
      marginTop: 2,
    },
    primaryBtn: {
      backgroundColor: colors.primary,
      borderRadius: 12,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 14,
    },
    primaryBtnText: {
      color: colors.onPrimary,
      fontSize: 14,
      fontWeight: '700',
    },
    secondaryBtn: {
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      minHeight: 42,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 14,
      borderWidth: 1,
      borderColor: colors.border,
    },
    secondaryBtnText: {
      color: colors.text,
      fontSize: 13.5,
      fontWeight: '600',
    },
    btnDisabled: {
      opacity: 0.6,
    },
    buttonPressed: {
      opacity: 0.8,
    },
  });
