import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { OutlineJumpTarget, Project, ProjectSession } from '@/shared/types';

/**
 * Regression guard for the quick-settings outline marker: a jump report belongs
 * to the session that landed on it, and switching sessions starts without one.
 */

const projectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const buildProject = (sessions: ProjectSession[]): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions,
  sessionMeta: { hasMore: false, total: sessions.length },
});

const respondWith = (projects: Project[]) => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => projects });
};

type ServerEventListener = (event: Record<string, unknown>) => void;

const listeners = new Set<ServerEventListener>();

const renderProjectsState = async (sessionId: string) => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  return renderHook(
    ({ currentSessionId }: { currentSessionId: string }) =>
      useProjectsState({
        sessionId: currentSessionId,
        navigate: vi.fn(),
        subscribe: (listener: ServerEventListener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        isMobile: false,
        isSessionProcessing: () => false,
        pendingApprovalSessionIds: new Set<string>(),
      }),
    { initialProps: { currentSessionId: sessionId } },
  );
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('keeps a jump target only for the viewed session and clears it on switch', async () => {
  respondWith([
    buildProject([
      { id: 'session-1', summary: 'one' },
      { id: 'session-2', summary: 'two' },
    ]),
  ]);
  const { result, rerender } = await renderProjectsState('session-1');

  await waitFor(() => {
    assert.equal(result.current.selectedSession?.id, 'session-1');
  });

  const target: OutlineJumpTarget = {
    sessionId: 'session-1',
    timestamp: '2026-01-01T00:00:12.000Z',
    snippet: 'message 12',
  };
  act(() => {
    result.current.reportOutlineJump(target);
  });
  assert.deepEqual(result.current.outlineJumpTarget, target);

  // A late landing from a jump started in another session must not steal the marker.
  act(() => {
    result.current.reportOutlineJump({ ...target, sessionId: 'session-2' });
  });
  assert.deepEqual(result.current.outlineJumpTarget, target);

  rerender({ currentSessionId: 'session-2' });
  await waitFor(() => {
    assert.equal(result.current.selectedSession?.id, 'session-2');
  });
  assert.equal(result.current.outlineJumpTarget, null);

  act(() => {
    result.current.reportOutlineJump(target);
  });
  assert.equal(result.current.outlineJumpTarget, null);
});
