import { DEFAULT_LEADS_PAGE_SIZE } from '../constants/config.ts';
import { LEAD_STATUS_META } from '../constants/leads.ts';
import type {
  AssignedLeadsQueryParams,
  CallerExternalLeadCreateRequest,
  EmployeeLead,
  LeadSource,
  LeadStatus,
  PaginatedResponse,
} from '../types/index.ts';
import { apiRequest } from './api.ts';
import { cacheLeadPhone } from './followUps.ts';

let lastLeadMutationAt = 0;

export function markLeadsMutated(): void {
  lastLeadMutationAt = Date.now();
}

export function getLastLeadMutationAt(): number {
  return lastLeadMutationAt;
}

function normalizeLeadStatus(rawStatus: unknown): LeadStatus {
  if (typeof rawStatus === 'string' && rawStatus in LEAD_STATUS_META) {
    return rawStatus as LeadStatus;
  }
  return 'NEW';
}

function normalizeLeadSource(rawSource: unknown, rawIsExternal?: unknown): LeadSource {
  if (typeof rawSource === 'string' && rawSource.toUpperCase() === 'EXTERNAL') {
    return 'EXTERNAL';
  }
  if (rawIsExternal === true) {
    return 'EXTERNAL';
  }
  return 'CRM';
}

/**
 * Sanitizes a raw lead object into the strict `EmployeeLead` contract (`EmployeeLeadSerializer`),
 * ensuring admin-only fields such as `internal_notes` are never retained.
 */
export function sanitizeEmployeeLead(raw: unknown): EmployeeLead {
  const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const source = normalizeLeadSource(record.source, record.is_external);
  const rawBatchId =
    typeof record.import_batch_id === 'number'
      ? record.import_batch_id
      : Number(record.import_batch_id ?? 0);
  const importBatchId =
    Number.isInteger(rawBatchId) && rawBatchId > 0 ? rawBatchId : null;
  const rawCallCount =
    typeof record.call_count === 'number'
      ? record.call_count
      : typeof record.call_count === 'string' && record.call_count.trim() !== ''
        ? Number(record.call_count)
        : undefined;
  const callCount =
    typeof rawCallCount === 'number' &&
    Number.isFinite(rawCallCount) &&
    rawCallCount >= 0
      ? Math.floor(rawCallCount)
      : undefined;
  const lastCalledAt =
    typeof record.last_called_at === 'string' && record.last_called_at.trim()
      ? record.last_called_at.trim()
      : record.last_called_at === null
        ? null
        : undefined;
  const isPendingCall =
    typeof record.is_pending_call === 'boolean'
      ? record.is_pending_call
      : undefined;

  const lead: EmployeeLead = {
    id: typeof record.id === 'number' ? record.id : Number(record.id ?? 0),
    name: typeof record.name === 'string' ? record.name : '',
    phone: typeof record.phone === 'string' ? record.phone : '',
    alternate_phone: typeof record.alternate_phone === 'string' ? record.alternate_phone : '',
    email: typeof record.email === 'string' ? record.email : '',
    father_name: typeof record.father_name === 'string' ? record.father_name : '',
    mother_name: typeof record.mother_name === 'string' ? record.mother_name : '',
    gender: typeof record.gender === 'string' ? record.gender : '',
    school: typeof record.school === 'string' ? record.school : '',
    stream_12th: typeof record.stream_12th === 'string' ? record.stream_12th : '',
    subjects_12th: typeof record.subjects_12th === 'string' ? record.subjects_12th : '',
    course_interest: typeof record.course_interest === 'string' ? record.course_interest : '',
    address: typeof record.address === 'string' ? record.address : '',
    enquiry_details: typeof record.enquiry_details === 'string' ? record.enquiry_details : '',
    status: normalizeLeadStatus(record.status),
    source,
    is_external: source === 'EXTERNAL',
    import_batch_id: importBatchId,
    import_batch_name:
      typeof record.import_batch_name === 'string' && record.import_batch_name.trim()
        ? record.import_batch_name.trim()
        : null,
    import_batch_created_at:
      typeof record.import_batch_created_at === 'string' &&
      record.import_batch_created_at.trim()
        ? record.import_batch_created_at.trim()
        : null,
    assigned_at:
      typeof record.assigned_at === 'string' && record.assigned_at.trim()
        ? record.assigned_at.trim()
        : null,
    ...(callCount !== undefined ? { call_count: callCount } : {}),
    ...(lastCalledAt !== undefined ? { last_called_at: lastCalledAt } : {}),
    ...(isPendingCall !== undefined ? { is_pending_call: isPendingCall } : {}),
    created_at: typeof record.created_at === 'string' ? record.created_at : '',
    updated_at: typeof record.updated_at === 'string' ? record.updated_at : '',
  };
  if (lead.id > 0 && lead.phone) {
    cacheLeadPhone(lead.id, lead.phone);
  }
  return lead;
}

/**
 * Builds query string for `GET /api/v1/leads/` using only parameters permitted for `EMPLOYEE` users.
 * Never includes admin-only parameters (`assigned_to`, `unassigned`, `archived`).
 */
