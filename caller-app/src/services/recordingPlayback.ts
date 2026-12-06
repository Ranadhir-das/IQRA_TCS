import type {
  NativePlaybackStartOptions,
  NativePlaybackStartResult,
  NativePlaybackState,
} from '../../modules/recording-sync/src/RecordingSync.types.ts';
import { API_BASE_URL } from '../constants/config.ts';
import {
  getAccessToken,
  refreshAccessTokenSingleFlight,
} from './api.ts';

export const PLAYBACK_SPEED_STEPS = [1, 1.25, 1.5, 2] as const;

export const EMPTY_PLAYBACK_STATE: NativePlaybackState = {
  active: false,
  callId: null,
  isPlaying: false,
  isBuffering: false,
  positionMs: 0,
  durationMs: 0,
  playbackRate: 1,
  didJustFinish: false,
};

export interface RecordingPlaybackAdapter {
  startRecordingPlayback(
    options: NativePlaybackStartOptions
  ): Promise<NativePlaybackStartResult>;
  pauseRecordingPlayback(): Promise<NativePlaybackState>;
  resumeRecordingPlayback(): Promise<NativePlaybackState>;
  seekRecordingPlayback(positionMs: number): Promise<NativePlaybackState>;
  setRecordingPlaybackRate(rate: number): Promise<NativePlaybackState>;
  getRecordingPlaybackState(): Promise<NativePlaybackState>;
  stopRecordingPlayback(): Promise<boolean>;
}

export interface PlaybackStartOutcome {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  state: NativePlaybackState;
}

let customPlaybackAdapter: RecordingPlaybackAdapter | null = null;
let cachedNativeAdapter: RecordingPlaybackAdapter | null | undefined;

export function setRecordingPlaybackAdapter(
  adapter: RecordingPlaybackAdapter | null
): void {
  customPlaybackAdapter = adapter;
}

async function resolvePlaybackAdapter(): Promise<RecordingPlaybackAdapter | null> {
  if (customPlaybackAdapter) {
    return customPlaybackAdapter;
  }
  if (cachedNativeAdapter !== undefined) {
    return cachedNativeAdapter;
  }
  try {
    const mod = await import('../../modules/recording-sync/src/RecordingSyncModule.ts');
    const nativeMod = mod.default;
    if (nativeMod && typeof nativeMod.startRecordingPlayback === 'function') {
      cachedNativeAdapter = nativeMod;
      return nativeMod;
    }
  } catch {
    // Non-native runtime (e.g. Node unit tests or unsupported web env)
  }
  cachedNativeAdapter = null;
  return null;
}

/**
 * Builds the authenticated API streaming URL for a logged outgoing call recording.
 * Audio is streamed on demand from server storage without saving permanently on phone.
 */
export function buildCallRecordingStreamUrl(
  callId: number,
  apiBaseUrl: string = API_BASE_URL
): string {
  const base = apiBaseUrl.trim().replace(/\/+$/, '');
  return `${base}/calls/${encodeURIComponent(String(callId))}/recording/stream/`;
}

