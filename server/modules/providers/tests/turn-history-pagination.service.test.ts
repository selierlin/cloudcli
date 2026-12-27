import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createHistoryHeadVersion,
  createHistoryLineage,
  decodeHistoryCursor,
} from '@/modules/providers/services/history-cursor.service.js';
import {
  assertHistoryWithinByteLimit,
  paginateHistoryByCursor,
  paginateHistoryByTurn,
} from '@/modules/providers/services/turn-history-pagination.service.js';
import type { FetchHistoryResult, HistoryRow, NormalizedMessage } from '@/shared/types.js';

const row = (
  id: string,
  role: 'user' | 'assistant',
  label: string,
  rowSeq?: number,
): HistoryRow => ({
  id,
  sessionId: 'session',
  timestamp: `2026-09-16T10:00:0${id.length}.000Z`,
  provider: 'claude',
  kind: 'text',
  role,
  content: `${label}:${'x'.repeat(2_000)}`,
  ...(rowSeq === undefined ? {} : { rowSeq }),
} as HistoryRow);

const historyOf = (messages: NormalizedMessage[]): FetchHistoryResult => ({
  messages,
  total: messages.length,
  hasMore: false,
  offset: 0,
  limit: null,
});

// Two turns, one row per turn, with a hole where `prepareTranscriptMessages`
// dropped a tool result (rowSeq 2 is missing).
const rowsWithHole = (): HistoryRow[] => [
  row('u1', 'user', 'first question', 0),
  row('a1', 'assistant', 'first answer', 1),
  row('u2', 'user', 'second question', 3),
  row('a2', 'assistant', 'second answer', 4),
];

test('turn pages report rowSeq bounds and keep a fold hole visible', () => {
  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 100_000,
  });

  assert.deepEqual(page.pageInfo && {
    startSeq: page.pageInfo.startSeq,
    endSeq: page.pageInfo.endSeq,
  }, { startSeq: 0, endSeq: 5 });
});

test('a cursor survives an append and keeps reporting the pinned total', () => {
  const rows = rowsWithHole();
  const first = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 4_500,
  });
  assert.ok(first.pageInfo?.nextCursor);

  rows.push(row('u3', 'user', 'third question', 5), row('a3', 'assistant', 'third answer', 6));
  const second = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 4_500,
    cursor: first.pageInfo!.nextCursor!,
  });

  assert.deepEqual(second.messages.map((message) => message.id), ['u1', 'a1']);
  assert.equal(second.total, 4, 'the pinned read is what a continuation page reports');
  assert.equal(second.pageInfo?.snapshotVersion, first.pageInfo?.snapshotVersion);
  assert.notEqual(second.pageInfo?.headVersion, first.pageInfo?.headVersion);
});

test('a cursor stops working when a row before its boundary is rewritten', () => {
  const rows = rowsWithHole();
  const first = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 4_500,
  });
  assert.ok(first.pageInfo?.nextCursor);

  rows[1] = { ...rows[1]!, content: 'first answer replaced' };

  assert.throws(
    () => paginateHistoryByTurn({
      sessionId: 'session',
      history: historyOf(rows),
      byteBudget: 4_500,
      cursor: first.pageInfo!.nextCursor!,
    }),
    (error: unknown) => (error as { code?: string }).code === 'STALE_HISTORY_CURSOR',
  );
});

test('the cursor is opaque but decodes to the rowSeq coordinate it was cut at', () => {
  const first = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
  });

  const decoded = decodeHistoryCursor(first.pageInfo!.nextCursor!, 'session');
  assert.equal(decoded.v, 2);
  // The tail page holds the second turn (rowSeq 3 and 4); the cursor points at
  // the first row of the next older page, which is rowSeq 3.
  assert.equal(decoded.rowSeq, 3);
  assert.equal(decoded.n, 5);
  assert.equal(decoded.direction, 'older');
});

