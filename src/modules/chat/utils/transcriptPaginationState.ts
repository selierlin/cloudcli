/**
 * Pure lifecycle of the transcript pager: one in-flight page request, the wheel
 * travel parked at a loaded-window edge, and the decision to resume the
 * opposite page after a commit. The hook owns DOM geometry and React state;
 * this module owns only the rules that must stay true across async responses
 * and layout commits.
 */

export type PageDirection = 'older' | 'newer';

export type PendingBoundaryWheel = {
  sessionId: string;
  direction: PageDirection;
  /** Positive pixel travel in the direction's scroll sense. */
  pixels: number;
};

type PageRequest = {
  requestId: number;
  sessionId: string;
  direction: PageDirection;
};

export type PageTransaction =
  | { status: 'idle' }
  | ({ status: 'loading' } & PageRequest)
  | ({ status: 'awaitingCommit'; commitVersion: number } & PageRequest);

/** The last page whose response settled, used to derive an opposite-direction resume. */
export type CompletedPage = {
  sessionId: string;
  direction: PageDirection;
};

export type TranscriptPaginationState = {
  transaction: PageTransaction;
  pendingWheel: PendingBoundaryWheel | null;
  /**
   * Kept in the same state as the transaction so a no-commit response can
   * still decide whether a parked opposite wheel should resume, without a
   * second ref or state wake that can drift from the transaction.
   */
  lastCompleted: CompletedPage | null;
};

export type PageTransitionResult = {
  state: TranscriptPaginationState;
  resumeDirection: PageDirection | null;
};

export type BoundaryWheelAccumulation = {
  sessionId: string;
  direction: PageDirection;
  deltaPixels: number;
  atBoundary: boolean;
  canAccumulate: boolean;
  containerHeight: number;
};

export function createTranscriptPaginationState(): TranscriptPaginationState {
  return {
    transaction: { status: 'idle' },
    pendingWheel: null,
    lastCompleted: null,
  };
}

/** Starts a page request only when no request or commit is already owned. */
export function beginPageRequest(
  state: TranscriptPaginationState,
  request: PageRequest,
): TranscriptPaginationState {
  if (state.transaction.status !== 'idle') return state;
  return {
    ...state,
    transaction: {
      status: 'loading',
      requestId: request.requestId,
      sessionId: request.sessionId,
      direction: request.direction,
    },
    // A previous completion's resume decision belongs to its own commit, not
    // to the new request's lifetime.
    lastCompleted: null,
  };
}

export function isPageRequestLoading(
  state: TranscriptPaginationState,
  requestId: number,
  sessionId: string,
): boolean {
  return (
    state.transaction.status === 'loading'
    && state.transaction.requestId === requestId
    && state.transaction.sessionId === sessionId
  );
}

/**
 * Marks a loaded response as waiting for the render commit that inserts its
 * rows. `commitVersion` ties completion to that exact commit, so an unrelated
 * restore cannot finish the transaction first.
 */
export function resolvePageRequest(
  state: TranscriptPaginationState,
  input: { requestId: number; sessionId: string; commitVersion: number },
): TranscriptPaginationState {
  const transaction = state.transaction;
  if (
    transaction.status !== 'loading'
    || transaction.requestId !== input.requestId
    || transaction.sessionId !== input.sessionId
  ) {
    return state;
  }
  return {
    ...state,
    transaction: {
      status: 'awaitingCommit',
      requestId: transaction.requestId,
      sessionId: transaction.sessionId,
      direction: transaction.direction,
      commitVersion: input.commitVersion,
    },
  };
}

/**
 * Completes the transaction only when both its identity and commit are
 * available: a future version waits, while a later commit version may include
 * this target when React coalesces several epoch bumps into one render.
 */
export function completePageCommit(
  state: TranscriptPaginationState,
  input: { requestId: number; sessionId: string },
  committedVersion: number,
): PageTransitionResult {
  const transaction = state.transaction;
  if (
    transaction.status !== 'awaitingCommit'
    || transaction.requestId !== input.requestId
    || transaction.sessionId !== input.sessionId
    || transaction.commitVersion > committedVersion
  ) {
    return { state, resumeDirection: null };
  }
  return settleCompletedPage(state, transaction);
}

/** Settles a response that changed no render window (zero rows) and awaits no commit. */
export function finishPageWithoutCommit(
  state: TranscriptPaginationState,
  input: { requestId: number; sessionId: string },
): PageTransitionResult {
  const transaction = state.transaction;
  if (
    transaction.status !== 'loading'
    || transaction.requestId !== input.requestId
    || transaction.sessionId !== input.sessionId
  ) {
    return { state, resumeDirection: null };
  }
  return settleCompletedPage(state, transaction);
}

function settleCompletedPage(
  state: TranscriptPaginationState,
  transaction: PageRequest,
): PageTransitionResult {
  const nextState: TranscriptPaginationState = {
    ...state,
    transaction: { status: 'idle' },
    lastCompleted: {
      sessionId: transaction.sessionId,
      direction: transaction.direction,
    },
  };
  return {
    state: nextState,
    resumeDirection: pendingResumeDirection(nextState),
  };
}

/** Fails only the named in-flight request; a stale response must not clear a newer transaction. */
export function failPageRequest(
  state: TranscriptPaginationState,
  input: { requestId: number; sessionId: string },
): TranscriptPaginationState {
  const transaction = state.transaction;
  if (
    transaction.status !== 'loading'
    || transaction.requestId !== input.requestId
    || transaction.sessionId !== input.sessionId
  ) {
    return state;
  }
  return {
    ...state,
    transaction: { status: 'idle' },
    // A failed request produces no resume decision; an older completion must
    // not surface again on a later unrelated layout commit.
    lastCompleted: null,
  };
}

