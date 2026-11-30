export type NativeCallState = 'IDLE' | 'RINGING' | 'OFFHOOK' | 'UNKNOWN';

export interface NativeCallStateEvent {
  state: NativeCallState;
  timestampMs: number;
  monotonicMs: number;
}

export interface NativeCallPermissionStatus {
  callPhoneGranted: boolean;
  readPhoneStateGranted: boolean;
}

export interface NativeCallAttemptMetrics {
  callInitiatedWallMs: number;
  callInitiatedMonotonicMs: number;
  offhookWallMs: number;
  offhookMonotonicMs: number;
  idleWallMs: number;
  idleMonotonicMs: number;
  interruptedByRinging: boolean;
  lastKnownState: NativeCallState;
}