test('readers that do not number their output still carry rowSeq on every page', () => {
  const unnumbered = [
    row('u1', 'user', 'first question'),
    row('a1', 'assistant', 'first answer'),
    row('u2', 'user', 'second question'),
    row('a2', 'assistant', 'second answer'),
  ];

  const page = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(unnumbered),
    byteBudget: 4_500,
  });

  assert.deepEqual(
    page.messages.map((message) => (message as HistoryRow).rowSeq),
    [2, 3],
  );
  assert.equal(page.pageInfo?.startSeq, 2);
  assert.equal(page.pageInfo?.endSeq, 4);
});

test('a seek by rowSeq opens the window around that row and reports the target', () => {
  const page = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
    seek: { seq: 1 },
  });

  assert.deepEqual(page.messages.map((message) => message.id), ['u1', 'a1']);
  assert.equal(page.pageInfo?.targetSeq, 1);
  assert.equal(page.pageInfo?.startSeq, 0);
  // The fold hole at rowSeq 2 means the first row after this page is rowSeq 3.
  assert.equal(page.pageInfo?.endSeq, 3);
  assert.ok(page.pageInfo?.newerCursor);
});

test('a seek into a fold hole lands on the nearest surviving row', () => {
  const page = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
    seek: { seq: 2 },
  });

  assert.deepEqual(page.messages.map((message) => message.id), ['u2', 'a2']);
  assert.equal(page.pageInfo?.targetSeq, 3);
});

test('a seek by rowSeq wins over a locator that points elsewhere', () => {
  const page = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
    seek: { seq: 0, transcriptAnchorId: 'a2', snippet: 'second answer' },
  });

  assert.deepEqual(page.messages.map((message) => message.id), ['u1', 'a1']);
  assert.equal(page.pageInfo?.targetSeq, 0);
});

// Five turns, two rows each, so a window can be checked against Turn
// boundaries on both sides of its target.
const fiveTurns = (): HistoryRow[] => Array.from({ length: 5 }, (_, turn) => [
  row(`u${turn + 1}`, 'user', `question ${turn + 1}`, turn * 2),
  row(`a${turn + 1}`, 'assistant', `answer ${turn + 1}`, turn * 2 + 1),
]).flat();

test('a seek includes the requested Turns above and below the hit', () => {
  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(fiveTurns()),
    byteBudget: 100_000,
    // rowSeq 5 is a3, inside the third Turn.
    seek: { seq: 5, beforeTurns: 1, afterTurns: 1 },
  });

  assert.deepEqual(
    page.messages.map((message) => message.id),
    ['u2', 'a2', 'u3', 'a3', 'u4', 'a4'],
  );
  assert.equal(page.pageInfo?.targetSeq, 5);
  assert.equal(page.pageInfo?.startSeq, 2);
  assert.equal(page.pageInfo?.endSeq, 8);
  assert.ok(page.pageInfo?.nextCursor, 'older continuation should be available');
  assert.ok(page.pageInfo?.newerCursor, 'newer continuation should be available');
});

test('a seek keeps the target Turn when the budget cannot fit its neighbours', () => {
  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(fiveTurns()),
    byteBudget: 4_500,
    seek: { seq: 5, beforeTurns: 1, afterTurns: 1 },
  });

  assert.deepEqual(page.messages.map((message) => message.id), ['u3', 'a3']);
  assert.equal(page.pageInfo?.startSeq, 4);
  assert.equal(page.pageInfo?.endSeq, 6);
});

test('a single prompt between oversized Turns gets contiguous context and both continuations', () => {
  const messages = Array.from({ length: 11 }, (_, i) =>
    row(String(i), [0, 5, 6].includes(i) ? 'user' : 'assistant', 'message', i));
  const input = { sessionId: 'session', history: historyOf(messages), byteBudget: 12_000 };
  const page = paginateHistoryByTurn({
    ...input,
    seek: { seq: 5, beforeTurns: 2, afterTurns: 1 },
  });

  assert.deepEqual(page.messages.map((m) => m.id), ['3', '4', '5', '6', '7']);
  assert.equal(page.pageInfo?.targetSeq, 5);
  assert.deepEqual(page.pageInfo?.partial, { older: true, newer: true });
  const older = paginateHistoryByTurn({ ...input, cursor: page.pageInfo!.nextCursor! });
  const newer = paginateHistoryByTurn({ ...input, cursor: page.pageInfo!.newerCursor! });
  assert.deepEqual([...older.messages, ...page.messages, ...newer.messages], messages);
});

