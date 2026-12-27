import type { FetchHistoryResult, HistorySeekTarget, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
import {
  createHistoryHeadVersion,
  createHistoryLineage,
  createHistoryPrefixHash,
  decodeHistoryCursor,
  encodeHistoryCursor,
  ensureRowSequence,
  historyRowCount,
  indexAtRowSeq,
  rowSeqAt,
} from '@/modules/providers/services/history-cursor.service.js';

type PaginateHistoryByTurnInput = {
  sessionId: string;
  history: FetchHistoryResult;
  byteBudget: number;
  cursor?: string;
  seek?: HistorySeekTarget;
};

function isVisibleUserTurnStart(message: NormalizedMessage): boolean {
  return message.kind === 'text' && message.role === 'user' && !message.isLocalCommand;
}

function findTurnStartBefore(messages: NormalizedMessage[], endExclusive: number): number {
  for (let index = endExclusive - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isVisibleUserTurnStart(message)) return index;
  }
  return 0;
}

function findTurnEndAfter(messages: NormalizedMessage[], startInclusive: number): number {
  for (let index = startInclusive + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message && isVisibleUserTurnStart(message)) return index;
  }
  return messages.length;
}

function normalizeSeekSnippet(value: string): string {
  return value.replace(/^\.{3}/, '').replace(/\.{3}$/, '').trim().slice(0, 80).toLowerCase();
}

