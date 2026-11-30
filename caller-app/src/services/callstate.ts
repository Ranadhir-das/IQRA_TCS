import type {
  NativeCallAttemptMetrics,
  NativeCallPermissionStatus,
  NativeCallState,
  NativeCallStateEvent,
} from '../../modules/callstate/src/Callstate.types.ts';
import type {
  AutoDialerPermissionSnapshot,
  PermissionGrantState,
} from '../types/index.ts';
import { buildTelUri } from '../utils/phone.ts';

export interface CallstateSubscription {
  remove(): void;
}

export interface CallstateBridgeAdapter {
  getPermissionStatus(): Promise<NativeCallPermissionStatus>;
  requestPermissions(): Promise<{
    callPhone: PermissionGrantState;
    readPhoneState: PermissionGrantState;
  }>;
  openAppSettings(): Promise<void>;
  startMonitoring(): boolean;
  stopMonitoring(): void;
  isMonitoring(): boolean;
  getCurrentState(): NativeCallState;
  getMonotonicTimeMs(): number;
  getLastCallAttemptMetrics?(): NativeCallAttemptMetrics | null;
  clearCallAttemptMetrics?(): void;
  startCall(phoneNumber: string): void;
  openDialer(phoneNumber: string): void;
  addCallStateListener(
    listener: (event: NativeCallStateEvent) => void
  ): CallstateSubscription;
}

let customBridgeAdapter: CallstateBridgeAdapter | null = null;
let lastPermissionStates: {
  callPhone: PermissionGrantState;
  readPhoneState: PermissionGrantState;
} = {
  callPhone: 'denied',
  readPhoneState: 'denied',
};

/**
 * Allows automated tests to inject a deterministic native bridge adapter.
 */
export function setCallstateBridgeAdapter(
  adapter: CallstateBridgeAdapter | null
): void {
  customBridgeAdapter = adapter;
  lastPermissionStates = {
    callPhone: 'denied',
    readPhoneState: 'denied',
  };
}

function mapAndroidPermissionResult(result: string): PermissionGrantState {
  if (result === 'granted') return 'granted';
  if (result === 'never_ask_again') return 'never_ask_again';
  return 'denied';
}

async function getDefaultBridgeAdapter(): Promise<CallstateBridgeAdapter> {
  const [{ PermissionsAndroid, Linking, Platform }, CallstateModuleImport] =
    await Promise.all([
      import('react-native'),
      import('../../modules/callstate/src/CallstateModule.ts'),
    ]);
  const CallstateModule = CallstateModuleImport.default;

  return {
    async getPermissionStatus(): Promise<NativeCallPermissionStatus> {
      if (Platform.OS !== 'android') {
        return {
          callPhoneGranted: false,
          readPhoneStateGranted: false,
        };
      }
      try {
        return CallstateModule.getPermissionStatus();
      } catch {
        const [callPhoneGranted, readPhoneStateGranted] = await Promise.all([
          PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CALL_PHONE),
          PermissionsAndroid.check(
            PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE
          ),
        ]);
        return {
          callPhoneGranted,
          readPhoneStateGranted,
        };
      }
    },

    async requestPermissions(): Promise<{
      callPhone: PermissionGrantState;
      readPhoneState: PermissionGrantState;
    }> {
      if (Platform.OS !== 'android') {
        return {
          callPhone: 'denied',
          readPhoneState: 'denied',
        };
      }
      const results = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.CALL_PHONE,
        PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE,
      ]);

      const callPhoneRes = mapAndroidPermissionResult(
        results[PermissionsAndroid.PERMISSIONS.CALL_PHONE] ?? 'denied'
      );
      const readPhoneStateRes = mapAndroidPermissionResult(
        results[PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE] ?? 'denied'
      );
      return {
        callPhone: callPhoneRes,
        readPhoneState: readPhoneStateRes,
      };
    },

    async openAppSettings(): Promise<void> {
      await Linking.openSettings();
    },

    startMonitoring(): boolean {
      try {
        return CallstateModule.startMonitoring();
      } catch {
        return false;
      }
    },

    stopMonitoring(): void {
      try {
        CallstateModule.stopMonitoring();
      } catch {
        // Ignore teardown errors
      }
    },

    isMonitoring(): boolean {
      try {
        return CallstateModule.isMonitoring();
      } catch {
        return false;
      }
    },

    getCurrentState(): NativeCallState {
      try {
        return CallstateModule.getCurrentState();
      } catch {
        return 'UNKNOWN';
      }
    },

    getMonotonicTimeMs(): number {
      try {
        return CallstateModule.getMonotonicTimeMs();
      } catch {
        return Date.now();
      }
    },

    getLastCallAttemptMetrics(): NativeCallAttemptMetrics | null {
      try {
        return CallstateModule.getLastCallAttemptMetrics();
      } catch {
        return null;
      }
    },

    clearCallAttemptMetrics(): void {
      try {
        CallstateModule.clearCallAttemptMetrics();
      } catch {
        // Ignore if unsupported
      }
    },

    startCall(phoneNumber: string): void {
      CallstateModule.startCall(phoneNumber);
    },

    openDialer(phoneNumber: string): void {
      CallstateModule.openDialer(phoneNumber);
    },

    addCallStateListener(
      listener: (event: NativeCallStateEvent) => void
    ): CallstateSubscription {
      try {
        const sub = CallstateModule.addListener('onCallStateChanged', listener);
        return {
          remove: () => sub.remove(),
        };
      } catch {
        return {
          remove: () => {},
        };
      }
    },
  };
}