test('partial context never starts on a detached tool result or crosses a zero Turn limit', () => {
  const messages: HistoryRow[] = [
    row('q', 'user', 'previous', 0),
    { ...row('call', 'assistant', 'tool', 1), kind: 'tool_use', toolId: 'tool' },
    { ...row('result', 'user', 'output', 2), kind: 'tool_result', toolId: 'tool' },
    row('hit', 'user', 'target', 3),
    row('next', 'user', 'next', 4),
  ];
  const seek = (byteBudget: number) => paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(messages),
    byteBudget,
    seek: { seq: 3, beforeTurns: 1, afterTurns: 0 },
  }).messages.map((m) => m.id);

  assert.deepEqual(seek(4_500), ['hit']);
  assert.deepEqual(seek(7_000), ['call', 'result', 'hit']);
});

test('an oversized seek never expands onto a detached tool result', () => {
  const messages: HistoryRow[] = [
    row('q', 'user', 'previous', 0),
    { ...row('call', 'assistant', 'tool call', 1), kind: 'tool_use', toolId: 'tool' },
    { ...row('result', 'user', 'tool output', 2), kind: 'tool_result', toolId: 'tool' },
    row('hit', 'assistant', 'target', 3),
    row('next', 'assistant', 'after', 4),
  ];
  const seek = (byteBudget: number) => paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(messages),
    byteBudget,
    seek: { seq: 3, beforeTurns: 1, afterTurns: 0 },
  }).messages.map((message) => message.id);

  // The pair cannot fit beside the hit, so taking only the result would leave
  // it detached from its tool call and unrenderable.
  assert.deepEqual(seek(7_000), ['hit', 'next']);
  assert.deepEqual(seek(9_000), ['call', 'result', 'hit', 'next']);
});

test('an oversized seek leaves rows on both sides of the hit', () => {
  // One Turn that cannot fit: the page has to cut inside it, and the cut must
  // not spend everything after the hit (or before it) or the row can never be
  // centred.
  const messages = Array.from({ length: 21 }, (_, index) => row(
    `m${index}`,
    index === 0 ? 'user' : 'assistant',
    `line ${index}`,
    index,
  ));

  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(messages),
    byteBudget: 12_000,
    seek: { seq: 10 },
  });

  assert.deepEqual(page.messages.map((message) => message.id), ['m8', 'm9', 'm10', 'm11', 'm12']);
  assert.ok(page.pageInfo?.partial.older, 'the cut start is inside the Turn');
  assert.ok(page.pageInfo?.partial.newer, 'the cut end is inside the Turn');
});

test('a hit on an oversized Turn first row borrows rows from the Turn above', () => {
  // Turn 2 cannot fit, and the hit is its opening prompt: the only rows that
  // can sit above it live in the previous Turn. Without them the client has
  // nothing to scroll past and the hit stays pinned to the top of the page.
  const messages = [
    row('p1', 'user', 'previous question', 0),
    row('p2', 'assistant', 'previous answer', 1),
    row('p3', 'assistant', 'previous follow-up', 2),
    row('u2', 'user', 'the hit', 3),
    ...Array.from({ length: 10 }, (_, index) => row(`m${index}`, 'assistant', `line ${index}`, index + 4)),
  ];

  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(messages),
    byteBudget: 12_000,
    seek: { seq: 3, beforeTurns: 1, afterTurns: 0 },
  });

  const ids = page.messages.map((message) => message.id);
  const hitIndex = ids.indexOf('u2');
  assert.ok(hitIndex > 0, `rows above the hit: ${ids.join(',')}`);
  assert.ok(hitIndex < ids.length - 1, 'rows below the hit');
  assert.equal(page.pageInfo?.targetSeq, 3);
});

