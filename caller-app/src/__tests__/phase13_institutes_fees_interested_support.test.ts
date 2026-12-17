import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SUPPORT_EMAIL_CONTACTS,
  buildGmailComposeSchemeUrl,
  buildMailtoUrl,
} from '../constants/support.ts';
import { submitCallOutcome } from '../services/calls.ts';
import {
  clearInstitutesCache,
  fetchInstitutesCatalog,
  filterInstitutesCatalog,
  formatCourseFeeInr,
  formatInterestedStreamLabel,
  getCoursesForSelectedInstitutes,
  isInterestedOutcomeCode,
  pruneCoursesForSelectedInstitutes,
} from '../services/institutes.ts';
import { clearSessionTokens, setAccessToken } from '../services/api.ts';
import type { InstituteItem } from '../types/index.ts';

const SAMPLE_INSTITUTES: InstituteItem[] = [
  {
    id: 10,
    name: 'IQRA Institute of Technology',
    code: 'IQRA-TECH',
    location: 'Kolkata',
    description: 'Engineering and IT campus',
    is_active: true,
    display_order: 1,
    courses_count: 2,
    courses: [
      {
        id: 101,
        institute_id: 10,
        institute_name: 'IQRA Institute of Technology',
        name: 'B.Tech CSE',
        stream: 'Science (Pure Science)',
        duration: '4 Years',
        total_fee: '360000.00',
        effective_total_fee: '360000.00',
        tuition_fee: '320000.00',
        admission_fee: '25000.00',
        hostel_fee: '60000.00',
        other_fee: '15000.00',
        fee_structure_details: '45,000 per semester',
        eligibility: '12th PCM 50%',
        is_active: true,
        display_order: 1,
      },
      {
        id: 102,
        institute_id: 10,
        institute_name: 'IQRA Institute of Technology',
        name: 'BBA',
        stream: 'Commerce / Arts',
        duration: '3 Years',
        total_fee: '180000.00',
        effective_total_fee: '180000.00',
        tuition_fee: '150000.00',
        admission_fee: '15000.00',
        hostel_fee: null,
        other_fee: '15000.00',
        fee_structure_details: '30,000 per semester',
        eligibility: '12th Pass',
        is_active: true,
        display_order: 2,
      },
    ],
  },
  {
    id: 20,
    name: 'IQRA Medical College',
    code: 'IQRA-MED',
    location: 'Howrah',
    description: 'Nursing & paramedical programs',
    is_active: true,
    display_order: 2,
    courses_count: 1,
    courses: [
      {
        id: 201,
        institute_id: 20,
        institute_name: 'IQRA Medical College',
        name: 'B.Sc Nursing',
        stream: 'Science (Bioscience)',
        duration: '4 Years',
        total_fee: '280000.00',
        effective_total_fee: '280000.00',
        tuition_fee: '240000.00',
        admission_fee: '20000.00',
        hostel_fee: '48000.00',
        other_fee: '20000.00',
        fee_structure_details: '35,000 per semester',
        eligibility: '12th PCB 45%',
        is_active: true,
        display_order: 1,
      },
    ],
  },
];

test('isInterestedOutcomeCode identifies Interested and excludes Not Interested', () => {
  assert.equal(isInterestedOutcomeCode('INTERESTED', 'Interested'), true);
  assert.equal(isInterestedOutcomeCode('VERY_INTERESTED', 'Very Interested'), true);
  assert.equal(isInterestedOutcomeCode('NOT_INTERESTED', 'Not Interested'), false);
  assert.equal(isInterestedOutcomeCode('UNINTERESTED', 'Uninterested'), false);
  assert.equal(isInterestedOutcomeCode('NO_ANSWER', 'No Answer'), false);
  assert.equal(isInterestedOutcomeCode('', ''), false);
});

