import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SessionOptions from '@/modules/sidebar/SessionOptions';

vi.mock('@/shared/api', () => ({
  api: {
    providerSessionId: async () => ({
      ok: true,
      json: async () => ({ data: { sessionId: 'native-session-1' } }),
    }),
    sessionTranscriptPath: async () => ({
      ok: true,
      json: async () => ({ data: { transcriptPath: '/tmp/transcripts/session-1.jsonl' } }),
    }),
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
