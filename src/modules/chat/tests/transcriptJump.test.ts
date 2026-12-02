import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  advanceTranscriptJump,
  createTranscriptJumpSettle,
  runTranscriptJump,
  TRANSCRIPT_JUMP_MAX_FRAMES,
  TRANSCRIPT_JUMP_STABLE_FRAMES,
} from '@/modules/chat/utils/transcriptJump';

describe('transcript jump landing loop', () => {
  it('ends after two consecutive centred frames', () => {
    let settle = createTranscriptJumpSettle();

    settle = advanceTranscriptJump(settle, 175);
    expect(settle.done).toBe(false);
    expect(settle.stableFrames).toBe(0);

    settle = advanceTranscriptJump(settle, 0);
    expect(settle.done).toBe(false);
    expect(settle.stableFrames).toBe(1);

    settle = advanceTranscriptJump(settle, 0.4);
    expect(settle.done).toBe(true);
    expect(settle.frames).toBe(3);
  });

  it('restarts the count when geometry moves before the landing holds', () => {
    let settle = createTranscriptJumpSettle();

    settle = advanceTranscriptJump(settle, 0);
    expect(settle.stableFrames).toBe(1);

    // A lazy row above the target mounted and pushed it off centre again.
    settle = advanceTranscriptJump(settle, -80);
    expect(settle.stableFrames).toBe(0);
    expect(settle.done).toBe(false);
    expect(TRANSCRIPT_JUMP_STABLE_FRAMES).toBe(2);
  });

  it('stops when the scroll range clamps the correction away', () => {
    // A hit near the tail cannot be centred: the write lands where it was.
    const settle = advanceTranscriptJump(createTranscriptJumpSettle(), -40, true);
    expect(settle.done).toBe(true);
    expect(settle.frames).toBe(1);
  });

  it('gives up after its frame budget', () => {
    let settle = createTranscriptJumpSettle();
    for (let frame = 0; frame < TRANSCRIPT_JUMP_MAX_FRAMES; frame += 1) {
      settle = advanceTranscriptJump(settle, 40);
      if (frame < TRANSCRIPT_JUMP_MAX_FRAMES - 1) expect(settle.done).toBe(false);
    }
    expect(settle.done).toBe(true);
    expect(settle.frames).toBe(TRANSCRIPT_JUMP_MAX_FRAMES);
  });

  it('stays finished once it is done', () => {
    const done = advanceTranscriptJump(createTranscriptJumpSettle(), 0, true);
    expect(advanceTranscriptJump(done, 0)).toBe(done);
  });
});

/**
 * jsdom has no layout, so the pane and the row are scripted: the row's rect
 * follows `scrollTop` the way a real row in the flow does, or the loop would
 * chase a rect that never converges.
 */
function createJumpHarness(rowTop: number, rowHeight = 80) {
  const writes: number[] = [];
  const state = { scrollTop: 1000 };
  const container = {
    scrollHeight: 3000,
    clientHeight: 600,
    get scrollTop() {
      return state.scrollTop;
    },
    set scrollTop(next: number) {
      state.scrollTop = next;
      writes.push(next);
    },
    getBoundingClientRect: () => ({ top: 0 } as DOMRect),
  } as unknown as HTMLElement;
  const row = {
    getBoundingClientRect: () => ({
      top: rowTop - state.scrollTop,
      bottom: rowTop - state.scrollTop + rowHeight,
      height: rowHeight,
    } as DOMRect),
  } as unknown as HTMLElement;
  return { container, row, writes, state };
}

function pumpFrames(count = 6): void {
  for (let frame = 0; frame < count; frame += 1) {
    const pending = [...frames];
    frames.length = 0;
    pending.forEach(callback => callback(16));
  }
}

let frames: FrameRequestCallback[] = [];
vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
  frames.push(callback);
  return frames.length;
});
vi.stubGlobal('cancelAnimationFrame', () => undefined);

describe('transcript jump driver', () => {
  beforeEach(() => {
    frames = [];
  });

  it('lands the row centred and releases the claim once', () => {
    const { container, row, writes, state } = createJumpHarness(300);
    const onDone = vi.fn();
    const found = vi.fn();

    runTranscriptJump({
      source: 'revealLanding',
      getContainer: () => container,
      resolveTarget: () => row,
      canContinue: () => true,
      onTargetFound: found,
      onDone,
    });
    expect(state.scrollTop).toBe(1000);

    pumpFrames();
    // 300 into the content, centred in a 600px pane means 40.
    expect(state.scrollTop).toBe(40);
    expect(writes).toEqual([40]);
    expect(found).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(frames.length).toBe(0);
  });

  it('waits for a row that has not mounted, then gives up', () => {
    const { container, writes } = createJumpHarness(300);
    const onDone = vi.fn();

    runTranscriptJump({
      source: 'revealLanding',
      getContainer: () => container,
      resolveTarget: () => null,
      canContinue: () => true,
      waitFrames: 3,
      onDone,
    });

    pumpFrames(10);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
    expect(frames.length).toBe(0);
  });

  it('stops without writing when the claim is gone', () => {
    const { container, row, writes } = createJumpHarness(300);
    let claimed = true;
    const onDone = vi.fn();

    runTranscriptJump({
      source: 'headerLanding',
      getContainer: () => container,
      resolveTarget: () => row,
      canContinue: () => claimed,
      onDone,
    });

    claimed = false;
    pumpFrames();
    expect(writes).toEqual([]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('stops when the scroll range cannot centre the row', () => {
    // Near the content's end the last 2400px is all there is, so the row lands
    // at the tail instead of centred and the loop must not keep trying.
    const { container, row, writes } = createJumpHarness(2900);
    const onDone = vi.fn();

    runTranscriptJump({
      source: 'jumpLanding',
      getContainer: () => container,
      resolveTarget: () => row,
      canContinue: () => true,
      onDone,
    });

    pumpFrames();
    expect(writes).toEqual([2400]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
