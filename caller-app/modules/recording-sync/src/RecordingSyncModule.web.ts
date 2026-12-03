import type {
  NativeBatchDeleteResult,
  NativeDeleteSourceResult,
  NativeDeviceRecordingProfile,
  NativeFolderAccessResult,
  NativePickAudioResult,
  NativePickFolderResult,
  NativeScannedRecording,
  NativeStagedRecording,
  NativeUploadRecordingResponse,
} from './RecordingSync.types.ts';

const WebFallback = {
  async hasAudioReadPermission(): Promise<boolean> {
    return false;
  },
  async getRequiredAudioPermissionName(): Promise<string> {
    return 'android.permission.READ_MEDIA_AUDIO';
  },
  async getDeviceRecordingProfile(): Promise<NativeDeviceRecordingProfile> {
    return {
      manufacturer: 'web',
      brand: 'web',
      model: 'browser',
      sdkInt: 0,
      suggestedRelativePath: 'Recordings/Call',
      setupHint: 'Call recording sync is available on Android devices.',
      supportsMediaStoreBatchDelete: false,
    };
  },
  async checkFolderAccess(): Promise<NativeFolderAccessResult> {
    return { granted: false, writable: false };
  },
  async scanMediaStoreCallRecordings(): Promise<NativeScannedRecording[]> {
    return [];
  },
  async scanRecordingFolder(): Promise<NativeScannedRecording[]> {
    return [];
  },
  async pickRecordingFolder(): Promise<NativePickFolderResult> {
    return { cancelled: true, uri: null, displayName: null, writable: false };
  },
  async pickAudioFile(): Promise<NativePickAudioResult> {
    return { cancelled: true, uri: null, name: null, size: 0 };
  },
  async stageRecordingFile(): Promise<NativeStagedRecording> {
    throw new Error('Call recording sync requires Android.');
  },
  async uploadStagedRecording(): Promise<NativeUploadRecordingResponse> {
    throw new Error('Call recording upload requires Android.');
  },
  async deleteStagedFile(): Promise<boolean> {
    return true;
  },
  async cleanupOrphanedStagedFiles(): Promise<number> {
    return 0;
  },
  async deleteSourceRecording(): Promise<NativeDeleteSourceResult> {
    return {
      deleted: false,
      method: 'unsupported',
      requiresUserConfirmation: false,
      alreadyMissing: false,
    };
  },
  async requestBatchDeleteMediaStoreRecordings(): Promise<NativeBatchDeleteResult> {
    return { deletedCount: 0, cancelled: true, supported: false };
  },
  async openCallRecordingSettings(): Promise<boolean> {
    return false;
  },
};

export default WebFallback;
