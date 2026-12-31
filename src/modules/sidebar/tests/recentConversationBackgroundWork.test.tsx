import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { LLMProvider, Project, ProjectSession, RecentConversationListItem, SessionAttentionLevel, SidebarProjectListProps } from '@/shared/types';

/**
 * The Conversations list shares the Projects list's two channels: activity on
 * the row's left edge (a spinning ring while a response is in flight, the
 * purple pulse of the workflow and agent cards while only background work
 * runs) and unread on the right edge (an amber capsule or a blue dot). The
 * row's age stays inline in its subtitle. These assertions lock the two tabs
 * to one behaviour (see sessionRowBackgroundWork.test.tsx).
 */

// The row's options menu asks the capability matrix whether it can offer a
// fork; these assertions do not depend on the answer.
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useSessionForkingProviders: () => new Set<string>(),
}));

const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const t = ((key: string, options?: { count?: number }) =>
  key === 'recent.runningSubsessions' ? `${options?.count} 个子会话运行中` : key) as unknown as SidebarProjectListProps['t'];
const NOW = new Date('2026-08-21T10:00:00.000Z');
const noop = () => {};

const conversation = (
  sessionId: string,
  overrides: Partial<RecentConversationListItem> = {},
): RecentConversationListItem => ({
  sessionId,
  provider: 'claude' as LLMProvider,
  projectId: 'project-1',
  projectDisplayName: 'project one',
  sessionTitle: `title of ${sessionId}`,
  lastActivity: '2026-08-21T09:30:00.000Z',
  isPinned: false,
  ...overrides,
});

type RowState = {
  projects?: Project[];
  selectedSession?: ProjectSession;
  activeSessions?: Set<string>;
  backgroundSessionIds?: Set<string>;
  attentionSessions?: Map<string, SessionAttentionLevel>;
};

const renderList = (conversations: RecentConversationListItem[], state: RowState = {}) => render(
  <SidebarRecentConversations
    conversations={conversations}
    total={conversations.length}
    hasMore={false}
    isLoading={false}
    isLoadingMore={false}
    hasError={false}
    selectedSession={state.selectedSession ?? null}
    activeSessions={state.activeSessions ?? new Set<string>()}
    backgroundSessionIds={state.backgroundSessionIds ?? new Set<string>()}
    attentionSessions={state.attentionSessions ?? new Map<string, SessionAttentionLevel>()}
    currentTime={NOW}
    onConversationSelect={noop}
    onLoadMore={noop}
    onRetry={noop}
    onRenameSession={noop}
    onTogglePinned={noop}
    onArchiveSession={noop}
    onDeleteSession={noop}
    onRequestBatchArchive={noop}
    projects={state.projects ?? []}
    t={t}
  />,
);

test('a session with only background work running gets a purple dot and keeps its age', () => {
  const { container } = renderList(
    [conversation('s1')],
    { selectedSession: { id: 's1' }, activeSessions: new Set(['s1']), backgroundSessionIds: new Set(['s1']) },
  );

  assert.equal(container.querySelectorAll('.animate-spin').length, 0, 'nothing spins while only background work runs');
  const dots = container.querySelectorAll('[role="status"].bg-purple-500');
  assert.equal(dots.length, 1, 'the activity slot sits outside the responsive branches, so it renders once');
  assert.equal(dots[0].getAttribute('aria-label'), 'tooltips.backgroundWorkIndicator');
  assert.equal(container.querySelectorAll('time').length, 2, 'the age slot is freed — the dot moved to the left edge');
});

test('a response in flight shows the spinning ring and no purple dot', () => {
  const { container } = renderList(
    [conversation('s1')],
    { selectedSession: { id: 's1' }, activeSessions: new Set(['s1']) },
  );

  // One ring for the row, on its left edge. A subtitle spinner next to the
  // project name would make this three — the row must never spin twice.
  assert.equal(container.querySelectorAll('.animate-spin').length, 1, 'a response in flight spins once, at the left edge');
  assert.equal(container.querySelectorAll('[role="status"].bg-purple-500').length, 0);
});

