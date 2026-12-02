import { createHash } from 'node:crypto';

import type { HistoryRow, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * The coordinate system history pages are cut in.
 *
 * A row's `rowSeq` is its position in the provider reader's output, numbered
 * before `prepareTranscriptMessages` folds rows away. Folding therefore leaves
 * holes instead of shifting later rows, which is what lets a cursor keep
 * pointing at the same content after the transcript grows.
 *
 * Consumed by `turn-history-pagination.service.ts` today; the cursor page mode
 * (P1) will share the same functions.
 */

type HistoryCursor = {
  v: 2;
  sessionId: string;
  direction: 'older' | 'newer';
  /** Boundary in rowSeq space: the first row not included in the pinned window. */
  rowSeq: number;
  /** Reader row count when the cursor was issued, holes included. */
  n: number;
  /** Fingerprint of the first row; changes when the transcript is rewritten, not appended. */
  lineage: string;
  /** Fingerprint of every row before `rowSeq`; validates the prefix the cursor pages into. */
  prefixHash: string;
};

/**
 * Fields a fingerprint must ignore.
 *
 * `id`/`sessionId` are transport or app identity some adapters regenerate on
 * every read; `timestamp` is synthesized from `Date.now()` by the Cursor
 * adapter; `toolResult` is backfilled after the rows are built. None of them
 * change what a row *is*, and hashing them would make cursors stale for no
 * reason. `rowSeq` is the coordinate itself, not part of the content.
 */
const VOLATILE_ROW_FIELDS = ['id', 'sessionId', 'segmentId', 'timestamp', 'toolResult', 'rowSeq'] as const;

function hashRows(rows: Iterable<NormalizedMessage>): string {
  const hash = createHash('sha256');
  for (const row of rows) {
    const stable: Record<string, unknown> = { ...row };
    for (const field of VOLATILE_ROW_FIELDS) {
      delete stable[field];
    }
    hash.update(JSON.stringify(stable));
    hash.update('\n');
  }
  return hash.digest('base64url').slice(0, 22);
}

const rowSeqOf = (row: NormalizedMessage): number | undefined => (row as Partial<HistoryRow>).rowSeq;

/**
 * Stamps `rowSeq` on rows from a reader that does not number its own output.
 *
 * Readers that fold rows must number before folding, because folding leaves
 * holes; readers that never fold can be numbered by position here. Rows that
 * already carry a `rowSeq` keep it, so a fold hole is never re-closed.
 */
export function ensureRowSequence(rows: NormalizedMessage[]): HistoryRow[] {
  rows.forEach((row, index) => {
    if (rowSeqOf(row) === undefined) {
      (row as HistoryRow).rowSeq = index;
    }
  });
  return rows as HistoryRow[];
}

/** Position of one row in the reader's output; readers that do not number rows fall back to the array index. */
export function rowSeqAt(rows: NormalizedMessage[], index: number): number {
  if (index >= rows.length) {
    return historyRowCount(rows);
  }
  const row = rows[index];
  return row ? rowSeqOf(row) ?? index : index;
}

/** Index of the first row at or after a rowSeq boundary; `rows.length` when the boundary is past the last row. */
export function indexAtRowSeq(rows: NormalizedMessage[], rowSeq: number): number {
  for (let index = 0; index < rows.length; index += 1) {
    if (rowSeqAt(rows, index) >= rowSeq) {
      return index;
    }
  }
  return rows.length;
}

/**
 * One past the highest surviving row's `rowSeq`, holes included.
 *
 * Rows folded away at the tail are not counted — the read no longer carries
 * them. It is the bound a cursor compares against to notice truncation, not an
 * exact pre-fold row count.
 */
export function historyRowCount(rows: NormalizedMessage[]): number {
  const last = rows[rows.length - 1];
  const seq = last ? rowSeqOf(last) : undefined;
  return seq === undefined ? rows.length : seq + 1;
}

/**
 * Fingerprint of the transcript's first row.
 *
 * Appending never changes it; replacing the transcript from the head — a
 * rewind preset that rewrote the opening, a fork swapped into place — does.
 * A cursor pinned at rowSeq 0 has an empty prefix hash, so without this the
 * rewrite would go unnoticed.
 */
export function createHistoryLineage(rows: NormalizedMessage[]): string {
  const first = rows[0];
  return first ? hashRows([first]) : hashRows([]);
}

/** Fingerprint of every row before `boundaryRowSeq`. */
export function createHistoryPrefixHash(rows: NormalizedMessage[], boundaryRowSeq: number): string {
  return hashRows(rows.filter((row, index) => rowSeqAt(rows, index) < boundaryRowSeq));
}

/**
 * Fingerprint of the whole read, holes aside.
 *
 * Appending changes it, which is all `headVersion` has to say: "the tail you
 * have is not the tail that exists now".
 */
export function createHistoryHeadVersion(rows: NormalizedMessage[]): string {
  return hashRows(rows);
}

export function encodeHistoryCursor(cursor: HistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/**
 * Decodes a cursor issued by `encodeHistoryCursor`.
 *
 * Shape checks only — lineage/prefixHash validation needs the transcript and
 * happens where the page is cut. A malformed cursor is a client error (400),
 * not a staleness signal.
 */
export function decodeHistoryCursor(value: string, sessionId: string): HistoryCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<HistoryCursor>;
    if (
      parsed.v !== 2
      || parsed.sessionId !== sessionId
      || (parsed.direction !== 'older' && parsed.direction !== 'newer')
      || !Number.isInteger(parsed.rowSeq)
      || !Number.isInteger(parsed.n)
      || typeof parsed.lineage !== 'string'
      || typeof parsed.prefixHash !== 'string'
      || parsed.rowSeq! < 0
      || parsed.n! < 0
      || parsed.rowSeq! > parsed.n!
      // The server only issues a newer cursor strictly inside the read; a
      // boundary at the reader count is a fabricated shape that would page
      // past the end.
      || (parsed.direction === 'newer' && parsed.rowSeq === parsed.n)
    ) {
      throw new Error('invalid cursor shape');
    }
    return parsed as HistoryCursor;
  } catch {
    throw new AppError('History cursor is invalid.', {
      code: 'INVALID_HISTORY_CURSOR',
      statusCode: 400,
    });
  }
}
