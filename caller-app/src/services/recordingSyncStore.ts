/**
 * Per-user persisted store for IQRA TCS outgoing call recording sync configuration,
 * queue state, and pending Android 11+ MediaStore cleanup URIs.
 *
 * Uses `secureStorage.ts` adapter (injectable in Node unit tests).
 */

import type {
  RecordingSyncConfig,
  RecordingSyncJob,
} from '../types/index.ts';
import {
  mergeUniqueCleanupUris,
  pruneRecordingSyncJobs,
} from './recordingUploadContract.ts';
import {
  getSecureStoreItem,
  setSecureStoreItem,
} from './secureStorage.ts';

const CONFIG_KEY_PREFIX = 'iqra_tcs_rec_cfg_u';
const JOBS_KEY_PREFIX = 'iqra_tcs_rec_jobs_u';
const CLEANUP_KEY_PREFIX = 'iqra_tcs_rec_cleanup_u';

export const DEFAULT_RECORDING_SYNC_CONFIG: RecordingSyncConfig = {
  autoSyncEnabled: true,
  deleteAfterSync: true,
  folderUri: null,
  folderName: null,
  folderWritable: false,
};

function configKey(userId: number): string {
  return `${CONFIG_KEY_PREFIX}${userId}`;
}

function jobsKey(userId: number): string {
  return `${JOBS_KEY_PREFIX}${userId}`;
}

function cleanupKey(userId: number): string {
  return `${CLEANUP_KEY_PREFIX}${userId}`;
}

export async function loadRecordingSyncConfig(
  userId: number
): Promise<RecordingSyncConfig> {
  const raw = await getSecureStoreItem(configKey(userId));
  if (!raw) {
    return { ...DEFAULT_RECORDING_SYNC_CONFIG };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<RecordingSyncConfig>;
    return {
      autoSyncEnabled:
        typeof parsed.autoSyncEnabled === 'boolean'
          ? parsed.autoSyncEnabled
          : DEFAULT_RECORDING_SYNC_CONFIG.autoSyncEnabled,
      deleteAfterSync:
        typeof parsed.deleteAfterSync === 'boolean'
          ? parsed.deleteAfterSync
          : DEFAULT_RECORDING_SYNC_CONFIG.deleteAfterSync,
      folderUri: typeof parsed.folderUri === 'string' && parsed.folderUri.trim() ? parsed.folderUri : null,
      folderName: typeof parsed.folderName === 'string' && parsed.folderName.trim() ? parsed.folderName : null,
      folderWritable: Boolean(parsed.folderWritable),
    };
  } catch {
    return { ...DEFAULT_RECORDING_SYNC_CONFIG };
  }
}

export async function saveRecordingSyncConfig(
  userId: number,
  config: RecordingSyncConfig
): Promise<RecordingSyncConfig> {
  await setSecureStoreItem(configKey(userId), JSON.stringify(config));
  return config;
}

export async function loadRecordingSyncJobs(
  userId: number
): Promise<RecordingSyncJob[]> {
  const raw = await getSecureStoreItem(jobsKey(userId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return pruneRecordingSyncJobs(parsed as RecordingSyncJob[]);
  } catch {
    return [];
  }
}

export async function saveRecordingSyncJobs(
  userId: number,
  jobs: RecordingSyncJob[]
): Promise<RecordingSyncJob[]> {
  const pruned = pruneRecordingSyncJobs(jobs);
  await setSecureStoreItem(jobsKey(userId), JSON.stringify(pruned));
  return pruned;
}

export async function loadPendingCleanupUris(userId: number): Promise<string[]> {
  const raw = await getSecureStoreItem(cleanupKey(userId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return mergeUniqueCleanupUris(
      parsed.filter((item): item is string => typeof item === 'string'),
      []
    );
  } catch {
    return [];
  }
}

export async function savePendingCleanupUris(
  userId: number,
  uris: string[]
): Promise<string[]> {
  const clean = mergeUniqueCleanupUris(uris, []);
  await setSecureStoreItem(cleanupKey(userId), JSON.stringify(clean));
  return clean;
}
