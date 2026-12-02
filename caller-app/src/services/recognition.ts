import type {
  EmployeeRecognitionSummary,
  EmployeeRewardItem,
  PaginatedResponse,
  RecognitionAwardType,
  RecognitionCategory,
  RecognitionListQueryParams,
} from '../types/index.ts';
import { apiRequest } from './api.ts';

const VALID_AWARD_TYPES = new Set<RecognitionAwardType>(['STARS', 'POINTS', 'BOTH']);
const VALID_CATEGORIES = new Set<RecognitionCategory>([
  'PERFORMANCE',
  'ADMISSION_BONUS',
  'PUNCTUALITY',
  'TEAMWORK',
  'SPECIAL',
  'ADJUSTMENT',
]);

function toSafeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return parseInt(value.trim(), 10);
  }
  return 0;
}

function toNonNegativeInt(value: unknown): number {
  return Math.max(0, toSafeInt(value));
}

export function formatPointsCount(points: number | null | undefined): string {
  const safe = typeof points === 'number' && Number.isFinite(points) ? Math.trunc(points) : 0;
  try {
    return `${safe.toLocaleString('en-IN')} pts`;
  } catch {
    return `${safe} pts`;
  }
}

/**
 * Strictly allow-lists employee-visible star/point recognition fields, stripping admin-only properties.
 */
export function sanitizeEmployeeReward(raw: unknown): EmployeeRewardItem {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

  const rawType = typeof rec.award_type === 'string' ? rec.award_type : 'STARS';
  const awardType: RecognitionAwardType = VALID_AWARD_TYPES.has(
    rawType as RecognitionAwardType
  )
    ? (rawType as RecognitionAwardType)
    : 'STARS';

  const rawCat = typeof rec.category === 'string' ? rec.category : 'PERFORMANCE';
  const category: RecognitionCategory = VALID_CATEGORIES.has(
    rawCat as RecognitionCategory
  )
    ? (rawCat as RecognitionCategory)
    : 'PERFORMANCE';

  return {
    id: toNonNegativeInt(rec.id),
    award_type: awardType,
    award_type_display:
      typeof rec.award_type_display === 'string' && rec.award_type_display
        ? rec.award_type_display
        : awardType === 'BOTH'
          ? 'Stars & Points'
          : awardType === 'POINTS'
            ? 'Points'
            : 'Stars',
    category,
    category_display:
      typeof rec.category_display === 'string' && rec.category_display
        ? rec.category_display
        : 'Performance',
    stars: toSafeInt(rec.stars),
    points: toSafeInt(rec.points),
    title: typeof rec.title === 'string' ? rec.title : '',
    reason: typeof rec.reason === 'string' ? rec.reason : '',
    awarded_by_name:
      typeof rec.awarded_by_name === 'string' ? rec.awarded_by_name : '',
    created_at: typeof rec.created_at === 'string' ? rec.created_at : '',
  };
}

export function sanitizeRecognitionSummary(raw: unknown): EmployeeRecognitionSummary {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const recentAwards = Array.isArray(rec.recent_awards)
    ? rec.recent_awards.map(sanitizeEmployeeReward)
    : [];

  return {
    timezone:
      typeof rec.timezone === 'string' && rec.timezone ? rec.timezone : 'Asia/Kolkata',
    total_stars: toNonNegativeInt(rec.total_stars),
    total_points: toNonNegativeInt(rec.total_points),
    this_month_stars: toSafeInt(rec.this_month_stars),
    this_month_points: toSafeInt(rec.this_month_points),
    awards_count: toNonNegativeInt(rec.awards_count),
    badge_tier:
      typeof rec.badge_tier === 'string' && rec.badge_tier
        ? rec.badge_tier
        : 'New Member',
    recent_awards: recentAwards,
  };
}

function buildQueryString(params?: RecognitionListQueryParams): string {
  if (!params) return '';
  const search = new URLSearchParams();
  if (params.award_type) search.set('award_type', params.award_type);
  if (params.category) search.set('category', params.category);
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
 * Fetches server-computed star & point totals for the authenticated employee's profile
 * (`GET /api/v1/recognition/summary/`).
 */
export async function fetchMyRecognitionSummary(
  signal?: AbortSignal
): Promise<EmployeeRecognitionSummary> {
  const response = await apiRequest<unknown>('/recognition/summary/', {
    method: 'GET',
    auth: true,
    signal,
  });
  return sanitizeRecognitionSummary(response);
}

/**
 * Fetches the authenticated employee's active star & point recognition ledger
 * (`GET /api/v1/recognition/`).
 */
export async function fetchMyRecognitionAwards(
  params?: RecognitionListQueryParams,
  signal?: AbortSignal
): Promise<PaginatedResponse<EmployeeRewardItem>> {
  const qs = buildQueryString(params);
  const response = await apiRequest<PaginatedResponse<unknown>>(
    `/recognition/${qs}`,
    {
      method: 'GET',
      auth: true,
      signal,
    }
  );
  const results = Array.isArray(response?.results)
    ? response.results.map(sanitizeEmployeeReward)
    : [];

  return {
    count: toNonNegativeInt(response?.count),
    next: typeof response?.next === 'string' ? response.next : null,
    previous: typeof response?.previous === 'string' ? response.previous : null,
    results,
  };
}
