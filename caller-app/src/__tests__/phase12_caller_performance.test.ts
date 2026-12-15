import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setAccessToken } from '../services/api.ts';
import { markLeadsMutated } from '../services/leads.ts';
import {
  addCalendarDays,
  buildPerformanceQueryString,
  clearPerformanceCache,
  countInclusiveCalendarDays,
  fetchMyPerformance,
  formatPerformanceDateRangeLabel,
  parseCalendarYmd,
  validateCustomDateRange,
} from '../services/performance.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Phase 12: Caller Performance Analytics, Date Filters & Caching', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearPerformanceCache();
    setAccessToken('caller-perf-token');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearPerformanceCache();
    setAccessToken(null);
  });

  it('strictly parses calendar dates, adds days across month/leap boundaries, and validates custom ranges', () => {
    assert.deepEqual(parseCalendarYmd('2026-12-15'), { year: 2026, month: 12, day: 15 });
    assert.equal(parseCalendarYmd('2026-02-29'), null); // 2026 is not a leap year
    assert.deepEqual(parseCalendarYmd('2024-02-29'), { year: 2024, month: 2, day: 29 });
    assert.equal(parseCalendarYmd('15-12-2026'), null);

    assert.equal(addCalendarDays('2026-03-01', -1), '2026-02-28');
    assert.equal(addCalendarDays('2026-12-15', -6), '2026-12-09');
    assert.equal(countInclusiveCalendarDays('2026-12-09', '2026-12-15'), 7);

    const validSingle = validateCustomDateRange('2026-12-15', '2026-12-15', '2026-12-15');
    assert.equal(validSingle.valid, true);
    assert.equal(validSingle.dayCount, 1);

    const reversed = validateCustomDateRange('2026-12-15', '2026-12-10', '2026-12-15');
    assert.equal(reversed.valid, false);

    const future = validateCustomDateRange('2026-12-15', '2026-12-16', '2026-12-15');
    assert.equal(future.valid, false);

    const tooLong = validateCustomDateRange('2025-01-01', '2026-12-15', '2026-12-15');
    assert.equal(tooLong.valid, false);
  });

  it('builds exact query strings and human-readable date range labels', () => {
    assert.equal(buildPerformanceQueryString({ preset: 'today' }), '?preset=today');
    assert.equal(buildPerformanceQueryString({ preset: 'yesterday' }), '?preset=yesterday');
    assert.equal(buildPerformanceQueryString({ preset: 'last_7_days' }), '?preset=last_7_days');
    assert.equal(
      buildPerformanceQueryString({
        preset: 'custom',
        date_from: '2026-12-01',
        date_to: '2026-12-15',
      }),
      '?preset=custom&date_from=2026-12-01&date_to=2026-12-15'
    );

    assert.equal(
      formatPerformanceDateRangeLabel('today', '2026-12-15', '2026-12-15'),
      'Today · Dec 15'
    );
    assert.equal(
      formatPerformanceDateRangeLabel('yesterday', '2026-12-14', '2026-12-14'),
      'Yesterday · Dec 14'
    );
    assert.equal(
      formatPerformanceDateRangeLabel('last_7_days', '2026-12-09', '2026-12-15'),
      'Dec 9 – Dec 15'
    );
    assert.equal(
      formatPerformanceDateRangeLabel('custom', '2026-12-10', '2026-12-10'),
      'Dec 10, 2026'
    );
  });

  it('fetches, sanitizes, caches per filter, and invalidates immediately after a new call mutation', async () => {
    let fetchCount = 0;
    const requestedUrls: string[] = [];

    globalThis.fetch = async (input: RequestInfo | URL) => {
      fetchCount += 1;
      requestedUrls.push(String(input));
      return jsonResponse({
        period: {
          timezone: 'Asia/Kolkata',
          server_date: '2026-12-15',
          preset: 'today',
          date_from: '2026-12-15',
          date_to: '2026-12-15',
          day_count: 1,
          start_at: '2026-12-15T00:00:00+05:30',
          end_exclusive_at: '2026-12-16T00:00:00+05:30',
        },
        calls: {
          total_calls: 12,
          unique_leads_called: 10,
          connected_calls: 9,
          unconnected_calls: 3,
          connect_rate_pct: 75,
          total_duration_seconds: 1540,
          average_duration_seconds: 128,
          average_connected_duration_seconds: 171,
          longest_call_seconds: 420,
          interested_calls: 4,
          callback_calls: 2,
          by_outcome: [
            {
              outcome_code: 'INTERESTED',
              outcome_label: 'Interested',
              count: 4,
              total_duration_seconds: 900,
              percentage: 33,
            },
          ],
          daily_breakdown: [
            {
              date: '2026-12-15',
              total_calls: 12,
              connected_calls: 9,
              unique_leads_called: 10,
              total_duration_seconds: 1540,
            },
          ],
        },
        activity: {
          followups_scheduled: 3,
          followups_completed: 2,
          external_leads_added: 1,
          admissions_count: 1,
        },
      });
    };

    const first = await fetchMyPerformance({ preset: 'today' });
    assert.equal(fetchCount, 1);
    assert(requestedUrls[0].endsWith('/reports/my-performance/?preset=today'));
    assert.equal(first.calls.total_calls, 12);
    assert.equal(first.calls.total_duration_seconds, 1540);
    assert.equal(first.calls.connect_rate_pct, 75);
    assert.equal(first.activity.admissions_count, 1);

    // Repeat fetch within TTL serves cached result (0 extra HTTP calls)
    const cached = await fetchMyPerformance({ preset: 'today' });
    assert.equal(fetchCount, 1);
    assert.equal(cached.calls.total_calls, 12);

    // Logging a call marks leads mutated -> cache auto-invalidates so counts stay accurate
    markLeadsMutated();
    await fetchMyPerformance({ preset: 'today' });
    assert.equal(fetchCount, 2);
  });
});
