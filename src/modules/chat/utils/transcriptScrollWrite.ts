/**
 * P3 3a: every programmatic write to the transcript viewport goes through here.
 *
 * This stage only centralises the write and records the last few targets per
 * container, so a later stage can attribute a `scroll` sample to the write that
 * caused it. Guards, read-backs and ownership decisions stay with the callers;
 * changing any of them would not be a behaviour-preserving move.
 */

export type TranscriptScrollWriteSource =
  | 'follow'
  | 'anchorSettle'
  | 'restoreCommit'
  | 'restoreAnchor'
  | 'restoreTail'
  | 'restoreHeight'
  | 'boundaryWheel'
  | 'initialScroll'
  | 'jumpLanding'
  | 'revealLanding'
  | 'headerLanding'
  | 'tabReactivate'
  | 'lazyRowAnchor'
  | 'lazyRowCommit'
  | 'bottomEdge';

export type TranscriptScrollWrite = {
  /** The code path that owns this write; names match the diagnostics tags. */
  readonly source: TranscriptScrollWriteSource;
  /** The offset the caller wants; the browser may clamp it. */
  readonly target: number;
};

export type RecordedTranscriptScrollWrite = TranscriptScrollWrite & {
  /** Monotonic across all containers, so two writes can be ordered. */
  readonly sequence: number;
};

const RECENT_WRITE_LIMIT = 8;
const EMPTY_WRITES: readonly RecordedTranscriptScrollWrite[] = [];

const recentWritesByContainer = new WeakMap<HTMLElement, RecordedTranscriptScrollWrite[]>();
let nextSequence = 1;

/**
 * Writes the transcript viewport and remembers the target. Callers still call
 * `noteScrollWrite` themselves, because its event order relative to the
 * surrounding diagnostics is part of what the reports read.
 */
export function writeTranscriptScroll(
  container: HTMLElement,
  write: TranscriptScrollWrite,
): void {
  container.scrollTop = write.target;
  const recent = recentWritesByContainer.get(container);
  if (recent) {
    recent.push({ ...write, sequence: nextSequence });
    if (recent.length > RECENT_WRITE_LIMIT) recent.shift();
  } else {
    recentWritesByContainer.set(container, [{ ...write, sequence: nextSequence }]);
  }
  nextSequence += 1;
}

/** The last writes to this container, oldest first. */
export function readRecentTranscriptScrollWrites(
  container: HTMLElement,
): readonly RecordedTranscriptScrollWrite[] {
  return recentWritesByContainer.get(container) ?? EMPTY_WRITES;
}
