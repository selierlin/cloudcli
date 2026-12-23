import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import ShareTranscriptDialog from '@/modules/chat/ShareTranscriptDialog';
import { api } from '@/shared/api';
import type { ChatMessage } from '@/shared/types';

const { publishMock, buildMock } = vi.hoisted(() => ({
  publishMock: vi.fn(),
  buildMock: vi.fn(async (..._args: unknown[]) => '<!DOCTYPE html><html><body><p>snapshot</p></body></html>'),
}));

vi.mock('@/modules/chat/utils/chatExport', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    buildTranscriptExport: buildMock,
    publishTranscriptHtml: publishMock,
  };
});

const messages = [
  { id: 'u1', type: 'user', content: 'Question', timestamp: '2026-10-20T10:00:00.000Z' },
] as ChatMessage[];

const clipboardWrite = vi.fn(() => Promise.resolve());

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

beforeEach(() => {
  clipboardWrite.mockClear();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });
  publishMock.mockReset();
  publishMock.mockResolvedValue({
    shareId: 'share-1',
    url: 'https://cloud.example.com/s/token',
    expiresAt: '2026-10-27T10:00:00.000Z',
  });
  buildMock.mockClear();
});

// Two things this dialog owes the quick settings panel it can be opened from:
// it has to sit above the panel (`z-[9999]`), and the snapshot it publishes has
// to be the script-free kind — the public page forbids scripts, so shipping a
// theme toggle would only produce a dead control.
test('opens above the quick settings panel and builds a script-free snapshot', async () => {
  render(
    <ShareTranscriptDialog
      onClose={() => {}}
      messages={messages}
      sessionTitle="A conversation"
      provider="claude"
    />,
  );

  const layer = document.querySelector('[data-dialog-layer]');
  assert.ok(layer, 'the dialog portals into a marked layer');
  expect(layer.className).toContain('z-[10000]');

  await waitFor(() => assert.equal(buildMock.mock.calls.length, 1));
  const input = buildMock.mock.calls[0][1] as unknown as { interactive?: boolean };
  assert.equal(input.interactive, false);
});

test('publishes as soon as it opens and shows the link without a second confirmation', async () => {
  let resolvePublish!: (value: {
    shareId: string;
    url: string;
    expiresAt: string;
  }) => void;
  publishMock.mockReturnValueOnce(new Promise((resolve) => {
    resolvePublish = resolve;
  }));

  const { unmount } = render(
    <ShareTranscriptDialog
      onClose={() => {}}
      messages={messages}
      sessionTitle="A conversation"
      provider="claude"
    />,
  );

  await waitFor(() => assert.equal(publishMock.mock.calls.length, 1));
  assert.equal(screen.queryByRole('button', { name: 'Create link' }), null);
  expect(screen.getByText('Creating link…')).toBeTruthy();
  assert.match((publishMock.mock.calls[0][1] as { title: string }).title, /A conversation/);

  resolvePublish({
    shareId: 'share-1',
    url: 'https://cloud.example.com/s/token',
    expiresAt: '2026-10-27T10:00:00.000Z',
  });

  const input = await screen.findByDisplayValue('https://cloud.example.com/s/token') as HTMLInputElement;
  assert.equal(input.readOnly, true);
  expect(screen.getByText(/Expires/)).toBeTruthy();
  await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith('https://cloud.example.com/s/token'));
  const copyButton = screen.getByRole('button', { name: 'Copy link' });
  expect(copyButton.textContent).toContain('Copied');
  expect(screen.getByRole('status').textContent).toContain('Copied to clipboard.');
  fireEvent.click(copyButton);
  await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(2));
  unmount();
});

test('copy feedback returns to the copy label so the next click confirms again', async () => {
  render(
    <ShareTranscriptDialog
      onClose={() => {}}
      messages={messages}
      sessionTitle="A conversation"
      provider="claude"
    />,
  );

  const copyButton = await screen.findByRole('button', { name: 'Copy link' });
  await waitFor(() => expect(copyButton.textContent).toContain('Copied'));
  await waitFor(() => {
    expect(copyButton.textContent).toContain('Copy link');
    expect(screen.queryByRole('status')).toBeNull();
  }, { timeout: 3000 });
});

test('leaves the picking mode once the link exists', async () => {
  const onShared = vi.fn();

  render(
    <ShareTranscriptDialog
      onClose={() => {}}
      onShared={onShared}
      messages={messages}
      sessionTitle="A conversation"
      provider="claude"
    />,
  );

  await screen.findByDisplayValue('https://cloud.example.com/s/token');

  assert.equal(onShared.mock.calls.length, 1);
});

test('revoking the link reports that holders can no longer open it', async () => {
  const revoke = vi.spyOn(api.shares, 'revoke').mockResolvedValue(new Response(null, { status: 204 }));

  render(
    <ShareTranscriptDialog
      onClose={() => {}}
      messages={messages}
      sessionTitle="A conversation"
      provider="claude"
    />,
  );

  fireEvent.click(await screen.findByRole('button', { name: 'Revoke link' }));

  await waitFor(() => expect(revoke).toHaveBeenCalledWith('share-1'));
  expect(await screen.findByText(/The link was revoked/)).toBeTruthy();
  revoke.mockRestore();
});

test('a failed upload keeps the dialog open and offers a retry', async () => {
  const onShared = vi.fn();
  publishMock.mockRejectedValueOnce(new Error('network down'));

  render(
    <ShareTranscriptDialog
      onClose={() => {}}
      onShared={onShared}
      messages={messages}
      sessionTitle="A conversation"
      provider="claude"
    />,
  );

  expect(await screen.findByText('Sharing failed. Please try again.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  // Nothing was published, so the picks are still the reader's to retry with.
  assert.equal(onShared.mock.calls.length, 0);

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByDisplayValue('https://cloud.example.com/s/token');
  assert.equal(onShared.mock.calls.length, 1);
});

test('sends the first excerpt exchange to the server only when sharing a subset', async () => {
  const excerpt = [
    { id: 'u1', type: 'user', content: '  How do I sort an array?  ', timestamp: '2026-10-20T10:00:00.000Z' },
    { id: 'a1', type: 'assistant', content: 'Use Array.prototype.sort().', timestamp: '2026-10-20T10:00:01.000Z' },
  ] as ChatMessage[];

  const { unmount } = render(
    <ShareTranscriptDialog
      onClose={() => {}}
      messages={excerpt}
      sessionTitle="Session title"
      provider="claude"
      isExcerpt
    />,
  );
  await waitFor(() => assert.equal(publishMock.mock.calls.length, 1));
  assert.deepEqual((publishMock.mock.calls[0][1] as { titleSeed?: unknown }).titleSeed, {
    userPrompt: 'How do I sort an array?',
    assistantReply: 'Use Array.prototype.sort().',
  });
  unmount();

  publishMock.mockClear();
  render(
    <ShareTranscriptDialog
      onClose={() => {}}
      messages={excerpt}
      sessionTitle="Session title"
      provider="claude"
    />,
  );
  await waitFor(() => assert.equal(publishMock.mock.calls.length, 1));
  assert.equal((publishMock.mock.calls[0][1] as { titleSeed?: unknown }).titleSeed, null);
});