test('a session waiting on the user gets an amber capsule on the right edge', () => {
  const { container } = renderList(
    [conversation('s1'), conversation('s2')],
    { attentionSessions: new Map([['s1', 'action'], ['s2', 'action']]) },
  );

  // Both responsive layouts render the row, so each conversation carries two.
  const markers = container.querySelectorAll('[role="status"].bg-amber-500');
  assert.equal(markers.length, 4);
  assert.equal(markers[0].getAttribute('aria-label'), 'tooltips.attentionActionIndicator');
});

test('a passive unread event is flagged in blue rather than amber', () => {
  const { container } = renderList(
    [conversation('s1')],
    { attentionSessions: new Map([['s1', 'notice']]) },
  );

  assert.equal(container.querySelectorAll('[role="status"].bg-blue-500').length, 2);
  assert.equal(container.querySelectorAll('[role="status"].bg-amber-500').length, 0);
});

test('an idle session shows its age and nothing pulses', () => {
  const { container } = renderList([conversation('s1')]);

  assert.ok(container.querySelectorAll('time').length >= 1);
  assert.equal(container.querySelectorAll('[role="status"]').length, 0);
});

test('idle and pinned busy rows never create a running section', () => {
  const view = renderList([conversation('idle')]);
  assert.equal(screen.queryByText('recent.runningTitle'), null);
  view.unmount();
  renderList([conversation('pin', { isPinned: true })], { activeSessions: new Set(['pin']) });
  assert.equal(screen.queryByText('recent.runningTitle'), null);
  assert.ok(screen.getByTestId('pinned-conversation-tree'));
  assert.equal(screen.getAllByTestId('recent-conversation-row').length, 1);
});

test('collapsed running section keeps only the selected busy row visible', () => {
  renderList([conversation('current'), conversation('other')], {
    activeSessions: new Set(['current', 'other']),
    selectedSession: { id: 'current' },
  });
  assert.equal(screen.getByTestId('recent-conversation-row').getAttribute('href'), '/session/current');
});

test('a fork in running reserves the same column in pinned and recent trees', () => {
  renderList([
    conversation('parent'),
    conversation('child', { parentSessionId: 'parent' }),
    conversation('pinned', { isPinned: true }),
    conversation('idle'),
  ], { activeSessions: new Set(['parent', 'child']) });
  fireEvent.click(screen.getByText('recent.runningTitle'));
  localStorage.removeItem('cloudcli-running-expanded');
  screen.getByRole('button', { name: 'recent.runningTitle 1' });
  const tree = screen.getByTestId('running-conversation-tree');
  assert.equal(tree.querySelectorAll('[data-session-id]').length, 1);
  assert.match(tree.textContent!, /1 个子会话运行中/);
  fireEvent.click(screen.getByRole('button', { name: 'sessions.expandForks' }));
  assert.ok(tree.querySelector('a[href="/session/child"]'));
  assert.equal(document.querySelectorAll('[data-session-id]').length, 4);
  for (const section of ['pinned', 'recent']) {
    assert.ok(screen.getByTestId(`${section}-conversation-tree`).querySelector('[data-fork-depth="0"] > .w-3'));
  }
});

test('running count includes unique available unpinned sessions across pages and expansion persists', () => {
  const rows = [conversation('busy'), conversation('pin', { isPinned: true }), conversation('idle')];
  const state = {
    activeSessions: new Set(['busy', 'pin', 'older', 'missing']),
    projects: [{
      projectId: 'project-1',
      displayName: 'One',
      sessions: [{ id: 'busy' }, { id: 'older', summary: 'Older title', provider: 'codex' }],
    } as Project],
  };
  const view = renderList(rows, state);
  const toggle = screen.getByRole('button', { name: 'recent.runningTitle 2' });
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  const visible = () => screen.getAllByTestId('recent-conversation-row').map((row) => row.getAttribute('href'));
  assert.deepEqual(visible(), ['/session/pin', '/session/idle']);
  fireEvent.click(toggle);
  assert.deepEqual(visible(), ['/session/busy', '/session/older', '/session/pin', '/session/idle']);
  view.unmount();
  renderList(rows, state);
  assert.equal(screen.getByRole('button', { name: 'recent.runningTitle 2' }).getAttribute('aria-expanded'), 'true');
  assert.equal(visible().length, 4);
  localStorage.removeItem('cloudcli-running-expanded');
});

