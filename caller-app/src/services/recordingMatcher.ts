/**
 * Pure deterministic matcher for outgoing IQRA TCS CRM calls against
 * Android OEM call recording audio files.
 *
 * Strictly outgoing-only: only matches recordings created during/around
 * a logged outgoing CRM call (zero incoming call scanning).
 * Kept 100% free of react-native / expo imports so Node unit tests run natively.
 */

export interface OutgoingCallMatchTarget {
  callId: number;
  leadName: string;
  leadPhone: string;
  startedAtIso: string;
  endedAtIso: string;
  durationSeconds: number;
}

export interface ScannedAudioCandidate {
  uri: string;
  name: string;
  size: number;
  lastModifiedMs: number;
  mimeType: string;
  durationMs: number | null;
  relativePath: string;
  sourceKind: 'mediastore' | 'saf';
}

export interface OutgoingMatchResult {
  candidate: ScannedAudioCandidate;
  score: number;
  reasons: string[];
}

const PRE_CALL_WINDOW_MS = 3 * 60 * 1000; // 3 minutes before started_at
const POST_CALL_WINDOW_MS = 8 * 60 * 1000; // 8 minutes after ended_at (OEM flush/index delay)
const MIN_MATCH_SCORE = 55;

export function extractDigits(value: string | null | undefined): string {
  return (value ?? '').replace(/\D+/g, '');
}

export function extractPhoneSuffixes(phone: string | null | undefined): {
  last10: string;
  last8: string;
} {
  const digits = extractDigits(phone);
  return {
    last10: digits.length >= 10 ? digits.slice(-10) : digits,
    last8: digits.length >= 8 ? digits.slice(-8) : digits,
  };
}

