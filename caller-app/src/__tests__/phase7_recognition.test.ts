import assert from 'node:assert/strict';
import test from 'node:test';

import { setAccessToken } from '../services/api.ts';
import {
  fetchMyRecognitionAwards,
  fetchMyRecognitionSummary,
  formatPointsCount,
  sanitizeEmployeeReward,
  sanitizeRecognitionSummary,
} from '../services/recognition.ts';

test('formatPointsCount formats point totals cleanly', () => {
  assert.equal(formatPointsCount(0), '0 pts');
  assert.equal(formatPointsCount(250), '250 pts');
  assert.equal(formatPointsCount(12500), '12,500 pts');
  assert.equal(formatPointsCount(null), '0 pts');
});

test('sanitizeEmployeeReward allow-lists caller fields and strips admin-only fields', () => {
  const sanitized = sanitizeEmployeeReward({
    id: 15,
    award_type: 'BOTH',
    award_type_display: 'Stars & Points',
    category: 'PERFORMANCE',
    category_display: 'Top Performance',
    stars: 5,
    points: 300,
    title: 'Five-Star Counsellor',
    reason: 'Excellent follow-up consistency.',
    awarded_by_name: 'Nadia Admin',
    created_at: '2026-12-02T14:00:00+05:30',
    admin_notes: 'MUST_BE_STRIPPED',
    is_revoked: false,
    revoked_by_id: null,
  });

  assert.equal(sanitized.id, 15);
  assert.equal(sanitized.stars, 5);
  assert.equal(sanitized.points, 300);
  assert.equal(sanitized.title, 'Five-Star Counsellor');
  assert.equal('admin_notes' in sanitized, false);
  assert.equal('is_revoked' in sanitized, false);
  assert.equal('revoked_by_id' in sanitized, false);
});

test('sanitizeRecognitionSummary normalizes profile stars, points, tier, and recent awards', () => {
  const summary = sanitizeRecognitionSummary({
    timezone: 'Asia/Kolkata',
    total_stars: 8,
    total_points: 750,
    this_month_stars: 3,
    this_month_points: 250,
    awards_count: 3,
    badge_tier: 'Gold Star',
    recent_awards: [
      {
        id: 21,
        award_type: 'STARS',
        category: 'TEAMWORK',
        stars: 3,
        points: 0,
        title: 'Team Star',
        admin_notes: 'SECRET',
      },
    ],
  });

  assert.equal(summary.total_stars, 8);
  assert.equal(summary.total_points, 750);
  assert.equal(summary.badge_tier, 'Gold Star');
  assert.equal(summary.recent_awards.length, 1);
  assert.equal('admin_notes' in summary.recent_awards[0], false);
});

test('fetchMyRecognitionSummary and fetchMyRecognitionAwards call authenticated endpoints', async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  const auths: string[] = [];

  setAccessToken('employee-recog-token');

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    urls.push(url);
    const headers = init?.headers as Record<string, string> | undefined;
    auths.push(headers?.Authorization ?? '');

    if (url.includes('/recognition/summary/')) {
      return new Response(
        JSON.stringify({
          timezone: 'Asia/Kolkata',
          total_stars: 4,
          total_points: 200,
          this_month_stars: 4,
          this_month_points: 200,
          awards_count: 1,
          badge_tier: 'Silver Star',
          recent_awards: [
            {
              id: 5,
              award_type: 'BOTH',
              category: 'PERFORMANCE',
              stars: 4,
              points: 200,
              title: 'Top Caller',
              reason: 'Great work!',
              awarded_by_name: 'Admin',
              created_at: '2026-12-02T12:00:00+05:30',
              admin_notes: 'INTERNAL_ONLY',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            id: 5,
            award_type: 'BOTH',
            category: 'PERFORMANCE',
            stars: 4,
            points: 200,
            title: 'Top Caller',
            reason: 'Great work!',
            awarded_by_name: 'Admin',
            created_at: '2026-12-02T12:00:00+05:30',
            admin_notes: 'INTERNAL_ONLY',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const summary = await fetchMyRecognitionSummary();
    assert.equal(summary.total_stars, 4);
    assert.equal(summary.total_points, 200);
    assert.equal('admin_notes' in summary.recent_awards[0], false);

    const list = await fetchMyRecognitionAwards({ award_type: 'STARS', page: 1 });
    assert.equal(list.count, 1);
    assert.equal(list.results[0].stars, 4);
    assert.equal('admin_notes' in list.results[0], false);

    assert.ok(urls[0].endsWith('/recognition/summary/'));
    assert.ok(urls[1].includes('/recognition/?'));
    assert.ok(urls[1].includes('award_type=STARS'));
    assert.deepEqual(auths, [
      'Bearer employee-recog-token',
      'Bearer employee-recog-token',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    setAccessToken(null);
  }
});
