import assert from 'node:assert/strict';
import test from 'node:test';

import { setAccessToken } from '../services/api.ts';
import {
  fetchMyAdmissions,
  fetchMyAdmissionsSummary,
  formatInrAmount,
  sanitizeAdmissionsSummary,
  sanitizeEmployeeAdmission,
} from '../services/admissions.ts';

test('formatInrAmount formats whole and fractional INR amounts cleanly', () => {
  assert.equal(formatInrAmount('0.00'), '₹0');
  assert.equal(formatInrAmount('2500.00'), '₹2,500');
  assert.equal(formatInrAmount('2750.50'), '₹2,750.50');
  assert.equal(formatInrAmount(125000), '₹1,25,000');
  assert.equal(formatInrAmount(null), '₹0');
  assert.equal(formatInrAmount('invalid'), '₹0');
});

test('sanitizeEmployeeAdmission allow-lists caller fields and strips admin-only fields', () => {
  const sanitized = sanitizeEmployeeAdmission({
    id: 42,
    source_type: 'LEAD',
    source_type_display: 'CRM Lead',
    lead_id: 19,
    student_name: 'Aarav Roy',
    student_phone: '+919830011223',
    student_email: 'aarav@example.com',
    course_name: 'MBBS Abroad',
    institute_name: 'Tbilisi State Medical',
    admission_date: '2026-12-01',
    student_fee: '450000.00',
    caller_amount: '2750.50',
    status: 'CONFIRMED',
    status_display: 'Confirmed',
    payout_status: 'PAID',
    payout_status_display: 'Paid',
    paid_at: '2026-12-02T10:15:00+05:30',
    payout_reference: 'UTR-778899',
    notes: 'Great closing!',
    created_by_name: 'Amina Admin',
    created_at: '2026-12-01T11:00:00+05:30',
    updated_at: '2026-12-02T10:15:00+05:30',
    // Admin-only fields that must never survive sanitization
    admin_notes: 'SECRET_INTERNAL_NOTE',
    paid_by_id: 1,
    cancelled_by_id: null,
  });

  assert.equal(sanitized.id, 42);
  assert.equal(sanitized.caller_amount, '2750.50');
  assert.equal(sanitized.payout_status, 'PAID');
  assert.equal(sanitized.lead_id, 19);
  assert.equal('admin_notes' in sanitized, false);
  assert.equal('paid_by_id' in sanitized, false);
  assert.equal('cancelled_by_id' in sanitized, false);
});

test('sanitizeAdmissionsSummary normalizes currency totals and counts safely', () => {
  const summary = sanitizeAdmissionsSummary({
    timezone: 'Asia/Kolkata',
    server_date: '2026-12-02',
    currency: 'INR',
    total_admissions: 3,
    cancelled_admissions: 1,
    lead_admissions: 2,
    external_admissions: 1,
    paid_count: 2,
    pending_count: 1,
    this_month_admissions: 2,
    today_admissions: 1,
    total_caller_amount: '6500.50',
    paid_caller_amount: '4000.00',
    pending_caller_amount: '2500.50',
    this_month_caller_amount: '4500.50',
    today_caller_amount: '2500.50',
  });

  assert.equal(summary.total_admissions, 3);
  assert.equal(summary.total_caller_amount, '6500.50');
  assert.equal(summary.paid_caller_amount, '4000.00');
  assert.equal(summary.pending_caller_amount, '2500.50');
  assert.equal(summary.today_admissions, 1);
});

test('fetchMyAdmissions and fetchMyAdmissionsSummary call authenticated /admissions/ endpoints', async () => {
  const originalFetch = globalThis.fetch;
  const capturedUrls: string[] = [];
  const capturedAuthHeaders: string[] = [];

  setAccessToken('test-employee-jwt-token');

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    capturedUrls.push(url);
    const headers = init?.headers as Record<string, string> | undefined;
    capturedAuthHeaders.push(headers?.Authorization ?? '');

    if (url.includes('/admissions/summary/')) {
      return new Response(
        JSON.stringify({
          timezone: 'Asia/Kolkata',
          server_date: '2026-12-02',
          currency: 'INR',
          total_admissions: 1,
          cancelled_admissions: 0,
          lead_admissions: 1,
          external_admissions: 0,
          paid_count: 0,
          pending_count: 1,
          this_month_admissions: 1,
          today_admissions: 1,
          total_caller_amount: '2500.00',
          paid_caller_amount: '0.00',
          pending_caller_amount: '2500.00',
          this_month_caller_amount: '2500.00',
          today_caller_amount: '2500.00',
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
            id: 7,
            source_type: 'LEAD',
            lead_id: 101,
            student_name: 'Meera Ghosh',
            student_phone: '9830198301',
            course_name: 'MBBS',
            admission_date: '2026-12-02',
            caller_amount: '2500.00',
            status: 'CONFIRMED',
            payout_status: 'PENDING',
            admin_notes: 'MUST_BE_STRIPPED',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const summary = await fetchMyAdmissionsSummary();
    assert.equal(summary.total_admissions, 1);
    assert.equal(summary.total_caller_amount, '2500.00');

    const list = await fetchMyAdmissions({
      payout_status: 'PENDING',
      search: 'Meera',
      page: 1,
      page_size: 20,
    });
    assert.equal(list.count, 1);
    assert.equal(list.results[0].student_name, 'Meera Ghosh');
    assert.equal('admin_notes' in list.results[0], false);

    assert.equal(capturedUrls.length, 2);
    assert.ok(capturedUrls[0].endsWith('/admissions/summary/'));
    assert.ok(capturedUrls[1].includes('/admissions/?'));
    assert.ok(capturedUrls[1].includes('payout_status=PENDING'));
    assert.ok(capturedUrls[1].includes('search=Meera'));
    assert.deepEqual(capturedAuthHeaders, [
      'Bearer test-employee-jwt-token',
      'Bearer test-employee-jwt-token',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    setAccessToken(null);
  }
});
