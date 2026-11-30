export interface NativeInstalledAppInfo {
  version: string;
  versionCode: number;
  packageName: string;
  canInstallPackages: boolean;
}

export interface NativeCachedApkResult {
  valid: boolean;
  filePath?: string;
  fileSizeBytes?: number;
}

export interface NativeDownloadApkResult {
  filePath: string;
  sha256: string;
  fileSizeBytes: number;
}

export interface NativeDownloadProgressEvent {
  bytesWritten: number;
  totalBytes: number;
  progress: number;
}

export type NativeInstallResult = 'permission_required' | 'installer_opened';
