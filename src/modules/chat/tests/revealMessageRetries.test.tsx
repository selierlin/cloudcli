import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';
import { getTranscriptMessageKey } from '@/modules/chat/utils/messageKeys';

/**
 * The background-tasks strip reveals a task's row by widening the visible
 * window and then landing on the row's wrapper. The widened window commits
 * after the current frame, so the first lookup runs before the row exists;
 * settling for the nearest row there landed on an unrelated row and ended the
 * loop, and the task's row never came into view.
 */

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }) } },
}));

const project: Project = { projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'Repo', isStarred: false };
const session: ProjectSession = { id: 'session-a', summary: 'A', lastActivity: '2026-01-01T00:00:00.000Z', messageCount: 1 } as ProjectSession;
const slot = { fetchedAt: 1, status: 'idle' as const, total: 0, hasMore: false, offset: 0 };
const store = {
  fetchFromServer: vi.fn(async () => slot),
  fetchMore: vi.fn(),
  appendRealtime: vi.fn(),
  refreshLatestFromServer: vi.fn(),
  setActiveSession: vi.fn(),
  isStale: vi.fn(() => false),
  updateStreaming: vi.fn(),
  finalizeStreaming: vi.fn(),
  getMessages: vi.fn(() => []),
  getSessionSlot: vi.fn(() => slot),
};

/**
 * A row measures once when the landing resolves it. jsdom has no layout, so the
 * measurement is the only observable "the jump chose this row" signal.
 */
const row = (timestamp: string) => {
  const element = document.createElement('div');
  element.setAttribute('data-message-timestamp', timestamp);
  const rect = vi.fn(() => ({ top: 0, height: 0 } as DOMRect));
  element.getBoundingClientRect = rect;
  return { element, rect };
};

// Frames run by hand, so a row can be added between two attempts the way a
// React commit adds it.
const frames: FrameRequestCallback[] = [];

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  frames.length = 0;
  vi.unstubAllGlobals();
  vi.resetModules();
});

test('revealing a row not yet rendered waits for it instead of scrolling to its neighbour', async () => {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const hook = renderHook(() =>
    useChatSessionState({
      isActive: true,
      selectedProject: project,
      selectedSession: session,
      ws: null,
      sendMessage: vi.fn(),
      statusCheckSentAtRef: { current: new Map() },
      lastSeqRef: { current: new Map() },
      sessionStore: store as never,
    }),
  );
  const container = document.createElement('div');
  const neighbour = row('2026-08-21T10:32:09.000Z');
  container.appendChild(neighbour.element);
  (hook.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container;
  frames.length = 0;

  const revealedMessage = { type: 'assistant' as const, content: '', timestamp: '2026-08-21T10:32:10.000Z' };
  await act(async () => {
    hook.result.current.revealMessage(revealedMessage);
  });

  // An in-session reveal discloses its row the same way a search hit does, so
  // a row folded inside a tool group is opened before the landing measures it.
  assert.deepEqual(hook.result.current.revealRequest, {
    sessionId: 'session-a',
    messageKey: getTranscriptMessageKey(revealedMessage),
    requestId: 1,
  });

  // First attempt: the target row has not been committed yet.
  assert.equal(frames.length, 1);
  await act(async () => { frames.shift()?.(0); });
  assert.equal(neighbour.rect.mock.calls.length, 0, 'the neighbour must not be landed on');
  assert.equal(frames.length, 1, 'the loop goes on');

  // The commit lands the row; the next attempt finds it. jsdom has no layout,
  // so the loop ends on two measured frames without writing an offset.
  const target = row('2026-08-21T10:32:10.000Z');
  container.appendChild(target.element);
  await act(async () => { frames.shift()?.(0); });
  assert.equal(target.rect.mock.calls.length, 1, 'the jump measured the revealed row');
  while (frames.length > 0) {
    await act(async () => { frames.shift()?.(0); });
  }
  assert.equal(neighbour.rect.mock.calls.length, 0);
  assert.equal(frames.length, 0, 'and the loop releases the viewport');
});

test('the last attempt settles for the nearest row, for a hit collapsed inside a tool group', async () => {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const hook = renderHook(() =>
    useChatSessionState({
      isActive: true,
      selectedProject: project,
      selectedSession: session,
      ws: null,
      sendMessage: vi.fn(),
      statusCheckSentAtRef: { current: new Map() },
      lastSeqRef: { current: new Map() },
      sessionStore: store as never,
    }),
  );
  const container = document.createElement('div');
  const group = row('2026-08-21T10:32:09.000Z');
  container.appendChild(group.element);
  (hook.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container;
  frames.length = 0;

  await act(async () => {
    hook.result.current.revealMessage({ type: 'assistant', content: '', timestamp: '2026-08-21T10:32:10.000Z' });
  });
  while (frames.length > 0) {
    await act(async () => { frames.shift()?.(0); });
  }
  // The two stable frames at the end each measure it; the point is that the
  // last attempt settled for the group row instead of giving up.
  assert.ok(group.rect.mock.calls.length >= 1, 'the last attempt settled for the group row');
});
