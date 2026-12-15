/**
 * Outgoing-only Call Recording Sync & Verified Post-Sync Device Cleanup Engine.
 *
 * Strictly obeys all IQRA TCS product boundaries:
 * 1. ONLY syncs recordings matching logged outgoing CRM lead calls (NO incoming call scanning).
 * 2. NO AI transcription, summaries, or lead scoring.
 * 3. ALWAYS deletes local staged files and deletes the phone's original recording file
 *    ONLY AFTER the server confirms exact call ID + byte size + SHA-256 checksum.
 */

import { PermissionsAndroid, Platform } from 'react-native';
import RecordingSyncModule, {
  type NativeDeviceRecordingProfile,
  type NativeScannedRecording,
} from '../../modules/recording-sync/src/RecordingSyncModule.ts';
import { API_BASE_URL } from '../constants/config.ts';
import type {
  CallRecordingUploadResponse,
  RecordingSourceType,
  RecordingSyncConfig,
  RecordingSyncJob,
} from '../types/index.ts';
import {
  getAccessToken,
  parseDrfErrorPayload,
  refreshAccessTokenSingleFlight,
} from './api.ts';
import {
  matchOutgoingRecording,
  type ScannedAudioCandidate,
} from './recordingMatcher.ts';
import {
  loadPendingCleanupUris,
  loadRecordingSyncConfig,
  loadRecordingSyncJobs,
  savePendingCleanupUris,
  saveRecordingSyncConfig,
  saveRecordingSyncJobs,
} from './recordingSyncStore.ts';
import {
  mergeUniqueCleanupUris,
  verifyServerUploadReceipt,
} from './recordingUploadContract.ts';

const PROBE_DELAYS_MS = [4_000, 15_000, 45_000];
const MAX_AUTO_SYNC_ATTEMPTS = 6;
const SCAN_LOOKBACK_MS = 36 * 60 * 60 * 1000; // 36 hours max lookback for outgoing jobs

export interface RecordingSyncSnapshot {
  userId: number;
  nativeAvailable: boolean;
  audioPermissionGranted: boolean;
  folderGranted: boolean;
  folderWritable: boolean;
  config: RecordingSyncConfig;
  jobs: RecordingSyncJob[];
  pendingCleanupUris: string[];
  syncing: boolean;
  deviceProfile: NativeDeviceRecordingProfile | null;
}

type SyncListener = () => void;
const listeners = new Set<SyncListener>();

