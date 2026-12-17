import type {
  InstituteCourseItem,
  InstituteItem,
  InterestedStream,
  InterestedSubStream,
} from '../types/index.ts';
import { apiRequest } from './api.ts';
import {
  deleteSecureStoreItem,
  getSecureStoreItem,
  setSecureStoreItem,
} from './secureStorage.ts';

export const INSTITUTES_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const INSTITUTES_STORAGE_KEY = 'iqra_tcs_institutes_catalog_cache_v1';

export const INTERESTED_STREAM_OPTIONS: {
  value: InterestedStream;
  label: string;
}[] = [
  { value: 'ARTS', label: 'Arts' },
  { value: 'SCIENCE', label: 'Science' },
  { value: 'COMMERCE', label: 'Commerce' },
];

export const SCIENCE_SUB_STREAM_OPTIONS: {
  value: InterestedSubStream;
  label: string;
}[] = [
  { value: 'BIOSCIENCE', label: 'Bioscience' },
  { value: 'PURE_SCIENCE', label: 'Pure Science' },
];

let cachedInstitutes: InstituteItem[] | null = null;
let cachedInstitutesAtMs = 0;
let inFlightInstitutesPromise: Promise<InstituteItem[]> | null = null;

function toNullableDecimalString(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const text = String(raw).trim();
  return text ? text : null;
}

function sanitizeCourse(
  raw: unknown,
  fallbackInstituteId = 0,
  fallbackInstituteName = ''
): InstituteCourseItem {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    id: typeof rec.id === 'number' ? rec.id : Number(rec.id ?? 0),
    institute_id:
      typeof rec.institute_id === 'number'
        ? rec.institute_id
        : Number(rec.institute_id ?? fallbackInstituteId),
    institute_name:
      typeof rec.institute_name === 'string' && rec.institute_name.trim()
        ? rec.institute_name.trim()
        : fallbackInstituteName,
    name: typeof rec.name === 'string' ? rec.name.trim() : '',
    stream: typeof rec.stream === 'string' ? rec.stream.trim() : '',
    duration: typeof rec.duration === 'string' ? rec.duration.trim() : '',
    total_fee: toNullableDecimalString(rec.total_fee),
    effective_total_fee: toNullableDecimalString(rec.effective_total_fee ?? rec.total_fee),
    tuition_fee: toNullableDecimalString(rec.tuition_fee),
    admission_fee: toNullableDecimalString(rec.admission_fee),
    hostel_fee: toNullableDecimalString(rec.hostel_fee),
    other_fee: toNullableDecimalString(rec.other_fee),
    fee_structure_details:
      typeof rec.fee_structure_details === 'string' ? rec.fee_structure_details.trim() : '',
    eligibility: typeof rec.eligibility === 'string' ? rec.eligibility.trim() : '',
    is_active: rec.is_active === undefined ? true : Boolean(rec.is_active),
    display_order:
      typeof rec.display_order === 'number'
        ? rec.display_order
        : Number(rec.display_order ?? 0),
  };
}

function sanitizeInstitute(raw: unknown): InstituteItem {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = typeof rec.id === 'number' ? rec.id : Number(rec.id ?? 0);
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  const rawCourses = Array.isArray(rec.courses) ? rec.courses : [];
  const courses = rawCourses
    .map((c) => sanitizeCourse(c, id, name))
    .filter((c) => c.id > 0 && Boolean(c.name) && c.is_active)
    .sort((a, b) => {
      if (a.display_order !== b.display_order) return a.display_order - b.display_order;
      const cmp = a.name.localeCompare(b.name);
      return cmp !== 0 ? cmp : a.id - b.id;
    });

  return {
    id,
    name,
    code: typeof rec.code === 'string' ? rec.code.trim() : '',
    location: typeof rec.location === 'string' ? rec.location.trim() : '',
    description: typeof rec.description === 'string' ? rec.description.trim() : '',
    is_active: rec.is_active === undefined ? true : Boolean(rec.is_active),
    display_order:
      typeof rec.display_order === 'number'
        ? rec.display_order
        : Number(rec.display_order ?? 0),
    courses_count: courses.length,
    courses,
  };
}

