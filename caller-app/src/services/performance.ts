import type {
  CallerPerformanceDailyItem,
  CallerPerformanceOutcomeItem,
  CallerPerformanceResponse,
  PerformancePreset,
  PerformanceQueryParams,
} from '../types/index.ts';
import { apiRequest } from './api.ts';
import { getLastLeadMutationAt } from './leads.ts';

export const MAX_CUSTOM_PERFORMANCE_DAYS = 366;
const PERFORMANCE_CACHE_TTL_MS = 20_000; // 20s short-lived cache per filter key

interface CachedPerformanceEntry {
  data: CallerPerformanceResponse;
  fetchedAtMs: number;
  mutationStamp: number;
}

const performanceCache = new Map<string, CachedPerformanceEntry>();

export function clearPerformanceCache(): void {
  performanceCache.clear();
}

const STRICT_YMD_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a calendar year/month(1-12)/day(1-31) into strict `YYYY-MM-DD`.
 */
export function formatCalendarYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Returns today's calendar date in local device time as `YYYY-MM-DD`.
 * Prefer the backend's `server_date` (Asia/Kolkata) whenever available.
 */
export function getLocalTodayYmd(now: Date = new Date()): string {
  return formatCalendarYmd(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/**
 * Strictly parses a `YYYY-MM-DD` calendar date into `{ year, month, day }`, rejecting
 * impossible dates such as `2026-02-30` or malformed strings.
 */
export function parseCalendarYmd(
  raw: string | null | undefined
): { year: number; month: number; day: number } | null {
  if (!raw || typeof raw !== 'string') return null;
  const match = STRICT_YMD_REGEX.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/**
 * Adds signed calendar days to a valid `YYYY-MM-DD` string in UTC (timezone-safe).
 */
export function addCalendarDays(ymd: string, deltaDays: number): string {
  const parsed = parseCalendarYmd(ymd);
  if (!parsed) return ymd;
  const utc = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + deltaDays));
  return formatCalendarYmd(
    utc.getUTCFullYear(),
    utc.getUTCMonth() + 1,
    utc.getUTCDate()
  );
}

/**
 * Returns inclusive calendar day count between two valid `YYYY-MM-DD` strings (`>= 1` when `from <= to`).
 */
export function countInclusiveCalendarDays(dateFrom: string, dateTo: string): number {
  const a = parseCalendarYmd(dateFrom);
  const b = parseCalendarYmd(dateTo);
  if (!a || !b) return 0;
  const aMs = Date.UTC(a.year, a.month - 1, a.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((bMs - aMs) / 86_400_000) + 1;
}

/**
 * Validates a custom date range against backend `CallerPerformanceFilterSerializer` rules.
 */
export function validateCustomDateRange(
  dateFrom: string,
  dateTo: string,
  maxDateYmd?: string
): { valid: boolean; error: string | null; dayCount: number } {
  const parsedFrom = parseCalendarYmd(dateFrom);
  const parsedTo = parseCalendarYmd(dateTo);
  if (!parsedFrom || !parsedTo) {
    return {
      valid: false,
      error: 'Please select valid start and end dates.',
      dayCount: 0,
    };
  }
  if (dateFrom > dateTo) {
    return {
      valid: false,
      error: 'End date must be on or after start date.',
      dayCount: 0,
    };
  }
  if (maxDateYmd && parseCalendarYmd(maxDateYmd) && dateTo > maxDateYmd) {
    return {
      valid: false,
      error: 'End date cannot be in the future.',
      dayCount: 0,
    };
  }
  const dayCount = countInclusiveCalendarDays(dateFrom, dateTo);
  if (dayCount > MAX_CUSTOM_PERFORMANCE_DAYS) {
    return {
      valid: false,
      error: `Custom range cannot exceed ${MAX_CUSTOM_PERFORMANCE_DAYS} days.`,
      dayCount,
    };
  }
  return { valid: true, error: null, dayCount };
}

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function formatShortCalendarYmd(ymd: string, includeYear = false): string {
  const parsed = parseCalendarYmd(ymd);
  if (!parsed) return ymd;
  const base = `${SHORT_MONTHS[parsed.month - 1]} ${parsed.day}`;
  return includeYear ? `${base}, ${parsed.year}` : base;
}

export function formatWeekdayShortYmd(ymd: string): string {
  const parsed = parseCalendarYmd(ymd);
  if (!parsed) return '';
  const utc = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day));
  return SHORT_WEEKDAYS[utc.getUTCDay()];
}

