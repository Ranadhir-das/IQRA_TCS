/**
 * Support email directory shown at the bottom of the Account / Profile screen.
 * Tapping any email redirects directly to the Gmail application on Android/iOS.
 */

export interface SupportEmailContact {
  id: string;
  title: string;
  description: string;
  email: string;
  defaultSubject: string;
}

export const SUPPORT_EMAIL_CONTACTS: SupportEmailContact[] = [
  {
    id: 'hr-support',
    title: 'HR Support',
    description: 'HR, employee profile, and onboarding assistance',
    email: 'hr@wbiqra.in',
    defaultSubject: 'IQRA TCS Caller App — HR Support',
  },
  {
    id: 'manager-support',
    title: 'Manager Support',
    description: 'Calling workflow, leads, and team supervision',
    email: 'manager@wbiqra.in',
    defaultSubject: 'IQRA TCS Caller App — Manager Support',
  },
  {
    id: 'admin-support',
    title: 'Admin Support',
    description: 'CRM access, institutes & fees, and app technical help',
    email: 'admin@wbiqra.in',
    defaultSubject: 'IQRA TCS Caller App — Admin Support',
  },
  {
    id: 'founder-desk',
    title: 'Founder Desk',
    description: 'Escalations and direct leadership feedback',
    email: 'founder@wbiqra.in',
    defaultSubject: 'IQRA TCS Caller App — Founder Desk',
  },
];

export function buildMailtoUrl(
  email: string,
  subject = '',
  body = ''
): string {
  const trimmed = (email || '').trim();
  if (!trimmed) return '';
  const params: string[] = [];
  if (subject.trim()) {
    params.push(`subject=${encodeURIComponent(subject.trim())}`);
  }
  if (body.trim()) {
    params.push(`body=${encodeURIComponent(body.trim())}`);
  }
  const query = params.length > 0 ? `?${params.join('&')}` : '';
  return `mailto:${encodeURIComponent(trimmed)}${query}`;
}

export function buildGmailComposeSchemeUrl(
  email: string,
  subject = '',
  body = ''
): string {
  const trimmed = (email || '').trim();
  if (!trimmed) return '';
  const params: string[] = [`to=${encodeURIComponent(trimmed)}`];
  if (subject.trim()) {
    params.push(`su=${encodeURIComponent(subject.trim())}`);
  }
  if (body.trim()) {
    params.push(`body=${encodeURIComponent(body.trim())}`);
  }
  return `googlegmail://co?${params.join('&')}`;
}