/** Cancels any page transaction (session switch, tab deactivation, reset). */
export function abortPageTransaction(
  state: TranscriptPaginationState,
): TranscriptPaginationState {
  if (state.transaction.status === 'idle' && state.lastCompleted === null) return state;
  return {
    ...state,
    transaction: { status: 'idle' },
    lastCompleted: null,
  };
}

/**
 * The parked opposite-direction page to resume after a completed response, if
 * any. Same-direction leftover is deliberately preserved without auto-paging:
 * it waits for the reader's next gesture.
 */
export function pendingResumeDirection(state: TranscriptPaginationState): PageDirection | null {
  const { transaction, pendingWheel, lastCompleted } = state;
  if (transaction.status !== 'idle' || !pendingWheel || !lastCompleted) return null;
  if (pendingWheel.pixels <= 0) return null;
  if (pendingWheel.sessionId !== lastCompleted.sessionId) return null;
  return pendingWheel.direction !== lastCompleted.direction ? pendingWheel.direction : null;
}

/**
 * One-shot resume decision for the layout commit that follows a completion:
 * consumes `lastCompleted` whether or not a pending wheel can resume, so a
 * later unrelated commit cannot replay an old decision.
 */
export function takePendingResumeDirection(state: TranscriptPaginationState): {
  state: TranscriptPaginationState;
  direction: PageDirection | null;
} {
  const direction = pendingResumeDirection(state);
  if (state.lastCompleted === null) return { state, direction: null };
  return {
    state: { ...state, lastCompleted: null },
    direction,
  };
}

/**
 * Parks wheel travel that reached a loaded-window edge. A reverse gesture
 * withdraws the parked direction instead of accumulating the new one; a
 * different session drops stale travel and treats this gesture as fresh.
 */
export function accumulateBoundaryWheel(
  state: TranscriptPaginationState,
  input: BoundaryWheelAccumulation,
): TranscriptPaginationState {
  const { sessionId, direction, deltaPixels, atBoundary, canAccumulate, containerHeight } = input;
  if (deltaPixels === 0) return state;

  const current = state.pendingWheel;
  if (current && (current.sessionId !== sessionId || current.direction !== direction)) {
    const cleared: TranscriptPaginationState = { ...state, pendingWheel: null };
    if (current.sessionId === sessionId && current.direction !== direction) return cleared;
    if (!atBoundary || !canAccumulate) return cleared;
    return {
      ...cleared,
      pendingWheel: {
        sessionId,
        direction,
        pixels: Math.min(Math.max(containerHeight, 1), Math.abs(deltaPixels)),
      },
    };
  }

  if (!atBoundary || !canAccumulate) return state;
  const previous = current
    && current.sessionId === sessionId
    && current.direction === direction
    ? current.pixels
    : 0;
  // One screen covers a page round-trip without replaying a huge jump.
  const pixels = Math.min(
    Math.max(containerHeight, 1),
    previous + Math.abs(deltaPixels),
  );
  return {
    ...state,
    pendingWheel: { sessionId, direction, pixels },
  };
}

export function clearBoundaryWheel(
  state: TranscriptPaginationState,
  direction?: PageDirection,
): TranscriptPaginationState {
  const pending = state.pendingWheel;
  if (!pending) return state;
  if (direction && pending.direction !== direction) return state;
  return { ...state, pendingWheel: null };
}

/**
 * Older-page restore consumption, preserving the existing asymmetry: an older
 * wheel is consumed (and the caller validates its session), a newer wheel is
 * left alone unless it belongs to another session.
 */
export function takeBoundaryWheelForRestore(
  state: TranscriptPaginationState,
  sessionId: string,
): { state: TranscriptPaginationState; wheel: PendingBoundaryWheel | null } {
  const wheel = state.pendingWheel;
  if (!wheel) return { state, wheel: null };
  if (wheel.direction === 'older') {
    return {
      state: { ...state, pendingWheel: null },
      wheel,
    };
  }
  if (wheel.sessionId !== sessionId) {
    return {
      state: { ...state, pendingWheel: null },
      wheel: null,
    };
  }
  return { state, wheel: null };
}

/** Newer-page append consumption: only a newer wheel is taken; anything else stays parked. */
export function takeNewerBoundaryWheelForAppend(
  state: TranscriptPaginationState,
): { state: TranscriptPaginationState; wheel: PendingBoundaryWheel | null } {
  const wheel = state.pendingWheel;
  if (!wheel || wheel.direction !== 'newer') return { state, wheel: null };
  return {
    state: { ...state, pendingWheel: null },
    wheel,
  };
}

/**
 * Re-parks unabsorbed travel after a commit. Existing opposite-direction or
 * other-session input is never overwritten.
 */
export function parkBoundaryWheel(
  state: TranscriptPaginationState,
  wheel: PendingBoundaryWheel,
  maxPixels?: number,
): TranscriptPaginationState {
  const existing = state.pendingWheel;
  if (
    existing
    && (existing.sessionId !== wheel.sessionId || existing.direction !== wheel.direction)
  ) {
    return state;
  }
  if (wheel.pixels <= 0) return state;
  const pixels = maxPixels === undefined
    ? wheel.pixels
    : Math.min(wheel.pixels, Math.max(maxPixels, 1));
  if (pixels <= 0) return state;
  return {
    ...state,
    pendingWheel: { ...wheel, pixels },
  };
}