export function formatPerformanceDateRangeLabel(
  preset: PerformancePreset | string,
  dateFrom: string,
  dateTo: string
): string {
  const fromParsed = parseCalendarYmd(dateFrom);
  const toParsed = parseCalendarYmd(dateTo);
  if (!fromParsed || !toParsed) {
    if (preset === 'today') return 'Today';
    if (preset === 'yesterday') return 'Yesterday';
    if (preset === 'last_7_days') return 'Last 7 Days';
    return 'Custom Range';
  }
  const sameDay = dateFrom === dateTo;
  const sameYear = fromParsed.year === toParsed.year;

  if (preset === 'today' && sameDay) {
    return `Today · ${formatShortCalendarYmd(dateFrom)}`;
  }
  if (preset === 'yesterday' && sameDay) {
    return `Yesterday · ${formatShortCalendarYmd(dateFrom)}`;
  }
  if (sameDay) {
    return formatShortCalendarYmd(dateFrom, true);
  }
  return `${formatShortCalendarYmd(dateFrom, !sameYear)} – ${formatShortCalendarYmd(
    dateTo,
    !sameYear
  )}`;
}

/**
 * Builds the strict query string for `GET /api/v1/reports/my-performance/`.
 */
export function buildPerformanceQueryString(params: PerformanceQueryParams): string {
  const searchParams = new URLSearchParams();
  if (params.preset === 'custom') {
    searchParams.set('preset', 'custom');
    if (params.date_from?.trim()) {
      searchParams.set('date_from', params.date_from.trim());
    }
    if (params.date_to?.trim()) {
      searchParams.set('date_to', params.date_to.trim());
    }
  } else {
    searchParams.set('preset', params.preset || 'today');
  }
  return `?${searchParams.toString()}`;
}

function sanitizeOutcomeItem(raw: unknown): CallerPerformanceOutcomeItem {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    outcome_code: typeof rec.outcome_code === 'string' ? rec.outcome_code : '',
    outcome_label:
      typeof rec.outcome_label === 'string' && rec.outcome_label.trim()
        ? rec.outcome_label.trim()
        : typeof rec.outcome_code === 'string'
          ? rec.outcome_code
          : 'Unknown',
    count: Math.max(0, Math.floor(Number(rec.count ?? 0) || 0)),
    total_duration_seconds: Math.max(
      0,
      Math.floor(Number(rec.total_duration_seconds ?? 0) || 0)
    ),
    percentage: Math.max(0, Math.min(100, Math.round(Number(rec.percentage ?? 0) || 0))),
  };
}

function sanitizeDailyItem(raw: unknown): CallerPerformanceDailyItem {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    date: typeof rec.date === 'string' ? rec.date : '',
    total_calls: Math.max(0, Math.floor(Number(rec.total_calls ?? 0) || 0)),
    connected_calls: Math.max(0, Math.floor(Number(rec.connected_calls ?? 0) || 0)),
    unique_leads_called: Math.max(0, Math.floor(Number(rec.unique_leads_called ?? 0) || 0)),
    total_duration_seconds: Math.max(
      0,
      Math.floor(Number(rec.total_duration_seconds ?? 0) || 0)
    ),
  };
}

