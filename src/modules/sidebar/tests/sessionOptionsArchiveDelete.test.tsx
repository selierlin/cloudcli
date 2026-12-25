import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SessionOptions from '@/modules/sidebar/SessionOptions';

const apiMock = vi.hoisted(() => ({
  providerSessionId: vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: { sessionId: 'native-session-1' } }),
  })),
  sessionTranscriptPath: vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: { transcriptPath: '/tmp/transcripts/session-1.jsonl' } }),
  })),
}));

vi.mock('@/shared/api', () => ({
  api: {
    providerSessionId: apiMock.providerSessionId,
    sessionTranscriptPath: apiMock.sessionTranscriptPath,
    providers: {
      capabilities: async () => ({
        json: async () => ({ success: true, data: { providers: [] } }),
      }),
    },
  },
}));

const t = ((key: string) => key) as TFunction;
const noop = () => {};

const optionsProps = (
  overrides: Partial<ComponentProps<typeof SessionOptions>> = {},
): ComponentProps<typeof SessionOptions> => ({
  sessionId: 'session-1',
  sessionName: 'Session one',
  provider: 'claude',
  projectId: 'project-1',
  isProcessing: false,
  isEditing: false,
  renameDraft: '',
  onRenameDraftChange: noop,
  onStartEditingSession: noop,
  onCancelEditingSession: noop,
  onSaveEditingSession: noop,
  onArchiveSession: noop,
  onDeleteSession: noop,
  t,
  ...overrides,
});

const openMenu = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'sessions.sessionOptionsFor' }));
  });
};

test('the desktop menu offers archive and delete as separate items', async () => {
  render(<SessionOptions {...optionsProps()} />);
  await openMenu();

  const archive = screen.getByRole('menuitem', { name: 'sessions.archiveSession' });
  const remove = screen.getByRole('menuitem', { name: 'sessions.deleteSession' });
  assert.equal(screen.queryByRole('menuitem', { name: /Archive or delete/ }), null);
  // Only delete is styled as destructive.
  assert.ok(!/red/.test(archive.className));
  assert.ok(/red/.test(remove.className));
});

test('archive archives directly and delete asks for the permanent delete', async () => {
  const onArchiveSession = vi.fn();
  const onDeleteSession = vi.fn();
  render(<SessionOptions {...optionsProps({ onArchiveSession, onDeleteSession })} />);

  await openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'sessions.archiveSession' }));
  assert.deepEqual(onArchiveSession.mock.calls, [['session-1']]);
  assert.equal(onDeleteSession.mock.calls.length, 0);

  await openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'sessions.deleteSession' }));
  assert.deepEqual(onDeleteSession.mock.calls, [['session-1', 'Session one']]);
  assert.equal(onArchiveSession.mock.calls.length, 1);
});

test('a running session offers neither archive nor delete', async () => {
  render(<SessionOptions {...optionsProps({ isProcessing: true })} />);
  await openMenu();

  assert.equal(screen.queryByRole('menuitem', { name: 'sessions.archiveSession' }), null);
  assert.equal(screen.queryByRole('menuitem', { name: 'sessions.deleteSession' }), null);
});

test('the desktop menu offers copying the session file path', async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  try {
    render(<SessionOptions {...optionsProps()} />);
    await openMenu();
    const copyPath = screen.getByRole('menuitem', { name: 'sessions.copySessionFilePath' });
    await act(async () => {
      fireEvent.click(copyPath);
    });
    assert.deepEqual(writeText.mock.calls, [['/tmp/transcripts/session-1.jsonl']]);
  } finally {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
});

test('copy actions keep their labels while loading so the menu height stays fixed', async () => {
  let resolveSessionId: (response: { ok: boolean; json: () => Promise<{ data: { sessionId: string } }> }) => void = () => {};
  let resolveTranscriptPath: (response: { ok: boolean; json: () => Promise<{ data: { transcriptPath: string } }> }) => void = () => {};
  apiMock.providerSessionId.mockImplementationOnce(
    () => new Promise((resolve) => { resolveSessionId = resolve; }),
  );
  apiMock.sessionTranscriptPath.mockImplementationOnce(
    () => new Promise((resolve) => { resolveTranscriptPath = resolve; }),
  );

  render(<SessionOptions {...optionsProps()} />);
  await openMenu();

  // While the requests are in flight the rows show a spinner and the final
  // labels, so finishing them swaps only the icons.
  const loadingCopyId = screen.getByRole('menuitem', { name: 'sessions.copySessionId' });
  const loadingCopyPath = screen.getByRole('menuitem', { name: 'sessions.copySessionFilePath' });
  assert.equal(loadingCopyId.hasAttribute('disabled'), true);
  assert.equal(loadingCopyPath.hasAttribute('disabled'), true);
  assert.equal(screen.queryByRole('menuitem', { name: /loadingSession/ }), null);

  await act(async () => {
    resolveSessionId({
      ok: true,
      json: async () => ({ data: { sessionId: 'native-session-1' } }),
    });
    resolveTranscriptPath({
      ok: true,
      json: async () => ({ data: { transcriptPath: '/tmp/transcripts/session-1.jsonl' } }),
    });
  });

  const loadedCopyId = screen.getByRole('menuitem', { name: 'sessions.copySessionId' });
  const loadedCopyPath = screen.getByRole('menuitem', { name: 'sessions.copySessionFilePath' });
  assert.equal(loadedCopyId.hasAttribute('disabled'), false);
  assert.equal(loadedCopyPath.hasAttribute('disabled'), false);
});

// The menu renders in a body portal, so the row loses focus-within while it is
// open; the hover/focus-revealed trigger must not fade out from under the menu.
test('the trigger stays visible while its menu is open', async () => {
  const { container } = render(
    <SessionOptions
      {...optionsProps()}
      className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
    />,
  );
  const root = container.firstElementChild as HTMLElement;
  assert.equal(root.classList.contains('opacity-0'), true);

  await openMenu();
  assert.equal(root.classList.contains('opacity-0'), false);
  assert.equal(root.classList.contains('opacity-100'), true);

  await act(async () => {
    fireEvent.keyDown(document, { key: 'Escape' });
  });
  assert.equal(root.classList.contains('opacity-0'), true);
});
