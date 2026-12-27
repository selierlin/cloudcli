import assert from 'node:assert/strict';

import type { ComponentProps } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import type { CommandModalPayload, LLMProvider, ProviderQuota } from '@/shared/types';

const quotaResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { providers: { quota: (...args: unknown[]) => quotaResponse(...args) } },
}));

const buildQuota = (): ProviderQuota => ({
  provider: 'codex',
  windows: [
    { usedPercent: 6, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
    { usedPercent: 31, windowMinutes: 10080, resetsAt: Math.floor(Date.now() / 1000) + 259_200 },
  ],
  accountEmail: 'user@example.com',
  planType: 'plus',
  credits: null,
  creditsUsed: null,
  creditsTotal: null,
  isPaidAccount: null,
  fetchedAt: Date.now(),
});

const respondWith = (quota: ProviderQuota | null) => {
  quotaResponse.mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, data: { quota } }),
  });
};

const costPayload: CommandModalPayload = {
  kind: 'cost',
  data: {
    tokenUsage: { used: 42_000, total: 200_000 },
    tokenBreakdown: { input: 30_000, output: 12_000 },
    provider: 'codex',
    model: 'gpt-5',
  },
};

const renderModal = (activeProvider: LLMProvider) => {
  type Props = ComponentProps<typeof CommandResultModal>;
  return render(
    <CommandResultModal
      payload={costPayload}
      onClose={() => undefined}
      providerModelCatalog={{}}
      providerModelActions={{} as Props['providerModelActions']}
      activeProvider={activeProvider}
      activeProviderModel="gpt-5"
      savesPickOnSession={() => false}
      onSelectProviderModel={async (_provider, model) => ({ scope: 'default', model })}
    />,
  );
};

beforeEach(() => {
  quotaResponse.mockReset();
});

test('adds the Codex subscription quota section to the token usage dialog', async () => {
  respondWith(buildQuota());

  renderModal('codex');

  await waitFor(() => {
    assert.equal(quotaResponse.mock.calls.length, 1);
  });
  assert.deepEqual(quotaResponse.mock.calls[0], ['codex', true], 'opening the dialog bypasses the server cache');
  const dialog = await screen.findByRole('dialog');
  const sessionDetails = dialog.querySelector('[data-testid="session-token-details"]') as HTMLDetailsElement;
  assert.equal(sessionDetails.open, false);
  const remaining = await screen.findByText(/94% remaining/);
  assert.equal(sessionDetails.contains(remaining), false);
  const text = dialog.textContent ?? '';
  assert.match(text, /Tokens used/);
  assert.match(text, /Codex subscription quota/);
  assert.match(text, /Account-wide rolling limits shared across sessions/);
  assert.match(text, /Local CLI account user@example\.com/);
  assert.match(text, /Updated /);
  assert.match(text, /plus/);
  assert.match(text, /5h window.*94% remaining/);
  assert.match(text, /7d window.*69% remaining/);
});

test('the dialog refresh button also forces a fresh Codex quota read', async () => {
  respondWith(buildQuota());

  renderModal('codex');

  await screen.findByText(/94% remaining/);
  assert.equal(quotaResponse.mock.calls.length, 1);

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

  await waitFor(() => {
    assert.equal(quotaResponse.mock.calls.length, 2);
  });
  assert.deepEqual(quotaResponse.mock.calls[1], ['codex', true]);
});

test('shows account quota independently of the active provider', async () => {
  respondWith(buildQuota());
  renderModal('claude');
  await screen.findByText(/94% remaining/);
  assert.equal(quotaResponse.mock.calls.length, 1);
});

test('explains when Codex returns no subscription quota', async () => {
  respondWith(null);
  renderModal('codex');
  await screen.findByText(/Codex subscription quota unavailable/);
});
