/**
 * P3 3b: the older-history pager's request lifecycle.
 *
 * The pager used to rely on `topLoadLockRef` plus "the request returned zero
 * rows, try again on the next scroll", which cannot tell a server that has
 * nothing more from one that keeps answering with nothing. Here a request owns
 * a `progressKey` — a snapshot of the loaded range — and only a changed key
 * counts as progress. No progress means `failed`, and only a new reader gesture
 * (`rearm`) can start another request.
 *
 * `settling` is not modelled yet: its only consumer is the underfilled-fill
 * decision that runs after layout, and that path is not part of this stage.
 */

export type HistoryStartPageStatus = 'dormant' | 'ready' | 'loading' | 'failed';

export type HistoryStartPageState = {
  readonly status: HistoryStartPageStatus;
  readonly requestKey: string | null;
};

export type HistoryStartPageOutcome = {
  /** The key captured before the request. */
  readonly requestedKey: string;
  /** The key after the page landed. */
  readonly progressKey: string;
  readonly hasOlderHistory: boolean;
};

/** The slot fields the progress key is derived from. */
export type HistoryStartPageSlot = {
  readonly hasMore: boolean;
  readonly offset: number;
  readonly turnPageInfo: {
    readonly nextCursor: string | null;
    readonly startSeq?: number;
    readonly endSeq?: number;
  } | null;
};

const READY: HistoryStartPageState = { status: 'ready', requestKey: null };
const DORMANT: HistoryStartPageState = { status: 'dormant', requestKey: null };

/**
 * Identifies the loaded range closely enough that any applied page changes it:
 * rows, cursor, bounds, and whether older history remains.
 */
export function historyStartProgressKey(
  sessionId: string,
  slot: HistoryStartPageSlot,
): string {
  const page = slot.turnPageInfo;
  return [
    sessionId,
    page?.startSeq ?? 'x',
    page?.endSeq ?? 'x',
    // Both contracts move one of these when a page lands: cursor modes move
    // the cursor, the row-offset mode moves the offset.
    page?.nextCursor ?? `offset-${slot.offset}`,
    slot.hasMore ? 1 : 0,
  ].join(':');
}

/**
 * A dormant pager can still start when the store has since learned about older
 * history; a loading or failed one cannot.
 */
export function canStartHistoryStartPage(
  state: HistoryStartPageState,
  hasOlderHistory: boolean,
): boolean {
  if (state.status === 'loading' || state.status === 'failed') return false;
  return hasOlderHistory;
}

export function startHistoryStartPage(
  state: HistoryStartPageState,
  requestKey: string,
): HistoryStartPageState {
  return { status: 'loading', requestKey };
}

/** Records what the page did; a request that left the range unchanged failed. */
export function finishHistoryStartPage(
  state: HistoryStartPageState,
  outcome: HistoryStartPageOutcome,
): { readonly state: HistoryStartPageState; readonly progressed: boolean } {
  if (state.status !== 'loading' || state.requestKey !== outcome.requestedKey) {
    return { state, progressed: false };
  }
  if (!outcome.hasOlderHistory) {
    return { state: DORMANT, progressed: outcome.progressKey !== outcome.requestedKey };
  }
  const progressed = outcome.progressKey !== outcome.requestedKey;
  return { state: progressed ? READY : { status: 'failed', requestKey: outcome.requestedKey }, progressed };
}

/** Used when a request cannot complete (session switch, aborted fetch). */
export function failHistoryStartPage(state: HistoryStartPageState): HistoryStartPageState {
  return state.status === 'loading' ? { status: 'failed', requestKey: state.requestKey } : state;
}

/** A failed pager waits for the reader to leave and come back to the top. */
export function rearmHistoryStartPage(state: HistoryStartPageState): HistoryStartPageState {
  return state.status === 'failed' ? READY : state;
}

export function resetHistoryStartPage(): HistoryStartPageState {
  return READY;
}
