import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const message = (id: string, role: 'user' | 'assistant'): NormalizedMessage => ({
  id,
  sessionId: 'session-1',
  timestamp: `2026-09-16T10:00:0${id.slice(1)}.000Z`,
  provider: 'claude',
  kind: 'text',
  role,
  content: id,
});

const pageResponse = (
  messages: NormalizedMessage[],
  nextCursor: string | null,
  hasMore: boolean,
  newerCursor: string | null = null,
) => ({
  ok: true,
  json: async () => ({
    data: {
      messages,
      total: 4,
      hasMore,
      pageInfo: {
        mode: 'turns',
        snapshotVersion: 'snapshot-1',
        nextCursor,
        newerCursor,
        partial: { older: false, newer: false },
      },
    },
  }),
});

beforeEach(() => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(pageResponse([message('u2', 'user'), message('a2', 'assistant')], 'older-1', true))
    .mockResolvedValueOnce(pageResponse([message('u1', 'user'), message('a1', 'assistant')], null, false));
});

afterEach(() => {
  vi.resetModules();
});

test('the session store continues Turn history with the server cursor', async () => {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
  });
  assert.deepEqual(sessionMessages.mock.calls[0]?.[1], {
    pageMode: 'turns',
    byteBudget: 262_144,
  });

  await act(async () => {
    await view.result.current.fetchMore('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[1]?.[1], {
    pageMode: 'turns',
    byteBudget: 262_144,
    cursor: 'older-1',
  });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u1', 'a1', 'u2', 'a2'],
  );
  assert.equal(view.result.current.getSessionSlot('session-1')?.hasMore, false);
});

test('a stale Turn cursor restarts from a fresh latest snapshot', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(pageResponse([message('u2', 'user'), message('a2', 'assistant')], 'stale-1', true))
    .mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'STALE_HISTORY_CURSOR' } }),
    })
    .mockResolvedValueOnce(pageResponse([message('u3', 'user'), message('a3', 'assistant')], 'fresh-1', true));
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.fetchMore('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[2]?.[1], {
    pageMode: 'turns',
    byteBudget: 262_144,
  });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u3', 'a3'],
  );
  assert.equal(
    view.result.current.getSessionSlot('session-1')?.turnPageInfo?.nextCursor,
    'fresh-1',
  );
});

test('a sought middle window appends newer Turns without losing its older continuation', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(pageResponse(
      [message('u2', 'user'), message('a2', 'assistant')],
      'older-1',
      true,
      'newer-1',
    ))
    .mockResolvedValueOnce(pageResponse(
      [message('u3', 'user'), message('a3', 'assistant')],
      'back-to-middle',
      true,
      null,
    ));
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      seek: { timestamp: '2026-09-16T10:00:02.000Z', snippet: 'u2' },
    });
    await view.result.current.fetchNewer('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[1]?.[1], {
    pageMode: 'turns',
    cursor: 'newer-1',
  });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u2', 'a2', 'u3', 'a3'],
  );
  assert.equal(view.result.current.getSessionSlot('session-1')?.turnPageInfo?.nextCursor, 'older-1');
  assert.equal(view.result.current.getSessionSlot('session-1')?.turnPageInfo?.newerCursor, null);
});

test('a sought middle window prepends older Turns without rewinding its newer continuation', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(pageResponse(
      [message('u2', 'user'), message('a2', 'assistant')],
      'older-1',
      true,
      'newer-1',
    ))
    .mockResolvedValueOnce(pageResponse(
      [message('u1', 'user'), message('a1', 'assistant')],
      null,
      false,
      'back-to-middle',
    ));
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      seek: { timestamp: '2026-09-16T10:00:02.000Z' },
    });
    await view.result.current.fetchMore('session-1');
  });

  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u1', 'a1', 'u2', 'a2'],
  );
  assert.equal(view.result.current.getSessionSlot('session-1')?.turnPageInfo?.nextCursor, null);
  assert.equal(
    view.result.current.getSessionSlot('session-1')?.turnPageInfo?.newerCursor,
    'newer-1',
  );
});