export function formatPlaybackMs(rawMs: number | null | undefined): string {
  const safeMs =
    typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs > 0
      ? Math.floor(rawMs)
      : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function clampSeekPositionMs(targetMs: number, durationMs: number): number {
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (!Number.isFinite(targetMs) || targetMs <= 0) return 0;
  if (safeDuration > 0 && targetMs > safeDuration) return safeDuration;
  return Math.floor(targetMs);
}

export function nextPlaybackRate(currentRate: number): number {
  const idx = PLAYBACK_SPEED_STEPS.findIndex(
    (step) => Math.abs(step - currentRate) < 0.05
  );
  if (idx < 0 || idx === PLAYBACK_SPEED_STEPS.length - 1) {
    return PLAYBACK_SPEED_STEPS[0];
  }
  return PLAYBACK_SPEED_STEPS[idx + 1];
}

function normalizeNativeState(
  raw: Partial<NativePlaybackState> | null | undefined
): NativePlaybackState {
  if (!raw) return { ...EMPTY_PLAYBACK_STATE };
  return {
    active: Boolean(raw.active),
    callId: typeof raw.callId === 'number' ? raw.callId : null,
    isPlaying: Boolean(raw.isPlaying),
    isBuffering: Boolean(raw.isBuffering),
    positionMs: typeof raw.positionMs === 'number' && raw.positionMs >= 0 ? raw.positionMs : 0,
    durationMs: typeof raw.durationMs === 'number' && raw.durationMs >= 0 ? raw.durationMs : 0,
    playbackRate:
      typeof raw.playbackRate === 'number' && raw.playbackRate > 0 ? raw.playbackRate : 1,
    didJustFinish: Boolean(raw.didJustFinish),
  };
}

function mapPlaybackError(result: NativePlaybackStartResult): string {
  if (result.statusCode === 404) {
    return 'This call recording is no longer available on the server.';
  }
  if (result.statusCode === 403) {
    return 'You do not have permission to listen to this recording.';
  }
  if (result.statusCode === 401) {
    return 'Your session expired. Please sign in again to play recordings.';
  }
  if (result.statusCode >= 500) {
    return 'Server could not stream this recording right now. Please retry.';
  }
  return result.error?.trim() || 'Unable to stream call recording. Check your connection and retry.';
}

async function resolveBearerToken(): Promise<string> {
  const existing = getAccessToken();
  if (existing) return existing;
  return refreshAccessTokenSingleFlight();
}

/**
 * Streams a call recording from server storage using the caller's Bearer JWT token,
 * automatically refreshing on HTTP 401 once. Uses an ephemeral cache file on Android
 * that is deleted immediately on stop, switch, or screen exit (zero permanent phone storage).
 */
export async function playCallRecordingFromServer(
  callId: number
): Promise<PlaybackStartOutcome> {
  if (!Number.isInteger(callId) || callId <= 0) {
    return {
      ok: false,
      error: 'Invalid call ID.',
      state: { ...EMPTY_PLAYBACK_STATE },
    };
  }

  const adapter = await resolvePlaybackAdapter();
  if (!adapter) {
    return {
      ok: false,
      error: 'In-app audio playback is available on Android devices.',
      state: { ...EMPTY_PLAYBACK_STATE },
    };
  }

  let token: string;
  try {
    token = await resolveBearerToken();
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Please sign in again to stream call recordings.',
      state: { ...EMPTY_PLAYBACK_STATE },
    };
  }

  const streamUrl = buildCallRecordingStreamUrl(callId);
  let result = await adapter.startRecordingPlayback({
    callId,
    streamUrl,
    bearerToken: token,
  });

  if (!result.ok && result.statusCode === 401 && !result.cancelled) {
    try {
      const refreshedToken = await refreshAccessTokenSingleFlight();
      result = await adapter.startRecordingPlayback({
        callId,
        streamUrl,
        bearerToken: refreshedToken,
      });
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : 'Your session expired. Please sign in again.',
        state: { ...EMPTY_PLAYBACK_STATE },
      };
    }
  }

  if (result.cancelled) {
    return {
      ok: false,
      cancelled: true,
      state: { ...EMPTY_PLAYBACK_STATE },
    };
  }

  if (!result.ok) {
    return {
      ok: false,
      error: mapPlaybackError(result),
      state: { ...EMPTY_PLAYBACK_STATE },
    };
  }

  return {
    ok: true,
    state: normalizeNativeState(result),
  };
}

export async function pauseCallRecording(): Promise<NativePlaybackState> {
  const adapter = await resolvePlaybackAdapter();
  if (!adapter) return { ...EMPTY_PLAYBACK_STATE };
  return normalizeNativeState(await adapter.pauseRecordingPlayback());
}

export async function resumeCallRecording(): Promise<NativePlaybackState> {
  const adapter = await resolvePlaybackAdapter();
  if (!adapter) return { ...EMPTY_PLAYBACK_STATE };
  return normalizeNativeState(await adapter.resumeRecordingPlayback());
}

export async function seekCallRecording(positionMs: number): Promise<NativePlaybackState> {
  const adapter = await resolvePlaybackAdapter();
  if (!adapter) return { ...EMPTY_PLAYBACK_STATE };
  return normalizeNativeState(
    await adapter.seekRecordingPlayback(Math.max(0, Math.floor(positionMs)))
  );
}

export async function setCallRecordingSpeed(rate: number): Promise<NativePlaybackState> {
  const adapter = await resolvePlaybackAdapter();
  if (!adapter) return { ...EMPTY_PLAYBACK_STATE };
  return normalizeNativeState(await adapter.setRecordingPlaybackRate(rate));
}

export async function getCallRecordingPlaybackState(): Promise<NativePlaybackState> {
  const adapter = await resolvePlaybackAdapter();
  if (!adapter) return { ...EMPTY_PLAYBACK_STATE };
  return normalizeNativeState(await adapter.getRecordingPlaybackState());
}

export async function stopCallRecording(): Promise<void> {
  const adapter = await resolvePlaybackAdapter();
  if (!adapter) return;
  try {
    await adapter.stopRecordingPlayback();
  } catch {
    // Best-effort stop & cache wipe
  }
}