export function extractNameTokens(name: string | null | undefined): string[] {
  return (name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
}

/**
 * Extracts timestamp in ms from common Android OEM recording filenames, e.g.:
 * - Samsung: `Call recording +919876543210_261203_143522.m4a`
 * - Xiaomi:  `Rohan(00919876543210)_20261203143522.mp3`
 * - Oppo/Realme: `2026-12-03_14-35-22_9876543210.amr`
 */
export function parseTimestampFromFilename(filename: string): number | null {
  const clean = filename || '';

  // Pattern 1: YYYYMMDD[_-]?HHMMSS (e.g. 20261203_143522 or 20261203143522)
  const full = clean.match(
    /(?:^|[^\d])(20\d{2})[-_]?([01]\d)[-_]?([0-3]\d)[-_ T]?([0-2]\d)[-_:]?([0-5]\d)[-_:]?([0-5]\d)(?:[^\d]|$)/
  );
  if (full) {
    const dt = new Date(
      Number(full[1]),
      Number(full[2]) - 1,
      Number(full[3]),
      Number(full[4]),
      Number(full[5]),
      Number(full[6])
    );
    const ms = dt.getTime();
    if (Number.isFinite(ms)) return ms;
  }

  // Pattern 2: YYMMDD_HHMMSS (Samsung One UI: _261203_143522)
  const short = clean.match(
    /(?:^|[^\d])(\d{2})([01]\d)([0-3]\d)[-_]([0-2]\d)([0-5]\d)([0-5]\d)(?:[^\d]|$)/
  );
  if (short) {
    const year = 2000 + Number(short[1]);
    const dt = new Date(
      year,
      Number(short[2]) - 1,
      Number(short[3]),
      Number(short[4]),
      Number(short[5]),
      Number(short[6])
    );
    const ms = dt.getTime();
    if (Number.isFinite(ms)) return ms;
  }

  return null;
}

/**
 * Deterministically picks the best matching OEM audio recording for a logged outgoing call.
 * Returns null if no candidate meets our strict confidence threshold (prevents mis-attachment).
 */
export function matchOutgoingRecording(
  target: OutgoingCallMatchTarget,
  candidates: ScannedAudioCandidate[],
  claimedUris: ReadonlySet<string> = new Set()
): OutgoingMatchResult | null {
  const startMs = Date.parse(target.startedAtIso);
  const endMs = Date.parse(target.endedAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || candidates.length === 0) {
    return null;
  }

  const windowStart = Math.min(startMs, endMs) - PRE_CALL_WINDOW_MS;
  const windowEnd = Math.max(startMs, endMs) + POST_CALL_WINDOW_MS;
  const { last10, last8 } = extractPhoneSuffixes(target.leadPhone);
  const nameTokens = extractNameTokens(target.leadName);

  const scored: OutgoingMatchResult[] = [];

  for (const candidate of candidates) {
    if (!candidate.uri || claimedUris.has(candidate.uri)) {
      continue;
    }
    if (candidate.size < 12) {
      continue;
    }

    const fileTsMs = parseTimestampFromFilename(candidate.name);
    const effectiveTsMs =
      candidate.lastModifiedMs > 0
        ? candidate.lastModifiedMs
        : fileTsMs ?? 0;

    // Candidate must fall inside the outgoing call's time window
    const modInWindow =
      candidate.lastModifiedMs > 0 &&
      candidate.lastModifiedMs >= windowStart &&
      candidate.lastModifiedMs <= windowEnd;
    const nameTsInWindow =
      fileTsMs !== null &&
      fileTsMs >= windowStart &&
      fileTsMs <= windowEnd;

    if (!modInWindow && !nameTsInWindow) {
      continue;
    }

    let score = 0;
    const reasons: string[] = [];

    // 1. Phone number match in filename (strongest deterministic signal)
    const fileDigits = extractDigits(candidate.name);
    let hasPhoneMatch = false;
    if (last10.length >= 10 && fileDigits.includes(last10)) {
      score += 65;
      hasPhoneMatch = true;
      reasons.push('phone_last10');
    } else if (last8.length >= 8 && fileDigits.includes(last8)) {
      score += 55;
      hasPhoneMatch = true;
      reasons.push('phone_last8');
    }

    // 2. Lead name token match in filename
    const lowerName = candidate.name.toLowerCase();
    const matchedTokens = nameTokens.filter((token) => lowerName.includes(token));
    if (matchedTokens.length >= 2) {
      score += 35;
      reasons.push('lead_name_multi');
    } else if (matchedTokens.length === 1) {
      score += 22;
      reasons.push('lead_name_single');
    }

    // 3. Timestamp proximity to call ended_at (or started_at for filename timestamps)
    const diffToEndSec = Math.abs(effectiveTsMs - endMs) / 1000;
    const diffToStartSec =
      fileTsMs !== null
        ? Math.min(Math.abs(fileTsMs - startMs), Math.abs(fileTsMs - endMs)) / 1000
        : Math.abs(effectiveTsMs - startMs) / 1000;
    const bestTimeDiffSec = Math.min(diffToEndSec, diffToStartSec);

    if (bestTimeDiffSec <= 25) {
      score += 40;
      reasons.push('time_very_close');
    } else if (bestTimeDiffSec <= 75) {
      score += 30;
      reasons.push('time_close');
    } else if (bestTimeDiffSec <= 180) {
      score += 18;
      reasons.push('time_window');
    } else {
      score += 6;
      reasons.push('time_outer');
    }

    // 4. Audio duration agreement vs logged call duration
    if (candidate.durationMs !== null && candidate.durationMs > 0 && target.durationSeconds > 0) {
      const audioSec = Math.round(candidate.durationMs / 1000);
      const diffSec = Math.abs(audioSec - target.durationSeconds);
      const tolerance = Math.max(12, Math.round(target.durationSeconds * 0.25));
      if (diffSec <= 6) {
        score += 25;
        reasons.push('duration_exact');
      } else if (diffSec <= tolerance) {
        score += 15;
        reasons.push('duration_close');
      } else if (diffSec > Math.max(90, target.durationSeconds * 2)) {
        score -= 25;
        reasons.push('duration_mismatch');
      }
    }

    // Prefer SAF candidates slightly over MediaStore duplicates when identical score
    // because SAF write permission allows silent post-sync device deletion!
    if (candidate.sourceKind === 'saf') {
      score += 2;
    }

    // Guardrail: if neither phone nor name matched, require very tight timestamp + no duration conflict
    if (!hasPhoneMatch && matchedTokens.length === 0) {
      if (bestTimeDiffSec > 90) {
        continue;
      }
    }

    if (score >= MIN_MATCH_SCORE) {
      scored.push({ candidate, score, reasons });
    }
  }

  if (scored.length === 0) {
    return null;
  }

  scored.sort((a, b) => b.score - a.score);

  // If top two anonymous (no phone/name match) candidates are nearly tied, refuse ambiguous match
  if (scored.length >= 2) {
    const top = scored[0];
    const second = scored[1];
    const topHasIdentity = top.reasons.some(
      (r) => r.startsWith('phone_') || r.startsWith('lead_name_')
    );
    if (!topHasIdentity && top.score - second.score < 12) {
      return null;
    }
  }

  return scored[0];
}