function normalizeInstitutesList(rawItems: unknown[]): InstituteItem[] {
  return rawItems
    .map(sanitizeInstitute)
    .filter((inst) => inst.id > 0 && Boolean(inst.name) && inst.is_active)
    .sort((a, b) => {
      if (a.display_order !== b.display_order) return a.display_order - b.display_order;
      const cmp = a.name.localeCompare(b.name);
      return cmp !== 0 ? cmp : a.id - b.id;
    });
}

export function getCachedInstitutesCatalog(): InstituteItem[] | null {
  return cachedInstitutes ? [...cachedInstitutes] : null;
}

export function clearInstitutesCache(): void {
  cachedInstitutes = null;
  cachedInstitutesAtMs = 0;
  inFlightInstitutesPromise = null;
  void deleteSecureStoreItem(INSTITUTES_STORAGE_KEY);
}

async function readPersistedInstitutes(): Promise<InstituteItem[] | null> {
  try {
    const raw = await getSecureStoreItem(INSTITUTES_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as Record<string, unknown>).items)
        ? ((parsed as Record<string, unknown>).items as unknown[])
        : [];
    return normalizeInstitutesList(rawList);
  } catch {
    return null;
  }
}

async function persistInstitutes(institutes: InstituteItem[]): Promise<void> {
  try {
    await setSecureStoreItem(
      INSTITUTES_STORAGE_KEY,
      JSON.stringify({
        cachedAtMs: Date.now(),
        items: institutes,
      })
    );
  } catch {
    // Non-fatal in environments without native SecureStore
  }
}

/**
 * Fetches active partner institutes, courses, and course-wise fee structures
 * from `GET /api/v1/institutes/`. Uses a 10-minute in-memory cache + offline
 * SecureStore fallback so callers can inspect fees or log Interested calls rapidly.
 */
export async function fetchInstitutesCatalog(
  signal?: AbortSignal,
  options: { forceRefresh?: boolean } = {}
): Promise<InstituteItem[]> {
  const forceRefresh = Boolean(options.forceRefresh);
  const now = Date.now();

  if (
    !forceRefresh &&
    cachedInstitutes !== null &&
    now - cachedInstitutesAtMs < INSTITUTES_CACHE_TTL_MS
  ) {
    return [...cachedInstitutes];
  }

  if (inFlightInstitutesPromise && !forceRefresh) {
    return inFlightInstitutesPromise;
  }

  const requestPromise = (async (): Promise<InstituteItem[]> => {
    try {
      const response = await apiRequest<unknown>('/institutes/', {
        method: 'GET',
        auth: true,
        signal,
      });

      const rawItems: unknown[] = Array.isArray(response)
        ? response
        : response &&
            typeof response === 'object' &&
            Array.isArray((response as Record<string, unknown>).results)
          ? ((response as Record<string, unknown>).results as unknown[])
          : [];

      const normalized = normalizeInstitutesList(rawItems);
      cachedInstitutes = normalized;
      cachedInstitutesAtMs = Date.now();
      await persistInstitutes(normalized);
      return [...normalized];
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (cachedInstitutes !== null) {
        return [...cachedInstitutes];
      }
      const persisted = await readPersistedInstitutes();
      if (persisted !== null) {
        cachedInstitutes = persisted;
        return [...persisted];
      }
      throw err;
    }
  })();

  if (!forceRefresh) {
    inFlightInstitutesPromise = requestPromise;
  }

  try {
    return await requestPromise;
  } finally {
    if (inFlightInstitutesPromise === requestPromise) {
      inFlightInstitutesPromise = null;
    }
  }
}

/**
 * Returns true if the selected call outcome represents an Interested lead
 * (and NOT "Not Interested" / "Uninterested").
 */
export function isInterestedOutcomeCode(code?: string | null, label?: string | null): boolean {
  const normCode = (code || '').trim().toUpperCase();
  const normLabel = (label || '').trim().toUpperCase();
  if (!normCode && !normLabel) return false;
  if (
    normCode.includes('NOT_INTERESTED') ||
    normCode.includes('UNINTERESTED') ||
    normLabel.includes('NOT INTERESTED') ||
    normLabel.includes('UNINTERESTED')
  ) {
    return false;
  }
  return (
    normCode === 'INTERESTED' ||
    normCode.includes('INTERESTED') ||
    normLabel === 'INTERESTED'
  );
}

/**
 * Returns active courses belonging to the selected institute IDs, grouped by institute.
 */
