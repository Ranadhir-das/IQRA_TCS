import type {
  GivenPeerReviewSummary,
  PeerAppreciationStatusResponse,
  PeerAppreciationSubmitRequest,
  PeerAppreciationSubmitResponse,
  PeerColleagueSummary,
  ReceivedPeerAppreciationAggregate,
} from '../types/index.ts';
import { generateIdempotencyKey, isValidUuid } from '../utils/idempotency.ts';
import { apiRequest, apiRequestWithStatus } from './api.ts';

export const MIN_PEER_SCORE = 1;
export const MAX_PEER_SCORE = 10;
export const DEFAULT_PEER_SCORE = 7;

export function isValidPeerScore(score: unknown): score is number {
  return (
    typeof score === 'number' &&
    Number.isInteger(score) &&
    score >= MIN_PEER_SCORE &&
    score <= MAX_PEER_SCORE
  );
}

function sanitizeColleague(raw: unknown): PeerColleagueSummary {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = typeof rec.id === 'number' ? rec.id : Number(rec.id ?? 0);
  const username = typeof rec.username === 'string' ? rec.username : '';
  const fullName =
    typeof rec.full_name === 'string' && rec.full_name.trim()
      ? rec.full_name.trim()
      : username;
  return {
    id,
    username,
    full_name: fullName,
    designation: typeof rec.designation === 'string' ? rec.designation : '',
  };
}

function sanitizeGivenReview(raw: unknown): GivenPeerReviewSummary {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    id: typeof rec.id === 'number' ? rec.id : Number(rec.id ?? 0),
    employee_id:
      typeof rec.employee_id === 'number' ? rec.employee_id : Number(rec.employee_id ?? 0),
    employee_username:
      typeof rec.employee_username === 'string' ? rec.employee_username : '',
    employee_full_name:
      typeof rec.employee_full_name === 'string' ? rec.employee_full_name : '',
    month: typeof rec.month === 'string' ? rec.month : '',
    score: typeof rec.score === 'number' ? rec.score : Number(rec.score ?? 0),
    created_at: typeof rec.created_at === 'string' ? rec.created_at : '',
  };
}

function sanitizeReceivedAggregate(
  raw: unknown,
  fallbackMonth: string
): ReceivedPeerAppreciationAggregate {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const reviewCount =
    typeof rec.review_count === 'number' && rec.review_count >= 0
      ? Math.floor(rec.review_count)
      : 0;
  const avgRaw = rec.average_score;
  const averageScore =
    reviewCount > 0 && typeof avgRaw === 'number' && Number.isFinite(avgRaw)
      ? Math.round(avgRaw * 100) / 100
      : null;

  return {
    month: typeof rec.month === 'string' && rec.month ? rec.month : fallbackMonth,
    average_score: averageScore,
    review_count: reviewCount,
  };
}

export function sanitizePeerAppreciationStatus(
  raw: unknown
): PeerAppreciationStatusResponse {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const month = typeof rec.month === 'string' ? rec.month : '';
  const monthLabel =
    typeof rec.month_label === 'string' && rec.month_label ? rec.month_label : month;

  const pendingPeers = Array.isArray(rec.pending_peers)
    ? rec.pending_peers
        .map(sanitizeColleague)
        .filter((peer) => Number.isInteger(peer.id) && peer.id > 0)
    : [];

  const givenReviews = Array.isArray(rec.given_reviews)
    ? rec.given_reviews.map(sanitizeGivenReview)
    : [];

  const completedCount =
    typeof rec.completed_count === 'number'
      ? Math.max(0, Math.floor(rec.completed_count))
      : givenReviews.length;
  const remainingCount =
    typeof rec.remaining_count === 'number'
      ? Math.max(0, Math.floor(rec.remaining_count))
      : pendingPeers.length;
  const totalEligiblePeers =
    typeof rec.total_eligible_peers === 'number'
      ? Math.max(0, Math.floor(rec.total_eligible_peers))
      : completedCount + remainingCount;

  return {
    month,
    month_label: monthLabel,
    is_eligible: Boolean(rec.is_eligible ?? true),
    is_completed:
      typeof rec.is_completed === 'boolean' ? rec.is_completed : remainingCount === 0,
    has_pending:
      typeof rec.has_pending === 'boolean' ? rec.has_pending : remainingCount > 0,
    total_eligible_peers: totalEligiblePeers,
    completed_count: completedCount,
    remaining_count: remainingCount,
    pending_peers: pendingPeers,
    given_reviews: givenReviews,
    received_appreciation: sanitizeReceivedAggregate(
      rec.received_appreciation,
      month
    ),
  };
}

/**
 * Fetches the authenticated employee's monthly peer appreciation status
 * (`GET /api/v1/peer-appreciation/status/`).
 */
export async function fetchPeerAppreciationStatus(
  signal?: AbortSignal
): Promise<PeerAppreciationStatusResponse> {
  const response = await apiRequest<unknown>('/peer-appreciation/status/', {
    method: 'GET',
    auth: true,
    signal,
  });
  return sanitizePeerAppreciationStatus(response);
}

export interface SubmitPeerRatingResult {
  rating: PeerAppreciationSubmitResponse;
  created: boolean;
  status: number;
}

/**
 * Submits a monthly 1–10 collaboration & support rating for an eligible colleague
 * (`POST /api/v1/peer-appreciation/`).
 */
export async function submitPeerAppreciationRating(
  payload: PeerAppreciationSubmitRequest,
  signal?: AbortSignal
): Promise<SubmitPeerRatingResult> {
  if (!Number.isInteger(payload.employee_id) || payload.employee_id <= 0) {
    throw new Error('A valid colleague ID is required.');
  }
  if (!isValidPeerScore(payload.score)) {
    throw new Error('Please select an integer score between 1 and 10.');
  }

  const clientEventId =
    payload.client_event_id && isValidUuid(payload.client_event_id)
      ? payload.client_event_id.trim().toLowerCase()
      : generateIdempotencyKey();

  const body: PeerAppreciationSubmitRequest = {
    employee_id: payload.employee_id,
    score: payload.score,
    client_event_id: clientEventId,
  };

  const { data, status } = await apiRequestWithStatus<PeerAppreciationSubmitResponse>(
    '/peer-appreciation/',
    {
      method: 'POST',
      auth: true,
      headers: {
        'Idempotency-Key': clientEventId,
      },
      body,
      signal,
    }
  );

  return {
    rating: data,
    created: status === 201,
    status,
  };
}
