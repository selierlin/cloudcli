import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { LLMProvider, ProjectSession, RecentConversationListItem, SessionAttentionLevel, SidebarProjectListProps } from '@/shared/types';

/**
 * A filed session nests under its parent when that parent is on the same
 * pinned/unpinned page. Only an absent parent (an unloaded page, another
 * section, or a permanent delete) falls back to the "derived from" line, which
 * opens the parent; a deleted parent degrades to plain text, not a dead click.
 */

// The row's options menu asks the capability matrix whether it can offer a
// fork; these assertions do not depend on the answer.
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useSessionForkingProviders: () => new Set<string>(),
}));

const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const NOW = new Date('2026-08-21T10:00:00.000Z');
const noop = () => {};
// Echo the key and the interpolated title so the assertions can see both.
const t = ((key: string, options?: { title?: string }) =>
  options && typeof options.title === 'string' ? `${key}(${options.title})` : key
) as unknown as SidebarProjectListProps['t'];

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

const renderList = (
  conversations: RecentConversationListItem[],
  onConversationSelect: (
    projectId: string | null,
    sessionId: string,
    provider: string,
  ) => void = noop,
) => render(
  <SidebarRecentConversations
    conversations={conversations}
    total={conversations.length}
    hasMore={false}
    isLoading={false}
    isLoadingMore={false}
    hasError={false}
    selectedSession={null as unknown as ProjectSession | null}
    activeSessions={new Set<string>()}
    backgroundSessionIds={new Set<string>()}
    attentionSessions={new Map<string, SessionAttentionLevel>()}
    currentTime={NOW}
    onConversationSelect={onConversationSelect}
    onLoadMore={noop}
    onRetry={noop}
    onRenameSession={noop}
    onTogglePinned={noop}
    onArchiveSession={noop}
    onDeleteSession={noop}
    onRequestBatchArchive={noop}
    projects={[]}
    t={t}
  />,
);

test('a filed session shows a clickable "derived from" line naming its parent', () => {
  const { container } = renderList([
    conversation('child', { parentSessionId: 'parent', parentTitle: 'Parent title' }),
  ]);

  const lines = container.querySelectorAll('[data-testid="conversation-parent-reference"]');
  assert.equal(lines.length, 2, 'both responsive layouts carry the reference line');
  const links = container.querySelectorAll('[data-testid="conversation-parent-reference"] [role="button"]');
  assert.equal(links.length, 2, 'a resolvable parent is a click target');
  assert.match(links[0].textContent ?? '', /sessions\.derivedFrom\(Parent title\)/);
});

test('a session whose parent is gone shows a non-clickable fallback line', () => {
  const { container } = renderList([
    conversation('child', { parentSessionId: 'ghost', parentTitle: null }),
  ]);

  const lines = container.querySelectorAll('[data-testid="conversation-parent-reference"]');
  assert.equal(lines.length, 2);
  assert.equal(
    container.querySelectorAll('[data-testid="conversation-parent-reference"] [role="button"]').length,
    0,
    'a deleted parent must not present a dead click target',
  );
  assert.match(lines[0].textContent ?? '', /sessions\.derivedSessionFallback/);
});

test('a top-level session shows no reference line', () => {
  const { container } = renderList([conversation('root')]);

  assert.equal(
    container.querySelectorAll('[data-testid="conversation-parent-reference"]').length,
    0,
  );
});

test('a child whose parent is on the page nests under it and drops the reference line', () => {
  const { container } = renderList([
    conversation('parent', { projectId: 'project-1', provider: 'codex' as LLMProvider }),
    conversation('child', {
      projectId: 'project-1',
      parentSessionId: 'parent',
      parentTitle: 'Parent title',
    }),
  ]);

  fireEvent.click(screen.getByRole('button', { name: 'sessions.expandForks' }));
  assert.deepEqual(
    Array.from(container.querySelectorAll('[data-session-id]')).map((row) => row.getAttribute('data-session-id')),
    ['parent', 'child'],
  );
  assert.equal(container.querySelector('[data-session-id="child"]')?.getAttribute('data-fork-depth'), '1');
  assert.equal(
    container.querySelectorAll('[data-testid="conversation-parent-reference"]').length,
    0,
    'the indent already says where the row came from',
  );
});