let activeSyncPromise: Promise<void> | null = null;
const scheduledProbeTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function subscribeRecordingSync(listener: SyncListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function isRecordingSyncNativeAvailable(): boolean {
  return Platform.OS === 'android' && Boolean(RecordingSyncModule);
}

export async function requestAndroidAudioReadPermission(): Promise<boolean> {
  if (!isRecordingSyncNativeAvailable() || !RecordingSyncModule) {
    return false;
  }
  try {
    const already = await RecordingSyncModule.hasAudioReadPermission();
    if (already) return true;

    const permName = await RecordingSyncModule.getRequiredAudioPermissionName();
    const granted = await PermissionsAndroid.request(
      permName as Parameters<typeof PermissionsAndroid.request>[0],
      {
        title: 'Call Recording Access',
        message:
          'IQRA TCS needs audio access to detect your outgoing lead call recordings, upload them to the CRM, and free phone storage after sync.',
        buttonPositive: 'Allow',
        buttonNegative: 'Not Now',
      }
    );
    const ok = granted === PermissionsAndroid.RESULTS.GRANTED;
    notifyListeners();
    return ok;
  } catch {
    return false;
  }
}

export async function getRecordingSyncSnapshot(
  userId: number
): Promise<RecordingSyncSnapshot> {
  const nativeAvailable = isRecordingSyncNativeAvailable();
  const [config, jobs, pendingCleanupUris] = await Promise.all([
    loadRecordingSyncConfig(userId),
    loadRecordingSyncJobs(userId),
    loadPendingCleanupUris(userId),
  ]);

  let audioPermissionGranted = false;
  let folderGranted = false;
  let folderWritable = false;
  let deviceProfile: NativeDeviceRecordingProfile | null = null;

  if (nativeAvailable && RecordingSyncModule) {
    try {
      const [hasPerm, profile, folderCheck] = await Promise.all([
        RecordingSyncModule.hasAudioReadPermission().catch(() => false),
        RecordingSyncModule.getDeviceRecordingProfile().catch(() => null),
        config.folderUri
          ? RecordingSyncModule.checkFolderAccess(config.folderUri).catch(() => ({
              granted: false,
              writable: false,
            }))
          : Promise.resolve({ granted: false, writable: false }),
      ]);
      audioPermissionGranted = hasPerm;
      deviceProfile = profile;
      folderGranted = folderCheck.granted;
      folderWritable = folderCheck.writable;

      if (config.folderUri && config.folderWritable !== folderWritable) {
        await saveRecordingSyncConfig(userId, {
          ...config,
          folderWritable,
        });
      }
    } catch {
      // Non-fatal fallback
    }
  }

  return {
    userId,
    nativeAvailable,
    audioPermissionGranted,
    folderGranted,
    folderWritable,
    config: { ...config, folderWritable },
    jobs,
    pendingCleanupUris,
    syncing: Boolean(activeSyncPromise),
    deviceProfile,
  };
}

export async function updateRecordingSyncSettings(
  userId: number,
  updates: Partial<RecordingSyncConfig>
): Promise<RecordingSyncConfig> {
  const current = await loadRecordingSyncConfig(userId);
  const next = await saveRecordingSyncConfig(userId, {
    ...current,
    ...updates,
  });
  notifyListeners();
  return next;
}

export async function selectRecordingFolderForUser(userId: number): Promise<{
  cancelled: boolean;
  folderName: string | null;
  writable: boolean;
}> {
  if (!isRecordingSyncNativeAvailable() || !RecordingSyncModule) {
    return { cancelled: true, folderName: null, writable: false };
  }
  const profile = await RecordingSyncModule.getDeviceRecordingProfile().catch(() => null);
  const result = await RecordingSyncModule.pickRecordingFolder(
    profile?.suggestedRelativePath ?? null
  );
  if (result.cancelled || !result.uri) {
    return { cancelled: true, folderName: null, writable: false };
  }
  await updateRecordingSyncSettings(userId, {
    folderUri: result.uri,
    folderName: result.displayName || 'Call Recordings',
    folderWritable: Boolean(result.writable),
    autoSyncEnabled: true,
  });
  void runOutgoingRecordingSyncPass(userId);
  return {
    cancelled: false,
    folderName: result.displayName || 'Call Recordings',
    writable: Boolean(result.writable),
  };
}

export async function clearSelectedRecordingFolder(userId: number): Promise<void> {
  await updateRecordingSyncSettings(userId, {
    folderUri: null,
    folderName: null,
    folderWritable: false,
  });
}

export async function openDeviceCallRecordingSettings(): Promise<boolean> {
  if (!isRecordingSyncNativeAvailable() || !RecordingSyncModule) {
    return false;
  }
  try {
    return await RecordingSyncModule.openCallRecordingSettings();
  } catch {
    return false;
  }
}

async function uploadStagedWithAuthRefresh(params: {
  callId: number;
  localPath: string;
  originalFilename: string;
  mimeType: string;
  durationSeconds: number | null;
  sourceType: RecordingSourceType;
}): Promise<{ statusCode: number; payload: CallRecordingUploadResponse | null; errorMessage: string | null }> {
  if (!RecordingSyncModule) {
    throw new Error('Native recording sync module is unavailable.');
  }

  const uploadUrl = `${API_BASE_URL}/calls/${params.callId}/recording/`;

  const attemptUpload = async (token: string) => {
    const res = await RecordingSyncModule!.uploadStagedRecording({
      uploadUrl,
      bearerToken: token,
      localPath: params.localPath,
      originalFilename: params.originalFilename,
      mimeType: params.mimeType,
      durationSeconds: params.durationSeconds,
      sourceType: params.sourceType,
    });
    let parsed: unknown = null;
    if (res.body) {
      try {
        parsed = JSON.parse(res.body);
      } catch {
        parsed = null;
      }
    }
    return { statusCode: res.statusCode, parsed };
  };

  let token = getAccessToken();
  if (!token) {
    token = await refreshAccessTokenSingleFlight();
  }

  let response = await attemptUpload(token);
  if (response.statusCode === 401) {
    const refreshed = await refreshAccessTokenSingleFlight();
    response = await attemptUpload(refreshed);
  }

  if (response.statusCode === 200 || response.statusCode === 201) {
    return {
      statusCode: response.statusCode,
      payload: response.parsed as CallRecordingUploadResponse | null,
      errorMessage: null,
    };
  }

  const drfErr = parseDrfErrorPayload(response.parsed, response.statusCode);
  return {
    statusCode: response.statusCode,
    payload: null,
    errorMessage: drfErr.message,
  };
}

/**
 * Stages a device audio URI, uploads it to IQRA TCS with strict SHA-256 receipt
 * verification, ALWAYS cleans up the private staged temp file, and deletes the
 * original device recording ONLY AFTER cryptographic server verification succeeds.
 */
async function stageUploadAndCleanupRecording(params: {
  userId: number;
  callId: number;
  sourceUri: string;
  sourceKind: 'mediastore' | 'saf' | 'manual';
  sourceType: RecordingSourceType;
  fallbackDurationSeconds: number;
  deleteAfterSync: boolean;
}): Promise<{
  uploaded: boolean;
  fileName: string;
  fileSize: number;
  cleanupState: RecordingSyncJob['deviceCleanupState'];
  requiresConfirmationUri: string | null;
  errorMessage: string | null;
  permanentFailure: boolean;
  rateLimited?: boolean;
}> {
  if (!RecordingSyncModule) {
    return {
      uploaded: false,
      fileName: '',
      fileSize: 0,
      cleanupState: 'pending',
      requiresConfirmationUri: null,
      errorMessage: 'Call recording sync requires the IQRA TCS Android app.',
      permanentFailure: true,
    };
  }

  const staged = await RecordingSyncModule.stageRecordingFile(
    params.sourceUri,
    `call_${params.callId}`
  );

  try {
    const durationSec =
      staged.durationMs !== null && staged.durationMs > 0
        ? Math.max(1, Math.round(staged.durationMs / 1000))
        : params.fallbackDurationSeconds >= 0
          ? params.fallbackDurationSeconds
          : null;

    const uploadResult = await uploadStagedWithAuthRefresh({
      callId: params.callId,
      localPath: staged.localPath,
      originalFilename: staged.name,
      mimeType: staged.mimeType,
      durationSeconds: durationSec,
      sourceType: params.sourceType,
    });

    if (uploadResult.statusCode === 409) {
      // Another recording is already durably stored for this call; stop retrying.
      return {
        uploaded: false,
        fileName: staged.name,
        fileSize: staged.size,
        cleanupState: 'skipped',
        requiresConfirmationUri: null,
        errorMessage: uploadResult.errorMessage || 'A recording is already attached to this call.',
        permanentFailure: true,
      };
    }

    if (uploadResult.statusCode !== 200 && uploadResult.statusCode !== 201) {
      const permanent = uploadResult.statusCode === 400 || uploadResult.statusCode === 403 || uploadResult.statusCode === 404;
      return {
        uploaded: false,
        fileName: staged.name,
        fileSize: staged.size,
        cleanupState: 'pending',
        requiresConfirmationUri: null,
        errorMessage: uploadResult.errorMessage || `Upload failed (HTTP ${uploadResult.statusCode}).`,
        permanentFailure: permanent,
        rateLimited: uploadResult.statusCode === 429,
      };
    }

    // STRICT CRYPTOGRAPHIC GATE BEFORE ANY SOURCE FILE DELETION!
    const verification = verifyServerUploadReceipt(
      {
        callId: params.callId,
        stagedSize: staged.size,
        stagedSha256: staged.sha256,
      },
      uploadResult.payload
    );

    if (!verification.verified) {
      return {
        uploaded: false,
        fileName: staged.name,
        fileSize: staged.size,
        cleanupState: 'pending',
        requiresConfirmationUri: null,
        errorMessage: verification.reason,
        permanentFailure: false,
      };
    }

    // Verified! Now remove the original recording from mobile storage if enabled.
    let cleanupState: RecordingSyncJob['deviceCleanupState'] = 'skipped';
    let requiresConfirmationUri: string | null = null;

    if (params.deleteAfterSync) {
      const del = await RecordingSyncModule.deleteSourceRecording(params.sourceUri).catch(
        () => ({
          deleted: false,
          method: 'error',
          requiresUserConfirmation: true,
          alreadyMissing: false,
        })
      );
      if (del.deleted || del.alreadyMissing) {
        cleanupState = 'deleted';
      } else if (del.requiresUserConfirmation) {
        cleanupState = 'requires_confirmation';
        requiresConfirmationUri = params.sourceUri;
      } else {
        cleanupState = 'pending';
      }
    }

    return {
      uploaded: true,
      fileName: staged.name,
      fileSize: staged.size,
      cleanupState,
      requiresConfirmationUri,
      errorMessage: null,
      permanentFailure: false,
    };
  } finally {
    // Always remove the app's private staged temp copy so internal storage stays clean!
    await RecordingSyncModule.deleteStagedFile(staged.localPath).catch(() => {});
  }
}

async function scanDeviceCandidates(
  config: RecordingSyncConfig,
  minModifiedMs: number
): Promise<ScannedAudioCandidate[]> {
  if (!RecordingSyncModule) return [];

  const merged: NativeScannedRecording[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (items: NativeScannedRecording[]) => {
    for (const item of items) {
      const dedupeKey = `${item.name.toLowerCase()}::${item.size}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      merged.push(item);
    }
  };

  // 1. Prefer SAF folder first (persisted write grant unlocks silent auto-delete!)
  if (config.folderUri) {
    const access = await RecordingSyncModule.checkFolderAccess(config.folderUri).catch(
      () => ({ granted: false, writable: false })
    );
    if (access.granted) {
      const safFiles = await RecordingSyncModule.scanRecordingFolder(
        config.folderUri,
        minModifiedMs,
        80,
        true
      ).catch(() => []);
      pushUnique(safFiles);
    }
  }

  // 2. MediaStore fast OEM scan fallback/supplement
  const hasPerm = await RecordingSyncModule.hasAudioReadPermission().catch(() => false);
  if (hasPerm) {
    const mediaFiles = await RecordingSyncModule.scanMediaStoreCallRecordings(
      minModifiedMs,
      80
    ).catch(() => []);
    pushUnique(mediaFiles);
  }

  return merged;
}

export async function enqueueOutgoingCallForRecordingSync(params: {
  userId: number;
  callId: number;
  leadId: number;
  leadName: string;
  leadPhone: string;
  startedAtIso: string;
  endedAtIso: string;
  durationSeconds: number;
}): Promise<void> {
  if (!params.userId || !params.callId) return;

  const nowIso = new Date().toISOString();
  const jobs = await loadRecordingSyncJobs(params.userId);
  const existing = jobs.find((j) => j.callId === params.callId);

  if (existing && existing.status === 'uploaded') {
    return;
  }

  const nextJob: RecordingSyncJob = existing
    ? {
        ...existing,
        leadName: params.leadName || existing.leadName,
        leadPhone: params.leadPhone || existing.leadPhone,
        startedAtIso: params.startedAtIso || existing.startedAtIso,
        endedAtIso: params.endedAtIso || existing.endedAtIso,
        durationSeconds: params.durationSeconds,
        status: 'pending',
        updatedAtIso: nowIso,
      }
    : {
        callId: params.callId,
        leadId: params.leadId,
        leadName: params.leadName,
        leadPhone: params.leadPhone,
        startedAtIso: params.startedAtIso,
        endedAtIso: params.endedAtIso,
        durationSeconds: params.durationSeconds,
        status: 'pending',
        attempts: 0,
        matchedFileName: null,
        matchedSourceUri: null,
        matchedSourceKind: null,
        matchedFileSize: null,
        deviceCleanupState: 'pending',
        lastError: null,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
        uploadedAtIso: null,
      };

  const updated = [nextJob, ...jobs.filter((j) => j.callId !== params.callId)];
  await saveRecordingSyncJobs(params.userId, updated);
  notifyListeners();

  const config = await loadRecordingSyncConfig(params.userId);
  if (!config.autoSyncEnabled || !isRecordingSyncNativeAvailable()) {
    return;
  }

  // Schedule non-blocking staggered probes so OEM dialers finish flushing & indexing audio
  for (const delayMs of PROBE_DELAYS_MS) {
    const key = `${params.userId}:${params.callId}:${delayMs}`;
    const existingTimer = scheduledProbeTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      scheduledProbeTimers.delete(key);
      void runOutgoingRecordingSyncPass(params.userId);
    }, delayMs);
    scheduledProbeTimers.set(key, timer);
  }
}

export async function runOutgoingRecordingSyncPass(userId: number): Promise<void> {
  if (!userId || !isRecordingSyncNativeAvailable() || !RecordingSyncModule) {
    return;
  }
  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  activeSyncPromise = (async () => {
    notifyListeners();
    try {
      await RecordingSyncModule!.cleanupOrphanedStagedFiles(30).catch(() => {});

      const config = await loadRecordingSyncConfig(userId);
      if (!config.autoSyncEnabled) {
        return;
      }

      const jobs = await loadRecordingSyncJobs(userId);
      const pendingJobs = jobs.filter(
        (j) =>
          (j.status === 'pending' || j.status === 'failed' || j.status === 'unmatched') &&
          j.attempts < MAX_AUTO_SYNC_ATTEMPTS
      );
      if (pendingJobs.length === 0) {
        return;
      }

      const oldestStartMs = pendingJobs.reduce((acc, j) => {
        const ts = Date.parse(j.startedAtIso);
        return Number.isFinite(ts) && ts < acc ? ts : acc;
      }, Date.now());
      const minModifiedMs = Math.max(
        Date.now() - SCAN_LOOKBACK_MS,
        oldestStartMs - 5 * 60 * 1000
      );

      const candidates = await scanDeviceCandidates(config, minModifiedMs);
      const claimedUris = new Set<string>(
        jobs
          .filter((j) => j.status === 'uploaded' && j.matchedSourceUri)
          .map((j) => j.matchedSourceUri as string)
      );

      let workingJobs = [...jobs];
      let cleanupUris = await loadPendingCleanupUris(userId);

      for (const job of pendingJobs) {
        const match = matchOutgoingRecording(job, candidates, claimedUris);
        const nowIso = new Date().toISOString();

        if (!match) {
          const nextAttempts = job.attempts + 1;
          const nextStatus: RecordingSyncJob['status'] =
            nextAttempts >= MAX_AUTO_SYNC_ATTEMPTS ? 'unmatched' : 'pending';
          workingJobs = workingJobs.map((item) =>
            item.callId === job.callId
              ? {
                  ...item,
                  attempts: nextAttempts,
                  status: nextStatus,
                  lastError:
                    nextStatus === 'unmatched'
                      ? 'No matching recording found automatically. You can attach audio manually.'
                      : null,
                  updatedAtIso: nowIso,
                }
              : item
          );
          await saveRecordingSyncJobs(userId, workingJobs);
          notifyListeners();
          continue;
        }

        // Mark uploading
        workingJobs = workingJobs.map((item) =>
          item.callId === job.callId
            ? {
                ...item,
                status: 'uploading',
                matchedFileName: match.candidate.name,
                matchedSourceUri: match.candidate.uri,
                matchedSourceKind: match.candidate.sourceKind,
                matchedFileSize: match.candidate.size,
                updatedAtIso: nowIso,
              }
            : item
        );
        await saveRecordingSyncJobs(userId, workingJobs);
        notifyListeners();

        let rateLimitedInPass = false;
        try {
          const outcome = await stageUploadAndCleanupRecording({
            userId,
            callId: job.callId,
            sourceUri: match.candidate.uri,
            sourceKind: match.candidate.sourceKind,
            sourceType: 'OEM_AUTO_SYNC',
            fallbackDurationSeconds: job.durationSeconds,
            deleteAfterSync: config.deleteAfterSync,
          });

          const doneIso = new Date().toISOString();
          if (outcome.uploaded) {
            claimedUris.add(match.candidate.uri);
            if (outcome.requiresConfirmationUri) {
              cleanupUris = mergeUniqueCleanupUris(cleanupUris, [
                outcome.requiresConfirmationUri,
              ]);
              await savePendingCleanupUris(userId, cleanupUris);
            }
            workingJobs = workingJobs.map((item) =>
              item.callId === job.callId
                ? {
                    ...item,
                    status: 'uploaded',
                    attempts: item.attempts + 1,
                    matchedFileName: outcome.fileName || match.candidate.name,
                    matchedSourceUri: match.candidate.uri,
                    matchedSourceKind: match.candidate.sourceKind,
                    matchedFileSize: outcome.fileSize || match.candidate.size,
                    deviceCleanupState: outcome.cleanupState,
                    lastError: null,
                    updatedAtIso: doneIso,
                    uploadedAtIso: doneIso,
                  }
                : item
            );
          } else {
            if (outcome.rateLimited) {
              rateLimitedInPass = true;
            }
            const nextAttempts = outcome.permanentFailure
              ? MAX_AUTO_SYNC_ATTEMPTS
              : outcome.rateLimited
                ? job.attempts
                : job.attempts + 1;
            workingJobs = workingJobs.map((item) =>
              item.callId === job.callId
                ? {
                    ...item,
                    status: outcome.rateLimited ? 'pending' : 'failed',
                    attempts: nextAttempts,
                    deviceCleanupState: outcome.cleanupState,
                    lastError: outcome.errorMessage || 'Recording upload failed.',
                    updatedAtIso: doneIso,
                  }
                : item
            );
          }
        } catch (err) {
          const doneIso = new Date().toISOString();
          workingJobs = workingJobs.map((item) =>
            item.callId === job.callId
              ? {
                  ...item,
                  status: 'failed',
                  attempts: item.attempts + 1,
                  lastError:
                    err instanceof Error
                      ? err.message
                      : 'Failed to stage or upload call recording.',
                  updatedAtIso: doneIso,
                }
              : item
          );
        }

        await saveRecordingSyncJobs(userId, workingJobs);
        notifyListeners();
        if (rateLimitedInPass) {
          break;
        }
      }
    } finally {
      activeSyncPromise = null;
      notifyListeners();
    }
  })();

  return activeSyncPromise;
}

export async function attachManualRecordingToCall(params: {
  userId: number;
  callId: number;
  leadId: number;
  leadName: string;
  leadPhone?: string;
  startedAtIso: string;
  endedAtIso: string;
  durationSeconds: number;
}): Promise<{
  cancelled: boolean;
  uploaded: boolean;
  cleanedFromDevice: boolean;
  requiresConfirmation: boolean;
  message: string;
}> {
  if (!isRecordingSyncNativeAvailable() || !RecordingSyncModule) {
    return {
      cancelled: false,
      uploaded: false,
      cleanedFromDevice: false,
      requiresConfirmation: false,
      message: 'Attaching call recordings is available on Android devices.',
    };
  }

  const picked = await RecordingSyncModule.pickAudioFile();
  if (picked.cancelled || !picked.uri) {
    return {
      cancelled: true,
      uploaded: false,
      cleanedFromDevice: false,
      requiresConfirmation: false,
      message: 'Audio selection cancelled.',
    };
  }

  const config = await loadRecordingSyncConfig(params.userId);
  const nowIso = new Date().toISOString();
  const jobs = await loadRecordingSyncJobs(params.userId);
  const baseJob: RecordingSyncJob = {
    callId: params.callId,
    leadId: params.leadId,
    leadName: params.leadName,
    leadPhone: params.leadPhone || '',
    startedAtIso: params.startedAtIso,
    endedAtIso: params.endedAtIso,
    durationSeconds: params.durationSeconds,
    status: 'uploading',
    attempts: 1,
    matchedFileName: picked.name,
    matchedSourceUri: picked.uri,
    matchedSourceKind: 'manual',
    matchedFileSize: picked.size,
    deviceCleanupState: 'pending',
    lastError: null,
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
    uploadedAtIso: null,
  };

  await saveRecordingSyncJobs(params.userId, [
    baseJob,
    ...jobs.filter((j) => j.callId !== params.callId),
  ]);
  notifyListeners();

  try {
    const outcome = await stageUploadAndCleanupRecording({
      userId: params.userId,
      callId: params.callId,
      sourceUri: picked.uri,
      sourceKind: 'manual',
      sourceType: 'MANUAL_ATTACH',
      fallbackDurationSeconds: params.durationSeconds,
      deleteAfterSync: config.deleteAfterSync,
    });

    const doneIso = new Date().toISOString();
    const latestJobs = await loadRecordingSyncJobs(params.userId);
    const updatedJob: RecordingSyncJob = {
      ...baseJob,
      status: outcome.uploaded ? 'uploaded' : 'failed',
      matchedFileName: outcome.fileName || picked.name,
      matchedFileSize: outcome.fileSize || picked.size,
      deviceCleanupState: outcome.cleanupState,
      lastError: outcome.errorMessage,
      updatedAtIso: doneIso,
      uploadedAtIso: outcome.uploaded ? doneIso : null,
    };

    await saveRecordingSyncJobs(params.userId, [
      updatedJob,
      ...latestJobs.filter((j) => j.callId !== params.callId),
    ]);

    if (outcome.uploaded && outcome.requiresConfirmationUri) {
      const existingUris = await loadPendingCleanupUris(params.userId);
      await savePendingCleanupUris(
        params.userId,
        mergeUniqueCleanupUris(existingUris, [outcome.requiresConfirmationUri])
      );
    }
    notifyListeners();

    if (!outcome.uploaded) {
      return {
        cancelled: false,
        uploaded: false,
        cleanedFromDevice: false,
        requiresConfirmation: false,
        message: outcome.errorMessage || 'Could not upload recording.',
      };
    }

    if (outcome.cleanupState === 'deleted') {
      return {
        cancelled: false,
        uploaded: true,
        cleanedFromDevice: true,
        requiresConfirmation: false,
        message: 'Recording synced to CRM and removed from your phone storage.',
      };
    }
    if (outcome.cleanupState === 'requires_confirmation') {
      return {
        cancelled: false,
        uploaded: true,
        cleanedFromDevice: false,
        requiresConfirmation: true,
        message:
          'Recording synced to CRM. Tap "Free Phone Storage" in Recording Sync to remove the original file from Android.',
      };
    }
    return {
      cancelled: false,
      uploaded: true,
      cleanedFromDevice: false,
      requiresConfirmation: false,
      message: 'Recording synced to CRM successfully.',
    };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Unable to upload selected recording.';
    const doneIso = new Date().toISOString();
    const latestJobs = await loadRecordingSyncJobs(params.userId);
    await saveRecordingSyncJobs(params.userId, [
      { ...baseJob, status: 'failed', lastError: msg, updatedAtIso: doneIso },
      ...latestJobs.filter((j) => j.callId !== params.callId),
    ]);
    notifyListeners();
    return {
      cancelled: false,
      uploaded: false,
      cleanedFromDevice: false,
      requiresConfirmation: false,
      message: msg,
    };
  }
}

export async function triggerBatchStorageCleanup(userId: number): Promise<{
  deletedCount: number;
  cancelled: boolean;
}> {
  if (!isRecordingSyncNativeAvailable() || !RecordingSyncModule) {
    return { deletedCount: 0, cancelled: true };
  }

  const pendingUris = await loadPendingCleanupUris(userId);
  if (pendingUris.length === 0) {
    return { deletedCount: 0, cancelled: false };
  }

  // First try silent delete for any SAF URIs in the list
  const silentlyRemoved = new Set<string>();
  const mediaStoreUris: string[] = [];

  for (const uri of pendingUris) {
    if (uri.includes('documents')) {
      const res = await RecordingSyncModule.deleteSourceRecording(uri).catch(() => ({
        deleted: false,
        alreadyMissing: false,
      }));
      if (res.deleted || res.alreadyMissing) {
        silentlyRemoved.add(uri);
      }
    } else {
      mediaStoreUris.push(uri);
    }
  }

  let batchDeleted = 0;
  let cancelled = false;
  const removedAll = new Set<string>(silentlyRemoved);

  if (mediaStoreUris.length > 0) {
    const batchRes = await RecordingSyncModule.requestBatchDeleteMediaStoreRecordings(
      mediaStoreUris
    );
    batchDeleted = batchRes.deletedCount;
    cancelled = batchRes.cancelled;
    if (!batchRes.cancelled) {
      for (const uri of mediaStoreUris) {
        removedAll.add(uri);
      }
    }
  }

  const remainingUris = mergeUniqueCleanupUris(pendingUris, [], removedAll);
  await savePendingCleanupUris(userId, remainingUris);

  if (removedAll.size > 0) {
    const jobs = await loadRecordingSyncJobs(userId);
    const nowIso = new Date().toISOString();
    const updatedJobs = jobs.map((job) =>
      job.matchedSourceUri && removedAll.has(job.matchedSourceUri)
        ? {
            ...job,
            deviceCleanupState: 'deleted' as const,
            updatedAtIso: nowIso,
          }
        : job
    );
    await saveRecordingSyncJobs(userId, updatedJobs);
  }

  notifyListeners();
  return {
    deletedCount: silentlyRemoved.size + batchDeleted,
    cancelled,
  };
}

export async function retryRecordingSyncJob(
  userId: number,
  callId: number
): Promise<void> {
  const jobs = await loadRecordingSyncJobs(userId);
  const nowIso = new Date().toISOString();
  const updated = jobs.map((j) =>
    j.callId === callId
      ? { ...j, status: 'pending' as const, attempts: 0, lastError: null, updatedAtIso: nowIso }
      : j
  );
  await saveRecordingSyncJobs(userId, updated);
  notifyListeners();
  await runOutgoingRecordingSyncPass(userId);
}
