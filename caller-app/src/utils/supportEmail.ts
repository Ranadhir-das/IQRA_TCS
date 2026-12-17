import { Linking, Platform } from 'react-native';
import {
  buildGmailComposeSchemeUrl,
  buildMailtoUrl,
} from '../constants/support.ts';

export { buildGmailComposeSchemeUrl, buildMailtoUrl };

export interface OpenSupportEmailOptions {
  email: string;
  subject?: string;
  body?: string;
}

export interface OpenSupportEmailResult {
  opened: boolean;
  via?: 'gmail_native' | 'gmail_scheme' | 'mailto';
  reason?: 'not_configured' | 'no_mail_app';
}

function tryOpenNativeAndroidGmail(
  email: string,
  subject: string,
  body: string
): boolean {
  try {
    // Lazy require avoids crashing in environments without native Android module
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../modules/callstate/src/CallstateModule.ts');
    const native = mod?.default ?? mod;
    if (native && typeof native.openGmailCompose === 'function') {
      return Boolean(native.openGmailCompose(email, subject, body));
    }
  } catch {
    // Fall back to React Native Linking below
  }
  return false;
}

/**
 * Redirects directly to the Gmail application to compose an email to the
 * selected support address, with graceful fallback to the system mail client.
 */
export async function openSupportEmailInGmail(
  options: OpenSupportEmailOptions
): Promise<OpenSupportEmailResult> {
  const email = (options.email || '').trim();
  if (!email) {
    return { opened: false, reason: 'not_configured' };
  }

  const subject = (options.subject || '').trim();
  const body = (options.body || '').trim();

  if (Platform.OS === 'android') {
    const openedNative = tryOpenNativeAndroidGmail(email, subject, body);
    if (openedNative) {
      return { opened: true, via: 'gmail_native' };
    }
  }

  if (Platform.OS === 'ios') {
    const gmailUrl = buildGmailComposeSchemeUrl(email, subject, body);
    try {
      const canOpenGmail = await Linking.canOpenURL(gmailUrl);
      if (canOpenGmail) {
        await Linking.openURL(gmailUrl);
        return { opened: true, via: 'gmail_scheme' };
      }
    } catch {
      // Fall through to standard mailto:
    }
  }

  const mailtoUrl = buildMailtoUrl(email, subject, body);
  try {
    await Linking.openURL(mailtoUrl);
    return { opened: true, via: 'mailto' };
  } catch {
    return { opened: false, reason: 'no_mail_app' };
  }
}
