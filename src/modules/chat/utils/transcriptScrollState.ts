/**
 * P5: who owns the transcript's viewport.
 *
 * The hook used to answer that question three times with three slightly
 * different lists of refs (the follow writer, its per-frame tick, and the
 * layout effect that seeds it). They are the same question, so they are asked
 * once here; the flags that are not states — a finger on the glass, a pane
 * pulled past its start — stay flags, because they can be true while the
 * transcript is still following.
 */

export type TranscriptScrollState =
  /** A jump owns the viewport until its settle window ends. */
  | 'jumping'
  /** A one-shot restore is waiting for the commit that carries its rows. */
  | 'restoring'
  /** The pinned-row settle loop still owns the viewport between frames. */
  | 'settling'
  /** The reader has taken the viewport, or is already pulling it away. */
  | 'detached'
  /** Nobody else claims it, so automatic writes may keep the tail pinned. */
  | 'following';

export type TranscriptViewportSignals = {
  readonly active: boolean;
  readonly hasSession: boolean;
  readonly hasContainer: boolean;
  readonly hasMessages: boolean;
  /** A history page is in flight; its commit will move the window. */
  readonly loadingPage: boolean;
  readonly restorePending: boolean;
  readonly jumpActive: boolean;
  readonly readerOwnsViewport: boolean;
  /** A finger is on the glass. */
  readonly gestureActive: boolean;
  readonly settlePending: boolean;
  /** The reader's pull is known before its `scroll` sample is dispatched. */
  readonly upwardIntent: boolean;
  /** The loaded window ends before the real transcript tail (a newer page is still unfetched). */
  readonly hasNewer: boolean;
  /** The pane is pulled past its start (rubber band), so it has no resting offset. */
  readonly outOfRange: boolean;
};

/** The state with the most specific claim on the viewport. */
export function resolveTranscriptScrollState(
  signals: TranscriptViewportSignals,
): TranscriptScrollState {
  if (signals.jumpActive) return 'jumping';
  if (signals.restorePending) return 'restoring';
  if (signals.settlePending) return 'settling';
  if (signals.readerOwnsViewport || signals.upwardIntent) return 'detached';
  return 'following';
}

/**
 * Whether an automatic write may pin the tail right now. Only `following`
 * qualifies, and even then not while a finger is down or the pane is out of
 * range: the platform owns the offset during those gestures.
 */
export function canFollowTranscript(signals: TranscriptViewportSignals): boolean {
  if (!signals.active || !signals.hasSession || !signals.hasContainer || !signals.hasMessages) {
    return false;
  }
  if (signals.loadingPage || signals.gestureActive || signals.outOfRange) return false;
  // A turning window opened by a jump ends in the middle of the transcript:
  // pinning its bottom would drag the reader away from the rows they asked
  // for as soon as the next newer page is appended.
  if (signals.hasNewer) return false;
  return resolveTranscriptScrollState(signals) === 'following';
}

/**
 * Whether a one-shot positional restore (tab reactivation) may write now.
 * Unlike the follow writer it may run while the reader is detached — that is
 * the position it is restoring — but never while a jump or a settle loop owns
 * the offset, nor during a gesture.
 */
export function canRestoreTranscriptPosition(signals: TranscriptViewportSignals): boolean {
  if (!signals.active || !signals.hasSession || !signals.hasContainer) return false;
  if (signals.gestureActive || signals.outOfRange) return false;
  const state = resolveTranscriptScrollState(signals);
  return state === 'following' || state === 'detached';
}
