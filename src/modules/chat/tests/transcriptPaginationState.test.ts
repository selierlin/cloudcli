import { describe, expect, it } from 'vitest';

import {
  abortPageTransaction,
  accumulateBoundaryWheel,
  beginPageRequest,
  clearBoundaryWheel,
  completePageCommit,
  createTranscriptPaginationState,
  failPageRequest,
  finishPageWithoutCommit,
  isPageRequestLoading,
  parkBoundaryWheel,
  pendingResumeDirection,
  resolvePageRequest,
  takeBoundaryWheelForRestore,
  takeNewerBoundaryWheelForAppend,
  takePendingResumeDirection,
} from '@/modules/chat/utils/transcriptPaginationState';
import type { TranscriptPaginationState } from '@/modules/chat/utils/transcriptPaginationState';

const SESSION_A = 'session-a';
const SESSION_B = 'session-b';

function loadingState(
  direction: 'older' | 'newer',
  requestId = 1,
  sessionId = SESSION_A,
): TranscriptPaginationState {
  return beginPageRequest(createTranscriptPaginationState(), {
    requestId,
    sessionId,
    direction,
  });
}

function park(
  state: TranscriptPaginationState,
  direction: 'older' | 'newer',
  pixels: number,
  options: { sessionId?: string; height?: number } = {},
): TranscriptPaginationState {
  return accumulateBoundaryWheel(state, {
    sessionId: options.sessionId ?? SESSION_A,
    direction,
    deltaPixels: pixels,
    atBoundary: true,
    canAccumulate: true,
    containerHeight: options.height ?? 500,
  });
}