test('formatInterestedStreamLabel formats Arts, Commerce, and Science sub-streams', () => {
  assert.equal(formatInterestedStreamLabel('ARTS'), 'Arts');
  assert.equal(formatInterestedStreamLabel('COMMERCE'), 'Commerce');
  assert.equal(formatInterestedStreamLabel('SCIENCE'), 'Science');
  assert.equal(
    formatInterestedStreamLabel('SCIENCE', 'BIOSCIENCE'),
    'Science — Bioscience'
  );
  assert.equal(
    formatInterestedStreamLabel('SCIENCE', 'PURE_SCIENCE'),
    'Science — Pure Science'
  );
  // Non-Science ignores subStream
  assert.equal(formatInterestedStreamLabel('ARTS', 'BIOSCIENCE'), 'Arts');
});

test('getCoursesForSelectedInstitutes and pruneCoursesForSelectedInstitutes keep multi-select consistent', () => {
  const groupsAll = getCoursesForSelectedInstitutes(SAMPLE_INSTITUTES, [10, 20]);
  assert.equal(groupsAll.length, 2);
  assert.deepEqual(
    groupsAll.flatMap((g) => g.courses.map((c) => c.id)),
    [101, 102, 201]
  );

  // Removing institute 20 automatically drops course 201 while keeping 101
  const pruned = pruneCoursesForSelectedInstitutes(
    SAMPLE_INSTITUTES,
    [10],
    [101, 201]
  );
  assert.deepEqual(pruned, [101]);

  // Removing all institutes drops all selected courses
  assert.deepEqual(
    pruneCoursesForSelectedInstitutes(SAMPLE_INSTITUTES, [], [101, 201]),
    []
  );
});

test('filterInstitutesCatalog filters by search keyword and stream tab', () => {
  const nursingOnly = filterInstitutesCatalog(SAMPLE_INSTITUTES, 'Nursing', 'ALL');
  assert.equal(nursingOnly.length, 1);
  assert.equal(nursingOnly[0].id, 20);
  assert.equal(nursingOnly[0].courses.length, 1);

  const commerceOnly = filterInstitutesCatalog(SAMPLE_INSTITUTES, '', 'COMMERCE');
  assert.equal(commerceOnly.length, 1);
  assert.equal(commerceOnly[0].id, 10);
  assert.deepEqual(
    commerceOnly[0].courses.map((c) => c.name),
    ['BBA']
  );

  assert.equal(formatCourseFeeInr('360000.00'), '₹3,60,000');
  assert.equal(formatCourseFeeInr(null), 'Contact Admin');
});