test('a hit on an oversized Turn last row borrows rows from the Turn below', () => {
  // The mirror case: the hit closes an oversized Turn, so the rows below it
  // have to come from the next Turn.
  const messages = [
    row('u1', 'user', 'opening question', 0),
    ...Array.from({ length: 10 }, (_, index) => row(`m${index}`, 'assistant', `line ${index}`, index + 1)),
    row('u2', 'user', 'next question', 11),
    row('a2', 'assistant', 'next answer', 12),
  ];

  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(messages),
    byteBudget: 12_000,
    seek: { seq: 10, beforeTurns: 0, afterTurns: 1 },
  });

  const ids = page.messages.map((message) => message.id);
  const hitIndex = ids.indexOf('m9');
  assert.ok(hitIndex > 0, 'rows above the hit');
  assert.ok(hitIndex < ids.length - 1, `rows below the hit: ${ids.join(',')}`);
  assert.equal(page.pageInfo?.targetSeq, 10);
});

test('an oversized seek keeps the row beside the hit even when it alone overruns the budget', () => {
  // The row after the hit is 8 KB against a ~7 KB side budget. Skipping it
  // would leave the hit with nothing below to scroll past, so the page could
  // never centre it.
  const sized = (id: string, bytes: number, rowSeq: number): HistoryRow => ({
    ...row(id, 'assistant', '', rowSeq),
    content: 'y'.repeat(bytes),
  });
  const messages = [
    row('p1', 'user', 'previous question', 0),
    row('p2', 'assistant', 'previous answer', 1),
    row('u2', 'user', 'the hit', 2),
    sized('big', 8_000, 3),
    ...Array.from({ length: 4 }, (_, index) => row(`m${index}`, 'assistant', `line ${index}`, index + 4)),
  ];

  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(messages),
    byteBudget: 12_000,
    seek: { seq: 2, beforeTurns: 0, afterTurns: 0 },
  });

  assert.deepEqual(page.messages.map((message) => message.id), ['u2', 'big']);
});

test('an oversized seek without neighbours stays inside its Turn', () => {
  const messages = [
    row('p1', 'user', 'previous question', 0),
    row('p2', 'assistant', 'previous answer', 1),
    row('u2', 'user', 'the hit', 2),
    ...Array.from({ length: 10 }, (_, index) => row(`m${index}`, 'assistant', `line ${index}`, index + 3)),
  ];

  const page = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(messages),
    byteBudget: 12_000,
    seek: { seq: 2, beforeTurns: 0, afterTurns: 0 },
  });

  assert.equal(page.messages[0]?.id, 'u2', 'an explicit zero keeps the window Turn-local');
  assert.equal(page.pageInfo?.startSeq, 2);
  assert.equal(page.pageInfo?.partial.older, false);
});

test('a seek past the last row is not found', () => {  assert.throws(
    () => paginateHistoryByCursor({
      sessionId: 'session',
      history: historyOf(rowsWithHole()),
      byteBudget: 4_500,
      seek: { seq: 99 },
    }),
    (error: unknown) => (error as { code?: string }).code === 'HISTORY_SEEK_TARGET_NOT_FOUND',
  );
});

test('cursor mode opens on the tail and says which directions have more', () => {
  const page = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
  });

  assert.equal(page.pageInfo?.mode, 'cursor');
  assert.equal(page.pageInfo?.hasOlder, true);
  assert.equal(page.pageInfo?.hasNewer, false);
  assert.equal(page.pageInfo?.reset, undefined);
  assert.ok(page.pageInfo?.nextCursor);
  assert.deepEqual(page.messages.map((message) => message.id), ['u2', 'a2']);
});

