/**
 * Strict cryptographic verification contract between mobile staging and
 * IQRA TCS server upload confirmation.
 *
 * CRITICAL STORAGE SAFETY RULE (Boundary #4):
 * Never delete ANY local recording file from the mobile device unless
 * `verifyServerUploadReceipt` confirms that the server persisted the exact
 * call ID, exact original byte size, and exact SHA-256 digest!
 *
 * Pure TypeScript — zero react-native/expo imports so Node tests run directly.
 */

import type {
  CallRecordingUploadResponse,
  RecordingSyncJob,
} from '../types/index.ts';

export interface ExpectedUploadReceipt {
  callId: number;
  stagedSize: number;
  stagedSha256: string;
}

export interface UploadReceiptVerification {
  verified: boolean;
  reason: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function verifyServerUploadReceipt(
  expected: ExpectedUploadReceipt,
  receipt: Partial<CallRecordingUploadResponse> | null | undefined
): UploadReceiptVerification {
  if (!receipt || typeof receipt !== 'object') {
    return { verified: false, reason: 'Missing server upload confirmation payload.' };
  }
  if (receipt.has_recording !== true) {
    return { verified: false, reason: 'Server did not confirm recording persistence.' };
  }
  if (receipt.call_id !== expected.callId) {
    return {
      verified: false,
      reason: `Server confirmed call #${String(receipt.call_id)} instead of call #${expected.callId}.`,
    };
  }
  if (
    typeof receipt.uploaded_file_size !== 'number' ||
    !Number.isFinite(receipt.uploaded_file_size) ||
    receipt.uploaded_file_size <= 0 ||
    receipt.uploaded_file_size !== expected.stagedSize
  ) {
    return {
      verified: false,
      reason: `Uploaded byte size mismatch (expected ${expected.stagedSize}, server reported ${String(receipt.uploaded_file_size)}).`,
    };
  }
  if (
    typeof receipt.source_sha256 !== 'string' ||
    !SHA256_HEX_RE.test(receipt.source_sha256) ||
    !SHA256_HEX_RE.test(expected.stagedSha256)
  ) {
    return { verified: false, reason: 'Missing or malformed SHA-256 checksum in receipt.' };
  }
  if (receipt.source_sha256.toLowerCase() !== expected.stagedSha256.toLowerCase()) {
    return {
      verified: false,
      reason: 'SHA-256 checksum mismatch between staged file and server receipt.',
    };
  }
  if (typeof receipt.file_size !== 'number' || receipt.file_size <= 0) {
    return { verified: false, reason: 'Server reported invalid stored file size.' };
  }

  return { verified: true, reason: 'Verified server receipt (call ID, byte size, and SHA-256 match).' };
}

export const MAX_PERSISTED_RECORDING_JOBS = 25;

/**
 * Keeps the persisted recording sync queue compact and deterministic
 * (always prioritizes pending/uploading jobs first, then newest completed/failed).
 */
export function pruneRecordingSyncJobs(
  jobs: RecordingSyncJob[],
  maxJobs: number = MAX_PERSISTED_RECORDING_JOBS
): RecordingSyncJob[] {
  const deduped = new Map<number, RecordingSyncJob>();
  for (const job of jobs) {
    const existing = deduped.get(job.callId);
    if (!existing || job.updatedAtIso >= existing.updatedAtIso) {
      deduped.set(job.callId, job);
    }
  }

  const all = Array.from(deduped.values());
  const active = all
    .filter((j) => j.status === 'pending' || j.status === 'uploading')
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
  const finished = all
    .filter((j) => j.status !== 'pending' && j.status !== 'uploading')
    .sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));

  return [...active, ...finished].slice(0, Math.max(1, maxJobs));
}

export function mergeUniqueCleanupUris(
  existing: string[],
  additions: string[],
  removals: ReadonlySet<string> = new Set()
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...existing, ...additions]) {
    const trimmed = (raw ?? '').trim();
    if (!trimmed || removals.has(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.slice(-50);
}