export function getCoursesForSelectedInstitutes(
  institutes: InstituteItem[],
  selectedInstituteIds: number[]
): { institute: InstituteItem; courses: InstituteCourseItem[] }[] {
  const idSet = new Set(selectedInstituteIds);
  if (idSet.size === 0) return [];
  return institutes
    .filter((inst) => idSet.has(inst.id))
    .map((inst) => ({
      institute: inst,
      courses: inst.courses,
    }));
}

/**
 * Removes any selected course IDs that no longer belong to the currently selected institutes.
 */
export function pruneCoursesForSelectedInstitutes(
  institutes: InstituteItem[],
  selectedInstituteIds: number[],
  selectedCourseIds: number[]
): number[] {
  if (selectedCourseIds.length === 0 || selectedInstituteIds.length === 0) {
    return [];
  }
  const instSet = new Set(selectedInstituteIds);
  const validCourseIds = new Set<number>();
  for (const inst of institutes) {
    if (!instSet.has(inst.id)) continue;
    for (const course of inst.courses) {
      validCourseIds.add(course.id);
    }
  }
  return selectedCourseIds.filter((courseId) => validCourseIds.has(courseId));
}

export function formatInterestedStreamLabel(
  stream?: InterestedStream | '' | null,
  subStream?: InterestedSubStream | '' | null
): string {
  if (!stream) return '';
  const streamLabel =
    INTERESTED_STREAM_OPTIONS.find((item) => item.value === stream)?.label || stream;
  if (stream === 'SCIENCE' && subStream) {
    const subLabel =
      SCIENCE_SUB_STREAM_OPTIONS.find((item) => item.value === subStream)?.label ||
      subStream;
    return `${streamLabel} — ${subLabel}`;
  }
  return streamLabel;
}

export function formatCourseFeeInr(rawAmount: string | number | null | undefined): string {
  if (rawAmount === null || rawAmount === undefined || rawAmount === '') {
    return 'Contact Admin';
  }
  const numeric = typeof rawAmount === 'number' ? rawAmount : Number(rawAmount);
  if (!Number.isFinite(numeric)) {
    return String(rawAmount);
  }
  const hasPaise = Math.round(numeric * 100) % 100 !== 0;
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: hasPaise ? 2 : 0,
      maximumFractionDigits: hasPaise ? 2 : 0,
    }).format(numeric);
  } catch {
    return `₹${numeric.toLocaleString('en-IN')}`;
  }
}

export type FeeStreamFilter = 'ALL' | 'ARTS' | 'SCIENCE' | 'COMMERCE';

export function filterInstitutesCatalog(
  institutes: InstituteItem[],
  searchQuery: string,
  streamFilter: FeeStreamFilter = 'ALL'
): InstituteItem[] {
  const q = searchQuery.trim().toLowerCase();
  const streamKeyword =
    streamFilter === 'ALL' ? '' : streamFilter.toLowerCase();

  const result: InstituteItem[] = [];
  for (const inst of institutes) {
    const instMatchesSearch =
      !q ||
      inst.name.toLowerCase().includes(q) ||
      inst.location.toLowerCase().includes(q) ||
      inst.code.toLowerCase().includes(q) ||
      inst.description.toLowerCase().includes(q);

    const matchingCourses = inst.courses.filter((course) => {
      const courseStreamLower = course.stream.toLowerCase();
      const matchesStream =
        !streamKeyword ||
        !courseStreamLower ||
        courseStreamLower.includes('all') ||
        courseStreamLower.includes(streamKeyword);

      if (!matchesStream) return false;
      if (!q || instMatchesSearch) return true;

      return (
        course.name.toLowerCase().includes(q) ||
        courseStreamLower.includes(q) ||
        course.duration.toLowerCase().includes(q) ||
        course.eligibility.toLowerCase().includes(q) ||
        course.fee_structure_details.toLowerCase().includes(q)
      );
    });

    if (streamKeyword) {
      if (matchingCourses.length > 0) {
        result.push({
          ...inst,
          courses: matchingCourses,
          courses_count: matchingCourses.length,
        });
      }
    } else if (instMatchesSearch || matchingCourses.length > 0) {
      const displayCourses =
        q && !instMatchesSearch ? matchingCourses : inst.courses;
      result.push({
        ...inst,
        courses: displayCourses,
        courses_count: displayCourses.length,
      });
    }
  }
  return result;
}