test('cursor mode flags newer rows on an older page without leaving the snapshot', () => {
  const first = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
  });
  const older = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
    cursor: first.pageInfo!.nextCursor!,
  });

  assert.deepEqual(older.messages.map((message) => message.id), ['u1', 'a1']);
  assert.equal(older.pageInfo?.hasOlder, false);
  assert.equal(older.pageInfo?.hasNewer, true);
  assert.ok(older.pageInfo?.newerCursor);
});

test('cursor mode turns a stale cursor into a fresh tail instead of an error', () => {
  const rows = rowsWithHole();
  const first = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 4_500,
  });

  rows[1] = { ...rows[1]!, content: 'first answer replaced' };

  // Same input that throws STALE_HISTORY_CURSOR in turn mode.
  assert.throws(
    () => paginateHistoryByTurn({
      sessionId: 'session',
      history: historyOf(rows),
      byteBudget: 4_500,
      cursor: first.pageInfo!.nextCursor!,
    }),
    (error: unknown) => (error as { code?: string }).code === 'STALE_HISTORY_CURSOR',
  );

  const reset = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 4_500,
    cursor: first.pageInfo!.nextCursor!,
  });

  assert.equal(reset.pageInfo?.reset, true);
  assert.equal(reset.pageInfo?.mode, 'cursor');
  assert.deepEqual(reset.messages.map((message) => message.id), ['u2', 'a2']);
});

test('cursor mode still rejects a cursor that is malformed or from another session', () => {
  const first = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rowsWithHole()),
    byteBudget: 4_500,
  });

  assert.throws(
    () => paginateHistoryByCursor({
      sessionId: 'session',
      history: historyOf(rowsWithHole()),
      byteBudget: 4_500,
      cursor: 'not-a-cursor',
    }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_HISTORY_CURSOR',
  );

  assert.throws(
    () => paginateHistoryByCursor({
      sessionId: 'other-session',
      history: historyOf(rowsWithHole()),
      byteBudget: 4_500,
      cursor: first.pageInfo!.nextCursor!,
    }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_HISTORY_CURSOR',
  );
});

test('lineage ignores appends but follows a rewrite of the first row', () => {
  const rows = rowsWithHole();
  const lineage = createHistoryLineage(rows);
  const head = createHistoryHeadVersion(rows);

  rows.push(row('u3', 'user', 'third question', 5));
  assert.equal(createHistoryLineage(rows), lineage, 'appends keep the lineage');
  assert.notEqual(createHistoryHeadVersion(rows), head, 'appends move the head version');

  rows[0] = { ...rows[0]!, content: 'rewritten opening' };
  assert.notEqual(createHistoryLineage(rows), lineage, 'a rewritten head is a different lineage');
});

// Ten two-row Turns, sized so each page holds exactly one Turn.
const tenTurns = (): HistoryRow[] => Array.from({ length: 10 }, (_, turn) => [
  row(`u${turn}`, 'user', `question ${turn}`, turn * 2),
  row(`a${turn}`, 'assistant', `answer ${turn}`, turn * 2 + 1),
]).flat();

test('turns and cursor modes cut identical windows out of the same transcript', () => {
  const turns = paginateHistoryByTurn({
    sessionId: 'session',
    history: historyOf(tenTurns()),
    byteBudget: 7_000,
  });
  const cursor = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(tenTurns()),
    byteBudget: 7_000,
  });

  assert.deepEqual(cursor.messages, turns.messages);
  assert.deepEqual(
    {
      total: cursor.total,
      hasMore: cursor.hasMore,
      offset: cursor.offset,
      startSeq: cursor.pageInfo?.startSeq,
      endSeq: cursor.pageInfo?.endSeq,
      nextCursor: cursor.pageInfo?.nextCursor,
      newerCursor: cursor.pageInfo?.newerCursor,
    },
    {
      total: turns.total,
      hasMore: turns.hasMore,
      offset: turns.offset,
      startSeq: turns.pageInfo?.startSeq,
      endSeq: turns.pageInfo?.endSeq,
      nextCursor: turns.pageInfo?.nextCursor,
      newerCursor: turns.pageInfo?.newerCursor,
    },
  );
});