test('fetchInstitutesCatalog caches responses and supports forceRefresh', async () => {
  clearInstitutesCache();
  setAccessToken('access-token-inst-test');

  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount += 1;
    return new Response(
      JSON.stringify({
        count: SAMPLE_INSTITUTES.length,
        results: SAMPLE_INSTITUTES,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const first = await fetchInstitutesCatalog();
    assert.equal(first.length, 2);
    assert.equal(fetchCount, 1);

    // Second call hits in-memory cache
    const second = await fetchInstitutesCatalog();
    assert.equal(second.length, 2);
    assert.equal(fetchCount, 1);

    // forceRefresh re-fetches from server
    const third = await fetchInstitutesCatalog(undefined, { forceRefresh: true });
    assert.equal(third.length, 2);
    assert.equal(fetchCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
    clearInstitutesCache();
    await clearSessionTokens();
  }
});

test('submitCallOutcome sends interested fields only when provided and keeps non-interested body strict', async () => {
  setAccessToken('access-token-call-inst');

  const capturedBodies: Record<string, unknown>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    capturedBodies.push(JSON.parse(String(init?.body || '{}')));
    return new Response(
      JSON.stringify({
        id: 77,
        lead_id: 5,
        client_event_id: '11111111-1111-4111-8111-111111111111',
        outcome_code_snapshot: 'INTERESTED',
        outcome_label_snapshot: 'Interested',
        started_at: '2026-12-17T10:00:00+05:30',
        ended_at: '2026-12-17T10:02:00+05:30',
        duration_seconds: 120,
        employee_notes: 'Discussed B.Sc Nursing',
        interested_stream: 'SCIENCE',
        interested_sub_stream: 'BIOSCIENCE',
        interested_institutes: [{ id: 20, name: 'IQRA Medical College', location: 'Howrah' }],
        interested_courses: [
          {
            id: 201,
            institute_id: 20,
            institute_name: 'IQRA Medical College',
            name: 'B.Sc Nursing',
            total_fee: '280000.00',
          },
        ],
        created_at: '2026-12-17T10:02:05+05:30',
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    // 1. Non-interested call keeps exact 6 fields
    await submitCallOutcome({
      lead_id: 5,
      client_event_id: '11111111-1111-4111-8111-111111111111',
      outcome_code: 'NO_ANSWER',
      started_at: '2026-12-17T10:00:00+05:30',
      ended_at: '2026-12-17T10:00:00+05:30',
      employee_notes: 'Did not pick up',
    });
    assert.deepEqual(Object.keys(capturedBodies[0]).sort(), [
      'client_event_id',
      'employee_notes',
      'ended_at',
      'lead_id',
      'outcome_code',
      'started_at',
    ]);

    // 2. Interested call sends stream, Science sub-stream, multi institutes & multi courses
    await submitCallOutcome({
      lead_id: 5,
      client_event_id: '22222222-2222-4222-8222-222222222222',
      outcome_code: 'INTERESTED',
      started_at: '2026-12-17T10:00:00+05:30',
      ended_at: '2026-12-17T10:02:00+05:30',
      employee_notes: 'Discussed B.Sc Nursing',
      interested_stream: 'SCIENCE',
      interested_sub_stream: 'BIOSCIENCE',
      interested_institute_ids: [20, 10, 20],
      interested_course_ids: [201, 101],
    });
    assert.equal(capturedBodies[1].interested_stream, 'SCIENCE');
    assert.equal(capturedBodies[1].interested_sub_stream, 'BIOSCIENCE');
    assert.deepEqual(capturedBodies[1].interested_institute_ids, [20, 10]);
    assert.deepEqual(capturedBodies[1].interested_course_ids, [201, 101]);

    // 3. Interested call with ARTS omits sub_stream even if mistakenly passed
    await submitCallOutcome({
      lead_id: 5,
      client_event_id: '33333333-3333-4333-8333-333333333333',
      outcome_code: 'INTERESTED',
      started_at: '2026-12-17T10:00:00+05:30',
      ended_at: '2026-12-17T10:01:00+05:30',
      interested_stream: 'ARTS',
      interested_sub_stream: 'BIOSCIENCE',
    });
    assert.equal(capturedBodies[2].interested_stream, 'ARTS');
    assert.equal('interested_sub_stream' in capturedBodies[2], false);
  } finally {
    globalThis.fetch = originalFetch;
    await clearSessionTokens();
  }
});

test('Support email directory contains exact WBIQRA support emails and builds valid Gmail URLs', () => {
  const emails = SUPPORT_EMAIL_CONTACTS.map((c) => c.email);
  assert.deepEqual(emails, [
    'hr@wbiqra.in',
    'manager@wbiqra.in',
    'admin@wbiqra.in',
    'founder@wbiqra.in',
  ]);

  const mailto = buildMailtoUrl('admin@wbiqra.in', 'Support Query', 'Hello team');
  assert.equal(
    mailto,
    'mailto:admin%40wbiqra.in?subject=Support%20Query&body=Hello%20team'
  );

  const gmailUrl = buildGmailComposeSchemeUrl('hr@wbiqra.in', 'HR Help', 'Body text');
  assert.equal(
    gmailUrl,
    'googlegmail://co?to=hr%40wbiqra.in&su=HR%20Help&body=Body%20text'
  );
  assert.equal(buildMailtoUrl('   '), '');
  assert.equal(buildGmailComposeSchemeUrl(''), '');
});
