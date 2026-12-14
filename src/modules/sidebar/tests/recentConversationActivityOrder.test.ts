import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { Project, RecentConversationListItem } from '@/shared/types';

/**
 * The Conversations feed is a server-ordered snapshot that is only refetched
 * when its tab opens or the sidebar refreshes. A session that gains activity
 * therefore reaches the client through `projects` alone, so the controller has
 * to fold that instant into the feed and re-sort it, or a running conversation
 * would stay in place until a manual refresh.
 */

const recentConversationsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: () => recentConversationsResponse(),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const conversation = (
  sessionId: string,
  lastActivity: string,
  isPinned = false,
): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'repo',
  sessionTitle: sessionId,
  lastActivity,
  isPinned,
});

const buildProject = (
  sessions: Array<{ id: string; lastActivity: string; summary?: string }>,
): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: sessions.map(({ id, lastActivity, summary }) => ({
    id,
    lastActivity,
    summary: summary ?? id,
    __provider: 'claude' as const,
  })),
  sessionMeta: { hasMore: false, total: sessions.length },
});

const renderController = (initialProjects: Project[]) => renderHook(
  ({ projects }: { projects: Project[] }) => useSidebarController({
    projects,
    selectedProject: null,
    selectedSession: null,
    createdConversation: null,
    activeSessions: new Set<string>(),
    isLoading: false,
    isMobile: false,
    t,
    onRefresh: vi.fn(),
    onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(),
    setCurrentProject: vi.fn(),
    setSidebarVisible: vi.fn(),
    sidebarVisible: true,
  }),
  { initialProps: { projects: initialProjects } },
);

const openConversationsTab = async (initialProjects: Project[]): Promise<ReturnType<typeof renderController>> => {
  const rendered = renderController(initialProjects);
  act(() => {
    rendered.result.current.setSearchMode('conversations');
  });
  await waitFor(() => {
    assert.equal(rendered.result.current.recentConversations.length, 3);
  });
  return rendered;
};

beforeEach(() => {
  localStorage.clear();
  recentConversationsResponse.mockReset();
  recentConversationsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        conversations: [
          conversation('pinned', '2026-09-22T08:00:00.000Z', true),
          conversation('session-2', '2026-09-22T10:00:00.000Z'),
          conversation('session-1', '2026-09-22T09:00:00.000Z'),
        ],
        total: 3,
        hasMore: false,
      },
    }),
  });
});

test('a session that gains activity moves up, while pinned rows stay on top', async () => {
  const { result, rerender } = await openConversationsTab([
    buildProject([
      { id: 'session-1', lastActivity: '2026-09-22T09:00:00.000Z' },
      { id: 'session-2', lastActivity: '2026-09-22T10:00:00.000Z' },
    ]),
  ]);

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['pinned', 'session-2', 'session-1'],
  );

  rerender({
    projects: [
      buildProject([
        { id: 'session-1', lastActivity: '2026-09-22T11:00:00.000Z' },
        { id: 'session-2', lastActivity: '2026-09-22T10:00:00.000Z' },
      ]),
    ],
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['pinned', 'session-1', 'session-2'],
  );
  // The row caught up from the `projects` patch; no feed refetch was needed.
  assert.equal(recentConversationsResponse.mock.calls.length, 1);
});

test('an older project instant never moves a freshly fetched row down', async () => {
  const { result, rerender } = await openConversationsTab([
    buildProject([
      { id: 'session-1', lastActivity: '2026-09-22T09:00:00.000Z' },
      { id: 'session-2', lastActivity: '2026-09-22T10:00:00.000Z' },
    ]),
  ]);
  const rowsBefore = result.current.recentConversations;

  rerender({
    projects: [
      buildProject([
        { id: 'session-1', lastActivity: '2026-09-22T08:00:00.000Z' },
        { id: 'session-2', lastActivity: '2026-09-22T10:00:00.000Z' },
      ]),
    ],
  });

  // Nothing moved forward, so the memo keeps the feed's own array identity.
  assert.equal(result.current.recentConversations, rowsBefore);
  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['pinned', 'session-2', 'session-1'],
  );
});
