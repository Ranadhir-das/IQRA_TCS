import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  LayoutChangeEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { NativePlaybackState } from '../../modules/recording-sync/src/RecordingSync.types.ts';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import {
  EMPTY_PLAYBACK_STATE,
  clampSeekPositionMs,
  formatPlaybackMs,
  getCallRecordingPlaybackState,
  nextPlaybackRate,
  pauseCallRecording,
  playCallRecordingFromServer,
  resumeCallRecording,
  seekCallRecording,
  setCallRecordingSpeed,
  stopCallRecording,
} from '../services/recordingPlayback.ts';
import { formatDurationSeconds } from '../utils/format.ts';

export interface CallRecordingPlayerProps {
  callId: number;
  knownDurationSeconds?: number | null;
  isActive: boolean;
  onActivate: (callId: number) => void;
  onDeactivate: (callId: number) => void;
}

export function CallRecordingPlayer({
  callId,
  knownDurationSeconds,
  isActive,
  onActivate,
  onDeactivate,
}: CallRecordingPlayerProps) {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playback, setPlayback] = useState<NativePlaybackState>({
    ...EMPTY_PLAYBACK_STATE,
  });
  const [trackWidth, setTrackWidth] = useState(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Reset local player UI if another call took over playback
  useEffect(() => {
    if (!isActive) {
      setLoading(false);
      setError(null);
      setPlayback({ ...EMPTY_PLAYBACK_STATE });
    }
  }, [isActive]);

  // Poll native player position smoothly while this call is active & loaded
  useEffect(() => {
    if (!isActive || loading || error) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const state = await getCallRecordingPlaybackState();
        if (cancelled || !isMountedRef.current) return;
        if (state.callId === callId && state.active) {
          setPlayback(state);
        } else if (!state.active && playback.active) {
          setPlayback({ ...EMPTY_PLAYBACK_STATE });
          onDeactivate(callId);
        }
      } catch {
        // Ignore transient poll errors
      }
    };

    const interval = setInterval(() => {
      void poll();
    }, 350);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [callId, error, isActive, loading, onDeactivate, playback.active]);

  const handleStartStream = useCallback(async () => {
    onActivate(callId);
    setLoading(true);
    setError(null);
    try {
      const outcome = await playCallRecordingFromServer(callId);
      if (!isMountedRef.current) return;
      if (outcome.cancelled) {
        setLoading(false);
        return;
      }
      if (!outcome.ok) {
        setError(outcome.error || 'Could not play call recording.');
        setLoading(false);
        return;
      }
      setPlayback(outcome.state);
      setLoading(false);
    } catch (err) {
      if (!isMountedRef.current) return;
      setError(
        err instanceof Error ? err.message : 'Unable to stream call recording.'
      );
      setLoading(false);
    }
  }, [callId, onActivate]);

  const handleTogglePlayPause = useCallback(async () => {
    if (loading) return;
    if (!isActive || !playback.active || playback.callId !== callId) {
      await handleStartStream();
      return;
    }
    if (playback.isPlaying) {
      const next = await pauseCallRecording();
      if (isMountedRef.current) setPlayback(next);
    } else {
      const next = await resumeCallRecording();
      if (isMountedRef.current) setPlayback(next);
    }
  }, [callId, handleStartStream, isActive, loading, playback.active, playback.callId, playback.isPlaying]);

  const handleSkipBy = useCallback(
    async (deltaMs: number) => {
      if (!playback.active || loading) return;
      const target = clampSeekPositionMs(
        playback.positionMs + deltaMs,
        playback.durationMs
      );
      const next = await seekCallRecording(target);
      if (isMountedRef.current) setPlayback(next);
    },
    [loading, playback.active, playback.durationMs, playback.positionMs]
  );

  const handleCycleSpeed = useCallback(async () => {
    if (!playback.active || loading) return;
    const nextRate = nextPlaybackRate(playback.playbackRate);
    const next = await setCallRecordingSpeed(nextRate);
    if (isMountedRef.current) setPlayback(next);
  }, [loading, playback.active, playback.playbackRate]);

  const handleStopAndClose = useCallback(async () => {
    setLoading(false);
    setError(null);
    setPlayback({ ...EMPTY_PLAYBACK_STATE });
    onDeactivate(callId);
    await stopCallRecording();
  }, [callId, onDeactivate]);

  const handleTrackLayout = (event: LayoutChangeEvent) => {
    setTrackWidth(event.nativeEvent.layout.width);
  };

  const handleSeekPress = async (locationX: number) => {
    if (!playback.active || playback.durationMs <= 0 || trackWidth <= 0) return;
    const ratio = Math.max(0, Math.min(1, locationX / trackWidth));
    const targetMs = clampSeekPositionMs(
      Math.round(ratio * playback.durationMs),
      playback.durationMs
    );
    const next = await seekCallRecording(targetMs);
    if (isMountedRef.current) setPlayback(next);
  };

  const durationLabel =
    knownDurationSeconds && knownDurationSeconds > 0
      ? formatDurationSeconds(knownDurationSeconds)
      : null;

  if (!isActive) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Play call recording for call #${callId}`}
        onPress={() => void handleStartStream()}
        style={({ pressed }) => [
          styles.listenTriggerBtn,
          pressed && styles.pressed,
        ]}
      >
        <View style={styles.listenIconBadge}>
          <Text style={styles.listenIconGlyph}>▶</Text>
        </View>
        <View style={styles.listenTextCol}>
          <Text style={styles.listenTriggerTitle} numberOfLines={1}>
            Listen to Recording
          </Text>
          <Text style={styles.listenTriggerSub} numberOfLines={1}>
            {durationLabel
              ? `${durationLabel} · Streams from server`
              : 'Streams from server · No device storage used'}
          </Text>
        </View>
        <Text style={styles.listenTriggerChevron}>›</Text>
      </Pressable>
    );
  }

  const effectiveDurationMs =
    playback.durationMs > 0
      ? playback.durationMs
      : (knownDurationSeconds ?? 0) * 1000;
  const progressRatio =
    effectiveDurationMs > 0
      ? Math.max(0, Math.min(1, playback.positionMs / effectiveDurationMs))
      : 0;
  const rateLabel =
    playback.playbackRate === 1
      ? '1x'
      : `${Number(playback.playbackRate.toFixed(2))}x`;

  return (
    <View style={styles.playerBox}>
      <View style={styles.playerHeaderRow}>
        <View style={styles.playerHeaderLeft}>
          <View
            style={[
              styles.liveDot,
              {
                backgroundColor: error
                  ? colors.danger
                  : loading
                    ? colors.warning
                    : playback.isPlaying
                      ? colors.success
                      : colors.primary,
              },
            ]}
          />
          <Text style={styles.playerHeaderLabel} numberOfLines={1}>
            {loading
              ? 'Streaming audio…'
              : error
                ? 'Playback failed'
                : playback.didJustFinish
                  ? 'Finished · Tap play to replay'
                  : playback.isPlaying
                    ? 'Playing recording'
                    : 'Paused'}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close recording player"
          onPress={() => void handleStopAndClose()}
          hitSlop={8}
          style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
        >
          <Text style={styles.closeBtnText}>✕</Text>
        </Pressable>
      </View>

      {error ? (
        <View style={styles.errorRow}>
          <Text style={styles.errorText}>{error}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleStartStream()}
            style={({ pressed }) => [styles.retryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.retryBtnText}>Retry</Text>
          </Pressable>
        </View>
      ) : (
        <>
          <View style={styles.controlsRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={playback.isPlaying ? 'Pause' : 'Play'}
              disabled={loading}
              onPress={() => void handleTogglePlayPause()}
              style={({ pressed }) => [
                styles.playPauseBtn,
                loading && styles.btnDisabled,
                pressed && styles.pressed,
              ]}
            >
              {loading ? (
                <ActivityIndicator size="small" color={colors.onPrimary} />
              ) : (
                <Text style={styles.playPauseGlyph}>
                  {playback.isPlaying ? '❚❚' : '▶'}
                </Text>
              )}
            </Pressable>

            <View style={styles.progressCol}>
              <Pressable
                accessibilityRole="adjustable"
                accessibilityLabel="Seek recording position"
                disabled={loading || effectiveDurationMs <= 0}
                onLayout={handleTrackLayout}
                onPress={(e) => void handleSeekPress(e.nativeEvent.locationX)}
                style={styles.progressTouchArea}
              >
                <View style={styles.progressTrack}>
                  <View
                    style={[
                      styles.progressFill,
                      { width: `${Math.round(progressRatio * 100)}%` },
                    ]}
                  />
                </View>
              </Pressable>
              <View style={styles.timeRow}>
                <Text style={styles.timeText}>
                  {formatPlaybackMs(playback.positionMs)}
                </Text>
                <Text style={styles.timeText}>
                  {formatPlaybackMs(effectiveDurationMs)}
                </Text>
              </View>
            </View>
          </View>

          <View style={styles.secondaryControlsRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Rewind 10 seconds"
              disabled={loading || !playback.active}
              onPress={() => void handleSkipBy(-10_000)}
              style={({ pressed }) => [
                styles.miniControlBtn,
                (loading || !playback.active) && styles.btnDisabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.miniControlText}>-10s</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Forward 10 seconds"
              disabled={loading || !playback.active}
              onPress={() => void handleSkipBy(10_000)}
              style={({ pressed }) => [
                styles.miniControlBtn,
                (loading || !playback.active) && styles.btnDisabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.miniControlText}>+10s</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Playback speed ${rateLabel}`}
              disabled={loading || !playback.active}
              onPress={() => void handleCycleSpeed()}
              style={({ pressed }) => [
                styles.speedPillBtn,
                (loading || !playback.active) && styles.btnDisabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.speedPillText}>{rateLabel}</Text>
            </Pressable>

            <Text style={styles.cleanStorageNote} numberOfLines={1}>
              Auto-cleared on close
            </Text>
          </View>
        </>
      )}
    </View>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    pressed: {
      opacity: 0.78,
    },
    btnDisabled: {
      opacity: 0.5,
    },
    listenTriggerBtn: {
      marginTop: 10,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      backgroundColor: colors.accentSoft,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingHorizontal: 11,
      paddingVertical: 9,
    },
    listenIconBadge: {
      width: 30,
      height: 30,
      borderRadius: 15,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    listenIconGlyph: {
      color: colors.onPrimary,
      fontSize: 11,
      fontWeight: '800',
      marginLeft: 2,
    },
    listenTextCol: {
      flex: 1,
      minWidth: 0,
    },
    listenTriggerTitle: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.primary,
    },
    listenTriggerSub: {
      fontSize: 11.5,
      color: colors.secondary,
      marginTop: 1,
    },
    listenTriggerChevron: {
      fontSize: 18,
      fontWeight: '700',
      color: colors.primary,
      flexShrink: 0,
    },
    playerBox: {
      marginTop: 10,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.primary,
      borderRadius: 12,
      padding: 12,
      gap: 10,
    },
    playerHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    playerHeaderLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      flex: 1,
      minWidth: 0,
    },
    liveDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      flexShrink: 0,
    },
    playerHeaderLabel: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.secondary,
      flex: 1,
      minWidth: 0,
    },
    closeBtn: {
      width: 24,
      height: 24,
      borderRadius: 12,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    closeBtnText: {
      fontSize: 11,
      fontWeight: '800',
      color: colors.muted,
    },
    controlsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    playPauseBtn: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    playPauseGlyph: {
      color: colors.onPrimary,
      fontSize: 13,
      fontWeight: '800',
    },
    progressCol: {
      flex: 1,
      minWidth: 0,
    },
    progressTouchArea: {
      paddingVertical: 8,
      justifyContent: 'center',
    },
    progressTrack: {
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.surfaceMuted,
      overflow: 'hidden',
    },
    progressFill: {
      height: '100%',
      borderRadius: 3,
      backgroundColor: colors.primary,
    },
    timeRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      marginTop: 2,
    },
    timeText: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
      fontVariant: ['tabular-nums'],
    },
    secondaryControlsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 8,
    },
    miniControlBtn: {
      backgroundColor: colors.surfaceMuted,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 5,
    },
    miniControlText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.secondary,
    },
    speedPillBtn: {
      backgroundColor: colors.accentSoft,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 5,
    },
    speedPillText: {
      fontSize: 11.5,
      fontWeight: '800',
      color: colors.primary,
    },
    cleanStorageNote: {
      marginLeft: 'auto',
      fontSize: 10.5,
      fontWeight: '600',
      color: colors.muted,
      flexShrink: 1,
    },
    errorRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      backgroundColor: colors.dangerSoft,
      borderRadius: 10,
      paddingHorizontal: 10,
      paddingVertical: 8,
    },
    errorText: {
      flex: 1,
      minWidth: 0,
      fontSize: 12,
      fontWeight: '600',
      color: colors.danger,
      lineHeight: 17,
    },
    retryBtn: {
      backgroundColor: colors.danger,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 6,
      flexShrink: 0,
    },
    retryBtnText: {
      fontSize: 12,
      fontWeight: '700',
      color: '#FFFFFF',
    },
  });
