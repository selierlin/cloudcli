import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import type { ProjectSession, RecentConversationListItem, SessionAttentionLevel, SessionWithProvider } from '@/shared/types';

/**
 * The Conversations feed draws the same session options as the Projects list:
 * one desktop menu (`SessionOptions`) and one touch sheet
 * (`SessionOptionsSheet`), both fed by `useSessionOptionActions`. These tests
 * pin the actions the feed used to be missing and the fork payload it builds.
 */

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
        json: async () => ({
          success: true,
          data: { providers: [{ provider: 'claude', supportsSessionForking: true }] },
        }),
      }),
    },
  },
}));

const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const t = ((key: string) => key) as TFunction;
const noop = () => {};
const NOW = new Date('2026-10-17T00:00:00.000Z');

const CONVERSATION: RecentConversationListItem = {
  sessionId: 'session-1',
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'project one',
  sessionTitle: 'Session one',
  lastActivity: '2026-10-16T23:00:00.000Z',
  isPinned: false,
};

const renderList = (overrides: {
  onArchiveSession?: (sessionId: string) => void;
  onForkSession?: (session: SessionWithProvider) => void;
} = {}) => render(
  <SidebarRecentConversations
    conversations={[CONVERSATION]}
    total={1}
    hasMore={false}
    isLoading={false}
    isLoadingMore={false}
    hasError={false}
    selectedSession={null as unknown as ProjectSession | null}
    activeSessions={new Set<string>()}
    backgroundSessionIds={new Set<string>()}
    attentionSessions={new Map<string, SessionAttentionLevel>()}
    currentTime={NOW}
    onConversationSelect={noop}
    onLoadMore={noop}
    onRetry={noop}
    onRenameSession={noop}
    onTogglePinned={noop}
    onArchiveSession={overrides.onArchiveSession ?? noop}
    onDeleteSession={noop}
    onForkSession={overrides.onForkSession}
    onRequestBatchArchive={noop}
    projects={[]}
    selectedProject={null}
    onNewSession={noop}
    t={t}
  />,
);

// Both responsive layouts are in the DOM under jsdom, so pick the trigger by
// the menu it opens rather than by accessible name alone.
const optionsTriggers = () => screen.getAllByRole('button', { name: 'sessions.sessionOptionsFor' });
const desktopTrigger = () => optionsTriggers().find((button) => button.getAttribute('aria-haspopup') === 'menu');
const mobileTrigger = () => optionsTriggers().find((button) => button.getAttribute('aria-haspopup') === 'dialog');

const openDesktopMenu = async () => {
  const trigger = desktopTrigger();
  assert.ok(trigger);
  await act(async () => {
    fireEvent.click(trigger);
  });
};

const openMobileSheet = async () => {
  const trigger = mobileTrigger();
  assert.ok(trigger);
  await act(async () => {
    fireEvent.click(trigger);
  });
  return within(screen.getByRole('dialog'));
};

test('the feed desktop menu carries the actions only the project rows used to have', async () => {
  renderList({ onForkSession: noop });
  await openDesktopMenu();

  assert.ok(screen.getByRole('menuitem', { name: /sessions\.regenerateTitle/ }));
  assert.ok(screen.getByRole('menuitem', { name: /sessions\.forkSession/ }));
  assert.ok(screen.getByRole('menuitem', { name: 'sessions.renameSession' }));
  assert.ok(screen.getByRole('menuitem', { name: 'sessions.archiveSession' }));
  assert.ok(screen.getByRole('menuitem', { name: 'sessions.deleteSession' }));
});

test('forking from the feed hands the controller the session shape it resolves projects with', async () => {
  const onForkSession = vi.fn();
  renderList({ onForkSession });
  await openDesktopMenu();

  fireEvent.click(screen.getByRole('menuitem', { name: /sessions\.forkSession/ }));

  assert.deepEqual(onForkSession.mock.calls, [[{
    id: 'session-1',
    summary: 'Session one',
    __provider: 'claude',
    __projectId: 'project-1',
  }]]);
});

test('the feed touch sheet is the shared one and keeps its actions after a tap', async () => {
  const onArchiveSession = vi.fn();
  renderList({ onArchiveSession, onForkSession: noop });
  const sheet = await openMobileSheet();

  assert.ok(sheet.getByRole('button', { name: 'sessions.renameSession' }));
  assert.ok(sheet.getByRole('button', { name: 'sessions.regenerateTitle' }));
  assert.ok(sheet.getByRole('button', { name: /sessions\.forkSession/ }));
  assert.ok(sheet.getByRole('button', { name: 'sessions.archiveSession' }));
  assert.ok(sheet.getByRole('button', { name: 'sessions.deleteSession' }));

  fireEvent.click(sheet.getByRole('button', { name: 'sessions.archiveSession' }));
  assert.deepEqual(onArchiveSession.mock.calls, [['session-1']]);
  assert.equal(screen.queryByRole('dialog'), null);
});
