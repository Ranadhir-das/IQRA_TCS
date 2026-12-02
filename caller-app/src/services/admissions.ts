import type {
  AdmissionListQueryParams,
  AdmissionPayoutStatus,
  AdmissionSourceType,
  AdmissionStatus,
  EmployeeAdmission,
  EmployeeAdmissionsSummary,
  PaginatedResponse,
} from '../types/index.ts';
import { apiRequest } from './api.ts';

const VALID_SOURCES = new Set<AdmissionSourceType>(['LEAD', 'EXTERNAL']);
const VALID_STATUSES = new Set<AdmissionStatus>(['CONFIRMED', 'CANCELLED']);
const VALID_PAYOUT_STATUSES = new Set<AdmissionPayoutStatus>([
  'PENDING',
  'PAID',
  'CANCELLED',
]);

function normalizeMoneyString(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value.toFixed(2);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && /^\d+(\.\d{1,2})?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed.toFixed(2);
      }
    }
  }
  return '0.00';
}

function normalizeOptionalMoneyString(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value.toFixed(2);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && /^\d+(\.\d{1,2})?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed.toFixed(2);
      }
    }
  }
  return null;
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return parseInt(value.trim(), 10);
  }
  return 0;
}

/**
 * Formats an INR decimal string or number cleanly using Indian number grouping (e.g. `₹2,750` or `₹2,750.50`).
 */
export function formatInrAmount(value: string | number | null | undefined): string {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.trim())
        : NaN;

  if (!Number.isFinite(numeric) || numeric < 0) {
    return '₹0';
  }

  const hasFraction = Math.abs(numeric - Math.round(numeric)) > 0.0001;
  try {
    return `₹${numeric.toLocaleString('en-IN', {
      minimumFractionDigits: hasFraction ? 2 : 0,
      maximumFractionDigits: 2,
    })}`;
  } catch {
    return hasFraction ? `₹${numeric.toFixed(2)}` : `₹${Math.round(numeric)}`;
  }
}

/**
 * Strictly allow-lists employee-visible admission fields, stripping any admin-only properties.
 */
export function sanitizeEmployeeAdmission(raw: unknown): EmployeeAdmission {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

  const rawSource = typeof rec.source_type === 'string' ? rec.source_type : 'LEAD';
  const sourceType: AdmissionSourceType = VALID_SOURCES.has(
    rawSource as AdmissionSourceType
  )
    ? (rawSource as AdmissionSourceType)
    : 'LEAD';

  const rawStatus = typeof rec.status === 'string' ? rec.status : 'CONFIRMED';
  const status: AdmissionStatus = VALID_STATUSES.has(rawStatus as AdmissionStatus)
    ? (rawStatus as AdmissionStatus)
    : 'CONFIRMED';

  const rawPayout =
    typeof rec.payout_status === 'string' ? rec.payout_status : 'PENDING';
  const payoutStatus: AdmissionPayoutStatus = VALID_PAYOUT_STATUSES.has(
    rawPayout as AdmissionPayoutStatus
  )
    ? (rawPayout as AdmissionPayoutStatus)
    : 'PENDING';

  const leadId =
    typeof rec.lead_id === 'number' && Number.isInteger(rec.lead_id) && rec.lead_id > 0
      ? rec.lead_id
      : null;

  return {
    id: toNonNegativeInt(rec.id),
    source_type: sourceType,
    source_type_display:
      typeof rec.source_type_display === 'string' && rec.source_type_display
        ? rec.source_type_display
        : sourceType === 'LEAD'
          ? 'CRM Lead'
          : 'Direct / External',
    lead_id: leadId,
    student_name: typeof rec.student_name === 'string' ? rec.student_name : '',
    student_phone: typeof rec.student_phone === 'string' ? rec.student_phone : '',
    student_email: typeof rec.student_email === 'string' ? rec.student_email : '',
    course_name: typeof rec.course_name === 'string' ? rec.course_name : '',
    institute_name: typeof rec.institute_name === 'string' ? rec.institute_name : '',
    admission_date: typeof rec.admission_date === 'string' ? rec.admission_date : '',
    student_fee: normalizeOptionalMoneyString(rec.student_fee),
    caller_amount: normalizeMoneyString(rec.caller_amount),
    status,
    status_display:
      typeof rec.status_display === 'string' && rec.status_display
        ? rec.status_display
        : status === 'CONFIRMED'
          ? 'Confirmed'
          : 'Cancelled',
    payout_status: payoutStatus,
    payout_status_display:
      typeof rec.payout_status_display === 'string' && rec.payout_status_display
        ? rec.payout_status_display
        : payoutStatus === 'PAID'
          ? 'Paid'
          : payoutStatus === 'PENDING'
            ? 'Pending Payout'
            : 'Cancelled',
    paid_at: typeof rec.paid_at === 'string' && rec.paid_at ? rec.paid_at : null,
    payout_reference:
      typeof rec.payout_reference === 'string' ? rec.payout_reference : '',
    notes: typeof rec.notes === 'string' ? rec.notes : '',
    created_by_name:
      typeof rec.created_by_name === 'string' ? rec.created_by_name : '',
    created_at: typeof rec.created_at === 'string' ? rec.created_at : '',
    updated_at: typeof rec.updated_at === 'string' ? rec.updated_at : '',
  };
}

