import type {
  NativeCachedApkResult,
  NativeDownloadApkResult,
  NativeDownloadProgressEvent,
  NativeInstallResult,
  NativeInstalledAppInfo,
} from '../../modules/apk-updater/src/ApkUpdater.types.ts';
import {
  ANDROID_PACKAGE_ID,
  API_BASE_URL,
  APP_ENV,
  APP_VERSION,
  PRODUCTION_DOMAIN,
} from '../constants/config.ts';
import {
  ApiError,
  apiRequest,
  getAccessToken,
  refreshAccessTokenSingleFlight,
} from './api.ts';

export interface AppReleaseUpdateInfo {
  packageName: string;
  version: string;
  versionCode: number;
  minimumVersionCode: number;
  mandatory: boolean;
  sha256: string;
  fileSizeBytes: number;
  downloadUrl: string;
  publishedAt: string | null;
  releaseNotes: string[];
}

export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'update_available'
  | 'downloading'
  | 'downloaded'
  | 'permission_required'
  | 'installing'
  | 'error';

export interface AppUpdateState {
  status: AppUpdateStatus;
  installed: NativeInstalledAppInfo | null;
  release: AppReleaseUpdateInfo | null;
  progress: number | null;
  bytesWritten: number;
  totalBytes: number;
  cachedFilePath: string | null;
  error: string | null;
  statusMessage: string | null;
  modalVisible: boolean;
  dismissedForVersionCode: number | null;
  pendingInstallAfterSettings: boolean;
  lastCheckedAtMs: number | null;
}

export interface ApkUpdaterSubscription {
  remove(): void;
}

export interface ApkUpdaterBridgeAdapter {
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
  addProgressListener(
    listener: (event: NativeDownloadProgressEvent) => void
  ): ApkUpdaterSubscription;
}

const AUTO_CHECK_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

const INITIAL_STATE: AppUpdateState = {
  status: 'idle',
  installed: null,
  release: null,
  progress: null,
  bytesWritten: 0,
  totalBytes: 0,
  cachedFilePath: null,
  error: null,
  statusMessage: null,
  modalVisible: false,
  dismissedForVersionCode: null,
  pendingInstallAfterSettings: false,
  lastCheckedAtMs: null,
};

let state: AppUpdateState = { ...INITIAL_STATE };
let operationBusy = false;
let customBridgeAdapter: ApkUpdaterBridgeAdapter | null = null;
const listeners = new Set<() => void>();

export function setApkUpdaterBridgeAdapter(
  adapter: ApkUpdaterBridgeAdapter | null
): void {
  customBridgeAdapter = adapter;
}

export function resetAppUpdaterStateForTests(): void {
  state = { ...INITIAL_STATE };
  operationBusy = false;
  listeners.forEach((fn) => fn());
}

export function getAppUpdateState(): AppUpdateState {
  return state;
}

