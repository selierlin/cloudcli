import { isVisibleUserTurnStart } from '@/modules/chat/utils/transcriptProjection';
import type { ChatMessage } from '@/shared/types';

/**
 * How far a render window may walk back to avoid starting in the middle of a
 * turn. Walking back keeps the top row of the transcript readable, but a long
 * tool run can make that cost a whole page, which is why it is bounded.
 */
export const TRANSCRIPT_TURN_ALIGN_LIMIT = 100;

/** First index a tail window of `count` rows would render, before alignment. */
export function tailWindowStart(total: number, count: number): number {
  return Math.max(0, total - count);
}

/**
 * Moves a window start back to the nearest visible user turn, so the transcript
 * never opens on an assistant or tool row whose turn began above the window.
 * Returns `start` unchanged when it already begins a turn, when the window
 * reaches the session start, or when no turn starts within `limit` rows.
 */
export function alignWindowStartToTurn(
  messages: readonly ChatMessage[],
  start: number,
  limit = TRANSCRIPT_TURN_ALIGN_LIMIT,
): number {
  if (start <= 0) return 0;
  if (start >= messages.length) return start;
  if (isVisibleUserTurnStart(messages[start]!)) return start;

  const floor = Math.max(0, start - limit);
  for (let index = start - 1; index >= floor; index -= 1) {
    if (isVisibleUserTurnStart(messages[index]!)) return index;
  }
  return start;
}