test('paging older to exhaustion returns every row once, in order', () => {
  const rows = tenTurns();
  const seen: Array<string | undefined> = [];
  let cursor: string | undefined;
  // A guard keeps a broken chain from looping forever instead of failing.
  for (let page = 0; page < 20; page += 1) {
    const result = paginateHistoryByCursor({
      sessionId: 'session',
      history: historyOf(rows),
      byteBudget: 7_000,
      cursor,
    });
    seen.unshift(...result.messages.map((message) => message.id));
    cursor = result.pageInfo?.nextCursor ?? undefined;
    if (!cursor) break;
  }

  assert.deepEqual(seen, rows.map((entry) => entry.id));
});

test('paging newer from an older page returns the same rows the older walk skipped', () => {
  const rows = tenTurns();
  const tail = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 7_000,
  });
  const older = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 7_000,
    cursor: tail.pageInfo!.nextCursor!,
  });

  const back = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 7_000,
    cursor: older.pageInfo!.newerCursor!,
  });

  assert.deepEqual(back.messages.map((message) => message.id), tail.messages.map((message) => message.id));
  assert.equal(back.pageInfo?.hasNewer, false);
});

test('regenerated ids, timestamps and tool results do not stale a cursor', () => {
  const rows = rowsWithHole();
  const tail = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 4_500,
  });

  // Some adapters rebuild these on every read: Cursor derives timestamps from
  // Date.now(), and tool results are backfilled after the rows exist.
  for (const [index, entry] of rows.entries()) {
    entry.id = `regenerated-${index}`;
    entry.timestamp = new Date(Date.UTC(2026, 8, 17, 0, 0, index)).toISOString();
    entry.toolResult = { content: `backfilled ${index}` };
  }

  const older = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 4_500,
    cursor: tail.pageInfo!.nextCursor!,
  });

  assert.deepEqual(
    older.messages.map((message) => (message as HistoryRow).rowSeq),
    [0, 1],
  );
  assert.equal(older.pageInfo?.reset, undefined);
});

test('a truncated transcript resets the cursor instead of returning a stitched page', () => {
  const rows = tenTurns();
  const tail = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(rows),
    byteBudget: 7_000,
  });

  const truncated = rows.slice(0, 6);
  const reset = paginateHistoryByCursor({
    sessionId: 'session',
    history: historyOf(truncated),
    byteBudget: 7_000,
    cursor: tail.pageInfo!.nextCursor!,
  });

  assert.equal(reset.pageInfo?.reset, true);
  assert.deepEqual(reset.messages.map((message) => message.id), ['u2', 'a2']);
});

test('an unbounded read past its byte cap is refused with the measured size', () => {
  const messages = [row('u1', 'user', 'question'), row('a1', 'assistant', 'answer')];
  const bytes = messages.reduce(
    (total, message) => total + Buffer.byteLength(JSON.stringify(message), 'utf8'),
    0,
  );

  // The cap is inclusive: exactly the payload's size still travels, one byte
  // less refuses, and the refusal names both numbers so a client can explain
  // itself.
  assert.doesNotThrow(() => assertHistoryWithinByteLimit(messages, bytes));
  assert.throws(
    () => assertHistoryWithinByteLimit(messages, bytes - 1),
    (error: unknown) => {
      const refusal = error as {
        code?: string;
        statusCode?: number;
        details?: { bytes?: number; maxBytes?: number };
      };
      assert.equal(refusal.code, 'HISTORY_TOO_LARGE');
      assert.equal(refusal.statusCode, 413);
      assert.equal(refusal.details?.bytes, bytes);
      assert.equal(refusal.details?.maxBytes, bytes - 1);
      return true;
    },
  );
});