export function subscribeToAppUpdates(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setStatePatch(patch: Partial<AppUpdateState>): void {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

async function isAndroidRuntime(): Promise<boolean> {
  if (customBridgeAdapter) {
    return true;
  }
  try {
    const rn = await import('react-native');
    return rn.Platform.OS === 'android';
  } catch {
    return false;
  }
}

async function resolveBridgeAdapter(): Promise<ApkUpdaterBridgeAdapter> {
  if (customBridgeAdapter) {
    return customBridgeAdapter;
  }
  if (!(await isAndroidRuntime())) {
    throw new Error('In-app APK updates are supported on Android devices only.');
  }
  const mod = (await import('../../modules/apk-updater/src/ApkUpdaterModule.ts'))
    .default;
  return {
    getInstalledAppInfo: () => mod.getInstalledAppInfo(),
    canRequestPackageInstalls: () => mod.canRequestPackageInstalls(),
    getCachedValidApk: (code, sha) => mod.getCachedValidApk(code, sha),
    cancelDownload: () => mod.cancelDownload(),
    downloadAndVerifyApk: (url, token, code, sha) =>
      mod.downloadAndVerifyApk(url, token, code, sha),
    openInstallSettings: () => mod.openInstallSettings(),
    installApk: (filePath, code, sha) => mod.installApk(filePath, code, sha),
    addProgressListener: (listener) =>
      mod.addListener('onDownloadProgress', listener),
  };
}

function getAllowedDownloadHostnames(): Set<string> {
  const allowed = new Set<string>([
    PRODUCTION_DOMAIN,
    `www.${PRODUCTION_DOMAIN}`,
  ]);
  try {
    const apiHost = new URL(API_BASE_URL).hostname.toLowerCase();
    if (apiHost) {
      allowed.add(apiHost);
    }
  } catch {
    // ignore
  }
  if (APP_ENV !== 'production') {
    allowed.add('localhost');
    allowed.add('127.0.0.1');
    allowed.add('10.0.2.2');
  }
  return allowed;
}

export function parseAppReleaseMetadata(raw: unknown): AppReleaseUpdateInfo {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Server returned an invalid update metadata payload.');
  }
  const obj = raw as Record<string, unknown>;

  const packageName =
    typeof obj.package_name === 'string' && obj.package_name.trim()
      ? obj.package_name.trim()
      : ANDROID_PACKAGE_ID;
  if (packageName !== ANDROID_PACKAGE_ID) {
    throw new Error('Published update belongs to a different application package.');
  }

  const version =
    typeof obj.latest_version === 'string' ? obj.latest_version.trim() : '';
  if (!version) {
    throw new Error('Server returned an empty release version.');
  }

  const versionCode = Number(obj.version_code);
  if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
    throw new Error('Server returned an invalid release build number.');
  }

  const minimumVersionCode =
    obj.minimum_version_code !== undefined
      ? Number(obj.minimum_version_code)
      : 1;
  if (
    !Number.isSafeInteger(minimumVersionCode) ||
    minimumVersionCode < 1 ||
    minimumVersionCode > versionCode
  ) {
    throw new Error('Server returned an invalid minimum supported build number.');
  }

  const sha256 =
    typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('Server returned an invalid APK SHA-256 checksum.');
  }

  const fileSizeBytes = Number(obj.file_size_bytes ?? 0);
  if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) {
    throw new Error('Server returned an invalid APK file size.');
  }

  const rawUrl =
    typeof obj.download_url === 'string' ? obj.download_url.trim() : '';
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('Server returned a malformed APK download URL.');
  }

  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new Error(
      'APK download URL must not contain embedded credentials or query strings.'
    );
  }
  if (APP_ENV === 'production' && parsedUrl.protocol !== 'https:') {
    throw new Error('Production APK download URL must use HTTPS.');
  }

  const allowedHosts = getAllowedDownloadHostnames();
  if (!allowedHosts.has(parsedUrl.hostname.toLowerCase())) {
    throw new Error(
      `APK download host "${parsedUrl.hostname}" is not an authorized IQRA TCS server.`
    );
  }

  const releaseNotes = Array.isArray(obj.release_notes)
    ? obj.release_notes
        .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        .map((item) => item.trim())
    : [];

  return {
    packageName,
    version,
    versionCode,
    minimumVersionCode,
    mandatory: Boolean(obj.mandatory),
    sha256,
    fileSizeBytes,
    downloadUrl: parsedUrl.toString(),
    publishedAt: typeof obj.published_at === 'string' ? obj.published_at : null,
    releaseNotes,
  };
}

export function isUpdateRequired(
  installed: NativeInstalledAppInfo | null,
  release: AppReleaseUpdateInfo | null
): boolean {
  if (!installed || !release) return false;
  if (release.versionCode <= installed.versionCode) return false;
  return release.mandatory || installed.versionCode < release.minimumVersionCode;
}

export function isUpdateAvailable(
  installed: NativeInstalledAppInfo | null,
  release: AppReleaseUpdateInfo | null
): boolean {
  if (!installed || !release) return false;
  return release.versionCode > installed.versionCode;
}

export function openUpdatePromptModal(): void {
  if (isUpdateAvailable(state.installed, state.release)) {
    setStatePatch({ modalVisible: true });
  }
}

export function dismissOptionalUpdateModal(): void {
  if (isUpdateRequired(state.installed, state.release)) {
    return;
  }
  setStatePatch({
    modalVisible: false,
    dismissedForVersionCode: state.release?.versionCode ?? null,
  });
}

/**
 * Checks the server for a newer published Android APK build.
 * When `silent === true` (automatic background check), unpublished 503 or transient offline
 * errors do not show intrusive alerts, and a 10-minute cooldown prevents redundant checks.
 */