function sanitizePerformanceResponse(raw: unknown): CallerPerformanceResponse {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const period = (obj.period && typeof obj.period === 'object'
    ? obj.period
    : {}) as Record<string, unknown>;
  const calls = (obj.calls && typeof obj.calls === 'object'
    ? obj.calls
    : {}) as Record<string, unknown>;
  const activity = (obj.activity && typeof obj.activity === 'object'
    ? obj.activity
    : {}) as Record<string, unknown>;

  return {
    period: {
      timezone: typeof period.timezone === 'string' ? period.timezone : 'Asia/Kolkata',
      server_date: typeof period.server_date === 'string' ? period.server_date : '',
      preset: typeof period.preset === 'string' ? period.preset : 'today',
      date_from: typeof period.date_from === 'string' ? period.date_from : '',
      date_to: typeof period.date_to === 'string' ? period.date_to : '',
      day_count: Math.max(1, Math.floor(Number(period.day_count ?? 1) || 1)),
      start_at: typeof period.start_at === 'string' ? period.start_at : '',
      end_exclusive_at:
        typeof period.end_exclusive_at === 'string' ? period.end_exclusive_at : '',
    },
    calls: {
      total_calls: Math.max(0, Math.floor(Number(calls.total_calls ?? 0) || 0)),
      unique_leads_called: Math.max(
        0,
        Math.floor(Number(calls.unique_leads_called ?? 0) || 0)
      ),
      connected_calls: Math.max(0, Math.floor(Number(calls.connected_calls ?? 0) || 0)),
      unconnected_calls: Math.max(
        0,
        Math.floor(Number(calls.unconnected_calls ?? 0) || 0)
      ),
      connect_rate_pct: Math.max(
        0,
        Math.min(100, Math.round(Number(calls.connect_rate_pct ?? 0) || 0))
      ),
      total_duration_seconds: Math.max(
        0,
        Math.floor(Number(calls.total_duration_seconds ?? 0) || 0)
      ),
      average_duration_seconds: Math.max(
        0,
        Math.floor(Number(calls.average_duration_seconds ?? 0) || 0)
      ),
      average_connected_duration_seconds: Math.max(
        0,
        Math.floor(Number(calls.average_connected_duration_seconds ?? 0) || 0)
      ),
      longest_call_seconds: Math.max(
        0,
        Math.floor(Number(calls.longest_call_seconds ?? 0) || 0)
      ),
      interested_calls: Math.max(0, Math.floor(Number(calls.interested_calls ?? 0) || 0)),
      callback_calls: Math.max(0, Math.floor(Number(calls.callback_calls ?? 0) || 0)),
      by_outcome: Array.isArray(calls.by_outcome)
        ? calls.by_outcome.map(sanitizeOutcomeItem)
        : [],
      daily_breakdown: Array.isArray(calls.daily_breakdown)
        ? calls.daily_breakdown.map(sanitizeDailyItem)
        : [],
    },
    activity: {
      followups_scheduled: Math.max(
        0,
        Math.floor(Number(activity.followups_scheduled ?? 0) || 0)
      ),
      followups_completed: Math.max(
        0,
        Math.floor(Number(activity.followups_completed ?? 0) || 0)
      ),
      external_leads_added: Math.max(
        0,
        Math.floor(Number(activity.external_leads_added ?? 0) || 0)
      ),
      admissions_count: Math.max(
        0,
        Math.floor(Number(activity.admissions_count ?? 0) || 0)
      ),
    },
  };
}

export function getCachedPerformance(
  params: PerformanceQueryParams
): CallerPerformanceResponse | null {
  const key = buildPerformanceQueryString(params);
  const entry = performanceCache.get(key);
  if (!entry) return null;
  if (entry.mutationStamp !== getLastLeadMutationAt()) {
    return null;
  }
  return entry.data;
}

/**
 * Fetches server-computed caller performance analytics for the selected date filter
 * from `GET /api/v1/reports/my-performance/`.
 */
export async function fetchMyPerformance(
  params: PerformanceQueryParams,
  options: { signal?: AbortSignal; forceRefresh?: boolean } = {}
): Promise<CallerPerformanceResponse> {
  const queryString = buildPerformanceQueryString(params);
  const mutationStamp = getLastLeadMutationAt();
  const now = Date.now();

  if (!options.forceRefresh) {
    const cached = performanceCache.get(queryString);
    if (
      cached &&
      cached.mutationStamp === mutationStamp &&
      now - cached.fetchedAtMs < PERFORMANCE_CACHE_TTL_MS
    ) {
      return cached.data;
    }
  }

  const raw = await apiRequest<unknown>(`/reports/my-performance/${queryString}`, {
    method: 'GET',
    auth: true,
    signal: options.signal,
  });

  const sanitized = sanitizePerformanceResponse(raw);
  performanceCache.set(queryString, {
    data: sanitized,
    fetchedAtMs: Date.now(),
    mutationStamp: getLastLeadMutationAt(),
  });
  return sanitized;
}
