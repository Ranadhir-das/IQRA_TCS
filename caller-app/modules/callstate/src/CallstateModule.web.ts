import { NativeModule, registerWebModule } from 'expo';

class CallstateWebModule extends NativeModule<{}> {
  getPermissionStatus() {
    return {
      callPhoneGranted: false,
      readPhoneStateGranted: false,
    };
  }
  startMonitoring() {
    return false;
  }
  stopMonitoring() {}
  isMonitoring() {
    return false;
  }
  getMonotonicTimeMs() {
    return Date.now();
  }
  getCurrentState() {
    return 'UNKNOWN' as const;
  }
  startCall(_phoneNumber: string) {
    throw new Error('Native direct calling is only supported on Android.');
  }
  openDialer(_phoneNumber: string) {}
  openGmailCompose(_email: string, _subject: string, _body: string) {
    return false;
  }
}

export default registerWebModule(CallstateWebModule, 'CallstateModule');
