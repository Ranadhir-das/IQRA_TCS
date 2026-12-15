import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ApiError, setAccessToken } from '../services/api.ts';
import { fetchAllEligibleAssignedLeads } from '../services/autoDialer.ts';
import {
  clearCallOutcomesCache,
  fetchActiveCallOutcomes,
  getCachedActiveCallOutcomes,
} from '../services/calls.ts';
import { setSecureStoreAdapter } from '../services/secureStorage.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('Phase 11: Throttle resilience, Call Outcome caching & Dialer Queue efficiency', () => {
  const originalFetch = globalThis.fetch;
  let memoryStore: Map<string, string>;

  beforeEach(() => {
    memoryStore = new Map<string, string>();
    setSecureStoreAdapter({
      getItemAsync: async (key) => memoryStore.get(key) ?? null,
      setItemAsync: async (key, value) => {
        memoryStore.set(key, value);
      },
      deleteItemAsync: async (key) => {
        memoryStore.delete(key);
      },
    });
    clearCallOutcomesCache();
    setAccessToken('caller-test-token');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearCallOutcomesCache();
    setAccessToken(null);
    setSecureStoreAdapter(null);
  });

  it('caches active call outcomes in memory and serves cached/persisted outcomes during HTTP 429 throttle', async () => {
    let fetchCalls = 0;
    const serverOutcomes = [
      { id: 1, code: 'INTERESTED', label: 'Interested', is_active: true, display_order: 10 },
      { id: 2, code: 'NO_ANSWER', label: 'No Answer', is_active: true, display_order: 20 },
    ];

    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      assert(url.endsWith('/call-outcomes/'));
      fetchCalls += 1;
      return jsonResponse(serverOutcomes);
    };

    // First call hits server and populates memory + persisted cache
    const first = await fetchActiveCallOutcomes();
    assert.equal(fetchCalls, 1);
    assert.deepEqual(
      first.map((o) => o.code),
      ['INTERESTED', 'NO_ANSWER']
    );
    assert.equal(getCachedActiveCallOutcomes()?.length, 2);

    // Second call within TTL uses memory cache (0 HTTP requests!)
    const second = await fetchActiveCallOutcomes();
    assert.equal(fetchCalls, 1);
    assert.deepEqual(
      second.map((o) => o.code),
      ['INTERESTED', 'NO_ANSWER']
    );

    // Forced refresh during HTTP 429 throttle falls back seamlessly to cached outcomes
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return jsonResponse(
        { detail: 'Request was throttled. Expected available in 72 seconds.' },
        429,
        { 'Retry-After': '72' }
      );
    };

    const duringThrottle = await fetchActiveCallOutcomes(undefined, { forceRefresh: true });
    assert.equal(fetchCalls, 2);
    assert.deepEqual(
      duringThrottle.map((o) => o.code),
      ['INTERESTED', 'NO_ANSWER']
    );
  });

  it('throws ApiError with isRateLimited and retryAfterSeconds when cold start hits HTTP 429 with no cache', async () => {
    globalThis.fetch = async () =>
      jsonResponse(
        { detail: 'Request was throttled. Expected available in 72 seconds.' },
        429,
        { 'Retry-After': '72' }
      );

    await assert.rejects(
      () => fetchActiveCallOutcomes(),
      (err: unknown) => {
        assert(err instanceof ApiError);
        assert.equal(err.status, 429);
        assert.equal(err.isRateLimited, true);
        assert.equal(err.retryAfterSeconds, 72);
        return true;
      }
    );
  });

  it('uses /leads/dialer-queue/ with page_size=500 by default and falls back to /leads/ on 404', async () => {
    const requestedUrls: string[] = [];
    const sampleLead = {
      id: 501,
      name: 'Piu Saha',
      phone: '8420985453',
      status: 'NEW',
      call_count: 0,
      is_pending_call: true,
      created_at: '2026-12-15T05:00:00Z',
      updated_at: '2026-12-15T05:00:00Z',
    };

    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      return jsonResponse({
        count: 1,
        next: null,
        previous: null,
        results: [sampleLead],
      });
    };

    const fastResult = await fetchAllEligibleAssignedLeads({
      includeCalledLeads: false,
    });
    assert.equal(requestedUrls.length, 1);
    assert(requestedUrls[0].includes('/leads/dialer-queue/?'));
    assert(requestedUrls[0].includes('page_size=500'));
    assert(requestedUrls[0].includes('include_called=false'));
    assert.equal(fastResult.eligibleLeads.length, 1);
    assert.equal(fastResult.eligibleLeads[0].id, 501);

    // Verify graceful 404 fallback to standard /leads/ endpoint
    requestedUrls.length = 0;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/leads/dialer-queue/')) {
        return jsonResponse({ detail: 'Not found.' }, 404);
      }
      return jsonResponse({
        count: 1,
        next: null,
        previous: null,
        results: [sampleLead],
      });
    };

    const fallbackResult = await fetchAllEligibleAssignedLeads({
      includeCalledLeads: false,
    });
    assert.equal(requestedUrls.length, 2);
    assert(requestedUrls[0].includes('/leads/dialer-queue/'));
    assert(requestedUrls[1].includes('/leads/?page=1&page_size=100'));
    assert.equal(fallbackResult.eligibleLeads.length, 1);
  });
});
