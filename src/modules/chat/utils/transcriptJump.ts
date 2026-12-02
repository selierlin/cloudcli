/**
 * P6 6c: the landing loop every scripted transcript jump shares.
 *
 * The old jumps called `scrollIntoView({behavior:'smooth'})` and then guessed
 * how long the animation would emit scroll events (a 900 ms window). The loop
 * here writes the target's centre into view one frame at a time and ends on two
 * consecutive frames that need no correction, so the ownership window is a
 * measurement rather than a timer.
 */
import { writeTranscriptScroll } from '@/modules/chat/utils/transcriptScrollWrite';
import type { TranscriptScrollWriteSource } from '@/modules/chat/utils/transcriptScrollWrite';
import { noteScrollWrite } from '@/shared/debug/scrollDiagnostics';

/** Consecutive frames within the slop that end the loop. */
export const TRANSCRIPT_JUMP_STABLE_FRAMES = 2;
/** Hard stop for a target whose geometry never holds still (images, fonts). */
export const TRANSCRIPT_JUMP_MAX_FRAMES = 60;
/** A distance this small is the landing, not a correction. */
export const TRANSCRIPT_JUMP_LANDING_SLOP_PX = 1;
/** Frames the widened window may take to commit the row the jump is looking for. */
export const TRANSCRIPT_JUMP_ROW_WAIT_FRAMES = 30;

export type TranscriptJumpSettle = {
  readonly frames: number;
  readonly stableFrames: number;
  readonly done: boolean;
};

/**
 * One scripted landing's claim on the viewport. The owner keeps it for as long
 * as the loop runs; a newer claim or an explicit cancel stands the older loop
 * down on its next frame, so only one landing ever writes.
 */
export type TranscriptJumpClaim = {
  readonly canContinue: () => boolean;
  readonly release: () => void;
};

export type TranscriptJumpOptions = {
  /** Provenance label for the writes this loop makes. */
  readonly source: TranscriptScrollWriteSource;
  /** The pane being landed in; null while it is not mounted. */
  readonly getContainer: () => HTMLElement | null;
  /**
   * The row to centre, or null while it has not mounted yet. `frame` counts the
   * attempts already made, so a caller can relax its lookup on the last one (a
   * hit collapsed inside a tool group resolves to the group's own row).
   */
  readonly resolveTarget: (frame: number) => HTMLElement | null;
  /** Whether the request still stands: claim, session, tab, reader input. */
  readonly canContinue: () => boolean;
  /** Attempts to wait for a row that has not mounted; the loop gives up after. */
  readonly waitFrames?: number;
  /** Called once, on the first attempt that resolves a row. */
  readonly onTargetFound?: (target: HTMLElement) => void;
  /** Called after each write, so the caller can record the offset as its own. */
  readonly onWrite?: (container: HTMLElement) => void;
  /** Called whenever the loop exits, for any reason. */
  readonly onDone?: () => void;
};

export function createTranscriptJumpSettle(): TranscriptJumpSettle {
  return { frames: 0, stableFrames: 0, done: false };
}

/**
 * Advances the landing loop by one frame.
 *
 * `distancePx` is how far the target's centre sits from the viewport's centre
 * (positive means the target is below it). `capped` reports a write the
 * scrollable range clamped away — the target cannot be reached, so the loop
 * stops instead of spending its whole budget on a correction that never lands.
 */
export function advanceTranscriptJump(
  settle: TranscriptJumpSettle,
  distancePx: number,
  capped = false,
): TranscriptJumpSettle {
  if (settle.done) return settle;
  const frames = settle.frames + 1;
  const landed = Math.abs(distancePx) <= TRANSCRIPT_JUMP_LANDING_SLOP_PX;
  const stableFrames = landed ? settle.stableFrames + 1 : 0;
  const done = (
    stableFrames >= TRANSCRIPT_JUMP_STABLE_FRAMES
    || frames >= TRANSCRIPT_JUMP_MAX_FRAMES
    || capped
  );
  return { frames, stableFrames, done };
}

/**
 * Runs one landing: measure, correct, repeat until the row has needed no
 * correction for two frames. Every write goes through `writeTranscriptScroll`
 * and is reported to `onWrite`, so `handleScroll` reads the move as ours rather
 * than as the reader detaching. The loop releases the viewport on its own —
 * `onDone` — whichever way it ends.
 */
export function runTranscriptJump(options: TranscriptJumpOptions): void {
  let settle = createTranscriptJumpSettle();
  let attempts = 0;
  let found = false;

  const step = () => {
    if (!options.canContinue()) {
      options.onDone?.();
      return;
    }
    const container = options.getContainer();
    if (!container) {
      options.onDone?.();
      return;
    }

    const target = options.resolveTarget(attempts);
    if (!target) {
      attempts += 1;
      if (options.waitFrames !== undefined && attempts > options.waitFrames) {
        options.onDone?.();
        return;
      }
      window.requestAnimationFrame(step);
      return;
    }
    attempts += 1;

    if (!found) {
      found = true;
      options.onTargetFound?.(target);
    }

    const elementRect = target.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const distance = (
      elementRect.top - containerRect.top
      - (container.clientHeight - elementRect.height) / 2
    );
    // A write the scrollable range clamps away means the target sits closer to
    // an edge than half a viewport allows; the loop stops there instead of
    // spending its budget on a correction that can never land.
    let capped = false;
    if (Math.abs(distance) > TRANSCRIPT_JUMP_LANDING_SLOP_PX) {
      const currentTop = container.scrollTop;
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const nextTop = Math.min(maxTop, Math.max(0, currentTop + distance));
      if (Math.abs(nextTop - currentTop) < 0.5) {
        capped = true;
      } else {
        writeTranscriptScroll(container, { source: options.source, target: nextTop });
        noteScrollWrite(options.source, container);
        options.onWrite?.(container);
      }
    }

    settle = advanceTranscriptJump(settle, distance, capped);
    if (settle.done) {
      options.onDone?.();
      return;
    }
    window.requestAnimationFrame(step);
  };

  window.requestAnimationFrame(step);
}
