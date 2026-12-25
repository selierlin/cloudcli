import assert from 'node:assert/strict';
import test from 'node:test';

import { createMagpieUsageService } from '@/modules/providers/services/magpie-usage.service.js';

function fixture(quotas: unknown[] = [], usage: unknown = { by: { provider: [
  { id: 'workbuddy', name: 'WorkBuddy', calls: 12, input: 100, output: 50, cache_read: 200, cache_write: 30, cost: 1.2, credits: 24 },
  { id: 'wuan', name: '午安 AI', calls: 4, input: 10, cost: 0, unpriced: 4 },
] } }, quotaStatus = 200) {
  const urls: string[] = [];
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    urls.push(url.pathname + url.search);
    if (url.pathname === '/api/hello') return Response.json({ name: 'magpie' });
    if (url.pathname === '/v1/magpie/quotas') return Response.json({ data: quotas }, { status: quotaStatus });
    return Response.json(usage);
  };
  return { urls, service: createMagpieUsageService({ fetch: fetcher, gatewayUrl: async () => 'http://magpie.test:3425' }) };
}

test('uses the request ledger, includes cached tokens and keeps zero cost with unknown prices distinct', async () => {
  const { service, urls } = fixture();
  const snapshot = await service.getUsage('7d');
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.providers[0].usage?.tokens, 380);
  assert.equal(snapshot.providers[0].usage?.credits, 24);
  assert.equal(snapshot.providers[1].usage?.unpriced, 4);
  assert.equal(snapshot.providers[1].usage?.credits, null);
  assert.ok(urls.includes('/v1/magpie/usage/requests?period=7d&limit=1'));
  assert.ok(urls.includes('/v1/magpie/quotas?kept=1'));
  assert.ok(!JSON.stringify(snapshot).includes('rows'));
});

test('sums independent accounts once, omitting breakdown and shared pools', async () => {
  const account = (pin: string, amount: number, extra = {}) => ({ provider: 'workbuddy', name: 'WorkBuddy', pin, user: 'someone@example.com', ...extra, windows: [
    { name: 'Credits', amount: 500, limit: 500, unit: 'credits', aside: true, used: 100, remaining: 0 },
    { name: 'Extra credits', amount: 400, limit: 800, unit: 'credits', aside: true },
    { name: 'Total credits', amount, limit: 1000, unit: 'credits', used: 20, remaining: 80 },
  ] });
  const { service } = fixture([account('a', 200), account('a', 200), account('b', 300), account('shared', 100, { sharedBalance: true })]);
  const snapshot = await service.getUsage('today');
  const supplier = snapshot.providers[0];
  assert.equal(supplier.accounts.length, 3);
  assert.deepEqual(supplier.creditTotals, [{ name: 'Total credits', unit: 'credits', used: 500, limit: 2000, remaining: 1500, accountCount: 2 }]);
  assert.equal(supplier.accounts[0].label, 's***@example.com');
  assert.ok(!JSON.stringify(snapshot).includes('someone@'));
});

test('keeps subscriptions as separate windows and does not invent wallet or reset percentages', async () => {
  const { service } = fixture([{ provider: 'codex', name: 'ChatGPT', windows: [
    { name: '5 hours', used: 71, remaining: 29 },
    { name: 'Weekly', used: 83, remaining: 17 },
    { name: 'Wallet', balance: 400, used: 0, remaining: 100, unit: 'credits' },
    { name: 'Text', text: true, display: 'Gift pending', used: 0, remaining: 100 },
    { name: 'Reset', notReadSince: '2026-12-24T00:00:00Z', used: 0, remaining: 100, amount: 0, limit: 100 },
  ] }]);
  const supplier = (await service.getUsage('today')).providers.find(provider => provider.id === 'codex')!;
  assert.equal(supplier.usage, null);
  assert.deepEqual(supplier.creditTotals, []);
  assert.deepEqual(supplier.accounts[0].windows.map(window => window.remainingPercent), [29, 17, null, null, null]);
  assert.equal(supplier.accounts[0].stale, true);
});

test('usage and quota failures retain the other data and are retried', async () => {
  const { service, urls } = fixture([], undefined, 503);
  const snapshot = await service.getUsage('today');
  assert.equal(snapshot.quotaError, 'unavailable');
  assert.equal(snapshot.providers.length, 2);
  await service.getUsage('today');
  assert.equal(urls.length, 6);
  const usageFailure = fixture([{ provider: 'codex', windows: [] }], {});
  const partial = await usageFailure.service.getUsage('today');
  assert.equal(partial.usageError, 'unavailable');
  assert.equal(partial.providers[0].id, 'codex');
});

test('cached and concurrent reads share a snapshot, while refresh asks vendors again', async () => {
  const { service, urls } = fixture();
  const [first, second] = await Promise.all([service.getUsage('today'), service.getUsage('today')]);
  assert.equal(first, second);
  assert.equal(await service.getUsage('today'), first);
  assert.equal(urls.length, 3);
  await service.getUsage('today', true);
  assert.ok(urls.includes('/v1/magpie/quotas'));
  assert.equal(urls.length, 6);
});

test('the same pin under different providers keeps an account for each', async () => {
  const { service } = fixture([
    { provider: 'workbuddy', name: 'WorkBuddy', pin: 'same', user: 'a@example.com', windows: [] },
    { provider: 'codex', name: 'Codex', pin: 'same', user: 'b@example.com', windows: [] },
  ]);
  const snapshot = await service.getUsage('today');
  assert.equal(snapshot.providers.find(provider => provider.id === 'workbuddy')?.accounts.length, 1);
  assert.equal(snapshot.providers.find(provider => provider.id === 'codex')?.accounts.length, 1);
});

test('a slow non-refresh read does not overwrite a refreshed snapshot in the cache', async () => {
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
  let slowReached!: () => void;
  const slowInFlight = new Promise<void>(resolve => { slowReached = resolve; });
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/api/hello') return Response.json({ name: 'magpie' });
    if (url.pathname === '/v1/magpie/usage/requests') return Response.json({ by: { provider: [] } });
    if (url.search === '?kept=1') {
      slowReached();
      await slowGate;
      return Response.json({ data: [{ provider: 'workbuddy', name: 'WorkBuddy', windows: [] }] });
    }
    return Response.json({ data: [{ provider: 'codex', name: 'Codex', windows: [] }] });
  };
  const service = createMagpieUsageService({ fetch: fetcher, gatewayUrl: async () => 'http://magpie.test:3425' });

  const slow = service.getUsage('today');
  await slowInFlight;
  const fresh = await service.getUsage('today', true);
  assert.equal(fresh.providers[0].id, 'codex');
  releaseSlow();
  await slow;

  const cached = await service.getUsage('today');
  assert.equal(cached.providers[0].id, 'codex', 'the older non-refresh read must not win the cache');
});

test('a missing or unrelated gateway reports unavailable without requesting its usage', async () => {
  const urls: string[] = [];
  const fetcher: typeof fetch = async input => { urls.push(String(input)); return Response.json({ name: 'other' }); };
  const service = createMagpieUsageService({ fetch: fetcher, gatewayUrl: async () => 'http://other.test' });
  assert.equal((await service.getUsage('today')).available, false);
  assert.equal(urls.length, 1);
  const offline = createMagpieUsageService({ fetch: async () => { throw new Error('offline'); }, gatewayUrl: async () => 'http://other.test' });
  assert.equal((await offline.getUsage('today')).available, false);
});