test('a stale newer cursor restarts at the latest Turn page instead of retrying forever', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(pageResponse(
      [message('u2', 'user'), message('a2', 'assistant')],
      'older-1',
      true,
      'stale-newer',
    ))
    .mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'STALE_HISTORY_CURSOR' } }),
    })
    .mockResolvedValueOnce(pageResponse(
      [message('u3', 'user'), message('a3', 'assistant')],
      'fresh-older',
      true,
      null,
    ));
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      seek: { timestamp: '2026-09-16T10:00:02.000Z' },
    });
    await view.result.current.fetchNewer('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[2]?.[1], { pageMode: 'turns' });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u3', 'a3'],
  );
  assert.equal(view.result.current.getSessionSlot('session-1')?.turnPageInfo?.newerCursor, null);
});

test('a cursor-mode page keeps its snapshot metadata on the slot', async () => {
  sessionMessages.mockReset();
  sessionMessages.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      data: {
        messages: [message('u2', 'user'), message('a2', 'assistant')],
        total: 4,
        hasMore: true,
        pageInfo: {
          mode: 'cursor',
          snapshotVersion: 'snapshot-1',
          headVersion: 'head-1',
          lineage: 'lineage-1',
          startSeq: 2,
          endSeq: 4,
          targetSeq: 3,
          nextCursor: 'older-1',
          newerCursor: null,
          partial: { older: false, newer: false },
          hasOlder: true,
          hasNewer: false,
        },
      },
    }),
  });
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'cursor',
      byteBudget: 262_144,
    });
  });

  const pageInfo = view.result.current.getSessionSlot('session-1')?.turnPageInfo;
  assert.equal(pageInfo?.mode, 'cursor');
  assert.equal(pageInfo?.headVersion, 'head-1');
  assert.equal(pageInfo?.lineage, 'lineage-1');
  assert.equal(pageInfo?.startSeq, 2);
  assert.equal(pageInfo?.endSeq, 4);
  assert.equal(pageInfo?.targetSeq, 3);
  assert.equal(pageInfo?.hasOlder, true);
  assert.equal(pageInfo?.hasNewer, false);
  assert.equal(pageInfo?.reset, undefined);
  // A cursor page carries no row offset, so the slot must not fabricate one.
  assert.equal(view.result.current.getSessionSlot('session-1')?.offset, 0);
});

type CursorPageOptions = {
  nextCursor?: string | null;
  newerCursor?: string | null;
  hasOlder?: boolean;
  hasNewer?: boolean;
  reset?: boolean;
  startSeq?: number;
  endSeq?: number;
  headVersion?: string;
  lineage?: string;
  total?: number;
};

const cursorPageResponse = (
  messages: NormalizedMessage[],
  {
    nextCursor = null,
    newerCursor = null,
    hasOlder = false,
    hasNewer = false,
    reset,
    startSeq = 0,
    endSeq = 4,
    headVersion = 'head-1',
    lineage = 'lineage-1',
    total = 4,
  }: CursorPageOptions = {},
) => ({
  ok: true,
  json: async () => ({
    data: {
      messages,
      total,
      hasMore: hasOlder,
      pageInfo: {
        mode: 'cursor',
        snapshotVersion: 'snapshot-1',
        headVersion,
        lineage,
        startSeq,
        endSeq,
        nextCursor,
        newerCursor,
        partial: { older: false, newer: false },
        hasOlder,
        hasNewer,
        ...(reset ? { reset: true } : {}),
      },
    },
  }),
});

test('a cursor-mode store maps paged loads onto cursor requests', async () => {
  sessionMessages.mockReset();
  sessionMessages.mockResolvedValueOnce(
    cursorPageResponse([message('u2', 'user'), message('a2', 'assistant')], {
      nextCursor: 'older-1',
      hasOlder: true,
    }),
  );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
  });

  assert.deepEqual(sessionMessages.mock.calls[0]?.[1], {
    pageMode: 'cursor',
    byteBudget: 262_144,
  });
  const pageInfo = view.result.current.getSessionSlot('session-1')?.turnPageInfo;
  assert.equal(pageInfo?.mode, 'cursor');
  assert.equal(pageInfo?.hasOlder, true);
  assert.equal(pageInfo?.lineage, 'lineage-1');
});

