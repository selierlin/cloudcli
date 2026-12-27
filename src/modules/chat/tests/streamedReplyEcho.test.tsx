import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

/**
 * Claude streams a reply as `stream_delta` frames and then, after
 * `message_stop` closes the stream, delivers the complete assistant message
 * carrying the same text. Both reach the store, so the reply only stays a
 * single bubble while the store collapses the live row with the echoed one.
 * These tests pin that collapse at the store seam: the user sees one reply.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const historyRow = (id: string, content: string, anchor?: string): NormalizedMessage => ({
  id,
  kind: 'text',
  role: anchor ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: 'session-1',
  content,
  timestamp: `2026-01-01T00:00:0${id}.000Z`,
  ...(anchor ? { transcriptAnchorId: anchor } : {}),
} as NormalizedMessage);

const HISTORY = [
  historyRow('1', 'first prompt', 'u1'),
  historyRow('2', 'first answer'),
];

const mockHistory = (messages: NormalizedMessage[]) => {
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
};

beforeEach(() => {
  sessionMessages.mockReset();
  mockHistory(HISTORY);
});

afterEach(() => {
  vi.resetModules();
});

async function loadedStore() {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());
  await act(async () => {
    await view.result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
  });
  return view;
}

/** The complete assistant message the provider sends once the stream ended. */
const echoedReply = (content: string): NormalizedMessage => ({
  id: 'uuid-reply-1',
  kind: 'text',
  role: 'assistant',
  provider: 'claude',
  sessionId: 'session-1',
  content,
  timestamp: new Date(Date.now() + 1000).toISOString(),
} as NormalizedMessage);