export function sanitizeAdmissionsSummary(raw: unknown): EmployeeAdmissionsSummary {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    timezone: typeof rec.timezone === 'string' && rec.timezone ? rec.timezone : 'Asia/Kolkata',
    server_date: typeof rec.server_date === 'string' ? rec.server_date : '',
    currency: typeof rec.currency === 'string' && rec.currency ? rec.currency : 'INR',
    total_admissions: toNonNegativeInt(rec.total_admissions),
    cancelled_admissions: toNonNegativeInt(rec.cancelled_admissions),
    lead_admissions: toNonNegativeInt(rec.lead_admissions),
    external_admissions: toNonNegativeInt(rec.external_admissions),
    paid_count: toNonNegativeInt(rec.paid_count),
    pending_count: toNonNegativeInt(rec.pending_count),
    this_month_admissions: toNonNegativeInt(rec.this_month_admissions),
    today_admissions: toNonNegativeInt(rec.today_admissions),
    total_caller_amount: normalizeMoneyString(rec.total_caller_amount),
    paid_caller_amount: normalizeMoneyString(rec.paid_caller_amount),
    pending_caller_amount: normalizeMoneyString(rec.pending_caller_amount),
    this_month_caller_amount: normalizeMoneyString(rec.this_month_caller_amount),
    today_caller_amount: normalizeMoneyString(rec.today_caller_amount),
  };
}

function buildQueryString(params?: AdmissionListQueryParams): string {
  if (!params) return '';
  const search = new URLSearchParams();
  if (params.status) search.set('status', params.status);
  if (params.payout_status) search.set('payout_status', params.payout_status);
  if (params.source_type) search.set('source_type', params.source_type);
  if (params.search && params.search.trim()) {
    search.set('search', params.search.trim());
  }
  if (typeof params.page === 'number' && params.page >= 1) {
    search.set('page', String(Math.floor(params.page)));
  }
  if (typeof params.page_size === 'number' && params.page_size >= 1) {
    search.set('page_size', String(Math.floor(params.page_size)));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/**
 * Fetches the authenticated employee's own credited admissions (`GET /api/v1/admissions/`).
 */
export async function fetchMyAdmissions(
  params?: AdmissionListQueryParams,
  signal?: AbortSignal
): Promise<PaginatedResponse<EmployeeAdmission>> {
  const qs = buildQueryString(params);
  const response = await apiRequest<PaginatedResponse<unknown>>(`/admissions/${qs}`, {
    method: 'GET',
    auth: true,
    signal,
  });

  const results = Array.isArray(response?.results)
    ? response.results.map(sanitizeEmployeeAdmission)
    : [];

  return {
    count: toNonNegativeInt(response?.count),
    next: typeof response?.next === 'string' ? response.next : null,
    previous: typeof response?.previous === 'string' ? response.previous : null,
    results,
  };
}

/**
 * Fetches server-computed admission counts and INR payout totals for the authenticated employee
 * (`GET /api/v1/admissions/summary/`).
 */
export async function fetchMyAdmissionsSummary(
  params?: { source_type?: AdmissionSourceType },
  signal?: AbortSignal
): Promise<EmployeeAdmissionsSummary> {
  const qs = params?.source_type
    ? `?source_type=${encodeURIComponent(params.source_type)}`
    : '';
  const response = await apiRequest<unknown>(`/admissions/summary/${qs}`, {
    method: 'GET',
    auth: true,
    signal,
  });
  return sanitizeAdmissionsSummary(response);
}