function searchableMessageText(message: NormalizedMessage): string {
  return [message.displayText, message.content, message.toolInput, message.toolResult]
    .map((value) => typeof value === 'string' ? value : value ? JSON.stringify(value) : '')
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

function findSeekIndex(messages: NormalizedMessage[], seek: HistorySeekTarget): number {
  // `seq` is the rowSeq the index row was handed out with, so it resolves by
  // position instead of by content. It stays valid across appends, and a hole
  // left by folding resolves to the nearest surviving row after it.
  if (seek.seq !== undefined) {
    const seqIndex = indexAtRowSeq(messages, seek.seq);
    if (seqIndex < messages.length) return seqIndex;
    throw new AppError('The requested history position was not found.', {
      code: 'HISTORY_SEEK_TARGET_NOT_FOUND',
      statusCode: 404,
    });
  }

  if (seek.transcriptAnchorId) {
    const anchorIndex = messages.findIndex(
      (message) => message.transcriptAnchorId === seek.transcriptAnchorId,
    );
    if (anchorIndex >= 0) return anchorIndex;
  }

  if (seek.snippet) {
    const snippet = normalizeSeekSnippet(seek.snippet);
    if (snippet.length >= 10) {
      const snippetIndex = messages.findIndex(
        (message) => searchableMessageText(message).includes(snippet),
      );
      if (snippetIndex >= 0) return snippetIndex;
    }
  }

  if (seek.timestamp) {
    const exactTimestampIndex = messages.findIndex(
      (message) => String(message.timestamp) === seek.timestamp,
    );
    if (exactTimestampIndex >= 0) return exactTimestampIndex;
  }

  if (seek.timestamp) {
    const targetTime = Date.parse(seek.timestamp);
    if (Number.isFinite(targetTime)) {
      let closestIndex = -1;
      let closestDistance = Infinity;
      for (const [index, message] of messages.entries()) {
        const messageTime = Date.parse(String(message.timestamp));
        const distance = Math.abs(messageTime - targetTime);
        if (Number.isFinite(distance) && distance < closestDistance) {
          closestIndex = index;
          closestDistance = distance;
        }
      }
      if (closestIndex >= 0) return closestIndex;
    }
  }

  throw new AppError('The requested history position was not found.', {
    code: 'HISTORY_SEEK_TARGET_NOT_FOUND',
    statusCode: 404,
  });
}

function serializedBytes(messages: NormalizedMessage[], start: number, end: number): number {
  let bytes = 0;
  for (let index = start; index < end; index += 1) {
    bytes += Buffer.byteLength(JSON.stringify(messages[index]), 'utf8');
  }
  return bytes;
}

/**
 * Refuses an unbounded history read that would exceed the byte cap the caller
 * asked for.
 *
 * The same per-row serialized accounting the paged readers budget against is
 * used here, so the cap measures what the client would actually receive and
 * parse. Throwing instead of trimming is deliberate: a rows-mode page carries
 * an offset from the start of the transcript, so a tail-truncated reply could
 * not be paginated further without a second contract.
 */
export function assertHistoryWithinByteLimit(
  messages: NormalizedMessage[],
  maxBytes: number,
): void {
  const bytes = serializedBytes(messages, 0, messages.length);
  if (bytes > maxBytes) {
    throw new AppError('The session history is larger than the client can hold.', {
      code: 'HISTORY_TOO_LARGE',
      statusCode: 413,
      details: { bytes, maxBytes },
    });
  }
}

function findSeekWindowStart(
  messages: NormalizedMessage[],
  seekIndex: number,
  turnStart: number,
): number {
  const target = messages[seekIndex];
  if (target?.kind !== 'tool_result' || !target.toolId) return seekIndex;

  for (let index = seekIndex - 1; index >= turnStart; index -= 1) {
    const candidate = messages[index];
    if (candidate?.kind === 'tool_use' && candidate.toolId === target.toolId) {
      return index;
    }
  }
  return seekIndex;
}

// Grow a contiguous page from a complete set of Turns or from an oversized
// Turn's hit. Only the latter may exceed the budget for immediately adjacent rows.
function expandSeekWindow(
  messages: NormalizedMessage[],
  initial: { start: number; endExclusive: number; pageBytes: number },
  turnStart: number,
  turnEnd: number,
  beforeTurns: number,
  afterTurns: number,
  byteBudget: number,
  oversizedHit?: number,
): { start: number; endExclusive: number; pageBytes: number } {
  let { start, endExclusive, pageBytes } = initial;

  // Give each side half of the remaining budget before either may spend what
  // is left. One side alone must not empty the page: a hit that has no row
  // above (or below) it cannot be centred, and that is the whole point of a
  // seek window. The trailing pass returns the unused half when the leading
  // side ran out of rows.
  const halfBudget = pageBytes + Math.max(0, byteBudget - pageBytes) / 2;

  // Rows inside the target Turn are used first. When one side has none left —
  // the hit is the Turn's first or last row — the same side may borrow from the
  // neighbouring Turns so it still has content to scroll past; otherwise the
  // client can only pin the hit to that edge of the page. Neighbours are taken
  // row by row from the edge facing the hit, so an oversized neighbour only
  // contributes what the budget allows.
  let beforeBoundary = turnStart;
  let beforeTurnsLeft = beforeTurns;
  let afterBoundary = turnEnd;
  let afterTurnsLeft = afterTurns;
  let beforeTakenRows = 0;
  let afterTakenRows = 0;
  // A paired tool-use already fills the row above the hit, so that side gets
  // no free row; the trailing side gets one unless it is the hit itself.
  const aboveRowIsFree = start === oversizedHit;

  const takeAfter = (limit: number) => {
    while (endExclusive < messages.length) {
      if (endExclusive === afterBoundary) {
        if (afterTurnsLeft <= 0) return;
        afterTurnsLeft -= 1;
        afterBoundary = findTurnEndAfter(messages, afterBoundary);
      }
      const messageBytes = serializedBytes(messages, endExclusive, endExclusive + 1);
      const rowIsFree = oversizedHit !== undefined && afterTakenRows === 0;
      if (!rowIsFree && pageBytes + messageBytes > limit) return;
      endExclusive += 1;
      pageBytes += messageBytes;
      afterTakenRows += 1;
    }
  };
  const takeBefore = (limit: number) => {
    while (start > 0) {
      if (start === beforeBoundary) {
        if (beforeTurnsLeft <= 0) return;
        beforeTurnsLeft -= 1;
        beforeBoundary = findTurnStartBefore(messages, beforeBoundary);
      }
      // Do not start a partial neighbour on a result without its tool call.
      // The oversized hit's first adjacent row may overrun the budget, but a
      // tool pair counts as two messages, so it stays budget-checked.
      const nextStart = findSeekWindowStart(messages, start - 1, beforeBoundary);
      const addedRows = start - nextStart;
      const messageBytes = serializedBytes(messages, nextStart, start);
      const rowIsFree = aboveRowIsFree && beforeTakenRows === 0 && addedRows === 1;
      if (!rowIsFree && pageBytes + messageBytes > limit) return;
      start = nextStart;
      pageBytes += messageBytes;
      beforeTakenRows += addedRows;
    }
  };

  // Context after the hit usually carries the answer that follows a prompt.
  takeAfter(halfBudget);
  takeBefore(byteBudget);
  takeAfter(byteBudget);

  return { start, endExclusive, pageBytes };
}

/**
 * Builds a seek page that keeps the hit's Turn whole and adds up to the
 * requested number of neighbouring Turns on each side. Content on both sides
 * is what lets the client centre the hit row instead of leaving it at the
 * page's edge. The target Turn is always kept; neighbours are best-effort
 * within the byte budget, so a page never grows past one budget just for
 * context.
 */
function createSeekTurnWindow(
  messages: NormalizedMessage[],
  turnStart: number,
  turnEnd: number,
  beforeTurns: number,
  afterTurns: number,
  byteBudget: number,
): { start: number; endExclusive: number; pageBytes: number } {
  let start = turnStart;
  let endExclusive = turnEnd;
  let pageBytes = serializedBytes(messages, start, endExclusive);

  // Each side gets half of what the target Turn leaves before either may
  // spend the rest, so one large neighbour cannot starve the other side and
  // pin the hit to the page's edge. Whatever the first side does not use is
  // available to the second.
  const halfBudget = pageBytes + Math.max(0, byteBudget - pageBytes) / 2;
  let beforeTaken = 0;
  let afterTaken = 0;
  const takeBefore = (limit: number) => {
    while (beforeTaken < beforeTurns && start > 0) {
      const previousStart = findTurnStartBefore(messages, start);
      const turnBytes = serializedBytes(messages, previousStart, start);
      if (pageBytes + turnBytes > limit) return;
      start = previousStart;
      pageBytes += turnBytes;
      beforeTaken += 1;
    }
  };
  const takeAfter = (limit: number) => {
    while (afterTaken < afterTurns && endExclusive < messages.length) {
      const nextEnd = findTurnEndAfter(messages, endExclusive);
      const turnBytes = serializedBytes(messages, endExclusive, nextEnd);
      if (pageBytes + turnBytes > limit) return;
      endExclusive = nextEnd;
      pageBytes += turnBytes;
      afterTaken += 1;
    }
  };

  takeBefore(halfBudget);
  takeAfter(byteBudget);
  takeBefore(byteBudget);

  // Whole neighbours have priority. Spend the remaining bytes on the facing
  // edges of Turns that did not fit, without crossing the requested bounds.
  return expandSeekWindow(
    messages, { start, endExclusive, pageBytes }, start, endExclusive,
    beforeTurns - beforeTaken, afterTurns - afterTaken, byteBudget,
  );
}

type TurnPageCut = {
  page: FetchHistoryResult;
  hasOlder: boolean;
  hasNewer: boolean;
};

/**
 * Cuts one Turn-aligned page out of a normalized transcript.
 *
 * An opaque cursor names a `rowSeq` boundary in the read it was cut from, so
 * later pages survive appends and still address the same rows. Rewrites and
 * truncations are rejected with `STALE_HISTORY_CURSOR`; the lineage, prefix
 * hash and row count are what tell them apart from an append.
 */
function cutTurnPage({
  sessionId,
  history,
  byteBudget,
  cursor,
  seek,
}: PaginateHistoryByTurnInput): TurnPageCut {
  // Pages carry `rowSeq` on every row so the client can address them later;
  // readers that never fold are numbered here, folding readers numbered first.
  const rows = ensureRowSequence(history.messages);
  const rowCount = historyRowCount(rows);
  const lineage = createHistoryLineage(rows);
  // Changes on every append — that is what lets the client ask for a newer page.
  const headVersion = createHistoryHeadVersion(rows);
  const decoded = cursor ? decodeHistoryCursor(cursor, sessionId) : null;

  // A cursor names a rowSeq boundary, so it survives appends. It does not
  // survive the rows it pins being rewritten or removed: the lineage catches a
  // rewrite from the head, the prefix hash catches one anywhere before the
  // boundary, and the row count catches truncation.
  if (
    decoded
    && (
      rowCount < decoded.n
      || decoded.lineage !== lineage
      || decoded.prefixHash !== createHistoryPrefixHash(rows, decoded.rowSeq)
    )
  ) {
    throw new AppError('History changed while this page sequence was being read.', {
      code: 'STALE_HISTORY_CURSOR',
      statusCode: 409,
    });
  }

  // A cursor pins the read it was issued against: rows appended since then are
  // outside every page it pages through, including the `total` it reports.
  const snapshotTotal = decoded ? indexAtRowSeq(rows, decoded.n) : rows.length;
  const snapshotMessages = rows.slice(0, snapshotTotal);
  const snapshotVersion = decoded ? createHistoryHeadVersion(snapshotMessages) : headVersion;
  const boundaryIndex = decoded ? indexAtRowSeq(snapshotMessages, decoded.rowSeq) : null;

  const seekIndex = !decoded && seek ? findSeekIndex(snapshotMessages, seek) : null;
  let start: number;
  let endExclusive: number;
  let pageBytes = 0;

  const seekTurnStart = seekIndex === null
    ? null
    : findTurnStartBefore(snapshotMessages, seekIndex + 1);
  const seekTurnEnd = seekIndex === null
    ? null
    : findTurnEndAfter(snapshotMessages, seekIndex);
  if (seekIndex !== null && seekTurnStart !== null && seekTurnEnd !== null) {
    const before = seek?.beforeTurns ?? 0;
    const after = seek?.afterTurns ?? 0;
    if (serializedBytes(snapshotMessages, seekTurnStart, seekTurnEnd) > byteBudget) {
      // A tool result needs its tool-use row to render even if the pair alone exceeds the budget.
      start = findSeekWindowStart(snapshotMessages, seekIndex, seekTurnStart);
      endExclusive = seekIndex + 1;
      pageBytes = serializedBytes(snapshotMessages, start, endExclusive);
      ({ start, endExclusive, pageBytes } = expandSeekWindow(
        snapshotMessages, { start, endExclusive, pageBytes }, seekTurnStart, seekTurnEnd,
        before, after, byteBudget, seekIndex,
      ));
    } else {
      ({ start, endExclusive, pageBytes } = createSeekTurnWindow(
        snapshotMessages, seekTurnStart, seekTurnEnd, before, after, byteBudget,
      ));
    }
  } else if (decoded?.direction === 'newer' && boundaryIndex !== null) {
    start = boundaryIndex;
    endExclusive = start;
    while (endExclusive < snapshotTotal) {
      const turnEnd = findTurnEndAfter(snapshotMessages, endExclusive);
      const turnBytes = serializedBytes(snapshotMessages, endExclusive, turnEnd);
      if (endExclusive === start && turnBytes > byteBudget) {
        let chunkEnd = endExclusive;
        let chunkBytes = 0;
        while (chunkEnd < turnEnd) {
          const messageBytes = serializedBytes(snapshotMessages, chunkEnd, chunkEnd + 1);
          if (chunkEnd > start && chunkBytes + messageBytes > byteBudget) break;
          chunkEnd += 1;
          chunkBytes += messageBytes;
        }
        endExclusive = chunkEnd;
        pageBytes = chunkBytes;
        break;
      }
      if (endExclusive > start && pageBytes + turnBytes > byteBudget) break;
      endExclusive = turnEnd;
      pageBytes += turnBytes;
      if (endExclusive === snapshotTotal || pageBytes >= byteBudget) break;
    }
  } else {
    endExclusive = boundaryIndex
      ?? (seekIndex === null ? snapshotTotal : findTurnEndAfter(snapshotMessages, seekIndex));
    start = endExclusive;
    while (start > 0) {
      const turnStart = findTurnStartBefore(snapshotMessages, start);
      const turnBytes = serializedBytes(snapshotMessages, turnStart, start);
      if (start === endExclusive && turnBytes > byteBudget) {
        let chunkStart = start;
        let chunkBytes = 0;
        while (chunkStart > turnStart) {
          const messageBytes = serializedBytes(snapshotMessages, chunkStart - 1, chunkStart);
          if (chunkStart < start && chunkBytes + messageBytes > byteBudget) break;
          chunkStart -= 1;
          chunkBytes += messageBytes;
        }
        start = chunkStart;
        pageBytes = chunkBytes;
        break;
      }
      if (start < endExclusive && pageBytes + turnBytes > byteBudget) break;
      start = turnStart;
      pageBytes += turnBytes;
      if (start === 0 || pageBytes >= byteBudget) break;
    }
  }

  const hasMore = start > 0;
  const startSeq = rowSeqAt(snapshotMessages, start);
  const endSeq = rowSeqAt(snapshotMessages, endExclusive);
  // Continuation cursors pin the same snapshot they were issued from, so they
  // keep the original reader count rather than the grown one.
  const snapshotRowCount = historyRowCount(snapshotMessages);
  const nextCursor = hasMore
    ? encodeHistoryCursor({
        v: 2,
        sessionId,
        direction: 'older',
        rowSeq: startSeq,
        n: snapshotRowCount,
        lineage,
        prefixHash: createHistoryPrefixHash(snapshotMessages, startSeq),
      })
    : null;
  const newerCursor = endExclusive < snapshotTotal
    ? encodeHistoryCursor({
        v: 2,
        sessionId,
        direction: 'newer',
        rowSeq: endSeq,
        n: snapshotRowCount,
        lineage,
        prefixHash: createHistoryPrefixHash(snapshotMessages, endSeq),
      })
    : null;

  return {
    page: {
      ...history,
      messages: snapshotMessages.slice(start, endExclusive),
      total: snapshotTotal,
      hasMore,
      offset: snapshotTotal - endExclusive,
      limit: null,
      pageInfo: {
        mode: 'turns',
        // The pinned snapshot's fingerprint: continuation pages from one cursor
        // report the same value even after the transcript gained rows.
        snapshotVersion,
        headVersion,
        lineage,
        startSeq,
        endSeq,
        ...(seekIndex === null ? {} : { targetSeq: rowSeqAt(snapshotMessages, seekIndex) }),
        nextCursor,
        newerCursor,
        partial: {
          older: start > 0 && !isVisibleUserTurnStart(snapshotMessages[start]),
          newer: endExclusive < snapshotTotal
            && !isVisibleUserTurnStart(snapshotMessages[endExclusive]),
        },
      },
    },
    hasOlder: start > 0,
    // Appends land after the pinned snapshot, so "newer exists" is measured
    // against the current read, not the snapshot the page was cut from.
    hasNewer: rowSeqAt(rows, endExclusive) < rowCount,
  };
}

/** Used by sessionsService for `pageMode=turns`: the page plus the Turn paging metadata. */
export function paginateHistoryByTurn(input: PaginateHistoryByTurnInput): FetchHistoryResult {
  return cutTurnPage(input).page;
}

/**
 * Used by sessionsService for `pageMode=cursor`.
 *
 * Same Turn-aligned windows as `paginateHistoryByTurn`, but a stale cursor is
 * a normal state rather than an error: the client is handed a fresh tail page
 * with `reset: true` and must replace what it holds instead of retrying.
 * Invalid cursors still surface as 400.
 */
export function paginateHistoryByCursor(input: PaginateHistoryByTurnInput): FetchHistoryResult {
  let cut: TurnPageCut;
  let reset = false;
  try {
    cut = cutTurnPage(input);
  } catch (error) {
    if ((error as { code?: string }).code !== 'STALE_HISTORY_CURSOR') {
      throw error;
    }
    reset = true;
    cut = cutTurnPage({ ...input, cursor: undefined });
  }

  return {
    ...cut.page,
    pageInfo: {
      ...cut.page.pageInfo!,
      mode: 'cursor',
      hasOlder: cut.hasOlder,
      hasNewer: cut.hasNewer,
      ...(reset ? { reset: true } : {}),
    },
  };
}