test('a pinned child of an unpinned parent stays top-level and keeps its reference line', () => {
  const { container } = renderList([
    conversation('parent', { projectId: 'project-1' }),
    conversation('child', {
      projectId: 'project-1',
      parentSessionId: 'parent',
      parentTitle: 'Parent title',
      isPinned: true,
    }),
  ]);

  const pinnedTree = container.querySelector('[data-testid="pinned-conversation-tree"]');
  assert.ok(pinnedTree);
  assert.equal(pinnedTree.querySelector('[data-session-id="child"]')?.getAttribute('data-fork-depth'), '0');
  assert.equal(
    container.querySelectorAll('[data-testid="conversation-parent-reference"]').length,
    2,
    'the parent lives in the unpinned section, so both layouts still explain the filing',
  );
});

test('collapsing a parent hides its children and the collapse survives a title update', () => {
  const conversations = [
    conversation('parent', { sessionTitle: 'Parent title' }),
    conversation('child', { parentSessionId: 'parent', parentTitle: 'Parent title' }),
  ];
  const { container, rerender } = renderList(conversations);

  fireEvent.click(screen.getByRole('button', { name: 'sessions.expandForks' }));
  fireEvent.click(screen.getByRole('button', { name: 'sessions.collapseForks' }));
  assert.deepEqual(Array.from(container.querySelectorAll('[data-session-id]')).map((row) => row.getAttribute('data-session-id')), ['parent']);

  rerender(<SidebarRecentConversations
    conversations={[conversations[0], { ...conversations[1], sessionTitle: 'Renamed child' }]}
    total={2} hasMore={false} isLoading={false} isLoadingMore={false} hasError={false}
    selectedSession={null as unknown as ProjectSession | null}
    activeSessions={new Set<string>()} backgroundSessionIds={new Set<string>()}
    attentionSessions={new Map<string, SessionAttentionLevel>()} currentTime={NOW}
    onConversationSelect={noop} onLoadMore={noop} onRetry={noop}
    onRenameSession={noop} onTogglePinned={noop} onArchiveSession={noop} onDeleteSession={noop}
    onRequestBatchArchive={noop} projects={[]}
    t={t}
  />);
  assert.deepEqual(Array.from(container.querySelectorAll('[data-session-id]')).map((row) => row.getAttribute('data-session-id')), ['parent']);
});

test('clicking the line falls back to the row identity when the parent is off the page', () => {
  const onConversationSelect = vi.fn();
  const { container } = renderList(
    [
      conversation('child', {
        projectId: 'project-9',
        provider: 'claude' as LLMProvider,
        parentSessionId: 'off-page-parent',
        parentTitle: 'Elsewhere',
      }),
    ],
    onConversationSelect,
  );

  const link = container.querySelector('[data-testid="conversation-parent-reference"] [role="button"]');
  assert.ok(link);
  fireEvent.click(link);

  assert.deepEqual(onConversationSelect.mock.calls[0], ['project-9', 'off-page-parent', 'claude']);
});

test('clicking the line opens a cross-project parent with the parent metadata', () => {
  const onConversationSelect = vi.fn();
  const { container } = renderList(
    [
      conversation('child', {
        projectId: 'project-child',
        provider: 'claude' as LLMProvider,
        parentSessionId: 'cross-parent',
        parentTitle: 'Parent elsewhere',
        parentProjectId: 'project-parent',
        parentProvider: 'codex' as LLMProvider,
      }),
    ],
    onConversationSelect,
  );

  const link = container.querySelector('[data-testid="conversation-parent-reference"] [role="button"]');
  assert.ok(link);
  fireEvent.click(link);

  assert.deepEqual(onConversationSelect.mock.calls[0], ['project-parent', 'cross-parent', 'codex']);
});
