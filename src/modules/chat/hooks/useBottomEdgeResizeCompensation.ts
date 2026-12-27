import { useEffect } from 'react';
import type { MutableRefObject, RefObject } from 'react';

import { noteScrollWrite } from '@/shared/debug/scrollDiagnostics';
import { writeTranscriptScroll } from '@/modules/chat/utils/transcriptScrollWrite';

/**
 * Used by the chat transcript pane to keep the transcript glued to the scroll
 * container's bottom edge when that edge moves. The virtual keyboard raising
 * the fixed workspace shell, the composer growing as its draft wraps, and a
 * window resize all shrink or grow the pane; without compensation the browser
 * keeps scrollTop, so the rows that sat against the bottom edge (the input's
 * neighbours) are clipped by a rising edge or drift up on a falling one.
 *
 * Every height change is compensated onto scrollTop inside the pre-paint
 * ResizeObserver callback, in both directions and at any scroll position:
 * the content the reader sees next to the input stays next to the input.
 *
 * Growing the pane moves `scrollTop` *up*, which is the direction the
 * transcript reads as the reader pulling away from the tail. The hook therefore
 * records each write in `programmaticScrollTopRef`, so `handleScroll` can tell
 * this compensation apart from a real pull instead of latching the follow off
 * for the rest of a streaming answer.
 */
export function useBottomEdgeResizeCompensation(
  scrollContainerRef: RefObject<HTMLDivElement>,
  programmaticScrollTopRef: MutableRefObject<number | null>,
) {
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return undefined;

    let previousHeight = container.clientHeight;
    // WebKit can clamp scrollTop when safe-area padding disappears, then
    // report a different height after the keyboard animation has started.
    // Ignore scroll events from that intermediate layout until resize runs.
    let pinnedContentHeight: number | null = null;
    const rememberTail = () => {
      if (container.clientHeight !== previousHeight) return;
      const contentHeight = container.scrollHeight;
      pinnedContentHeight = contentHeight - previousHeight - container.scrollTop <= 1
        ? contentHeight
        : null;
    };
    rememberTail();
    container.addEventListener('scroll', rememberTail);
    const observer = new ResizeObserver(() => {
      const height = container.clientHeight;
      const delta = height - previousHeight;
      const contentHeight = container.scrollHeight;
      const maxScrollTop = contentHeight - height;
      const clampedToTail = delta > 0 && container.scrollTop >= maxScrollTop - 1;
      if (delta !== 0 && previousHeight > 0 && height > 0 && !clampedToTail) {
        // A streaming answer can grow independently of the pane. Leave
        // following new content to the transcript's existing scroll owner.
        const target = pinnedContentHeight === contentHeight
          ? maxScrollTop
          : container.scrollTop - delta;
        writeTranscriptScroll(container, { source: 'bottomEdge', target });
        noteScrollWrite('bottomEdge', container);
        programmaticScrollTopRef.current = container.scrollTop;
      }
      previousHeight = height;
      rememberTail();
    });
    observer.observe(container);
    return () => {
      container.removeEventListener('scroll', rememberTail);
      observer.disconnect();
    };
  }, [programmaticScrollTopRef, scrollContainerRef]);
}
