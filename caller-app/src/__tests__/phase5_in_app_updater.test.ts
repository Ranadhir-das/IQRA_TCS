import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { NativeDownloadProgressEvent } from '../../modules/apk-updater/src/ApkUpdater.types.ts';
import { setAccessToken } from '../services/api.ts';
import {
  type ApkUpdaterBridgeAdapter,
  checkForAppUpdate,
  dismissOptionalUpdateModal,
  downloadAndInstallAppUpdate,
  getAppUpdateState,
  parseAppReleaseMetadata,
  reconcileUpdateOnAppForeground,
  resetAppUpdaterStateForTests,
  setApkUpdaterBridgeAdapter,
} from '../services/appUpdater.ts';

const VALID_SHA = 'a'.repeat(64);

function makeMetadataPayload(overrides: Record<string, unknown> = {}) {
  return {
    package_name: 'com.iqracentral.tcs.caller',
    latest_version: '1.0.1',
    version_code: 2,
    minimum_version_code: 1,
    mandatory: false,
    sha256: VALID_SHA,
    file_size_bytes: 45_000_000,
    download_url: 'https://iqracentral.com/api/v1/app-update/download/',
    published_at: '2026-11-28T16:00:00Z',
    release_notes: ['Direct in-app updates', 'Improved performance'],
    ...overrides,
  };
}

describe('Phase 5 — Professional In-App APK Updater, Verification & One-Tap Install', () => {
  const originalFetch = globalThis.fetch;
  let progressListeners: ((event: NativeDownloadProgressEvent) => void)[] = [];
  let canInstallPackages = true;
  let installedVersionCode = 1;
  let installCalls = 0;
  let downloadCalls = 0;

  const mockBridge: ApkUpdaterBridgeAdapter = {
    async getInstalledAppInfo() {
      return {
        version: '1.0.0',
        versionCode: installedVersionCode,
        packageName: 'com.iqracentral.tcs.caller',
        canInstallPackages,
      };
    },
    async canRequestPackageInstalls() {
      return canInstallPackages;
    },
    async getCachedValidApk() {
      return { valid: false };
    },
    async cancelDownload() {},
    async downloadAndVerifyApk(_url, _token, code) {
      downloadCalls += 1;
      for (const fn of progressListeners) {
        fn({ bytesWritten: 22_500_000, totalBytes: 45_000_000, progress: 0.5 });
      }
      return {
        filePath: `/data/user/0/com.iqracentral.tcs.caller/cache/apk-updates/iqra-tcs-v${code}.apk`,
        sha256: VALID_SHA,
        fileSizeBytes: 45_000_000,
      };
    },
    async openInstallSettings() {},
    async installApk() {
      installCalls += 1;
      return canInstallPackages ? 'installer_opened' : 'permission_required';
    },
    addProgressListener(listener) {
      progressListeners.push(listener);
      return {
        remove() {
          progressListeners = progressListeners.filter((l) => l !== listener);
        },
      };
    },
  };

  beforeEach(() => {
    progressListeners = [];
    canInstallPackages = true;
    installedVersionCode = 1;
    installCalls = 0;
    downloadCalls = 0;
    resetAppUpdaterStateForTests();
    setApkUpdaterBridgeAdapter(mockBridge);
    setAccessToken('valid-employee-jwt');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setApkUpdaterBridgeAdapter(null);
    setAccessToken(null);
    resetAppUpdaterStateForTests();
  });

  it('validates release metadata strictly and rejects untrusted hosts, HTTP URLs, or malformed SHA-256', () => {
    const valid = parseAppReleaseMetadata(makeMetadataPayload());
    assert.equal(valid.versionCode, 2);
    assert.equal(valid.version, '1.0.1');

    assert.throws(
      () =>
        parseAppReleaseMetadata(
          makeMetadataPayload({
            download_url: 'https://evil.example.org/iqra.apk',
          })
        ),
      /not an authorized IQRA TCS server/
    );

    assert.throws(
      () =>
        parseAppReleaseMetadata(
          makeMetadataPayload({
            download_url: 'https://iqracentral.com/api/v1/app-update/download/?token=leak',
          })
        ),
      /must not contain embedded credentials or query strings/
    );

    assert.throws(
      () => parseAppReleaseMetadata(makeMetadataPayload({ sha256: '12345' })),
      /invalid APK SHA-256 checksum/
    );
  });

  it('detects newer build, streams in-app download with progress, and immediately triggers native installer', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(makeMetadataPayload()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const checked = await checkForAppUpdate({ silent: false, force: true });
    assert.equal(checked.status, 'update_available');
    assert.equal(checked.modalVisible, true);

    await downloadAndInstallAppUpdate();
    const afterInstall = getAppUpdateState();
    assert.equal(downloadCalls, 1);
    assert.equal(installCalls, 1);
    assert.equal(afterInstall.status, 'downloaded');
    assert.match(afterInstall.cachedFilePath || '', /iqra-tcs-v2\.apk$/);
  });

  it('handles Android unknown-sources permission gate and auto-resumes install on foreground return', async () => {
    canInstallPackages = false;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(makeMetadataPayload({ mandatory: true })), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await checkForAppUpdate({ silent: false, force: true });

    // Mandatory updates cannot be dismissed
    dismissOptionalUpdateModal();
    assert.equal(getAppUpdateState().modalVisible, true);

    await downloadAndInstallAppUpdate();
    assert.equal(getAppUpdateState().status, 'permission_required');
    assert.equal(getAppUpdateState().pendingInstallAfterSettings, true);
    assert.equal(installCalls, 1);

    // Simulate user toggling "Allow from this source" in Android settings and returning to app
    canInstallPackages = true;
    await reconcileUpdateOnAppForeground();
    assert.equal(installCalls, 2);
    assert.equal(getAppUpdateState().pendingInstallAfterSettings, false);
    assert.equal(getAppUpdateState().status, 'downloaded');
  });

  it('reports up_to_date when installed versionCode equals or exceeds published versionCode', async () => {
    installedVersionCode = 2;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(makeMetadataPayload({ version_code: 2 })), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const state = await checkForAppUpdate({ silent: false, force: true });
    assert.equal(state.status, 'up_to_date');
    assert.equal(state.modalVisible, false);
  });
});
