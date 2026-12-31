import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

// The header pulls in the server/account menus and their auth context, which
// have nothing to do with the conversations tab under test.
vi.mock('@/modules/sidebar/SidebarHeader', () => ({ default: () => null }));

import type {
  ArchivedProjectListItem,
  ArchivedSessionListItem,
  ConversationSearchResults,
  Project,
  RecentConversationListItem,
  SessionAttentionLevel,
  SidebarProjectListProps,
  SidebarSearchMode,
} from '@/shared/types';

/**
 * The Conversations tab's new-session bar is its only new-session entry: the
 * list header and empty state used to carry their own "+" from before the
 * upstream bar was merged in, and they must not come back.
 */

const { SessionParentPickerProvider } = await import('@/modules/sidebar/context/SessionParentPickerContext');
const { default: SidebarContent } = await import('@/modules/sidebar/SidebarContent');

const NOW = new Date('2026-12-20T10:00:00.000Z');
const noop = () => {};
// Echo the key so the assertions read the i18n key instead of a translation,
// while keeping the bar's tooltip readable.
const t = ((key: string, options?: string | { defaultValue?: string; project?: string }) => {
  const text = typeof options === 'string' ? options : options?.defaultValue ?? key;
  return typeof options === 'object' && options.project ? text.replace('{{project}}', options.project) : text;
}) as unknown as SidebarProjectListProps['t'];

const project = {
  projectId: 'project-1',
  name: 'project-1',
  displayName: 'Project One',
  fullPath: '/tmp/project-1',
  sessions: [],
} as unknown as Project;

const conversation = (sessionId: string): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'Project One',
  sessionTitle: sessionId,
  lastActivity: '2026-12-20T09:30:00.000Z',
  isPinned: false,
});

type Options = {
  activeSessions?: Set<string>;
  conversations?: RecentConversationListItem[];
  searchFilter?: string;
  conversationResults?: ConversationSearchResults | null;
};

const content = ({
  activeSessions = new Set<string>(),
  conversations = [],
  searchFilter = '',
  conversationResults = null,
}: Options) => (
  <SessionParentPickerProvider projects={[project]} setSessionParent={noop} t={t}>
    <SidebarContent
      isPWA={false}
      isMobile={false}
      isLoading={false}
      projects={[project]}
      sortedProjects={[project]}
      hasRecentConversationsSettled
      archivedProjects={[] as ArchivedProjectListItem[]}
      archivedSessions={[] as ArchivedSessionListItem[]}
      archivedSessionsCount={0}
      isArchivedSessionsLoading={false}
      recentConversations={conversations}
      recentConversationsTotal={conversations.length}
      recentConversationsHasMore={false}
      isRecentConversationsLoading={false}
      isLoadingMoreRecentConversations={false}
      recentConversationsError={false}
      searchFilter={searchFilter}
      onSearchFilterChange={noop}
      onClearSearchFilter={noop}
      searchMode={'conversations' as SidebarSearchMode}
      onSearchModeChange={noop}
      conversationResults={conversationResults}
      isSearching={false}
      searchProgress={null}
      onRestoreArchivedProject={noop}
      onLoadMoreRecentConversations={noop}
      onRetryRecentConversations={noop}
      onArchivedSessionClick={noop}
      onRestoreArchivedSession={noop}
      onDeleteArchivedSession={noop}
      onConversationResultClick={noop}
      onRenameRecentSession={noop}
      onToggleSessionPinned={noop}
      onRequestBatchArchive={noop}
      onRequestBatchPermanentDelete={noop}
      onRefresh={noop}
      isRefreshing={false}
      onCreateProject={noop}
      onCollapseSidebar={noop}
      expandedProjectsCount={0}
      onToggleAllProjects={noop}
      onLocateSelectedProject={noop}
      updateAvailable={false}
      restartRequired={false}
      releaseInfo={null}
      latestVersion={null}
      onShowVersionModal={noop}
      onShowSettings={noop}
      projectListProps={{
        currentTime: NOW,
        onDeleteSession: noop,
        onArchiveSession: noop,
        onNewSession: noop,
        selectedProject: project,
        selectedSession: null,
        projects: [project],
        activeSessions,
        backgroundSessionIds: new Set<string>(),
        attentionSessions: new Map<string, SessionAttentionLevel>(),
      } as unknown as SidebarProjectListProps}
      t={t}
    />
  </SessionParentPickerProvider>
);

test('the conversation list has the new-session bar as its only entry', () => {
  render(content({ conversations: [conversation('session-1')] }));

  assert.equal(screen.getAllByTestId('conversations-new-session').length, 1);
  assert.ok(screen.getByTitle('New Session in Project One'));
  // The bar sits outside the list's scroller, so it does not scroll away.
  const scroller = screen.getByTestId('recent-conversations-list').closest('.overflow-auto');
  assert.ok(scroller && !scroller.contains(screen.getByTestId('conversations-new-session')));
  // The old list-header "+" carried the bare i18n key; the merged bar does not.
  assert.equal(screen.queryAllByRole('button', { name: 'sessions.newSession' }).length, 0);
});

test('the empty state keeps the same single entry', () => {
  render(content({}));

  assert.equal(screen.getAllByTestId('conversations-new-session').length, 1);
  assert.equal(screen.queryAllByRole('button', { name: 'sessions.newSession' }).length, 0);
});

test('a one-character filter keeps the bar while the list is still shown, a search hides it', () => {
  const { rerender } = render(content({ conversations: [conversation('session-1')] }));

  const activeSessions = new Set(['session-1']);
  rerender(content({ activeSessions, conversations: [conversation('session-1')] }));
  assert.ok(screen.getByText('Running'));
  rerender(content({ activeSessions, conversations: [conversation('session-1')], searchFilter: 'p' }));
  assert.equal(screen.queryByText('Running'), null);
  // One character does not start a search yet, so the list and its bar stay.
  assert.equal(screen.getAllByTestId('conversations-new-session').length, 1);

  rerender(content({
    conversations: [conversation('session-1')],
    activeSessions,
    searchFilter: 'pr',
    conversationResults: { results: [], titleResults: [], totalMatches: 0, query: 'pr' },
  }));
  assert.equal(screen.queryByText('Running'), null);
  assert.equal(screen.queryAllByTestId('conversations-new-session').length, 0);
});