describe('streamed reply echo', () => {
  it('keeps one reply when the full assistant message follows the finalized stream', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.updateStreaming('session-1', '正文X', 'claude', 'text');
      result.current.finalizeStreaming('session-1');
    });

    act(() => {
      result.current.appendRealtime('session-1', echoedReply('正文X'));
    });

    const replies = result.current
      .getMessages('session-1')
      .filter((message) => message.kind === 'text' && message.role === 'assistant' && message.content === '正文X');

    assert.equal(replies.length, 1, 'the echoed reply must collapse into the finalized stream row');
  });

  it('keeps one reply when the full assistant message overtakes the live stream row', async () => {
    const { result } = await loadedStore();

    // No `stream_end` yet: the placeholder is still a live `stream_delta` row
    // when the complete assistant message arrives (e.g. a provider that only
    // ends the run with `complete`).
    act(() => {
      result.current.updateStreaming('session-1', '正文Y', 'claude', 'text');
    });
    const live = result.current
      .getMessages('session-1')
      .find((message) => message.content === '正文Y');
    assert.ok(live?.segmentId, 'the live row needs a stable segment identity');

    act(() => {
      result.current.appendRealtime('session-1', echoedReply('正文Y'));
    });

    const rows = result.current
      .getMessages('session-1')
      .filter((message) => message.content === '正文Y');

    assert.equal(rows.length, 1, 'the live row must be replaced by the echoed reply, not kept beside it');
    assert.equal(rows[0]?.segmentId, live.segmentId);
  });

  it('carries the live segment identity onto its persisted replacement', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.updateStreaming('session-1', '正文Z', 'claude', 'text');
      result.current.finalizeStreaming('session-1');
    });
    const live = result.current
      .getMessages('session-1')
      .find((message) => message.content === '正文Z');
    assert.ok(live?.segmentId, 'the finalized live reply needs a segment identity');

    mockHistory([...HISTORY, echoedReply('正文Z')]);
    await act(async () => {
      await result.current.refreshLatestFromServer('session-1');
    });

    const persisted = result.current
      .getMessages('session-1')
      .find((message) => message.content === '正文Z');
    assert.equal(persisted?.id, 'uuid-reply-1');
    assert.equal(persisted?.segmentId, live.segmentId);
  });

  it('keeps the persisted fork anchor when the live copy outlives the refresh', async () => {
    const { result } = await loadedStore();

    // The reply as this client streamed it: no provider anchor, first-delta
    // timestamp, and the segment the turn's duration is measured against.
    act(() => {
      result.current.appendRealtime('session-1', {
        id: 'text_live',
        segmentId: 'stream-segment:session-1:text:1',
        kind: 'text',
        role: 'assistant',
        provider: 'claude',
        sessionId: 'session-1',
        content: '正文A',
        timestamp: '2026-01-01T00:00:02.500Z',
      } as NormalizedMessage);
    });

    // The persisted row the tail refresh returned. Its in-turn echo check
    // missed, so pruning kept the live row beside it; both still read as one
    // answer on screen, and the anchored copy has to be the one that survives
    // or the reply loses "fork from here" until the client rebuilds its store.
    act(() => {
      result.current.appendRealtime('session-1', {
        id: 'uuid-reply-a',
        kind: 'text',
        role: 'assistant',
        provider: 'claude',
        sessionId: 'session-1',
        content: '正文A',
        timestamp: '2026-01-01T00:00:03.000Z',
        forkAnchorId: 'anchor-a',
      } as NormalizedMessage);
    });

    const rows = result.current
      .getMessages('session-1')
      .filter((message) => message.kind === 'text' && message.role === 'assistant' && message.content === '正文A');

    assert.equal(rows.length, 1, 'the two copies must still read as one reply');
    assert.equal(rows[0]?.id, 'uuid-reply-a');
    assert.equal(rows[0]?.forkAnchorId, 'anchor-a');
    assert.equal(rows[0]?.segmentId, 'stream-segment:session-1:text:1');
  });

  it('retires a finalized reply when the tail window starts mid-turn without its user row', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const view = renderHook(() => useSessionStore());

    // A brand-new chat's first load can land before the transcript exists, so
    // the cached server list is empty and the post-turn refresh only holds the
    // latest rows — none of them the user prompt that opened this long turn.
    mockHistory([]);
    await act(async () => {
      await view.result.current.fetchFromServer('session-1', {
        pageMode: 'turns',
        canRequest: () => true,
      });
    });

    // The finalized live reply sorts before the persisted thinking row of the
    // same message, so an adjacency-only collapse cannot see the persisted
    // reply sitting behind it.
    act(() => {
      view.result.current.appendRealtime('session-1', {
        id: 'text_live',
        segmentId: 'stream-segment:session-1:text:1',
        kind: 'text',
        role: 'assistant',
        provider: 'claude',
        sessionId: 'session-1',
        content: '最终回答',
        timestamp: '2026-01-01T00:01:19.300Z',
      } as NormalizedMessage);
    });

    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          messages: [
            {
              id: 'thinking_p',
              kind: 'thinking',
              provider: 'claude',
              sessionId: 'session-1',
              content: '先思考',
              timestamp: '2026-01-01T00:01:19.420Z',
            },
            {
              id: 'reply_p',
              kind: 'text',
              role: 'assistant',
              provider: 'claude',
              sessionId: 'session-1',
              content: '最终回答',
              timestamp: '2026-01-01T00:01:21.979Z',
              forkAnchorId: 'anchor-reply',
            },
          ],
          total: 40,
          hasMore: true,
        },
      }),
    });
    await act(async () => {
      await view.result.current.refreshLatestFromServer('session-1');
    });

    const replies = view.result.current
      .getMessages('session-1')
      .filter((message) => message.kind === 'text' && message.role === 'assistant' && message.content === '最终回答');
    assert.equal(replies.length, 1, 'the persisted reply must replace the finalized live row');
    assert.equal(replies[0]?.id, 'reply_p');
    assert.equal(replies[0]?.segmentId, 'stream-segment:session-1:text:1');
  });

  it('retires replayed stream rows whose persisted copies are already loaded', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const view = renderHook(() => useSessionStore());

    // History arrives first (REST page), then a running-run replay delivers
    // the same reply as stream deltas; no further refresh will run.
    mockHistory([
      {
        id: 'hist-user',
        kind: 'text',
        role: 'user',
        provider: 'codex',
        sessionId: 'session-1',
        content: '出发',
        timestamp: '2026-01-01T00:00:01.000Z',
      } as NormalizedMessage,
      {
        id: 'hist-thinking',
        kind: 'thinking',
        provider: 'codex',
        sessionId: 'session-1',
        content: '先想想',
        timestamp: '2026-01-01T00:00:01.600Z',
      } as NormalizedMessage,
      {
        id: 'hist-reply',
        kind: 'text',
        role: 'assistant',
        provider: 'codex',
        sessionId: 'session-1',
        content: '正文X',
        timestamp: '2026-01-01T00:00:02.000Z',
      } as NormalizedMessage,
    ]);
    await act(async () => {
      await view.result.current.fetchFromServer('session-1', {
        pageMode: 'turns',
        canRequest: () => true,
      });
    });

    act(() => {
      view.result.current.updateStreamingBatch('session-1', [
        { channel: 'thinking', text: '先想想', timestamp: '2026-01-01T00:00:01.500Z' },
        { channel: 'text', text: '正文X', timestamp: '2026-01-01T00:00:01.700Z' },
      ], 'codex');
      view.result.current.finalizeStreaming('session-1');
    });

    const messages = view.result.current.getMessages('session-1');
    const replies = messages.filter(
      (message) => message.kind === 'text' && message.role === 'assistant' && message.content === '正文X',
    );
    const thinking = messages.filter(
      (message) => message.kind === 'thinking' && message.content === '先想想',
    );
    assert.equal(replies.length, 1, 'a replayed reply must not double its persisted copy');
    assert.equal(replies[0]?.id, 'hist-reply');
    assert.equal(thinking.length, 1, 'a replayed reasoning row must not double either');
    assert.equal(thinking[0]?.id, 'hist-thinking');

    const liveTimestamp = view.result.current
      .getSessionSlot('session-1')
      ?.realtimeMessages.find((message) => message.content === '正文X')?.timestamp;
    assert.equal(
      liveTimestamp,
      '2026-01-01T00:00:01.700Z',
      'the streamed row must keep the first delta server timestamp, not "now"',
    );
  });

  it('keeps a live reply whose matching text belongs to an older turn', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const view = renderHook(() => useSessionStore());

    mockHistory([]);
    await act(async () => {
      await view.result.current.fetchFromServer('session-1', {
        pageMode: 'turns',
        canRequest: () => true,
      });
    });

    act(() => {
      view.result.current.appendRealtime('session-1', {
        id: 'text_live',
        kind: 'text',
        role: 'assistant',
        provider: 'claude',
        sessionId: 'session-1',
        content: '好的',
        timestamp: '2026-01-01T00:05:00.000Z',
      } as NormalizedMessage);
    });

    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          messages: [
            {
              id: 'old_reply_p',
              kind: 'text',
              role: 'assistant',
              provider: 'claude',
              sessionId: 'session-1',
              content: '好的',
              timestamp: '2026-01-01T00:00:10.000Z',
            },
          ],
          total: 40,
          hasMore: true,
        },
      }),
    });
    await act(async () => {
      await view.result.current.refreshLatestFromServer('session-1');
    });

    const realtime = view.result.current
      .getSessionSlot('session-1')
      ?.realtimeMessages.some((message) => message.id === 'text_live');
    assert.equal(realtime, true, 'an identical answer from an earlier turn must not retire this reply');
  });

  it('keeps a live reply whose matching text is an earlier message in the same turn', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const view = renderHook(() => useSessionStore());

    mockHistory([
      {
        id: 'hist-user',
        kind: 'text',
        role: 'user',
        provider: 'claude',
        sessionId: 'session-1',
        content: '开始',
        timestamp: '2026-01-01T00:00:01.000Z',
      } as NormalizedMessage,
      {
        id: 'hist-old-reply',
        kind: 'text',
        role: 'assistant',
        provider: 'claude',
        sessionId: 'session-1',
        content: '好的',
        timestamp: '2026-01-01T00:00:02.000Z',
      } as NormalizedMessage,
      {
        id: 'hist-tool',
        kind: 'tool_use',
        provider: 'claude',
        sessionId: 'session-1',
        timestamp: '2026-01-01T00:00:03.000Z',
        toolId: 'tool-1',
      } as NormalizedMessage,
      {
        id: 'hist-result',
        kind: 'tool_result',
        provider: 'claude',
        sessionId: 'session-1',
        timestamp: '2026-01-01T00:00:04.000Z',
        toolId: 'tool-1',
      } as NormalizedMessage,
    ]);
    await act(async () => {
      await view.result.current.fetchFromServer('session-1', {
        pageMode: 'turns',
        canRequest: () => true,
      });
    });

    act(() => {
      view.result.current.updateStreamingBatch('session-1', [
        { channel: 'text', text: '好的', timestamp: '2026-01-01T00:00:20.000Z' },
      ], 'claude');
      view.result.current.finalizeStreaming('session-1');
    });

    const replies = view.result.current
      .getMessages('session-1')
      .filter((message) => message.kind === 'text' && message.role === 'assistant' && message.content === '好的');
    assert.equal(replies.length, 2, 'the earlier identical reply must not retire the new live reply');
    assert.ok(
      replies.some((message) => message.timestamp === '2026-01-01T00:00:20.000Z'),
      'the new reply must stay in the merged view',
    );
  });
});