test('manage mode keeps a running conversation out of the batch selection', () => {
  renderList([conversation('busy')], { activeSessions: new Set(['busy']) });
  fireEvent.click(screen.getByText('recent.runningTitle'));
  fireEvent.click(screen.getByText('sessions.manageSessions'));
  fireEvent.click(screen.getByTestId('recent-conversation-row'));
  for (const checkbox of screen.getAllByRole('checkbox')) {
    assert.equal(checkbox.getAttribute('aria-checked'), 'false');
  }
  localStorage.removeItem('cloudcli-running-expanded');
});

test('a busy family moves as a whole and counts each busy session once', () => {
  renderList([
    conversation('root'),
    conversation('idle', { parentSessionId: 'root' }),
    conversation('child', { parentSessionId: 'root' }),
    conversation('leaf', { parentSessionId: 'child' }),
    conversation('unrelated'),
  ], { activeSessions: new Set(['child', 'leaf']) });
  fireEvent.click(screen.getByRole('button', { name: 'recent.runningTitle 1' }));
  localStorage.removeItem('cloudcli-running-expanded');
  const tree = screen.getByTestId('running-conversation-tree');
  assert.equal(tree.querySelector('[data-session-id="idle"]'), null);
  assert.match(tree.querySelector('[data-session-id="root"]')!.textContent!, /2 个子会话运行中/);
  fireEvent.click(screen.getAllByRole('button', { name: 'sessions.expandForks' })[0]);
  assert.match(tree.querySelector('[data-session-id="child"]')!.textContent!, /1 个子会话运行中/);
  assert.ok(tree.querySelector('[data-session-id="idle"]'));
  // No member of the busy family is left behind as an orphan row in Recent.
  const recent = screen.getByTestId('recent-conversation-tree');
  assert.deepEqual(Array.from(recent.querySelectorAll('[data-session-id]'), (row) => row.getAttribute('data-session-id')), ['unrelated']);
});

test('collapsed running section reveals the selected leaf through idle ancestors', () => {
  renderList([
    conversation('root'),
    conversation('middle', { parentSessionId: 'root' }),
    conversation('leaf', { parentSessionId: 'middle' }),
    conversation('other'),
  ], { activeSessions: new Set(['leaf', 'other']), selectedSession: { id: 'leaf' } });
  const tree = screen.getByTestId('running-conversation-tree');
  assert.deepEqual(Array.from(tree.querySelectorAll('[data-session-id]'), (row) => row.getAttribute('data-session-id')),
    ['root', 'middle', 'leaf']);
  assert.match(tree.querySelector('[data-session-id="root"]')!.textContent!, /1 个子会话运行中/);
});

test('missing and pinned parents stop running families without hiding busy children', () => {
  renderList([
    conversation('pin', { isPinned: true }),
    conversation('first', { parentSessionId: 'pin' }),
    conversation('second', { parentSessionId: 'missing' }),
  ], { activeSessions: new Set(['pin', 'first', 'second']) });
  fireEvent.click(screen.getByRole('button', { name: 'recent.runningTitle 2' }));
  localStorage.removeItem('cloudcli-running-expanded');
  assert.equal(screen.getByTestId('running-conversation-tree').querySelectorAll('[data-fork-depth="0"]').length, 2);
  assert.ok(screen.getByTestId('pinned-conversation-tree').querySelector('[data-session-id="pin"]'));
});