describe('transcript pagination state', () => {
  it('starts idle and accepts only one in-flight request', () => {
    const initial = createTranscriptPaginationState();
    expect(initial.transaction).toEqual({ status: 'idle' });
    expect(initial.pendingWheel).toBeNull();
    expect(initial.lastCompleted).toBeNull();

    const loading = loadingState('older');
    expect(isPageRequestLoading(loading, 1, SESSION_A)).toBe(true);
    expect(isPageRequestLoading(loading, 2, SESSION_A)).toBe(false);
    expect(isPageRequestLoading(loading, 1, SESSION_B)).toBe(false);

    const rejected = beginPageRequest(loading, {
      requestId: 2,
      sessionId: SESSION_A,
      direction: 'newer',
    });
    expect(rejected).toBe(loading);
  });

  it('resolves and completes only the current request and commit version', () => {
    let state = loadingState('older');
    state = resolvePageRequest(state, {
      requestId: 99,
      sessionId: SESSION_A,
      commitVersion: 7,
    });
    expect(state.transaction.status).toBe('loading');

    state = resolvePageRequest(state, {
      requestId: 1,
      sessionId: SESSION_B,
      commitVersion: 7,
    });
    expect(state.transaction.status).toBe('loading');

    state = resolvePageRequest(state, {
      requestId: 1,
      sessionId: SESSION_A,
      commitVersion: 7,
    });
    expect(state.transaction).toEqual({
      status: 'awaitingCommit',
      requestId: 1,
      sessionId: SESSION_A,
      direction: 'older',
      commitVersion: 7,
    });

    const early = completePageCommit(state, { requestId: 1, sessionId: SESSION_A }, 6);
    expect(early.state).toBe(state);
    expect(early.resumeDirection).toBeNull();

    const wrongRequest = completePageCommit(state, { requestId: 2, sessionId: SESSION_A }, 7);
    expect(wrongRequest.state).toBe(state);

    const completed = completePageCommit(state, { requestId: 1, sessionId: SESSION_A }, 7);
    expect(completed.state.transaction).toEqual({ status: 'idle' });
    expect(completed.state.lastCompleted).toEqual({
      sessionId: SESSION_A,
      direction: 'older',
    });
    expect(completed.resumeDirection).toBeNull();
  });

  it('does not complete a request that never reached awaitingCommit', () => {
    const state = loadingState('older');
    const result = completePageCommit(state, { requestId: 1, sessionId: SESSION_A }, 7);
    expect(result.state).toBe(state);
    expect(result.resumeDirection).toBeNull();
  });

  it('completes when a coalesced later commit includes the target epoch', () => {
    let state = loadingState('older');
    state = resolvePageRequest(state, {
      requestId: 1,
      sessionId: SESSION_A,
      commitVersion: 7,
    });
    const completed = completePageCommit(state, { requestId: 1, sessionId: SESSION_A }, 9);
    expect(completed.state.transaction).toEqual({ status: 'idle' });
    expect(completed.state.lastCompleted).toEqual({
      sessionId: SESSION_A,
      direction: 'older',
    });
  });

  it('consumes one completion resume decision exactly once', () => {
    let state = loadingState('newer');
    state = park(state, 'older', 160);
    state = finishPageWithoutCommit(state, {
      requestId: 1,
      sessionId: SESSION_A,
    }).state;

    const first = takePendingResumeDirection(state);
    expect(first.direction).toBe('older');
    expect(first.state.lastCompleted).toBeNull();

    const second = takePendingResumeDirection(first.state);
    expect(second.direction).toBeNull();
    expect(second.state).toBe(first.state);
  });

  it('drops a prior completion when a new request begins or a request fails', () => {
    let completed = loadingState('older');
    completed = finishPageWithoutCommit(completed, {
      requestId: 1,
      sessionId: SESSION_A,
    }).state;
    expect(completed.lastCompleted).not.toBeNull();

    const next = beginPageRequest(completed, {
      requestId: 2,
      sessionId: SESSION_A,
      direction: 'older',
    });
    expect(next.lastCompleted).toBeNull();

    const staleLoading = {
      ...completed,
      transaction: {
        status: 'loading' as const,
        requestId: 3,
        sessionId: SESSION_A,
        direction: 'older' as const,
      },
    };
    const failed = failPageRequest(staleLoading, {
      requestId: 3,
      sessionId: SESSION_A,
    });
    expect(failed.lastCompleted).toBeNull();
  });

  it('derives an opposite-direction resume from the pending wheel after a commit', () => {
    let state = loadingState('older');
    state = park(state, 'newer', 240);
    state = resolvePageRequest(state, {
      requestId: 1,
      sessionId: SESSION_A,
      commitVersion: 9,
    });

    const completed = completePageCommit(state, { requestId: 1, sessionId: SESSION_A }, 9);
    expect(completed.resumeDirection).toBe('newer');
    expect(completed.state.pendingWheel).toEqual({
      sessionId: SESSION_A,
      direction: 'newer',
      pixels: 240,
    });
    expect(pendingResumeDirection(completed.state)).toBe('newer');
  });

  it('keeps same-direction leftover parked without auto-paging', () => {
    let state = loadingState('older');
    state = park(state, 'older', 180);
    state = resolvePageRequest(state, {
      requestId: 1,
      sessionId: SESSION_A,
      commitVersion: 3,
    });

    const completed = completePageCommit(state, { requestId: 1, sessionId: SESSION_A }, 3);
    expect(completed.resumeDirection).toBeNull();
    expect(completed.state.pendingWheel?.pixels).toBe(180);
    expect(pendingResumeDirection(completed.state)).toBeNull();
  });

  it('settles a zero-row response without a commit and still derives resume', () => {
    let state = loadingState('newer');
    state = park(state, 'older', 160);

    const stale = finishPageWithoutCommit(state, { requestId: 2, sessionId: SESSION_A });
    expect(stale.state).toBe(state);
    expect(stale.resumeDirection).toBeNull();

    const finished = finishPageWithoutCommit(state, { requestId: 1, sessionId: SESSION_A });
    expect(finished.state.transaction).toEqual({ status: 'idle' });
    expect(finished.state.lastCompleted).toEqual({
      sessionId: SESSION_A,
      direction: 'newer',
    });
    expect(finished.resumeDirection).toBe('older');
  });

  it('fails only the named request and preserves the transaction on stale errors', () => {
    const state = loadingState('older', 4);
    expect(failPageRequest(state, { requestId: 3, sessionId: SESSION_A })).toBe(state);
    expect(failPageRequest(state, { requestId: 4, sessionId: SESSION_B })).toBe(state);

    const failed = failPageRequest(state, { requestId: 4, sessionId: SESSION_A });
    expect(failed.transaction).toEqual({ status: 'idle' });
    expect(failed.pendingWheel).toBeNull();
  });

  it('aborts transactions on session change or deactivation while leaving wheel cleanup explicit', () => {
    let state = loadingState('older');
    state = park(state, 'older', 120);
    state = finishPageWithoutCommit(state, {
      requestId: 1,
      sessionId: SESSION_A,
    }).state;
    expect(state.lastCompleted).not.toBeNull();

    const aborted = abortPageTransaction({ ...state, transaction: { status: 'loading', requestId: 2, sessionId: SESSION_A, direction: 'older' } });
    expect(aborted.transaction).toEqual({ status: 'idle' });
    expect(aborted.lastCompleted).toBeNull();
    expect(aborted.pendingWheel?.pixels).toBe(120);
  });

  it('accumulates boundary travel up to one screen', () => {
    const initial = createTranscriptPaginationState();
    const awayFromEdge = accumulateBoundaryWheel(initial, {
      sessionId: SESSION_A,
      direction: 'older',
      deltaPixels: 120,
      atBoundary: false,
      canAccumulate: true,
      containerHeight: 500,
    });
    expect(awayFromEdge).toBe(initial);

    const cannot = accumulateBoundaryWheel(initial, {
      sessionId: SESSION_A,
      direction: 'older',
      deltaPixels: 120,
      atBoundary: true,
      canAccumulate: false,
      containerHeight: 500,
    });
    expect(cannot).toBe(initial);

    let state = park(initial, 'older', 120, { height: 500 });
    state = park(state, 'older', 120, { height: 500 });
    expect(state.pendingWheel?.pixels).toBe(240);

    state = park(state, 'older', 400, { height: 500 });
    expect(state.pendingWheel?.pixels).toBe(500);
  });

  it('withdraws parked travel on reversal and treats a later gesture as fresh', () => {
    let state = park(createTranscriptPaginationState(), 'older', 240);
    state = accumulateBoundaryWheel(state, {
      sessionId: SESSION_A,
      direction: 'newer',
      deltaPixels: 120,
      atBoundary: true,
      canAccumulate: true,
      containerHeight: 500,
    });
    expect(state.pendingWheel).toBeNull();

    state = accumulateBoundaryWheel(state, {
      sessionId: SESSION_A,
      direction: 'newer',
      deltaPixels: 120,
      atBoundary: true,
      canAccumulate: true,
      containerHeight: 500,
    });
    expect(state.pendingWheel).toEqual({
      sessionId: SESSION_A,
      direction: 'newer',
      pixels: 120,
    });
  });

  it('drops a stale wheel from another session and only parks the new one at the edge', () => {
    const parked = park(createTranscriptPaginationState(), 'older', 240);
    const notAtEdge = accumulateBoundaryWheel(parked, {
      sessionId: SESSION_B,
      direction: 'older',
      deltaPixels: 120,
      atBoundary: false,
      canAccumulate: true,
      containerHeight: 500,
    });
    expect(notAtEdge.pendingWheel).toBeNull();

    const replaced = accumulateBoundaryWheel(parked, {
      sessionId: SESSION_B,
      direction: 'newer',
      deltaPixels: 120,
      atBoundary: true,
      canAccumulate: true,
      containerHeight: 500,
    });
    expect(replaced.pendingWheel).toEqual({
      sessionId: SESSION_B,
      direction: 'newer',
      pixels: 120,
    });
  });

  it('clears only the requested wheel direction', () => {
    const state = park(createTranscriptPaginationState(), 'older', 120);
    expect(clearBoundaryWheel(state, 'newer')).toBe(state);
    expect(clearBoundaryWheel(state, 'older').pendingWheel).toBeNull();
  });

  it('takes the older restore wheel under the existing restore rules', () => {
    const parkedNewer = park(createTranscriptPaginationState(), 'newer', 120);
    const sameSession = takeBoundaryWheelForRestore(parkedNewer, SESSION_A);
    expect(sameSession.wheel).toBeNull();
    expect(sameSession.state.pendingWheel?.direction).toBe('newer');

    const otherSession = takeBoundaryWheelForRestore(parkedNewer, SESSION_B);
    expect(otherSession.wheel).toBeNull();
    expect(otherSession.state.pendingWheel).toBeNull();

    const parkedOlder = park(createTranscriptPaginationState(), 'older', 120);
    const taken = takeBoundaryWheelForRestore(parkedOlder, SESSION_B);
    expect(taken.wheel).toEqual({
      sessionId: SESSION_A,
      direction: 'older',
      pixels: 120,
    });
    expect(taken.state.pendingWheel).toBeNull();
  });

  it('takes only the newer append wheel', () => {
    const parkedOlder = park(createTranscriptPaginationState(), 'older', 120);
    const olderResult = takeNewerBoundaryWheelForAppend(parkedOlder);
    expect(olderResult.state).toBe(parkedOlder);
    expect(olderResult.wheel).toBeNull();

    const parkedNewer = park(createTranscriptPaginationState(), 'newer', 120);
    const newerResult = takeNewerBoundaryWheelForAppend(parkedNewer);
    expect(newerResult.wheel).toEqual({
      sessionId: SESSION_A,
      direction: 'newer',
      pixels: 120,
    });
    expect(newerResult.state.pendingWheel).toBeNull();
  });

  it('parks leftover travel without overwriting opposite-direction input', () => {
    const empty = createTranscriptPaginationState();
    expect(parkBoundaryWheel(empty, {
      sessionId: SESSION_A,
      direction: 'newer',
      pixels: 0,
    })).toBe(empty);

    const parked = parkBoundaryWheel(empty, {
      sessionId: SESSION_A,
      direction: 'newer',
      pixels: 240,
    }, 500);
    expect(parked.pendingWheel?.pixels).toBe(240);

    const capped = parkBoundaryWheel(empty, {
      sessionId: SESSION_A,
      direction: 'newer',
      pixels: 700,
    }, 500);
    expect(capped.pendingWheel?.pixels).toBe(500);

    const sameDirection = parkBoundaryWheel(parked, {
      sessionId: SESSION_A,
      direction: 'newer',
      pixels: 80,
    });
    expect(sameDirection.pendingWheel?.pixels).toBe(80);

    const opposite = parkBoundaryWheel(parked, {
      sessionId: SESSION_A,
      direction: 'older',
      pixels: 80,
    });
    expect(opposite).toBe(parked);
  });

  it('resumes only an idle opposite wheel from the same session', () => {
    let state = loadingState('newer');
    state = park(state, 'older', 120);
    expect(pendingResumeDirection(state)).toBeNull();

    state = finishPageWithoutCommit(state, { requestId: 1, sessionId: SESSION_A }).state;
    expect(pendingResumeDirection(state)).toBe('older');

    const otherSession = { ...state, pendingWheel: { ...state.pendingWheel!, sessionId: SESSION_B } };
    expect(pendingResumeDirection(otherSession)).toBeNull();

    const sameDirection = {
      ...state,
      pendingWheel: { ...state.pendingWheel!, direction: 'newer' as const },
    };
    expect(pendingResumeDirection(sameDirection)).toBeNull();
  });

  it('keeps an interleaved opposite page parked across both responses', () => {
    let state = loadingState('older');
    state = park(state, 'newer', 240);
    state = resolvePageRequest(state, {
      requestId: 1,
      sessionId: SESSION_A,
      commitVersion: 1,
    });
    const olderDone = completePageCommit(state, { requestId: 1, sessionId: SESSION_A }, 1);
    expect(olderDone.resumeDirection).toBe('newer');

    // The newer request starts while its parked travel remains to be replayed on commit.
    state = beginPageRequest(olderDone.state, {
      requestId: 2,
      sessionId: SESSION_A,
      direction: 'newer',
    });
    // The first upward wheel withdraws the still-parked newer travel; the next
    // one parks older travel for the page that resumes after newer commits.
    state = park(state, 'older', 240);
    state = park(state, 'older', 240);
    state = resolvePageRequest(state, {
      requestId: 2,
      sessionId: SESSION_A,
      commitVersion: 2,
    });
    const newerDone = completePageCommit(state, { requestId: 2, sessionId: SESSION_A }, 2);
    expect(newerDone.resumeDirection).toBe('older');
    expect(newerDone.state.pendingWheel).toEqual({
      sessionId: SESSION_A,
      direction: 'older',
      pixels: 240,
    });
  });
});
