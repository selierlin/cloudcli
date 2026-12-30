import { describe, expect, it } from 'vitest';

import {
  canFollowTranscript,
  canRestoreTranscriptPosition,
  resolveTranscriptScrollState,
} from '@/modules/chat/utils/transcriptScrollState';
import type { TranscriptViewportSignals } from '@/modules/chat/utils/transcriptScrollState';

const idle: TranscriptViewportSignals = {
  active: true,
  hasSession: true,
  hasContainer: true,
  hasMessages: true,
  loadingPage: false,
  restorePending: false,
  jumpActive: false,
  readerOwnsViewport: false,
  gestureActive: false,
  settlePending: false,
  upwardIntent: false,
  outOfRange: false,
  hasNewer: false,
};

describe('transcript scroll state', () => {
  it('lets automatic writes pin the tail when nothing claims the viewport', () => {
    expect(resolveTranscriptScrollState(idle)).toBe('following');
    expect(canFollowTranscript(idle)).toBe(true);
  });

  it('resolves the most specific claim first', () => {
    expect(resolveTranscriptScrollState({ ...idle, jumpActive: true, restorePending: true })).toBe('jumping');
    expect(resolveTranscriptScrollState({ ...idle, restorePending: true, settlePending: true })).toBe('restoring');
    expect(resolveTranscriptScrollState({ ...idle, settlePending: true, readerOwnsViewport: true })).toBe('settling');
    expect(resolveTranscriptScrollState({ ...idle, readerOwnsViewport: true })).toBe('detached');
  });

  it('reads a pull that has not been sampled yet as the reader taking over', () => {
    expect(resolveTranscriptScrollState({ ...idle, upwardIntent: true })).toBe('detached');
    expect(canFollowTranscript({ ...idle, upwardIntent: true })).toBe(false);
  });

  it('blocks writes during a gesture without claiming the state', () => {
    // The finger owns the offset in both directions, but the transcript is
    // still following: releasing it may resume the pin without a new decision.
    expect(resolveTranscriptScrollState({ ...idle, gestureActive: true })).toBe('following');
    expect(canFollowTranscript({ ...idle, gestureActive: true })).toBe(false);
  });

  it('blocks automatic tail writes while a newer page is still unfetched', () => {
    // The bottom of a search window is not the transcript's tail.
    expect(resolveTranscriptScrollState({ ...idle, hasNewer: true })).toBe('following');
    expect(canFollowTranscript({ ...idle, hasNewer: true })).toBe(false);
    expect(canRestoreTranscriptPosition({ ...idle, hasNewer: true })).toBe(true);
  });

  it('blocks writes while the pane is past its start', () => {
    expect(resolveTranscriptScrollState({ ...idle, outOfRange: true })).toBe('following');
    expect(canFollowTranscript({ ...idle, outOfRange: true })).toBe(false);
  });

  it('blocks writes until the transcript is mounted and has rows', () => {
    expect(canFollowTranscript({ ...idle, active: false })).toBe(false);
    expect(canFollowTranscript({ ...idle, hasSession: false })).toBe(false);
    expect(canFollowTranscript({ ...idle, hasContainer: false })).toBe(false);
    expect(canFollowTranscript({ ...idle, hasMessages: false })).toBe(false);
    expect(canFollowTranscript({ ...idle, loadingPage: true })).toBe(false);
  });

  it('lets a tab restore write from following or detached, but not over a jump', () => {
    expect(canRestoreTranscriptPosition(idle)).toBe(true);
    // The reader's saved position is exactly what a tab restore is for.
    expect(canRestoreTranscriptPosition({ ...idle, readerOwnsViewport: true })).toBe(true);

    expect(canRestoreTranscriptPosition({ ...idle, jumpActive: true })).toBe(false);
    expect(canRestoreTranscriptPosition({ ...idle, settlePending: true })).toBe(false);
    expect(canRestoreTranscriptPosition({ ...idle, gestureActive: true })).toBe(false);
    expect(canRestoreTranscriptPosition({ ...idle, outOfRange: true })).toBe(false);
    expect(canRestoreTranscriptPosition({ ...idle, hasContainer: false })).toBe(false);
  });
});
