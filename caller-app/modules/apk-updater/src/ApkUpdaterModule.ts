import { NativeModule, requireNativeModule } from 'expo';
import type {
  NativeCachedApkResult,
  NativeDownloadApkResult,
  NativeDownloadProgressEvent,
  NativeInstallResult,
  NativeInstalledAppInfo,
} from './ApkUpdater.types.ts';

declare class ApkUpdaterNativeModule extends NativeModule<{
  onDownloadProgress: (event: NativeDownloadProgressEvent) => void;
}> {
  getInstalledAppInfo(): Promise<NativeInstalledAppInfo>;
  canRequestPackageInstalls(): Promise<boolean>;
  getCachedValidApk(
    expectedCode: number,
    expectedSha256: string | null
  ): Promise<NativeCachedApkResult>;
  cancelDownload(): Promise<void>;
  downloadAndVerifyApk(
    downloadUrl: string,
    authToken: string | null,
    expectedCode: number,
    expectedSha256: string | null
  ): Promise<NativeDownloadApkResult>;
  openInstallSettings(): Promise<void>;
  installApk(
    filePath: string,
    expectedCode: number,
    expectedSha256: string | null
  ): Promise<NativeInstallResult>;
}

export default requireNativeModule<ApkUpdaterNativeModule>('ApkUpdater');
export type {
  NativeCachedApkResult,
  NativeDownloadApkResult,
  NativeDownloadProgressEvent,
  NativeInstallResult,
  NativeInstalledAppInfo,
};