export async function checkForAppUpdate(options?: {
  silent?: boolean;
  force?: boolean;
}): Promise<AppUpdateState> {
  const silent = options?.silent ?? false;
  const force = options?.force ?? false;

  if (!(await isAndroidRuntime())) {
    setStatePatch({
      status: 'up_to_date',
      installed: {
        version: APP_VERSION,
        versionCode: 1,
        packageName: ANDROID_PACKAGE_ID,
        canInstallPackages: false,
      },
    });
    return state;
  }

  if (operationBusy) {
    return state;
  }

  if (
    silent &&
    !force &&
    state.lastCheckedAtMs !== null &&
    Date.now() - state.lastCheckedAtMs < AUTO_CHECK_COOLDOWN_MS &&
    state.status !== 'idle'
  ) {
    return state;
  }

  operationBusy = true;
  if (!silent) {
    setStatePatch({
      status: 'checking',
      error: null,
      statusMessage: null,
    });
  }

  try {
    const bridge = await resolveBridgeAdapter();
    const installed = await bridge.getInstalledAppInfo();
    setStatePatch({ installed });

    const rawMetadata = await apiRequest<unknown>('/app-update/', {
      method: 'GET',
    });
    const release = parseAppReleaseMetadata(rawMetadata);
    const nowMs = Date.now();

    if (!isUpdateAvailable(installed, release)) {
      setStatePatch({
        status: 'up_to_date',
        release,
        cachedFilePath: null,
        progress: null,
        bytesWritten: 0,
        totalBytes: release.fileSizeBytes,
        error: null,
        statusMessage: 'You are running the latest version of IQRA TCS.',
        modalVisible: false,
        pendingInstallAfterSettings: false,
        lastCheckedAtMs: nowMs,
      });
      return state;
    }

    const cached = await bridge.getCachedValidApk(
      release.versionCode,
      release.sha256
    );
    const required = isUpdateRequired(installed, release);
    const shouldOpenModal =
      required || state.dismissedForVersionCode !== release.versionCode || !silent;

    if (cached.valid && cached.filePath) {
      setStatePatch({
        status: 'downloaded',
        release,
        cachedFilePath: cached.filePath,
        progress: 1,
        bytesWritten: cached.fileSizeBytes ?? release.fileSizeBytes,
        totalBytes: release.fileSizeBytes,
        error: null,
        statusMessage: 'Verified update is downloaded and ready to install.',
        modalVisible: shouldOpenModal,
        lastCheckedAtMs: nowMs,
      });
      return state;
    }

    setStatePatch({
      status: 'update_available',
      release,
      cachedFilePath: null,
      progress: null,
      bytesWritten: 0,
      totalBytes: release.fileSizeBytes,
      error: null,
      statusMessage: null,
      modalVisible: shouldOpenModal,
      lastCheckedAtMs: nowMs,
    });
    return state;
  } catch (err) {
    if (silent) {
      // Fail quietly during automatic launch check if no release is published yet (503) or offline
      if (state.status === 'idle' || state.status === 'checking') {
        setStatePatch({
          status: 'up_to_date',
          lastCheckedAtMs: Date.now(),
        });
      }
      return state;
    }

    let friendlyMessage =
      err instanceof Error
        ? err.message
        : 'Unable to check for updates right now. Please try again.';
    if (err instanceof ApiError && err.status === 503) {
      friendlyMessage = 'You are running the latest published version of IQRA TCS.';
      setStatePatch({
        status: 'up_to_date',
        error: null,
        statusMessage: friendlyMessage,
        lastCheckedAtMs: Date.now(),
      });
      return state;
    }

    setStatePatch({
      status: 'error',
      error: friendlyMessage,
      statusMessage: null,
    });
    return state;
  } finally {
    operationBusy = false;
  }
}

async function resolveFreshBearerToken(): Promise<string> {
  const existing = getAccessToken();
  if (existing) {
    return existing;
  }
  return refreshAccessTokenSingleFlight();
}

/**
 * Downloads the latest APK in-app with live progress, verifies SHA-256 + package + signing
 * certificate, and immediately triggers the native Android package update sheet.
 */
