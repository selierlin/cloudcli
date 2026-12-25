import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { MagpieUsagePanel } from '@/modules/chat/modals/MagpieUsagePanel';
import type { MagpieUsagePeriod, MagpieUsageSnapshot } from '@/shared/types';

const readUsage = vi.fn();
vi.mock('@/shared/api', () => ({ api: { providers: { magpieUsage: (...args: unknown[]) => readUsage(...args) } } }));

function snapshot(period: MagpieUsagePeriod = 'today'): MagpieUsageSnapshot {
  return { available: true, period, fetchedAt: Date.now(), usageError: null, quotaError: null, providers: [
    { id: 'workbuddy', name: 'WorkBuddy', usage: { calls: 10, tokens: 380, input: 100, output: 50, cacheRead: 200, cacheWrite: 30, costUsd: 1.2, unpriced: 0, credits: 24 },
      accounts: [], creditTotals: [{ name: 'Total credits', unit: 'credits', used: 500, limit: 2000, remaining: 1500, accountCount: 2 }] },
    { id: 'wuan', name: '午安 AI', usage: { calls: 4, tokens: 20, input: 20, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpriced: 4, credits: null }, accounts: [], creditTotals: [] },
    { id: 'codex', name: 'ChatGPT', usage: null, creditTotals: [], accounts: [{ id: 'codex/1', label: null, plan: 'Plus', balance: null, readAt: '2026-12-24T01:00:00Z', error: null, stale: true, last: true, windows: [
      { name: 'Weekly', usedPercent: 83, remainingPercent: 17, amount: null, limit: null, unit: null, balance: null, display: null, unlimited: false, aside: false, resetsAt: null, notReadSince: null },
      { name: '5 hours', usedPercent: null, remainingPercent: null, amount: null, limit: null, unit: null, balance: null, display: null, unlimited: false, aside: false, resetsAt: null, notReadSince: '2026-12-24T00:00:00Z' },
    ] }] },
  ] };
}

const response = (value: MagpieUsageSnapshot) => ({ ok: true, json: async () => ({ success: true, data: value }) });

beforeEach(() => { readUsage.mockReset(); });

test('shows global suppliers, summed credits and account windows without presenting unknown prices or reset quota as zero', async () => {
  readUsage.mockResolvedValue(response(snapshot()));
  render(<MagpieUsagePanel />);
  const cards = await screen.findAllByTestId('magpie-supplier');
  assert.match(cards[0].textContent ?? '', /WorkBuddy.*380.*24.*1,500 credits remaining/);
  assert.match(cards[0].textContent ?? '', /\$1.20/);
  assert.match(cards[1].textContent ?? '', /Unknown.*Price unknown for 4 requests/);
  assert.doesNotMatch(cards[1].textContent ?? '', /\$0/);
  assert.match(cards[2].textContent ?? '', /Weekly.*17% remaining.*83% used/);
  assert.match(cards[2].textContent ?? '', /previous reading/);
  const accounts = cards[2].querySelector('details');
  assert.equal(accounts?.open, false);
  fireEvent.click(accounts!.querySelector('summary')!);
  assert.equal(accounts?.open, true);
  const reset = within(cards[2]).getAllByTestId('magpie-quota-window')[1];
  assert.match(reset.textContent ?? '', /Unknown.*new allowance has not been read/);
  assert.equal(within(reset).queryByRole('progressbar'), null);
  assert.match(screen.getByRole('region').textContent ?? '', /including other clients/);
});

test('period switches clear old suppliers and ignore a late response; refresh queries vendors', async () => {
  let resolveToday!: (value: ReturnType<typeof response>) => void;
  readUsage.mockImplementation((period: MagpieUsagePeriod) => period === 'today'
    ? new Promise(resolve => { resolveToday = resolve; })
    : Promise.resolve(response({ ...snapshot(period), providers: [{ ...snapshot(period).providers[0], name: 'Seven-day supplier' }] })));
  render(<MagpieUsagePanel />);
  fireEvent.click(screen.getByRole('button', { name: '7 days' }));
  await screen.findByText('Seven-day supplier');
  await act(async () => { resolveToday(response(snapshot())); });
  assert.equal(screen.queryByText('WorkBuddy'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => assert.equal(readUsage.mock.calls.at(-1)?.[1], true));
  assert.equal(readUsage.mock.calls.at(-1)?.[0], '7d');
});

test('returning to a refreshed period reads kept snapshots instead of re-querying vendors', async () => {
  readUsage.mockImplementation((period: MagpieUsagePeriod) => Promise.resolve(response(snapshot(period))));
  render(<MagpieUsagePanel />);
  await screen.findByText('WorkBuddy');

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => assert.equal(readUsage.mock.calls.at(-1)?.[1], true));
  await waitFor(() => assert.equal((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled, false));

  fireEvent.click(screen.getByRole('button', { name: '7 days' }));
  await waitFor(() => assert.equal(readUsage.mock.calls.at(-1)?.[0], '7d'));
  fireEvent.click(screen.getByRole('button', { name: 'Today' }));
  await waitFor(() => assert.equal(readUsage.mock.calls.at(-1)?.[0], 'today'));
  assert.equal(readUsage.mock.calls.at(-1)?.[1], false, 'only the explicit refresh asks vendors');
});

test('reports unavailable and partial reads explicitly without zeroing retained usage', async () => {
  readUsage.mockResolvedValue(response({ ...snapshot(), quotaError: 'unavailable' }));
  const { unmount } = render(<MagpieUsagePanel />);
  await screen.findByText('Quotas could not be read. Request usage is still shown.');
  assert.ok(screen.getByText('WorkBuddy'));
  unmount();
  readUsage.mockResolvedValue(response({ ...snapshot(), available: false, providers: [] }));
  render(<MagpieUsagePanel />);
  await screen.findByText(/Magpie is unavailable on the CloudCLI server/);
  assert.equal(screen.queryByTestId('magpie-supplier'), null);
});
