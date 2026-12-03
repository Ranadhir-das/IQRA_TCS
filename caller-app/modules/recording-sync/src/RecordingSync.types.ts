export type NativeRecordingSourceKind = 'mediastore' | 'saf';

export interface NativeScannedRecording {
  uri: string;
  name: string;
  size: number;
  lastModifiedMs: number;
  mimeType: string;
  durationMs: number | null;
  relativePath: string;
  sourceKind: NativeRecordingSourceKind;
}

export interface NativeFolderAccessResult {
  granted: boolean;
  writable: boolean;
}

export interface NativePickFolderResult {
  cancelled: boolean;
  uri: string | null;
  displayName: string | null;
  writable: boolean;
}

export interface NativePickAudioResult {
  cancelled: boolean;
  uri: string | null;
  name: string | null;
  size: number;
  mimeType?: string;
}

export interface NativeStagedRecording {
  localPath: string;
  fileUri: string;
  name: string;
  size: number;
  mimeType: string;
  durationMs: number | null;
  sha256: string;
}

export interface NativeUploadRecordingOptions {
  uploadUrl: string;
  bearerToken: string;
  localPath: string;
  originalFilename: string;
  mimeType: string;
  durationSeconds?: number | null;
  sourceType: string;
}

export interface NativeUploadRecordingResponse {
  statusCode: number;
  body: string;
}

export interface NativeDeleteSourceResult {
  deleted: boolean;
  method: string;
  requiresUserConfirmation: boolean;
  alreadyMissing: boolean;
}

export interface NativeBatchDeleteResult {
  deletedCount: number;
  cancelled: boolean;
  supported: boolean;
}

export interface NativeDeviceRecordingProfile {
  manufacturer: string;
  brand: string;
  model: string;
  sdkInt: number;
  suggestedRelativePath: string;
  setupHint: string;
  supportsMediaStoreBatchDelete: boolean;
}
