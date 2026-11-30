import type {
  NativeCachedApkResult,
  NativeDownloadApkResult,
  NativeInstallResult,
  NativeInstalledAppInfo,
} from './ApkUpdater.types.ts';

const WebApkUpdaterModule = {
  async getInstalledAppInfo(): Promise<NativeInstalledAppInfo> {
    return {
      version: '1.0.0',
      versionCode: 1,
      packageName: 'com.iqracentral.tcs.caller',
      canInstallPackages: false,
    };
  },
  async canRequestPackageInstalls(): Promise<boolean> {
    return false;
  },
  async getCachedValidApk(): Promise<NativeCachedApkResult> {
    return { valid: false };
  },
  async cancelDownload(): Promise<void> {},
  async downloadAndVerifyApk(): Promise<NativeDownloadApkResult> {
    throw new Error('In-app APK updates are supported on Android devices only.');
  },
  async openInstallSettings(): Promise<void> {},
  async installApk(): Promise<NativeInstallResult> {
    throw new Error('In-app APK updates are supported on Android devices only.');
  },
  addListener() {
    return { remove() {} };
  },
};

export default WebApkUpdaterModule;