export function buildAssignedLeadsQueryString(params: AssignedLeadsQueryParams = {}): string {
  const searchParams = new URLSearchParams();

  const page = params.page && params.page >= 1 ? Math.floor(params.page) : 1;
  const pageSize =
    params.page_size && params.page_size >= 1
      ? Math.min(Math.floor(params.page_size), 100)
      : DEFAULT_LEADS_PAGE_SIZE;

  searchParams.set('page', String(page));
  searchParams.set('page_size', String(pageSize));

  const trimmedSearch = params.search?.trim();
  if (trimmedSearch) {
    searchParams.set('search', trimmedSearch);
  }

  if (params.status && params.status in LEAD_STATUS_META) {
    searchParams.set('status', params.status);
  }

  if (params.source === 'CRM' || params.source === 'EXTERNAL') {
    searchParams.set('source', params.source);
  }

  const query = searchParams.toString();
  return query ? `?${query}` : '';
}

/**
 * Fetches paginated leads assigned to the authenticated employee (`GET /api/v1/leads/`).
 */
export async function fetchAssignedLeads(
  params: AssignedLeadsQueryParams = {},
  signal?: AbortSignal
): Promise<PaginatedResponse<EmployeeLead>> {
  const queryString = buildAssignedLeadsQueryString(params);
  const response = await apiRequest<PaginatedResponse<unknown>>(`/leads/${queryString}`, {
    method: 'GET',
    auth: true,
    signal,
  });

  const results = Array.isArray(response?.results)
    ? response.results.map(sanitizeEmployeeLead)
    : [];

  return {
    count: typeof response?.count === 'number' ? response.count : results.length,
    next: typeof response?.next === 'string' ? response.next : null,
    previous: typeof response?.previous === 'string' ? response.previous : null,
    results,
  };
}

export interface DialerQueueQueryParams {
  page?: number;
  page_size?: number;
  include_called?: boolean;
  statuses?: LeadStatus[];
}

/**
 * Fetches server-filtered, priority-ordered Auto Dialer queue leads in larger batches
 * (`GET /api/v1/leads/dialer-queue/`, up to 500 leads/page) to minimize request volume.
 */
export async function fetchDialerQueueLeads(
  params: DialerQueueQueryParams = {},
  signal?: AbortSignal
): Promise<PaginatedResponse<EmployeeLead>> {
  const searchParams = new URLSearchParams();
  const page = params.page && params.page >= 1 ? Math.floor(params.page) : 1;
  const pageSize =
    params.page_size && params.page_size >= 1
      ? Math.min(Math.floor(params.page_size), 500)
      : 500;

  searchParams.set('page', String(page));
  searchParams.set('page_size', String(pageSize));
  searchParams.set('include_called', params.include_called ? 'true' : 'false');

  if (params.statuses && params.statuses.length > 0) {
    const valid = params.statuses.filter((status) => status in LEAD_STATUS_META);
    if (valid.length > 0) {
      searchParams.set('statuses', valid.join(','));
    }
  }

  const response = await apiRequest<PaginatedResponse<unknown>>(
    `/leads/dialer-queue/?${searchParams.toString()}`,
    {
      method: 'GET',
      auth: true,
      signal,
    }
  );

  const results = Array.isArray(response?.results)
    ? response.results.map(sanitizeEmployeeLead)
    : [];

  return {
    count: typeof response?.count === 'number' ? response.count : results.length,
    next: typeof response?.next === 'string' ? response.next : null,
    previous: typeof response?.previous === 'string' ? response.previous : null,
    results,
  };
}

/**
 * Fetches a single assigned lead's details (`GET /api/v1/leads/<id>/`).
 */
export async function fetchAssignedLeadDetail(
  leadId: number | string,
  signal?: AbortSignal
): Promise<EmployeeLead> {
  const numericId = Number(leadId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw new Error('Invalid lead ID.');
  }

  const response = await apiRequest<unknown>(`/leads/${encodeURIComponent(String(numericId))}/`, {
    method: 'GET',
    auth: true,
    signal,
  });

  return sanitizeEmployeeLead(response);
}

/**
 * Creates a caller-added External Lead assigned directly to the authenticated caller
 * via `POST /api/v1/leads/external/`.
 */
export async function createExternalLead(
  payload: CallerExternalLeadCreateRequest,
  signal?: AbortSignal
): Promise<EmployeeLead> {
  const cleanName = payload.name.trim();
  if (!cleanName) {
    throw new Error('Student name is required.');
  }
  const cleanPhone = payload.phone.trim();
  const digits = cleanPhone.replace(/\D/g, '');
  if (digits.length < 6) {
    throw new Error('Enter a valid phone number with at least 6 digits.');
  }

  const requestBody: CallerExternalLeadCreateRequest = {
    name: cleanName,
    phone: cleanPhone,
    alternate_phone: payload.alternate_phone?.trim() || '',
    email: payload.email?.trim() || '',
    father_name: payload.father_name?.trim() || '',
    mother_name: payload.mother_name?.trim() || '',
    gender: payload.gender?.trim() || '',
    school: payload.school?.trim() || '',
    stream_12th: payload.stream_12th?.trim() || '',
    subjects_12th: payload.subjects_12th?.trim() || '',
    course_interest: payload.course_interest?.trim() || '',
    address: payload.address?.trim() || '',
    enquiry_details: payload.enquiry_details?.trim() || '',
  };

  const response = await apiRequest<unknown>('/leads/external/', {
    method: 'POST',
    auth: true,
    body: requestBody,
    signal,
  });

  markLeadsMutated();
  return sanitizeEmployeeLead(response);
}
