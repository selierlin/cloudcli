import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { ServerEvent, ProjectSession } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';

/**
 * `chat_subscribed` normally carries processing state. When the server's
 * replay buffer has rolled past the client's `lastSeq` it says
 * `snapshotRequired` and sends no replay — the client must refetch the
 * transcript instead of continuing with a copy that has holes.
 */

const renderHandlers = () => {
  let listener: ((event: ServerEvent) => void) | null = null;
  const refreshes: Array<{ sessionId: string; allowNetwork: boolean | undefined }> = [];

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'claude',
    selectedSession: { id: 'viewed-session' } as ProjectSession,
    currentSessionId: 'viewed-session',
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamBuffers: {
      append: () => {},
      seed: () => {},
      flushNow: () => {},
      drop: () => {},
      dropAll: () => {},
      has: () => false,
    },
    revealPacer: {
      append: () => {},
      flushNow: () => {},
      drop: () => {},
      dropAll: () => {},
      has: () => false,
    },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    requestLatestMessages: async (sessionId: string, allowNetwork?: boolean) => {
      refreshes.push({ sessionId, allowNetwork });
    },
    sessionStore: { appendRealtime: () => {} } as unknown as SessionStore,
  }));

  return {
    dispatch: (event: ServerEvent) => listener?.(event),
    refreshes,
  };
};

const subscribed = (snapshotRequired?: boolean): ServerEvent => ({
  kind: 'chat_subscribed',
  sessionId: 'viewed-session',
  isProcessing: true,
  lastSeq: 900,
  pendingPermissions: [],
  ...(snapshotRequired === undefined ? {} : { snapshotRequired }),
} as unknown as ServerEvent);

test('a snapshot-required ack refetches the transcript over REST', () => {
  const { dispatch, refreshes } = renderHandlers();

  dispatch(subscribed(true));

  assert.deepEqual(refreshes, [{ sessionId: 'viewed-session', allowNetwork: true }]);
});

test('a normal ack does not refetch', () => {
  const { dispatch, refreshes } = renderHandlers();

  dispatch(subscribed());
  dispatch(subscribed(false));

  assert.deepEqual(refreshes, []);
});