test('cursor mode prepends older pages through the returned cursor', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(
      cursorPageResponse([message('u2', 'user'), message('a2', 'assistant')], {
        nextCursor: 'older-1',
        hasOlder: true,
      }),
    )
    .mockResolvedValueOnce(
      cursorPageResponse([message('u1', 'user'), message('a1', 'assistant')]),
    );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.fetchMore('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[1]?.[1], {
    pageMode: 'cursor',
    byteBudget: 262_144,
    cursor: 'older-1',
  });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u1', 'a1', 'u2', 'a2'],
  );
  assert.equal(view.result.current.getSessionSlot('session-1')?.hasMore, false);
});

test('cursor mode replaces the window when the server reports reset', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(
      cursorPageResponse([message('u2', 'user'), message('a2', 'assistant')], {
        nextCursor: 'older-1',
        hasOlder: true,
      }),
    )
    .mockResolvedValueOnce(
      cursorPageResponse([message('u3', 'user'), message('a3', 'assistant')], { reset: true }),
    );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.fetchMore('session-1');
  });

  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u3', 'a3'],
  );
  assert.equal(view.result.current.getSessionSlot('session-1')?.turnPageInfo?.reset, true);
  assert.equal(view.result.current.getSessionSlot('session-1')?.hasMore, false);
});

test('cursor mode appends newer pages and keeps the older continuation', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(
      cursorPageResponse([message('u2', 'user'), message('a2', 'assistant')], {
        nextCursor: 'older-1',
        newerCursor: 'newer-1',
        hasOlder: true,
        hasNewer: true,
      }),
    )
    .mockResolvedValueOnce(
      cursorPageResponse([message('u3', 'user'), message('a3', 'assistant')]),
    );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.fetchNewer('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[1]?.[1], {
    pageMode: 'cursor',
    byteBudget: 262_144,
    cursor: 'newer-1',
  });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u2', 'a2', 'u3', 'a3'],
  );
  assert.equal(view.result.current.getSessionSlot('session-1')?.turnPageInfo?.nextCursor, 'older-1');
  assert.equal(view.result.current.getSessionSlot('session-1')?.turnPageInfo?.newerCursor, null);
});

const seqMessage = (id: string, role: 'user' | 'assistant', rowSeq: number): NormalizedMessage => ({
  ...message(id, role),
  rowSeq,
});

test('cursor refresh appends the tail that landed after the window', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(
      cursorPageResponse([seqMessage('u2', 'user', 2), seqMessage('a2', 'assistant', 3)], {
        nextCursor: 'older-1',
        hasOlder: true,
        startSeq: 2,
        endSeq: 4,
      }),
    )
    .mockResolvedValueOnce(
      cursorPageResponse(
        [
          seqMessage('u2', 'user', 2),
          seqMessage('a2', 'assistant', 3),
          seqMessage('u3', 'user', 4),
          seqMessage('a3', 'assistant', 5),
        ],
        { nextCursor: 'older-1', hasOlder: true, startSeq: 2, endSeq: 6, headVersion: 'head-2' },
      ),
    );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.refreshLatestFromServer('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[1]?.[1], {
    pageMode: 'cursor',
    byteBudget: 262_144,
  });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u2', 'a2', 'u3', 'a3'],
  );
  assert.equal(
    view.result.current.getSessionSlot('session-1')?.turnPageInfo?.headVersion,
    'head-2',
  );
});