async function resolveAdapter(): Promise<CallstateBridgeAdapter> {
  if (customBridgeAdapter) {
    return customBridgeAdapter;
  }
  return getDefaultBridgeAdapter();
}

export async function checkAutoDialerPermissions(): Promise<AutoDialerPermissionSnapshot> {
  const adapter = await resolveAdapter();
  const status = await adapter.getPermissionStatus();

  const callPhone: PermissionGrantState = status.callPhoneGranted
    ? 'granted'
    : lastPermissionStates.callPhone === 'never_ask_again'
      ? 'never_ask_again'
      : 'denied';

  const readPhoneState: PermissionGrantState = status.readPhoneStateGranted
    ? 'granted'
    : lastPermissionStates.readPhoneState === 'never_ask_again'
      ? 'never_ask_again'
      : 'denied';

  lastPermissionStates = { callPhone, readPhoneState };

  return {
    callPhone,
    readPhoneState,
    canDirectCall: callPhone === 'granted',
    canDetectCallState: readPhoneState === 'granted',
  };
}

export async function requestAutoDialerPermissions(): Promise<AutoDialerPermissionSnapshot> {
  const adapter = await resolveAdapter();
  const requested = await adapter.requestPermissions();
  lastPermissionStates = {
    callPhone: requested.callPhone,
    readPhoneState: requested.readPhoneState,
  };
  return {
    callPhone: requested.callPhone,
    readPhoneState: requested.readPhoneState,
    canDirectCall: requested.callPhone === 'granted',
    canDetectCallState: requested.readPhoneState === 'granted',
  };
}

export async function openAndroidAppSettings(): Promise<void> {
  const adapter = await resolveAdapter();
  await adapter.openAppSettings();
}

export async function startNativeCallStateMonitoring(): Promise<boolean> {
  const adapter = await resolveAdapter();
  return adapter.startMonitoring();
}

export async function stopNativeCallStateMonitoring(): Promise<void> {
  const adapter = await resolveAdapter();
  adapter.stopMonitoring();
}

export async function getNativeCallState(): Promise<NativeCallState> {
  const adapter = await resolveAdapter();
  return adapter.getCurrentState();
}

export async function getNativeMonotonicTimeMs(): Promise<number> {
  const adapter = await resolveAdapter();
  return adapter.getMonotonicTimeMs();
}

export async function getNativeLastCallAttemptMetrics(): Promise<NativeCallAttemptMetrics | null> {
  const adapter = await resolveAdapter();
  return adapter.getLastCallAttemptMetrics?.() ?? null;
}

export async function clearNativeCallAttemptMetrics(): Promise<void> {
  const adapter = await resolveAdapter();
  adapter.clearCallAttemptMetrics?.();
}

export async function subscribeToNativeCallState(
  listener: (event: NativeCallStateEvent) => void
): Promise<CallstateSubscription> {
  const adapter = await resolveAdapter();
  return adapter.addCallStateListener(listener);
}

export async function launchNativeDirectCall(rawPhone: unknown): Promise<{
  normalizedPhone: string;
  initiatedAtIso: string;
  monotonicMs: number;
}> {
  const { normalizedPhone } = buildTelUri(rawPhone);
  const adapter = await resolveAdapter();
  const status = await adapter.getPermissionStatus();
  if (!status.callPhoneGranted) {
    throw new Error(
      'Direct phone call permission (CALL_PHONE) is required to place calls automatically.'
    );
  }
  if (status.readPhoneStateGranted) {
    adapter.startMonitoring();
  }
  const initiatedAtIso = new Date().toISOString();
  const monotonicMs = adapter.getMonotonicTimeMs();
  adapter.startCall(normalizedPhone);
  return {
    normalizedPhone,
    initiatedAtIso,
    monotonicMs,
  };
}

export async function launchFallbackDialer(rawPhone: unknown): Promise<{
  normalizedPhone: string;
  initiatedAtIso: string;
  monotonicMs: number;
}> {
  const { normalizedPhone } = buildTelUri(rawPhone);
  const adapter = await resolveAdapter();
  const status = await adapter.getPermissionStatus();
  if (status.readPhoneStateGranted) {
    adapter.startMonitoring();
  }
  const initiatedAtIso = new Date().toISOString();
  const monotonicMs = adapter.getMonotonicTimeMs();
  adapter.openDialer(normalizedPhone);
  return {
    normalizedPhone,
    initiatedAtIso,
    monotonicMs,
  };
}
