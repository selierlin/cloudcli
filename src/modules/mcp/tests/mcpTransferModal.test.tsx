import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import type * as SharedUtils from '@/shared/utils';
import type { McpCatalogEntry, McpProvider } from '@/shared/types';
import McpTransferModal from '@/modules/mcp/McpTransferModal';

const mocks = vi.hoisted(() => ({
  translate: (key: string, options?: Record<string, unknown>) => (
    options ? `${key}:${JSON.stringify(options)}` : key
  ),
  copyText: vi.fn(async (_text: string) => true),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.translate, i18n: { language: 'en' } }),
}));

vi.mock('@/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedUtils>();
  return {
    ...actual,
    copyTextToClipboard: (text: string) => mocks.copyText(text),
  };
});

afterEach(() => {
  mocks.copyText.mockClear();
});

const ALL_PROVIDERS: McpProvider[] = [
  'claude', 'cursor', 'codex', 'opencode', 'dsh', 'workbuddy', 'pi', 'zcode', 'omp', 'openclaw', 'traecli', 'antigravity',
];

function entry(id: string, name: string): McpCatalogEntry {
  const enabled = {} as Record<McpProvider, boolean>;
  for (const provider of ALL_PROVIDERS) {
    enabled[provider] = false;
  }

  return {
    id,
    name,
    transport: 'stdio',
    config: { command: 'npx' },
    enabled,
    createdAt: '',
    updatedAt: '',
  };
}

const ENTRIES = [entry('1', 'alpha'), entry('2', 'cloudcli-browser')];

test('exporting lists only non-managed entries and copies the generated token', async () => {
  const onExport = vi.fn(async () => ({ token: 'cloudcli-mcp:v1:abc', count: 1 }));
  const onImport = vi.fn();
  render(
    <McpTransferModal
      mode="export"
      entries={ENTRIES}
      onClose={() => {}}
      onExport={onExport}
      onImport={onImport}
    />,
  );

  expect(screen.getByText('alpha')).toBeTruthy();
  expect(screen.queryByText('cloudcli-browser')).toBeNull();

  fireEvent.change(document.getElementById('mcp-export-passphrase') as HTMLInputElement, {
    target: { value: 'secret pass' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'mcpMatrix.transfer.generate' }));

  await waitFor(() => {
    expect(onExport).toHaveBeenCalledWith(['1'], 'secret pass');
  });
  const tokenField = document.getElementById('mcp-export-token') as HTMLTextAreaElement;
  await waitFor(() => {
    expect(tokenField.value).toBe('cloudcli-mcp:v1:abc');
  });

  fireEvent.click(screen.getByRole('button', { name: 'mcpMatrix.transfer.copyCiphertext' }));
  await waitFor(() => {
    expect(mocks.copyText).toHaveBeenCalledWith('cloudcli-mcp:v1:abc');
  });
  expect(screen.getByRole('button', { name: 'mcpMatrix.transfer.copied' })).toBeTruthy();
});

test('preselecting one entry exports only that entry', async () => {
  const onExport = vi.fn(async () => ({ token: 'cloudcli-mcp:v1:one', count: 1 }));
  render(
    <McpTransferModal
      mode="export"
      entries={[...ENTRIES, entry('3', 'beta')]}
      preselectEntryId="1"
      onClose={() => {}}
      onExport={onExport}
      onImport={vi.fn()}
    />,
  );

  expect(screen.getByText('alpha')).toBeTruthy();
  expect(screen.getByText('beta')).toBeTruthy();
  fireEvent.change(document.getElementById('mcp-export-passphrase') as HTMLInputElement, {
    target: { value: 'pw' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'mcpMatrix.transfer.generate' }));

  await waitFor(() => {
    expect(onExport).toHaveBeenCalledWith(['1'], 'pw');
  });
});

test('importing sends the chosen conflict policy and reports results and projection failures', async () => {
  const onExport = vi.fn();
  const onImport = vi.fn(async () => ({
    entries: [ENTRIES[0] as McpCatalogEntry],
    skipped: ['beta'],
    outcomes: [{
      provider: 'claude' as const,
      action: 'upsert' as const,
      ok: false,
      error: 'denied',
    }],
    ignoredProviders: ['dsh' as const],
  }));

  render(
    <McpTransferModal
      mode="import"
      entries={ENTRIES}
      onClose={() => {}}
      onExport={onExport}
      onImport={onImport}
    />,
  );

  fireEvent.change(document.getElementById('mcp-import-token') as HTMLTextAreaElement, {
    target: { value: 'cloudcli-mcp:v1:abc' },
  });
  fireEvent.change(document.getElementById('mcp-import-passphrase') as HTMLInputElement, {
    target: { value: 'pw' },
  });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'mcpMatrix.transfer.importAction' }));

  await waitFor(() => {
    expect(onImport).toHaveBeenCalledWith('cloudcli-mcp:v1:abc', 'pw', 'skip');
  });

  const status = await screen.findByRole('status');
  expect(status.textContent).toContain('mcpMatrix.transfer.importedCount:{"count":1}');
  expect(status.textContent).toContain('mcpMatrix.transfer.importSkipped:{"count":1,"names":"beta"}');
  expect(status.textContent).toContain('mcpMatrix.transfer.importIgnoredProviders:{"providers":"DeepSeek Harness"}');
  expect(status.textContent).toContain('denied');
  expect(onExport).not.toHaveBeenCalled();
});