test('cursor refresh walks back page by page to close a gap', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(
      cursorPageResponse([seqMessage('u2', 'user', 2), seqMessage('a2', 'assistant', 3)], {
        nextCursor: 'older-1',
        hasOlder: true,
        startSeq: 2,
        endSeq: 4,
      }),
    )
    .mockResolvedValueOnce(
      cursorPageResponse([seqMessage('u4', 'user', 6), seqMessage('a4', 'assistant', 7)], {
        nextCursor: 'c5',
        hasOlder: true,
        startSeq: 6,
        endSeq: 8,
        headVersion: 'head-2',
      }),
    )
    .mockResolvedValueOnce(
      cursorPageResponse([seqMessage('u3', 'user', 4), seqMessage('a3', 'assistant', 5)], {
        nextCursor: 'c3',
        hasOlder: true,
        startSeq: 4,
        endSeq: 6,
        headVersion: 'head-2',
      }),
    );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.refreshLatestFromServer('session-1');
  });

  assert.deepEqual(sessionMessages.mock.calls[2]?.[1], {
    pageMode: 'cursor',
    byteBudget: 262_144,
    cursor: 'c5',
  });
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u2', 'a2', 'u3', 'a3', 'u4', 'a4'],
  );
});

test('cursor refresh leaves a middle window where the reader put it', async () => {
  sessionMessages.mockReset();
  sessionMessages.mockResolvedValueOnce(
    cursorPageResponse([seqMessage('u2', 'user', 2), seqMessage('a2', 'assistant', 3)], {
      nextCursor: 'older-1',
      newerCursor: 'newer-1',
      hasOlder: true,
      hasNewer: true,
      startSeq: 2,
      endSeq: 4,
    }),
  );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.refreshLatestFromServer('session-1');
  });

  assert.equal(sessionMessages.mock.calls.length, 1, 'a middle window is not pulled to the tail');
  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u2', 'a2'],
  );
});

test('cursor refresh replaces the window when the lineage changed', async () => {
  sessionMessages.mockReset();
  sessionMessages
    .mockResolvedValueOnce(
      cursorPageResponse([seqMessage('u2', 'user', 2), seqMessage('a2', 'assistant', 3)], {
        nextCursor: 'older-1',
        hasOlder: true,
        startSeq: 2,
        endSeq: 4,
      }),
    )
    .mockResolvedValueOnce(
      cursorPageResponse([seqMessage('u5', 'user', 10), seqMessage('a5', 'assistant', 11)], {
        hasOlder: false,
        startSeq: 10,
        endSeq: 12,
        headVersion: 'head-2',
        lineage: 'lineage-2',
        total: 2,
      }),
    );
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore({ mode: 'cursor' }));

  await act(async () => {
    await view.result.current.fetchFromServer('session-1', {
      pageMode: 'turns',
      byteBudget: 262_144,
    });
    await view.result.current.refreshLatestFromServer('session-1');
  });

  assert.deepEqual(
    view.result.current.getMessages('session-1').map((entry) => entry.id),
    ['u5', 'a5'],
  );
  assert.equal(
    view.result.current.getSessionSlot('session-1')?.turnPageInfo?.lineage,
    'lineage-2',
  );
});

test('a slot position reads the same from either paging contract', async () => {
  const { readLoadedRange } = await import('@/modules/chat/hooks/useSessionStore');

  assert.deepEqual(readLoadedRange({ hasMore: true, turnPageInfo: null }), {
    hasOlder: true,
    hasNewer: false,
  });

  assert.deepEqual(
    readLoadedRange({
      hasMore: true,
      turnPageInfo: {
        mode: 'turns',
        snapshotVersion: 'snapshot-1',
        nextCursor: 'older-1',
        newerCursor: 'newer-1',
        partial: { older: false, newer: false },
      },
    }),
    { hasOlder: true, hasNewer: true },
  );

  assert.deepEqual(
    readLoadedRange({
      hasMore: true,
      turnPageInfo: {
        mode: 'cursor',
        snapshotVersion: 'snapshot-1',
        headVersion: 'head-1',
        lineage: 'lineage-1',
        startSeq: 2,
        endSeq: 6,
        nextCursor: 'older-1',
        newerCursor: null,
        partial: { older: false, newer: false },
        hasOlder: true,
        hasNewer: false,
      },
    }),
    { hasOlder: true, hasNewer: false, startSeq: 2, endSeq: 6 },
  );
});
