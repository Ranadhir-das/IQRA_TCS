import { NativeModule, requireOptionalNativeModule } from 'expo';
import type {
  NativeBatchDeleteResult,
  NativeDeleteSourceResult,
  NativeDeviceRecordingProfile,
  NativeFolderAccessResult,
  NativePickAudioResult,
  NativePickFolderResult,
  NativeScannedRecording,
  NativeStagedRecording,
  NativeUploadRecordingOptions,
  NativeUploadRecordingResponse,
} from './RecordingSync.types.ts';

declare class RecordingSyncNativeModule extends NativeModule {
  hasAudioReadPermission(): Promise<boolean>;
  getRequiredAudioPermissionName(): Promise<string>;
  getDeviceRecordingProfile(): Promise<NativeDeviceRecordingProfile>;
  checkFolderAccess(treeUri: string): Promise<NativeFolderAccessResult>;
  scanMediaStoreCallRecordings(
    minModifiedMs: number,
    maxResults: number
  ): Promise<NativeScannedRecording[]>;
  scanRecordingFolder(
    treeUri: string,
    minModifiedMs: number,
    maxResults: number,
    includeDurations: boolean
  ): Promise<NativeScannedRecording[]>;
  pickRecordingFolder(
    initialRelativePath: string | null
  ): Promise<NativePickFolderResult>;
  pickAudioFile(): Promise<NativePickAudioResult>;
  stageRecordingFile(
    contentUri: string,
    targetBaseName: string
  ): Promise<NativeStagedRecording>;
  uploadStagedRecording(
    options: NativeUploadRecordingOptions
  ): Promise<NativeUploadRecordingResponse>;
  deleteStagedFile(localPath: string): Promise<boolean>;
  cleanupOrphanedStagedFiles(maxAgeMinutes: number): Promise<number>;
  deleteSourceRecording(contentUri: string): Promise<NativeDeleteSourceResult>;
  requestBatchDeleteMediaStoreRecordings(
    uriStrings: string[]
  ): Promise<NativeBatchDeleteResult>;
  openCallRecordingSettings(): Promise<boolean>;
}

const nativeModule =
  requireOptionalNativeModule<RecordingSyncNativeModule>('RecordingSync');

export default nativeModule;
export type {
  NativeBatchDeleteResult,
  NativeDeleteSourceResult,
  NativeDeviceRecordingProfile,
  NativeFolderAccessResult,
  NativePickAudioResult,
  NativePickFolderResult,
  NativeScannedRecording,
  NativeStagedRecording,
  NativeUploadRecordingOptions,
  NativeUploadRecordingResponse,
};