export async function downloadAndInstallAppUpdate(): Promise<void> {
  if (operationBusy) return;
  if (!state.release || !state.installed || !isUpdateAvailable(state.installed, state.release)) {
    return;
  }

  // If already downloaded & verified, jump straight to installation
  if (state.cachedFilePath && (state.status === 'downloaded' || state.status === 'permission_required')) {
    await triggerCapturedApkInstall();
    return;
  }

  operationBusy = true;
  const targetRelease = state.release;
  let subscription: ApkUpdaterSubscription | null = null;

  setStatePatch({
    status: 'downloading',
    progress: 0,
    bytesWritten: 0,
    totalBytes: targetRelease.fileSizeBytes,
    error: null,
    statusMessage: 'Downloading verified IQRA TCS update…',
  });

  try {
    const bridge = await resolveBridgeAdapter();
    subscription = bridge.addProgressListener((evt) => {
      setStatePatch({
        bytesWritten: evt.bytesWritten,
        totalBytes: evt.totalBytes > 0 ? evt.totalBytes : targetRelease.fileSizeBytes,
        progress: evt.progress >= 0 ? evt.progress : null,
      });
    });

    let token = await resolveFreshBearerToken();
    let result: NativeDownloadApkResult;
    try {
      result = await bridge.downloadAndVerifyApk(
        targetRelease.downloadUrl,
        token,
        targetRelease.versionCode,
        targetRelease.sha256
      );
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : '';
      if (msg.includes('HTTP 401')) {
        token = await refreshAccessTokenSingleFlight();
        result = await bridge.downloadAndVerifyApk(
          targetRelease.downloadUrl,
          token,
          targetRelease.versionCode,
          targetRelease.sha256
        );
      } else {
        throw firstErr;
      }
    }

    setStatePatch({
      status: 'downloaded',
      cachedFilePath: result.filePath,
      progress: 1,
      bytesWritten: result.fileSizeBytes,
      totalBytes: result.fileSizeBytes,
      error: null,
      statusMessage: 'Update verified. Opening installer…',
    });
  } catch (err) {
    setStatePatch({
      status: 'error',
      progress: null,
      cachedFilePath: null,
      error:
        err instanceof Error
          ? err.message
          : 'Update download failed. Check your connection and try again.',
      statusMessage: null,
    });
    operationBusy = false;
    subscription?.remove();
    return;
  } finally {
    subscription?.remove();
    operationBusy = false;
  }

  // Automatically trigger the native Android update sheet right after download finishes
  await triggerCapturedApkInstall();
}

export async function triggerCapturedApkInstall(): Promise<void> {
  if (operationBusy || !state.release || !state.cachedFilePath) return;

  operationBusy = true;
  setStatePatch({
    status: 'installing',
    error: null,
  });

  try {
    const bridge = await resolveBridgeAdapter();
    const outcome = await bridge.installApk(
      state.cachedFilePath,
      state.release.versionCode,
      state.release.sha256
    );

    if (outcome === 'permission_required') {
      setStatePatch({
        status: 'permission_required',
        pendingInstallAfterSettings: true,
        statusMessage:
          'Tap "Allow In-App Updates" once to let IQRA TCS install updates directly, then return here.',
      });
      return;
    }

    setStatePatch({
      status: 'downloaded',
      pendingInstallAfterSettings: false,
      statusMessage:
        'Confirm "Update" in the Android prompt to finish updating IQRA TCS.',
    });
  } catch (err) {
    setStatePatch({
      status: 'error',
      cachedFilePath: null,
      pendingInstallAfterSettings: false,
      error:
        err instanceof Error
          ? err.message
          : 'Unable to launch the Android update installer. Please retry.',
    });
  } finally {
    operationBusy = false;
  }
}

export async function openAndroidUpdatePermissionSettings(): Promise<void> {
  try {
    const bridge = await resolveBridgeAdapter();
    setStatePatch({ pendingInstallAfterSettings: true });
    await bridge.openInstallSettings();
  } catch (err) {
    setStatePatch({
      status: 'error',
      error:
        err instanceof Error
          ? err.message
          : 'Unable to open Android install settings.',
    });
  }
}

/**
 * Called when the app returns to foreground (`AppState === 'active'`).
 * If the employee just enabled "Install unknown apps" for IQRA TCS, automatically
 * launches the pending verified update without requiring extra taps!
 */
export async function reconcileUpdateOnAppForeground(): Promise<void> {
  if (!(await isAndroidRuntime())) return;
  if (operationBusy) return;

  try {
    const bridge = await resolveBridgeAdapter();
    if (
      state.pendingInstallAfterSettings &&
      state.cachedFilePath &&
      state.release
    ) {
      const canInstall = await bridge.canRequestPackageInstalls();
      if (canInstall) {
        await triggerCapturedApkInstall();
        return;
      }
    }
  } catch {
    // ignore
  }
}

export function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
