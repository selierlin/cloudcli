import assert from 'node:assert/strict';
import type { ComponentProps } from 'react';

import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import type { CommandModalPayload, LLMProvider, ProviderQuota } from '@/shared/types';

/**
 * The token-usage dialog is the single usage entry. For a Codex subscription
 * account it adds the same subscription quota panel the settings account view
 * shows; other providers (and API-key logins with no quota) read none and see
 * only the session token rows.
 */

const quotaResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { providers: { quota: () => quotaResponse() } },
}));

const buildQuota = (): ProviderQuota => ({
  provider: 'codex',
  windows: [
    { usedPercent: 6, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
    { usedPercent: 31, windowMinutes: 10080, resetsAt: Math.floor(Date.now() / 1000) + 259_200 },
  ],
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
  const dialog = await screen.findByRole('dialog');
  const sessionDetails = dialog.querySelector('[data-testid="session-token-details"]') as HTMLDetailsElement;
  assert.equal(sessionDetails.open, false);
  sessionDetails.open = true;
  const text = dialog.textContent ?? '';
  assert.match(text, /Tokens used/);
  assert.match(text, /Codex subscription quota/);
  assert.match(text, /Account-wide rolling limits shared across sessions/);
  assert.match(text, /plus/);
  assert.match(text, /5h window.*94% remaining/);
  assert.match(text, /7d window.*69% remaining/);
});

test('other providers read no subscription quota and show no quota section', async () => {
  renderModal('claude');

  const dialog = await screen.findByRole('dialog');
  assert.match(dialog.textContent ?? '', /Tokens used/);
  assert.doesNotMatch(dialog.textContent ?? '', /Codex subscription quota/);
  assert.equal(quotaResponse.mock.calls.length, 0);
});

test('a codex account that reports no quota drops the section', async () => {
  respondWith(null);

  renderModal('codex');

  await waitFor(() => {
    assert.equal(quotaResponse.mock.calls.length, 1);
  });
  const dialog = await screen.findByRole('dialog');
  assert.match(dialog.textContent ?? '', /Tokens used/);
  assert.doesNotMatch(dialog.textContent ?? '', /Codex subscription quota/);
});
