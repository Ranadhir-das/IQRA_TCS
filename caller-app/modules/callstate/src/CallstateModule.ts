import { NativeModule, requireNativeModule } from 'expo';
import type {
  NativeCallAttemptMetrics,
  NativeCallPermissionStatus,
  NativeCallState,
  NativeCallStateEvent,
} from './Callstate.types.ts';

declare class CallstateNativeModule extends NativeModule<{
  onCallStateChanged: (event: NativeCallStateEvent) => void;
}> {
  getPermissionStatus(): NativeCallPermissionStatus;
  startMonitoring(): boolean;
  stopMonitoring(): void;
  isMonitoring(): boolean;
  getMonotonicTimeMs(): number;
  getLastCallAttemptMetrics(): NativeCallAttemptMetrics;
  clearCallAttemptMetrics(): void;
  getCurrentState(): NativeCallState;
  startCall(phoneNumber: string): void;
  openDialer(phoneNumber: string): void;
}

export default requireNativeModule<CallstateNativeModule>('Callstate');
export type {
  NativeCallAttemptMetrics,
  NativeCallPermissionStatus,
  NativeCallState,
  NativeCallStateEvent,
};
