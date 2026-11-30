import type { EmployeeWorkspaceSummaryResponse } from '../types/index.ts';
import { apiRequest } from './api.ts';
import { sanitizeEmployeeLead } from './leads.ts';

/**
 * Fetches server-computed workspace KPIs, pipeline percentages, follow-up counts,
 * call talk-time totals, and recent assigned leads from `GET /api/v1/reports/employee-summary/`.
 */
export async function fetchEmployeeWorkspaceSummary(
  params?: { outcome_code?: string },
  signal?: AbortSignal
): Promise<EmployeeWorkspaceSummaryResponse> {
  const searchParams = new URLSearchParams();
  if (params?.outcome_code && params.outcome_code !== 'ALL') {
    searchParams.set('outcome_code', params.outcome_code.trim());
  }
  const qs = searchParams.toString();
  const endpoint = qs
    ? `/reports/employee-summary/?${qs}`
    : '/reports/employee-summary/';

  const raw = await apiRequest<EmployeeWorkspaceSummaryResponse>(endpoint, {
    method: 'GET',
    signal,
  });

  return {
    timezone: typeof raw.timezone === 'string' ? raw.timezone : 'Asia/Kolkata',
    server_date: typeof raw.server_date === 'string' ? raw.server_date : '',
    greeting: typeof raw.greeting === 'string' ? raw.greeting : 'Hello',
    leads: {
      total_assigned: Number(raw.leads?.total_assigned ?? 0),
      new_count: Number(raw.leads?.new_count ?? 0),
      contacted_count: Number(raw.leads?.contacted_count ?? 0),
      interested_count: Number(raw.leads?.interested_count ?? 0),
      not_interested_count: Number(raw.leads?.not_interested_count ?? 0),
      converted_count: Number(raw.leads?.converted_count ?? 0),
      pipeline_percentages: {
        new_pct: Number(raw.leads?.pipeline_percentages?.new_pct ?? 0),
        contacted_pct: Number(raw.leads?.pipeline_percentages?.contacted_pct ?? 0),
        interested_pct: Number(raw.leads?.pipeline_percentages?.interested_pct ?? 0),
      },
    },
    follow_ups: {
      pending_count: Number(raw.follow_ups?.pending_count ?? 0),
      overdue_count: Number(raw.follow_ups?.overdue_count ?? 0),
      today_count: Number(raw.follow_ups?.today_count ?? 0),
      upcoming_count: Number(raw.follow_ups?.upcoming_count ?? 0),
      completed_count: Number(raw.follow_ups?.completed_count ?? 0),
      cancelled_count: Number(raw.follow_ups?.cancelled_count ?? 0),
    },
    calls: {
      outcome_code: raw.calls?.outcome_code ?? null,
      total_calls: Number(raw.calls?.total_calls ?? 0),
      today_calls_count: Number(raw.calls?.today_calls_count ?? 0),
      total_talk_time_seconds: Number(raw.calls?.total_talk_time_seconds ?? 0),
      average_duration_seconds: Number(raw.calls?.average_duration_seconds ?? 0),
    },
    recent_leads: Array.isArray(raw.recent_leads)
      ? raw.recent_leads.map((item) => sanitizeEmployeeLead(item))
      : [],
  };
}
