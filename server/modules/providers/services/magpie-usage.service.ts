import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { MagpieAccountQuota, MagpieProviderUsage, MagpieQuotaWindow, MagpieUsagePeriod, MagpieUsageSnapshot } from '@/shared/types.js';

type JsonRecord = Record<string, unknown>;
type Dependencies = { fetch?: typeof fetch; gatewayUrl?: () => Promise<string>; apiKey?: () => string | undefined };

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function rows(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function count(value: unknown): number {
  return Math.max(0, number(value) ?? 0);
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function timestamp(value: unknown): string | null {
  const text = string(value);
  return text && Number.isFinite(Date.parse(text)) ? text : null;
}

async function gatewayUrl(): Promise<string> {
  if (process.env.MAGPIE_URL) {
    return process.env.MAGPIE_URL;
  }
  try {
    const status = record(JSON.parse(await readFile(path.join(os.homedir(), '.config', 'magpie', 'gateway.json'), 'utf8')));
    return string(status.url) ?? 'http://127.0.0.1:3425';
  } catch {
    return 'http://127.0.0.1:3425';
  }
}

function quotaWindow(value: JsonRecord): MagpieQuotaWindow {
  const notReadSince = timestamp(value.notReadSince);
  // Text and wallets often carry 0/100 placeholders. A reset that has not
  // been read again is unknown too, rather than a confirmed full allowance.
  const hasPercentage = !value.text && !value.unlimited && number(value.balance) === null && !notReadSince;
  const used = number(value.used);
  const remaining = number(value.remaining);
  return {
    name: string(value.name) ?? 'Quota',
    usedPercent: hasPercentage && used !== null ? Math.min(100, Math.max(0, used)) : null,
    remainingPercent: hasPercentage && remaining !== null ? Math.min(100, Math.max(0, remaining)) : null,
    amount: hasPercentage ? number(value.amount) : null,
    limit: hasPercentage ? number(value.limit) : null,
    unit: string(value.unit),
    balance: number(value.balance),
    display: string(value.display),
    unlimited: value.unlimited === true,
    aside: value.aside === true,
    resetsAt: timestamp(value.resetsAt),
    notReadSince,
  };
}

function accountLabel(value: JsonRecord): string | null {
  const alias = string(value.alias);
  if (alias) return alias;
  const user = string(value.user);
  if (!user) return null;
  const at = user.indexOf('@');
  return at > 0 ? user.slice(0, 1) + '***' + user.slice(at) : user.slice(0, 2) + '***';
}

function addQuotas(providers: Map<string, MagpieProviderUsage>, values: JsonRecord[]): void {
  const seen = new Set<string>();
  for (const value of values) {
    const id = string(value.provider);
    if (!id) continue;
    const provider = providers.get(id) ?? { id, name: string(value.name) ?? id, usage: null, accounts: [], creditTotals: [] };
    providers.set(id, provider);
    const accountId = string(value.pin) ?? id + '/' + createHash('sha256').update(string(value.user) ?? String(provider.accounts.length)).digest('hex').slice(0, 16);
    // Scope the dedupe key to the provider: a pin identifies an account within
    // its supplier, and the same pin may appear under another supplier's rows.
    const accountKey = id + '/' + accountId;
    if (seen.has(accountKey)) continue;
    seen.add(accountKey);
    const error = string(value.error) ?? string(value.readError);
    const windows = rows(value.windows).map(quotaWindow);
    const account: MagpieAccountQuota = {
      id: accountId,
      label: accountLabel(value),
      plan: string(value.plan),
      balance: string(value.balance),
      readAt: timestamp(value.asOf) ?? timestamp(value.readAt),
      error,
      stale: !!value.asOf || !!value.readError || (!!error && windows.length > 0) || windows.some(window => window.notReadSince !== null),
      last: value.last === true,
      windows,
    };
    provider.accounts.push(account);
    // Only add independent counted windows. Detail rows such as WorkBuddy's
    // plan/extra credits and shared pools must not inflate a provider's total.
    if (error || account.stale || value.sharedBalance || value.creditsPool) continue;
    const seenWindows = new Set<string>();
    for (const valueWindow of rows(value.windows)) {
      const window = quotaWindow(valueWindow);
      if (window.aside || valueWindow.pool || valueWindow.apart || valueWindow.text || window.unlimited || window.balance !== null
        || !window.unit || window.amount === null || window.limit === null || window.limit <= 0 || window.amount < 0) continue;
      const key = window.name + '/' + window.unit;
      if (seenWindows.has(key)) continue;
      seenWindows.add(key);
      let total = provider.creditTotals.find(total => total.name === window.name && total.unit === window.unit);
      if (!total) {
        total = { name: window.name, unit: window.unit, used: 0, limit: 0, remaining: 0, accountCount: 0 };
        provider.creditTotals.push(total);
      }
      total.used += window.amount;
      total.accountCount++;
      total.limit += window.limit;
      total.remaining += Math.max(0, window.limit - window.amount);
    }
  }
}

/** Used by the provider route and service tests to read Magpie without coupling requests to a local CLI process. */
export function createMagpieUsageService(dependencies: Dependencies = {}) {
  const fetcher = dependencies.fetch ?? fetch;
  const resolveGateway = dependencies.gatewayUrl ?? gatewayUrl;
  const resolveKey = dependencies.apiKey ?? (() => process.env.MAGPIE_API_KEY);
  const cache = new Map<MagpieUsagePeriod, { until: number; snapshot: MagpieUsageSnapshot }>();
  const pending = new Map<string, Promise<MagpieUsageSnapshot>>();
  // A newly started read supersedes the cache write of any request already in
  // flight for the same period, so a slow non-refresh read cannot overwrite a
  // fresher snapshot produced by a concurrent refresh.
  const latest = new Map<MagpieUsagePeriod, symbol>();

  async function read(period: MagpieUsagePeriod, refresh: boolean): Promise<MagpieUsageSnapshot> {
    const snapshot: MagpieUsageSnapshot = { available: false, period, fetchedAt: Date.now(), usageError: null, quotaError: null, providers: [] };
    let base: URL;
    async function get(endpoint: string, timeout: number): Promise<JsonRecord> {
      const key = resolveKey();
      const response = await fetcher(new URL(endpoint, base), {
        signal: AbortSignal.timeout(timeout),
        headers: key ? { Authorization: 'Bearer ' + key } : {},
        redirect: 'error',
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return record(await response.json());
    }
    try {
      base = new URL(await resolveGateway());
      if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) return snapshot;
      const hello = await get('/api/hello', 2000);
      if (hello.name !== 'magpie') return snapshot;
    } catch {
      return snapshot;
    }
    snapshot.available = true;
    const [usage, quotas] = await Promise.allSettled([
      get('/v1/magpie/usage/requests?period=' + period + '&limit=1', 10_000),
      get('/v1/magpie/quotas' + (refresh ? '' : '?kept=1'), refresh ? 20_000 : 10_000),
    ]);
    const providers = new Map<string, MagpieProviderUsage>();
    if (usage.status === 'fulfilled' && Array.isArray(record(usage.value.by).provider)) {
      for (const value of rows(record(usage.value.by).provider)) {
        const id = string(value.id);
        if (!id) continue;
        const input = count(value.input), output = count(value.output), cacheRead = count(value.cache_read), cacheWrite = count(value.cache_write);
        providers.set(id, {
          id, name: string(value.name) ?? id, accounts: [], creditTotals: [],
          usage: { calls: count(value.calls), tokens: input + output + cacheRead + cacheWrite, input, output, cacheRead, cacheWrite,
            costUsd: count(value.cost), unpriced: count(value.unpriced), credits: number(value.credits) },
        });
      }
      if (usage.value.unread) snapshot.usageError = 'incomplete';
    } else {
      snapshot.usageError = 'unavailable';
    }
    if (quotas.status === 'fulfilled' && Array.isArray(quotas.value.data)) {
      addQuotas(providers, rows(quotas.value.data));
    } else {
      snapshot.quotaError = 'unavailable';
    }
    snapshot.providers = [...providers.values()].sort((a, b) => (b.usage?.costUsd ?? 0) - (a.usage?.costUsd ?? 0));
    snapshot.fetchedAt = Date.now();
    return snapshot;
  }

  return {
    async getUsage(period: MagpieUsagePeriod, refresh = false): Promise<MagpieUsageSnapshot> {
      const cached = cache.get(period);
      if (!refresh && cached && cached.until > Date.now()) return cached.snapshot;
      const key = period + '/' + refresh;
      const existing = pending.get(key);
      if (existing) return existing;
      const token = Symbol(period);
      latest.set(period, token);
      const request = read(period, refresh).then(snapshot => {
        // Failures are retried on the next visit rather than cached as no usage.
        if (latest.get(period) === token && snapshot.available && !snapshot.usageError && !snapshot.quotaError) {
          cache.set(period, { until: Date.now() + 15_000, snapshot });
        }
        return snapshot;
      }).finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
  };
}

/** Used by provider.routes to expose the local Magpie request ledger and vendor quota snapshots to authenticated CloudCLI clients. */
export const magpieUsageService = createMagpieUsageService();
