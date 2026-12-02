import { describe, expect, it } from 'vitest';

import {
  canStartHistoryStartPage,
  failHistoryStartPage,
  finishHistoryStartPage,
  historyStartProgressKey,
  rearmHistoryStartPage,
  startHistoryStartPage,
} from '@/modules/chat/utils/historyStartPagination';

const ready = { status: 'ready' as const, requestKey: null };

describe('history start pagination', () => {
  it('derives a key that moves when either contract advances', () => {
    const rows = { hasMore: true, offset: 20, turnPageInfo: null };
    const turns = {
      hasMore: true,
      offset: 20,
      turnPageInfo: { nextCursor: 'cursor-1', startSeq: 10, endSeq: 20, snapshotVersion: 'v' },
    };

    expect(historyStartProgressKey('s', rows)).toContain('offset-20');
    expect(historyStartProgressKey('s', { ...rows, offset: 40 })).not.toEqual(
      historyStartProgressKey('s', rows),
    );
    expect(historyStartProgressKey('s', turns)).toContain('cursor-1');
    expect(
      historyStartProgressKey('s', {
        ...turns,
        turnPageInfo: { ...turns.turnPageInfo, nextCursor: 'cursor-2' },
      }),
    ).not.toEqual(historyStartProgressKey('s', turns));
  });

  it('returns to ready when the page advanced the loaded range', () => {
    const loading = startHistoryStartPage(ready, 'key-1');

    const { state, progressed } = finishHistoryStartPage(loading, {
      requestedKey: 'key-1',
      progressKey: 'key-2',
      hasOlderHistory: true,
    });

    expect(progressed).toBe(true);
    expect(state).toEqual({ status: 'ready', requestKey: null });
  });

  it('fails a page that left the range where it was, and only a rearm revives it', () => {
    const loading = startHistoryStartPage(ready, 'key-1');

    const { state, progressed } = finishHistoryStartPage(loading, {
      requestedKey: 'key-1',
      progressKey: 'key-1',
      hasOlderHistory: true,
    });

    expect(progressed).toBe(false);
    expect(state.status).toBe('failed');
    expect(canStartHistoryStartPage(state, true)).toBe(false);
    expect(canStartHistoryStartPage(rearmHistoryStartPage(state), true)).toBe(true);
  });

  it('goes dormant when the page reached the start of history', () => {
    const loading = startHistoryStartPage(ready, 'key-1');

    const { state } = finishHistoryStartPage(loading, {
      requestedKey: 'key-1',
      progressKey: 'key-2',
      hasOlderHistory: false,
    });

    expect(state.status).toBe('dormant');
    expect(canStartHistoryStartPage(state, false)).toBe(false);
    expect(canStartHistoryStartPage(state, true)).toBe(true);
  });

  it('only fails a request that is still the one in flight', () => {
    const loading = startHistoryStartPage(ready, 'key-1');

    expect(failHistoryStartPage(loading)).toEqual({ status: 'failed', requestKey: 'key-1' });
    expect(failHistoryStartPage(ready)).toEqual(ready);

    expect(
      finishHistoryStartPage(loading, {
        requestedKey: 'another-key',
        progressKey: 'key-2',
        hasOlderHistory: true,
      }).state,
    ).toEqual(loading);
  });
});
