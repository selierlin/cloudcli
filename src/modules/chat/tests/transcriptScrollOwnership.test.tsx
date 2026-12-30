import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedMessage, OutlineJumpTarget, Project, ProjectSession } from '@/shared/types';

/**
 * The transcript's scroll position is written from five places coordinated by
 * refs and animation frames rather than by one owner. These tests pin user
 * ownership and same-row growth without relying on browser layout.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const SESSION_A = 'session-a';
const SESSION_B = 'session-b';
let nextFrameId = 1;
let frameCallbacks = new Map<number, FrameRequestCallback>();

function runAnimationFrame(timestamp = 16): void {
  const callbacks = [...frameCallbacks.values()];
  frameCallbacks.clear();
  callbacks.forEach(callback => callback(timestamp));
}

/**
 * Runs the frames the restore's settle loop needs to stand down on its own. It
 * waits for a run of consecutive stable frames rather than one, because a
 * platform write can land a frame or two behind the restore's own.
 */
function drainSettleLoop(): void {
  for (let frame = 0; frame < 12; frame += 1) {
    act(() => runAnimationFrame());
  }
}

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const buildMessage = (index: number, timestamp: string): NormalizedMessage => ({
  id: `m-${index}`,
  kind: 'text',
  role: index % 2 === 0 ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: SESSION_A,
  content: `message ${index}`,
  timestamp,
} as NormalizedMessage);

/** A transcript long enough that the render window is a strict tail slice. */
const buildMessages = (count: number): NormalizedMessage[] => Array.from(
  { length: count },
  (_, index) => buildMessage(index, new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()),
);

/**
 * jsdom has no layout, so scrollHeight/clientHeight are always 0 and assigning
 * scrollTop emits nothing. These are the exact reads the scroll code makes.
 */
function createContainer(
  scrollHeight: number,
  clientHeight: number,
  options: { quantizeScrollTop?: boolean } = {},
) {
  const element = document.createElement('div');
  const writes: number[] = [];
  let currentScrollHeight = scrollHeight;
  let currentClientHeight = clientHeight;
  let scrollTop = scrollHeight - clientHeight;

  const writeScrollTop = (next: number) => {
    // WebKit stores the offset on the device grid, so a fractional write comes
    // back a pixel short of what was asked for.
    scrollTop = options.quantizeScrollTop ? Math.trunc(next) : next;
    writes.push(scrollTop);
  };

  Object.defineProperty(element, 'scrollHeight', { get: () => currentScrollHeight });
  Object.defineProperty(element, 'clientHeight', { get: () => currentClientHeight });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: writeScrollTop,
  });

  return {
    element: element as HTMLDivElement,
    writes,
    get scrollHeight() { return currentScrollHeight; },
    setScrollHeight: (next: number) => {
      currentScrollHeight = next;
    },
    /** Moves the pane's bottom edge, as the keyboard and composer do. */
    setClientHeight: (next: number) => {
      currentClientHeight = next;
    },
    /**
     * Hands the offset to the platform: reads keep returning `value` and writes
     * are dropped, the way a phone's scroll view holds its own offset through a
     * deceleration. Each attempt is still recorded, so a case can count them.
     */
    pinScrollTop: (value: number) => {
      Object.defineProperty(element, 'scrollTop', {
        configurable: true,
        get: () => value,
        set: () => {
          writes.push(value);
        },
      });
    },
    /**
     * Hands the offset back after `pinScrollTop`: the platform's spring has
     * finished and writes are accepted again.
     */
    releaseScrollTop: (value?: number) => {
      if (value !== undefined) scrollTop = value;
      Object.defineProperty(element, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: writeScrollTop,
      });
    },
    /**
     * Moves the offset the way a coast does — the platform owns it, so nothing
     * is written and no attempt shows up in `writes`.
     */
    coastTo: (value: number) => {
      scrollTop = value;
    },
    /**
     * Moves the view the way a wheel, a drag or the scrollbar does: the offset
     * changes without going through the hook's own writes, then the browser
     * reports it with a scroll event.
     */
    userScrollTo: (next: number) => {
      scrollTop = next;
      element.dispatchEvent(new Event('scroll'));
    },
    /**
     * Rows above the fold grow after they are on screen, and the browser's scroll
     * anchoring moves the view by part of that growth, again with a scroll event.
     */
    layoutShift: (grewBy: number, shiftedBy: number) => {
      currentScrollHeight += grewBy;
      scrollTop += shiftedBy;
      element.dispatchEvent(new Event('scroll'));
    },
  };
}

/**
 * jsdom has no layout, so a pinned row's rect has to be scripted — but it must
 * respond to `scrollTop` the way real geometry does, or the restore's settle
 * loop would chase a rect that never converges.
 *
 * The row sits `baselineOffset` below the container top at the scrollTop it
 * was created at. The capture's first two reads see it there; from the third
 * read on, the widened window has landed and pushed the row down by
 * `pageInsertion` plus whatever `settleMore` has added — the second knob being
 * how lazy rows above settle from estimated placeholder heights to real ones.
 */
function createGeometryAwareRow(
  container: ReturnType<typeof createContainer>,
  baselineOffset: number,
  pageInsertion: number,
) {
  const initialTop = container.element.scrollTop;
  const row = document.createElement('div');
  row.setAttribute('data-message-timestamp', '2026-01-01T00:00:00.100Z');
  let settledMore = 0;
  let rowReads = 0;
  let followsScroll = true;
  row.getBoundingClientRect = () => {
    rowReads += 1;
    const landed = rowReads <= 2 ? 0 : pageInsertion + settledMore;
    const scrolled = followsScroll ? container.element.scrollTop - initialTop : 0;
    const top = baselineOffset + landed - scrolled;
    return { top, bottom: top + 100, height: 100 } as DOMRect;
  };
  return {
    row,
    /** Grows the height inserted above the row, as lazy rows settling do. */
    settleMore: (px: number) => {
      settledMore += px;
    },
    /**
     * Leaves the rect where the last read put it, the way a node outside the
     * scroll flow behaves: the transcript can clone a row into a sticky header
     * or a hidden duplicate, and `scrollTop` never moves that copy.
     */
    detachFromScroll: () => {
      followsScroll = false;
    },
  };
}

/**
 * A row whose rect follows the offset the way a real row inside the transcript
 * does. The jump's landing loop measures the row's centre every frame, so a
 * rect that ignored `scrollTop` would never converge in jsdom.
 */
function createScrollAwareRow(
  container: ReturnType<typeof createContainer>,
  contentTop: number,
  height: number,
  timestamp: string,
): HTMLDivElement {
  const row = document.createElement('div');
  row.setAttribute('data-message-timestamp', timestamp);
  row.getBoundingClientRect = () => {
    const top = contentTop - container.element.scrollTop;
    return { top, bottom: top + height, height } as DOMRect;
  };
  return row;
}

/**
 * jsdom has no hit testing at all — `document.elementFromPoint` is not even
 * defined — so the native bridge's landing check has to be scripted. The
 * returned restore runs whether or not the case threw.
 */
function stubElementFromPoint(hit: Element | null): () => void {
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => hit,
  });
  return () => {
    if (original) Object.defineProperty(document, 'elementFromPoint', original);
    else delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
  };
}

type SlotOverrides = {
  hasMore?: boolean;
  total?: number;
  newerCursor?: string | null;
};

function createStore(
  messagesBySession: Map<string, NormalizedMessage[]>,
  overrides: SlotOverrides = {},
) {
  // A hydrated slot, so the session-loading effect takes its early return
  // instead of re-fetching on every render.
  const slotFor = (sessionId: string) => {
    const count = messagesBySession.get(sessionId)?.length ?? 0;
    return {
      fetchedAt: 1,
      status: 'idle' as const,
      total: overrides.total ?? count,
      hasMore: overrides.hasMore ?? false,
      offset: count,
      turnPageInfo: overrides.newerCursor === undefined
        ? null
        : {
            mode: 'turns' as const,
            snapshotVersion: 'snapshot-1',
            nextCursor: null,
            newerCursor: overrides.newerCursor,
            partial: { older: false, newer: false },
          },
    };
  };

  return {
    fetchFromServer: vi.fn(async (sessionId: string, _options?: unknown) => slotFor(sessionId)),
    fetchMore: vi.fn(async (sessionId: string) => ({ slot: slotFor(sessionId), prependedCount: 0 })),
    fetchNewer: vi.fn(async (sessionId: string) => ({ slot: slotFor(sessionId), appendedCount: 0 })),
    appendRealtime: vi.fn(),
    refreshLatestFromServer: vi.fn(async (sessionId: string) => ({
      slot: slotFor(sessionId),
      applied: true,
      changed: false,
      deferred: false,
    })),
    setActiveSession: vi.fn(),
    isStale: vi.fn(() => false),
    updateStreamingBatch: vi.fn(),
    updateStreaming: vi.fn(),
    finalizeStreaming: vi.fn(),
    getMessages: vi.fn((sessionId: string) => messagesBySession.get(sessionId) ?? []),
    getSessionSlot: vi.fn((sessionId: string) => slotFor(sessionId)),
  };
}

async function renderChatSessionState(options: {
  session: ProjectSession;
  store: ReturnType<typeof createStore>;
  isActive?: boolean;
  onJumpLanded?: (target: OutlineJumpTarget) => void;
}) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');

  return renderHook(
    ({ session, isActive = true }: { session: ProjectSession; isActive?: boolean }) =>
      useChatSessionState({
        isActive,
        selectedProject: project,
        selectedSession: session,
        ws: null,
        sendMessage: vi.fn(),
        statusCheckSentAtRef: { current: new Map() },
        lastSeqRef: { current: new Map() },
        sessionStore: options.store as never,
        onJumpLanded: options.onJumpLanded,
      }),
    { initialProps: { session: options.session, isActive: options.isActive } as { session: ProjectSession; isActive?: boolean } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  nextFrameId = 1;
  frameCallbacks = new Map();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrameId++;
    frameCallbacks.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frameCallbacks.delete(id);
  });
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

describe('deferred scroll-to-bottom', () => {
  it('lets the user cancel the initial settle loop', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
      result.current.setIsUserScrolledUp(true);
      runAnimationFrame();
    });

    assert.deepEqual(container.writes, []);
  });

  it('does not yank the view back down when the user scrolls up inside the delay', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // A new row lands while the user is at the bottom: one follow frame is armed.
    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    // ...and the user drags upward before it fires.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    container.writes.length = 0;

    act(() => {
      vi.advanceTimersByTime(200);
      runAnimationFrame();
    });

    assert.deepEqual(
      container.writes,
      [],
      `a scroll armed before the user scrolled up must not fire afterwards; got ${JSON.stringify(container.writes)}`,
    );
  });

  it('takes the viewport back to the tail when the reader sends a message', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // The container's own wheel/touch listeners are attached by an effect that
    // bails while the ref is still empty, so one more commit is what arms them.
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    // The reader pulls up a moment before sending. That arms the stand-down
    // window the follow honours, so a send that did not override it would leave
    // the transcript exactly where the reader left it.
    act(() => {
      const wheel = new Event('wheel');
      Object.defineProperty(wheel, 'deltaY', { value: -120 });
      container.element.dispatchEvent(wheel);
      result.current.setIsUserScrolledUp(true);
      // Retire the initial settle loop while the reader owns the viewport — its
      // tick stops on the latch — so it cannot later stand in for the follow
      // and mask the send's own behaviour.
      runAnimationFrame();
    });
    assert.equal(result.current.isUserScrolledUp, true);
    container.writes.length = 0;

    // Sending is the one moment the intent to return to the tail cannot be
    // ambiguous, so it has to outrank both.
    act(() => {
      result.current.scrollToLatest();
    });
    assert.equal(result.current.isUserScrolledUp, false, 'a send clears the reader latch');
    assert.equal(container.writes.at(-1), 5000, 'a send writes the tail immediately');

    // A long transcript answers that single write with geometry that keeps
    // moving as lazy rows, markdown and images settle. The follow loop owns the
    // position from here, so each later frame re-pins the new bottom rather
    // than stranding the view short of the message just sent.
    const writesAfterSend = container.writes.length;
    act(() => {
      container.setScrollHeight(5400);
      runAnimationFrame();
    });
    assert.equal(container.writes.at(-1), 5400, 'the follow loop keeps pinning as the transcript grows');

    act(() => {
      container.setScrollHeight(6000);
      runAnimationFrame();
    });
    assert.equal(container.writes.at(-1), 6000);
    assert.ok(
      container.writes.length > writesAfterSend + 1,
      'the follow loop stayed armed past the first frame',
    );
  });

  it('takes the viewport back to the tail when the affordance is pressed', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
      result.current.setIsUserScrolledUp(true);
      runAnimationFrame();
    });
    assert.equal(result.current.isUserScrolledUp, true);
    container.writes.length = 0;

    // The jump lands exactly on the offset this writer records, and the scroll
    // handler excludes a landing on our own write as evidence that the reader
    // moved down — so the press itself has to release the latch, or the
    // affordance would stay on screen after doing its job.
    act(() => {
      result.current.scrollToBottomAndReset();
    });
    assert.equal(result.current.isUserScrolledUp, false, 'the affordance releases the reader latch');
    assert.equal(container.writes.at(-1), 5000, 'the affordance writes the tail');

    // Releasing the latch is also what hands the position to the follow loop,
    // which keeps pinning when the pane's deceleration overwrites the write.
    act(() => {
      container.setScrollHeight(5400);
      runAnimationFrame();
    });
    assert.equal(container.writes.at(-1), 5400, 'the follow loop keeps the tail pinned');
  });

  it('swaps a jump window for the real tail before scrolling', async () => {
    // An outline jump leaves a window around the hit; the rows after it are
    // behind `newerCursor`. Scrolling to the end of that window would land on
    // the newest loaded row (the middle of the conversation), not the tail.
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(3)],
    ]);
    const store = createStore(messages, { newerCursor: 'newer-1', hasMore: true });
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
      result.current.setIsUserScrolledUp(true);
      runAnimationFrame();
    });
    container.writes.length = 0;

    await act(async () => {
      result.current.scrollToBottomAndReset();
    });

    expect(store.fetchFromServer).toHaveBeenCalledWith(
      SESSION_A,
      expect.objectContaining({ pageMode: 'turns' }),
    );
    assert.equal(container.writes.at(-1), 5000, 'the real tail is written after the swap');
  });

  it('answers a native tail press that landed on the affordance', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
      result.current.setIsUserScrolledUp(true);
      runAnimationFrame();
    });
    container.writes.length = 0;

    // A press that lands while iOS is decelerating reaches no DOM listener, so
    // the native side hands its point over instead and the hit test decides.
    const affordance = document.createElement('div');
    affordance.setAttribute('data-transcript-tail-affordance', '');
    document.body.appendChild(affordance);
    const restoreHitTest = stubElementFromPoint(affordance);

    act(() => {
      const host = window as Window & { __cloudcliTailTap?: (x: number, y: number) => void };
      host.__cloudcliTailTap?.(120, 700);
    });

    assert.equal(result.current.isUserScrolledUp, false, 'the native press releases the reader latch');
    assert.equal(container.writes.at(-1), 5000, 'the native press writes the tail');

    restoreHitTest();
    affordance.remove();
  });

  it('leaves a native press elsewhere on the pane to the brake it caused', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
      result.current.setIsUserScrolledUp(true);
      runAnimationFrame();
    });
    container.writes.length = 0;

    // A finger anywhere else is the reader stopping the scroll, not asking for
    // the tail: the brake alone is the answer, and the viewport must stay put.
    const messageRow = document.createElement('div');
    document.body.appendChild(messageRow);
    const restoreHitTest = stubElementFromPoint(messageRow);

    act(() => {
      const host = window as Window & { __cloudcliTailTap?: (x: number, y: number) => void };
      host.__cloudcliTailTap?.(120, 300);
    });

    assert.equal(result.current.isUserScrolledUp, true, 'the reader keeps the viewport');
    assert.deepEqual(container.writes, [], 'the pane is not moved');

    restoreHitTest();
    messageRow.remove();
  });

  it('follows content growth inside the same message', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // A streaming flush appends text to the row already on screen: the row
    // count is unchanged, so a follow keyed on `length` would miss it. The
    // store hands back a fresh array (new reference, same count), as
    // `updateStreaming` does on every flush.
    messages.set(SESSION_A, [
      { ...buildMessage(0, '2026-01-01T00:00:00.000Z'), content: 'message 0 grown' },
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });
    container.writes.length = 0;

    act(() => {
      runAnimationFrame();
    });

    expect(container.writes).toContain(container.scrollHeight);
  });

  it('follows the bottom throughout an animated reasoning collapse', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      result.current.followTranscriptLayout(350);
      container.setScrollHeight(4200);
      runAnimationFrame();
    });
    expect(container.writes.at(-1)).toBe(4200);

    act(() => {
      vi.advanceTimersByTime(200);
      container.setScrollHeight(3500);
      runAnimationFrame();
    });
    expect(container.writes.at(-1)).toBe(3500);

    act(() => {
      vi.advanceTimersByTime(150);
      container.setScrollHeight(3000);
      runAnimationFrame();
    });
    expect(container.writes.at(-1)).toBe(3000);

    act(() => runAnimationFrame());
    act(() => runAnimationFrame());
    expect(frameCallbacks.size).toBe(0);
  });

  it('waits for cross-frame geometry stability after the main thread misses the deadline', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      result.current.followTranscriptLayout(350);
      vi.advanceTimersByTime(600);
      container.setScrollHeight(3000);
      runAnimationFrame();
    });

    expect(container.writes.at(-1)).toBe(3000);
    expect(frameCallbacks.size).toBe(1);
    act(() => runAnimationFrame());
    expect(frameCallbacks.size).toBe(1);
    act(() => runAnimationFrame());
    expect(frameCallbacks.size).toBe(0);
  });

  it('stops following a reasoning collapse as soon as the user scrolls away', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      result.current.followTranscriptLayout(350);
      runAnimationFrame();
      result.current.setIsUserScrolledUp(true);
    });
    const writeCount = container.writes.length;

    act(() => {
      vi.advanceTimersByTime(200);
      container.setScrollHeight(3500);
      runAnimationFrame();
    });
    expect(container.writes).toHaveLength(writeCount);
    expect(frameCallbacks.size).toBe(0);
  });

  it('still sticks to the bottom when the user has not scrolled away', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });
    container.writes.length = 0;

    act(() => {
      runAnimationFrame();
    });

    expect(container.writes).toContain(container.scrollHeight);
  });

  it('cancels a queued follow frame when the Chat tab becomes inactive', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    container.writes.length = 0;

    act(() => runAnimationFrame());
    assert.deepEqual(container.writes, []);
  });
});

describe('tail affordance visibility', () => {
  /**
   * The ownership latch sets on the first pixel of an upward move so the follow
   * loop never fights a drag, but that is far too eager to put a "back to
   * bottom" button over the message the reader has only just started re-reading.
   * The button therefore has its own two-threshold gap, and a drag that stays
   * between the two must not make it blink.
   */
  it('waits until the reader has left the tail behind, then stays until they return', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
      await Promise.resolve();
    });

    const scrollTo = async (top: number): Promise<void> => {
      container.element.scrollTop = top;
      await act(async () => {
        container.element.dispatchEvent(new Event('scroll'));
        await Promise.resolve();
      });
    };

    // The first sample only establishes where the viewport started.
    await scrollTo(4500);

    // A few pixels of upward drift are enough to stop following…
    await scrollTo(4495);
    assert.equal(result.current.isUserScrolledUp, true, 'the first pixel takes ownership');
    assert.equal(result.current.showTailAffordance, false, 'but the button stays out of the way');

    // …while the button needs a real gap, here 200px.
    await scrollTo(4300);
    assert.equal(result.current.showTailAffordance, true, 'a real gap brings the button out');

    // Coming back to 70px is past the withdraw threshold, so it stays — the
    // hysteresis is what keeps a coast resting there from flickering.
    await scrollTo(4430);
    assert.equal(result.current.showTailAffordance, true, 'the button holds inside the band');

    await scrollTo(4470);
    assert.equal(result.current.showTailAffordance, false, 'coming back withdraws it');

    // Returning to the tail hands the viewport back, and the flag must not
    // survive into the next drag or the button would appear on its first pixel.
    await scrollTo(4300);
    act(() => {
      result.current.scrollToBottomAndReset();
    });
    await scrollTo(4499);
    assert.equal(result.current.showTailAffordance, false, 'a jump to the tail resets the button');
  });
});

describe('a busy session that keeps adding messages', () => {
  // Issue #1633: with tool output arriving every second or two, the first few
  // pixels of a scroll up were still inside the 50px "near bottom" band, so
  // the next message pulled the view back to the bottom.
  it('leaves a reader who moved up a few pixels where they are when the next message lands', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const addMessage = (index: number) => {
      messages.set(SESSION_A, [
        ...messages.get(SESSION_A)!,
        buildMessage(index, `2026-01-01T00:00:0${index}.000Z`),
      ]);
      act(() => {
        rerender({ session: { id: SESSION_A } as ProjectSession });
      });
    };

    // The session is followed at the bottom while its messages arrive.
    addMessage(1);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    // The reader starts to scroll up: 20px, well inside the 50px band.
    await act(async () => {
      container.userScrollTo(5000 - 500 - 20);
    });
    container.writes.length = 0;

    addMessage(2);
    act(() => {
      vi.advanceTimersByTime(400);
    });

    assert.deepEqual(
      container.writes,
      [],
      `the next message must not pull a reader who moved up back to the bottom; got ${JSON.stringify(container.writes)}`,
    );
  });
});

describe('following a row that grows in place', () => {
  /** The row a streamed reply is rewritten into on every tick. */
  const streamedRow = (content: string): NormalizedMessage => ({
    id: `__streaming_${SESSION_A}`,
    kind: 'stream_delta',
    role: 'assistant',
    provider: 'claude',
    sessionId: SESSION_A,
    content,
    timestamp: '2026-01-01T00:00:01.000Z',
  } as NormalizedMessage);

  /**
   * Opens session A on a prompt and the first words of its reply, with the
   * view resting on the bottom edge and the scroll listener attached.
   */
  async function openStreamingSession() {
    // An earlier reply first: the row the jumps below go to. It is a reply, and
    // long enough to be quoted, because a quote is only looked for in replies.
    const earlier = {
      ...buildMessage(1, '2025-12-31T23:59:00.000Z'),
      content: 'You can read the installation guide before running the setup script on the server.',
    } as NormalizedMessage;
    const prompt = buildMessage(0, '2026-01-01T00:00:00.000Z');
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [earlier, prompt]]]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const stream = (content: string) => {
      messages.set(SESSION_A, [earlier, prompt, streamedRow(content)]);
      act(() => {
        rerender({ session: { id: SESSION_A } as ProjectSession });
      });
    };

    // The reply's row arrives, and its deferred scroll runs out.
    stream('The first');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    container.writes.length = 0;

    return { container, result, stream };
  }

  it('keeps the newest text in view while a reply streams in', async () => {
    const { container, stream } = await openStreamingSession();

    // Same row, more text: the row count the deferred scroll waits for is unchanged.
    stream('The first words of a reply that keeps growing past the bottom of the view');

    assert.deepEqual(
      container.writes,
      [container.scrollHeight],
      'the view must be pinned to the bottom in the same commit the text grew in',
    );
  });

  it('lets the reader move up a few pixels without being pulled back', async () => {
    const { container, result, stream } = await openStreamingSession();

    // 20px above the bottom edge: still inside the 50px "near bottom" band.
    await act(async () => {
      container.userScrollTo(5000 - 500 - 20);
    });

    assert.equal(
      result.current.isUserScrolledUp,
      true,
      'moving up off the bottom edge must stop the following, however short the move',
    );

    stream('The first words of a reply that keeps growing past the bottom of the view');
    act(() => {
      vi.advanceTimersByTime(200);
    });

    assert.deepEqual(
      container.writes,
      [],
      `a reader who moved up must stay where they are; got ${JSON.stringify(container.writes)}`,
    );
  });

  it('keeps following after late layout leaves a gap the reader did not make', async () => {
    const { container, result, stream } = await openStreamingSession();

    // Measured in Chromium on a freshly opened session: 93px taller, view moved by 43px.
    await act(async () => {
      container.userScrollTo(5000 - 500);
      container.layoutShift(93, 43);
      container.layoutShift(60, 0);
    });
    assert.equal(result.current.isUserScrolledUp, false, 'the reader has not moved');

    stream('The first words of a reply that keeps growing past the bottom of the view');
    expect(container.writes).toContain(container.scrollHeight);

    // A real scroll up still stops it, also when rows grow in the same moment.
    await act(async () => {
      container.userScrollTo(container.scrollHeight - 500 - 20);
      container.layoutShift(40, 10);
    });
    assert.equal(result.current.isUserScrolledUp, true);
  });

  it('does not take a first scroll sample for the reader\'s without a move', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]]]);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store: createStore(messages),
    });
    // Attached after the last render, so the hook has not recorded a position.
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    container.element.scrollTop = 1000;

    await act(async () => {
      await result.current.handleScroll();
    });

    assert.equal(result.current.isUserScrolledUp, false);
  });

  it('keeps following a streamed reply after an unobserved first scroll sample', async () => {
    const earlier = {
      ...buildMessage(1, '2025-12-31T23:59:00.000Z'),
      content: 'You can read the installation guide before running the setup script on the server.',
    } as NormalizedMessage;
    const prompt = buildMessage(0, '2026-01-01T00:00:00.000Z');
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [earlier, prompt]]]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // The first observed sample moved without a reader gesture; the local
    // ownership rules must leave the follow armed rather than latching it off.
    container.element.scrollTop = 1000;
    await act(async () => {
      await result.current.handleScroll();
    });
    assert.equal(result.current.isUserScrolledUp, false);

    messages.set(SESSION_A, [earlier, prompt, streamedRow('The first')]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
      vi.advanceTimersByTime(200);
    });
    container.writes.length = 0;

    messages.set(SESSION_A, [earlier, prompt, streamedRow('The first words of a reply that keeps growing')]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
    });

    expect(container.writes).toContain(container.scrollHeight);
  });

  /**
   * Puts a row into the pane, `fromBottom` px above the bottom edge of the
   * content, and jumps to it: directly, or through a quote taken from it.
   */
  async function revealRowAbove(
    session: Awaited<ReturnType<typeof openStreamingSession>>,
    fromBottom: number,
    through: 'message' | 'quote' = 'message',
  ) {
    const { container, result } = session;
    const earlier = result.current.chatMessages[0];
    const row = document.createElement('div');
    row.setAttribute('data-message-timestamp', String(earlier.timestamp));
    row.getBoundingClientRect = () => (
      { top: container.scrollHeight - fromBottom - container.element.scrollTop, height: 40 } as DOMRect
    );
    container.element.appendChild(row);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });

    const writesBefore = container.writes.length;
    await act(async () => {
      if (through === 'message') {
        result.current.revealMessage(earlier);
      } else {
        result.current.revealQuoteSource(String(earlier.content));
      }
    });
    // A row already in view at the bottom needs no write; a quote's way there
    // still goes through the search jump, which waits a little.
    if (fromBottom > 500) {
      for (let waited = 0; waited < 2000 && container.writes.length === writesBefore; waited += 50) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
      }
      assert.ok(container.writes.length > writesBefore, 'the jump must move the viewport');
    } else if (through === 'quote') {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
    }
  }

  it.each(['message', 'quote'] as const)('does not cancel a jump to an earlier row (%s) when text streams in before the jump moves', async (through) => {
    const session = await openStreamingSession();
    const { container, result, stream } = session;
    await act(async () => {
      container.userScrollTo(5000 - 500);
    });

    await revealRowAbove(session, 4000, through);
    container.writes.length = 0;
    stream('The first words, and more');
    // The smooth scroll starts slowly: one pixel is still on the bottom edge.
    await act(async () => {
      container.userScrollTo(5000 - 500 - 1);
    });
    stream('The first words, and more, and more again');

    assert.deepEqual(container.writes, [], 'the view must be left to the jump');
    assert.equal(result.current.isUserScrolledUp, true);
  });

  it('keeps following after a jump to a row that is in view at the bottom', async () => {
    const session = await openStreamingSession();

    await revealRowAbove(session, 100);

    assert.equal(session.result.current.isUserScrolledUp, false);
  });

  it('follows again once the reader scrolls back down to the bottom', async () => {
    const { container, result, stream } = await openStreamingSession();

    const pull = new Event('wheel');
    Object.defineProperty(pull, 'deltaY', { value: -20 });
    act(() => {
      container.element.dispatchEvent(pull);
    });
    await act(async () => {
      container.userScrollTo(5000 - 500 - 20);
    });
    await act(async () => {
      container.userScrollTo(5000 - 500);
    });
    assert.equal(result.current.isUserScrolledUp, false);
    container.writes.length = 0;

    stream('The first words of a reply that keeps growing past the bottom of the view');

    expect(container.writes).toContain(container.scrollHeight);
  });
});

describe('search jump ownership', () => {
  it('requests a bounded Turn seek instead of loading the full transcript', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 0 target',
      __searchTargetTimestamp: '2026-01-01T00:00:00.000Z',
      __searchTargetAnchorId: 'uuid-1',
    } as unknown as ProjectSession;

    await renderChatSessionState({ session: searchSession, store });
    await act(async () => {
      await Promise.resolve();
    });

    const searchRequest = store.fetchFromServer.mock.calls.find(
      ([, options]) => Boolean((options as { seek?: unknown } | undefined)?.seek),
    );
    assert.ok(searchRequest);
    const options = searchRequest?.[1] as {
      pageMode?: string;
      seek?: unknown;
      limit?: number | null;
    };
    assert.equal(options.pageMode, 'turns');
    assert.deepEqual(options.seek, {
      snippet: 'message 0 target',
      timestamp: '2026-01-01T00:00:00.000Z',
      transcriptAnchorId: 'uuid-1',
      // Whole Turns on each side, so the landing loop can centre the hit.
      beforeTurns: 2,
      afterTurns: 1,
    });
    assert.equal('limit' in options, false);
  });

  /**
   * The jump's landing loop can brush the top edge on its way to the row. The
   * pager used to read that as the reader reaching for older history, and its
   * prepended page plus anchor restore moved the viewport under the landing —
   * the target ended at the edge instead of centred. The jump owns the viewport
   * until the loop has measured the row centred.
   */
  it('reports the message a search jump actually landed on', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(30)]]);
    const store = createStore(messages);
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 12',
      __searchTargetTimestamp: '2026-01-01T00:00:12.000Z',
    } as unknown as ProjectSession;
    const onJumpLanded = vi.fn();

    const { result } = await renderChatSessionState({ session: searchSession, store, onJumpLanded });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    const targetRow = createScrollAwareRow(container, 1000, 50, '2026-01-01T00:00:12.000Z');
    container.element.appendChild(targetRow);

    await act(async () => {
      await Promise.resolve();
    });
    drainSettleLoop();

    assert.deepEqual(onJumpLanded.mock.calls, [[{
      sessionId: SESSION_A,
      timestamp: '2026-01-01T00:00:12.000Z',
      snippet: 'message 12',
    }]]);
  });

  it('keeps the top pager quiet until the jump lands', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(30)]]);
    const store = createStore(messages, { hasMore: true, total: 500 });
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 12',
      __searchTargetTimestamp: '2026-01-01T00:00:12.000Z',
    } as unknown as ProjectSession;

    const { result } = await renderChatSessionState({ session: searchSession, store });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // 1000px into the content, so centring it in a 500px pane means 775.
    const targetRow = createScrollAwareRow(
      container, 1000, 50, '2026-01-01T00:00:12.000Z',
    );
    container.element.appendChild(targetRow);

    await act(async () => {
      await Promise.resolve();
    });

    // The jump passes the top edge before it lands.
    container.element.scrollTop = 0;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 0, 'the jump must not page in older rows');

    container.element.scrollTop = 4500;
    drainSettleLoop();
    assert.equal(container.element.scrollTop, 775, 'the row ends centred');
    expect(targetRow.classList.contains('search-highlight-flash')).toBe(true);
    assert.equal(frameCallbacks.size, 0, 'and the loop releases the viewport');

    // Once the jump releases the viewport, reaching the top pages again.
    container.element.scrollTop = 0;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);
  });

  it('does not follow the user into the next session', { timeout: 20_000 }, async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
      [SESSION_B, [buildMessage(1, '2026-01-01T00:00:05.000Z')]],
    ]);
    const store = createStore(messages);
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 0',
      __searchTargetTimestamp: '2026-01-01T00:00:00.000Z',
    } as unknown as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session: searchSession, store });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    // The row session B renders. A jump requested against session A looks its
    // hit up by timestamp and, on its last wait frame, accepts the nearest row
    // it can find — which, after the switch, is this one.
    const sessionBRow = document.createElement('div');
    sessionBRow.setAttribute('data-message-timestamp', '2026-01-01T00:00:05.000Z');
    container.element.appendChild(sessionBRow);

    // Let the jump arm: its first frames are spent waiting for the row.
    await act(async () => {
      await Promise.resolve();
    });
    act(() => runAnimationFrame());

    // The user gives up waiting and opens a different session.
    await act(async () => {
      rerender({ session: { id: SESSION_B } as ProjectSession, isActive: true });
    });

    // Let every queued frame and timer run out.
    drainSettleLoop();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    assert.equal(
      sessionBRow.classList.contains('search-highlight-flash'),
      false,
      'a jump requested in the previous session must not land on one of its rows',
    );
    assert.equal(frameCallbacks.size, 0, 'and must not leave a landing loop armed');
  });

  it('hands the viewport to the reader once a jump lands off the tail', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(30)]]);
    const store = createStore(messages, { hasMore: true, total: 500 });
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 12',
      __searchTargetTimestamp: '2026-01-01T00:00:12.000Z',
    } as unknown as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session: searchSession, store });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {
      rerender({ session: searchSession, isActive: true });
    });
    const targetRow = createScrollAwareRow(container, 1000, 50, '2026-01-01T00:00:12.000Z');
    container.element.appendChild(targetRow);

    await act(async () => {
      await Promise.resolve();
    });
    drainSettleLoop();
    assert.equal(container.element.scrollTop, 775, 'the jump lands on the row');
    assert.equal(
      result.current.isUserScrolledUp,
      true,
      'the reader asked for this row, so the follow must stand down',
    );

    // Dragging down toward the tail to read on, then lifting the finger partway:
    // the lift must not resume the follow and pull the viewport to the bottom.
    container.writes.length = 0;
    await act(async () => {
      container.element.dispatchEvent(new TouchEvent('touchstart'));
      container.element.scrollTop = 900;
      container.writes.length = 0;
      container.element.dispatchEvent(new TouchEvent('touchmove'));
      container.element.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    assert.deepEqual(container.writes, [], 'the drag owns the viewport');
    await act(async () => {
      container.element.dispatchEvent(new TouchEvent('touchend'));
    });
    assert.deepEqual(
      container.writes,
      [],
      'a lift after the jump must leave the reader where the drag stopped',
    );
  });

  it('keeps the reader on the turning window when a newer page appends below', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(30)]]);
    const overrides: SlotOverrides = { newerCursor: 'newer-1', total: 60 };
    const store = createStore(messages, overrides);
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 12',
      __searchTargetTimestamp: '2026-01-01T00:00:12.000Z',
    } as unknown as ProjectSession;

    let finishNewerFetch: (() => void) | null = null;
    store.fetchNewer.mockImplementation((sessionId: string) => new Promise((resolve) => {
      finishNewerFetch = () => {
        const appended = buildMessages(60).slice(30);
        messages.set(SESSION_A, [...messages.get(SESSION_A)!, ...appended]);
        overrides.newerCursor = null;
        resolve({ slot: store.getSessionSlot(sessionId), appendedCount: appended.length });
      };
    }));

    const { result, rerender } = await renderChatSessionState({
      session: searchSession,
      store,
      isActive: false,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {
      rerender({ session: searchSession, isActive: true });
    });
    const targetRow = createScrollAwareRow(container, 1000, 50, '2026-01-01T00:00:12.000Z');
    container.element.appendChild(targetRow);

    await act(async () => {
      await Promise.resolve();
    });
    drainSettleLoop();
    assert.equal(container.element.scrollTop, 775, 'the jump lands on the row');
    assert.equal(result.current.isUserScrolledUp, true);

    // The reader wheels down to the bottom of the loaded window. It still has
    // a newer page, so this is not the transcript's tail and must not hand the
    // viewport to the follow writer.
    await act(async () => {
      container.element.scrollTop = 4500;
      const wheelDown = new Event('wheel');
      Object.defineProperty(wheelDown, 'deltaY', { value: 120 });
      container.element.dispatchEvent(wheelDown);
      container.element.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    assert.equal(store.fetchNewer.mock.calls.length, 1);
    assert.equal(result.current.isUserScrolledUp, true, 'the window bottom is not the real tail');

    // The appended page commits and the cursor is exhausted. The follow must
    // still stand down: otherwise it writes the new bottom and skips the
    // rows in between.
    container.setScrollHeight(8000);
    container.writes.length = 0;
    await act(async () => {
      finishNewerFetch?.();
      await Promise.resolve();
    });
    drainSettleLoop();
    assert.equal(result.current.isUserScrolledUp, true);
    assert.ok(
      container.writes.every((offset) => offset < 7000),
      `an appended newer page must not pin the reader to its end; got ${JSON.stringify(container.writes)}`,
    );

    // Once the real tail is loaded, scrolling down to it hands the viewport
    // back as usual.
    await act(async () => {
      container.element.scrollTop = 7500;
      const wheelDownAtTail = new Event('wheel');
      Object.defineProperty(wheelDownAtTail, 'deltaY', { value: 120 });
      container.element.dispatchEvent(wheelDownAtTail);
      container.element.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    assert.equal(result.current.isUserScrolledUp, false);
  });

  it('restores the follow when a jump lands back on the tail from a latched viewport', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(30)]]);
    const store = createStore(messages, { hasMore: true, total: 500 });
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 29',
      __searchTargetTimestamp: '2026-01-01T00:00:29.000Z',
    } as unknown as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session: searchSession, store });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {
      rerender({ session: searchSession, isActive: true });
      result.current.setIsUserScrolledUp(true);
    });
    const targetRow = createScrollAwareRow(container, 4850, 50, '2026-01-01T00:00:29.000Z');
    container.element.appendChild(targetRow);

    await act(async () => {
      await Promise.resolve();
    });
    drainSettleLoop();
    // jsdom does not clamp writes, so the restored follow may write past the
    // real maximum; the viewport is on the tail either way.
    assert.ok(container.element.scrollTop >= 4500, 'the jump lands on the tail');
    assert.equal(
      result.current.isUserScrolledUp,
      false,
      'a landing on the tail hands the viewport back to the follow',
    );
  });
});

describe('paging at the top of the loaded window', () => {
  it('loads the next newer Turn page when the reader wheels down at a sought window bottom', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(2)]]);
    const store = createStore(messages, { total: 6, newerCursor: 'newer-1' });
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(1000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });

    await act(async () => {
      container.element.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
      await Promise.resolve();
    });

    assert.equal(store.fetchNewer.mock.calls.length, 1);
  });

  it('does not mark a sought window complete after only its older side reaches the start', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(2)]]);
    const store = createStore(messages, {
      hasMore: true,
      total: 6,
      newerCursor: 'newer-1',
    });
    store.fetchMore.mockImplementation(async (sessionId: string) => ({
      slot: {
        ...store.getSessionSlot(sessionId),
        hasMore: false,
        turnPageInfo: {
          mode: 'turns' as const,
          snapshotVersion: 'snapshot-1',
          nextCursor: null,
          newerCursor: 'newer-1',
          partial: { older: false, newer: false },
        },
      },
      prependedCount: 2,
    }));
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(1000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);

    container.element.scrollTop = 0;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });

    assert.equal(store.fetchMore.mock.calls.length, 1);
    assert.equal(result.current.allMessagesLoaded, false);
  });

  it('expands already loaded rows before requesting history and stops on an unchanged page', async () => {
    const messages = new Map([[SESSION_A, buildMessages(150)]]);
    const store = createStore(messages, { hasMore: true, total: 579 });
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(500, 500);
    container.element.append(createGeometryAwareRow(container, 50, 0).row);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);
    const initialCount = result.current.visibleMessages.length;
    for (let frame = 0; frame < 3; frame++) {
      await act(async () => runAnimationFrame());
    }
    assert.ok(result.current.visibleMessages.length > initialCount);
    assert.equal(store.fetchMore.mock.calls.length, 0);
    for (let frame = 0; frame < 15; frame++) {
      await act(async () => runAnimationFrame());
    }
    assert.equal(result.current.visibleMessages.length, 150);
    assert.equal(store.fetchMore.mock.calls.length, 1);
  });

  it.each([
    { fillsAfter: 2, expectedPages: 2 },
    { fillsAfter: 4, expectedPages: 4 },
    { fillsAfter: Infinity, expectedPages: 8 },
    { fillsAfter: 0, expectedPages: 0 },
  ])('fills until the tail clears the history prompt or reaches the page limit ($fillsAfter)', async ({ fillsAfter, expectedPages }) => {
    const messages = new Map([[SESSION_A, buildMessages(20)]]);
    const store = createStore(messages, { hasMore: true, total: 579 });
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(fillsAfter === 0 ? 1000 : 500, 500);
    container.element.append(createGeometryAwareRow(container, 50, 0).row);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    store.fetchMore.mockImplementation(async sessionId => {
      const page = store.fetchMore.mock.calls.length;
      messages.set(sessionId, buildMessages(20 + page * 10));
      // Collapsed process pages can leave just 12px of scrollable content.
      if (page === 2) container.setScrollHeight(512);
      if (page === fillsAfter) container.setScrollHeight(1000);
      return { slot: store.getSessionSlot(sessionId), prependedCount: 10 };
    });
    await act(async () => undefined);
    for (let frame = 0; frame < 32; frame++) {
      await act(async () => runAnimationFrame());
    }
    assert.equal(store.fetchMore.mock.calls.length, expectedPages);
    if (fillsAfter === 2) assert.equal(container.writes.at(-1), 1000);
  });

  it('keeps the reader\'s row when the opening fill lands after they scroll up', async () => {
    const latestPage = buildMessages(20);
    const olderPage = Array.from({ length: 20 }, (_, index) => ({
      ...buildMessage(index, new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()),
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, latestPage]]);
    const store = createStore(messages, { hasMore: true, total: 40 });

    let deliverPage: () => void = () => undefined;
    store.fetchMore.mockImplementation(() => new Promise((resolve) => {
      deliverPage = () => {
        messages.set(SESSION_A, [...olderPage, ...latestPage]);
        resolve({
          slot: {
            fetchedAt: 1, status: 'idle' as const, total: 40, hasMore: false, offset: 40, turnPageInfo: null,
          },
          prependedCount: olderPage.length,
        });
      };
    }) as never);

    let rowContentTop = 100;
    const getMessages = store.getMessages.getMockImplementation()!;
    store.getMessages.mockImplementation((sessionId: string) => {
      const list = getMessages(sessionId);
      if (list.length === 40) rowContentTop = 2100;
      return list;
    });

    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(560, 500);
    const pane = container.element;
    pane.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, width: 400, left: 0, right: 400 }) as DOMRect;
    pane.getClientRects = () => [pane.getBoundingClientRect()] as unknown as DOMRectList;
    const row = document.createElement('div');
    row.dataset.messageTimestamp = '2026-01-01T00:00:00.000Z';
    row.getBoundingClientRect = () => {
      const top = rowContentTop - pane.scrollTop;
      return { top, bottom: top + 100, height: 100, width: 400, left: 0, right: 400 } as DOMRect;
    };
    pane.appendChild(row);
    document.body.appendChild(pane);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    for (let frame = 0; frame < 6; frame++) {
      await act(async () => runAnimationFrame());
    }
    assert.equal(store.fetchMore.mock.calls.length, 1, 'the opening fill requests older history');

    pane.scrollTop = 20;
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    const rowTopBeforePage = row.getBoundingClientRect().top;

    await act(async () => {
      deliverPage();
      await Promise.resolve();
    });
    assert.equal(
      row.getBoundingClientRect().top,
      rowTopBeforePage,
      'the row the reader scrolled to must stay in place when the opening page lands',
    );
    drainSettleLoop();
    pane.remove();
  });

  it('retries the opening fill once the pane has laid out', async () => {
    const messages = new Map([[SESSION_A, buildMessages(20)]]);
    const store = createStore(messages, { hasMore: true, total: 40 });
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(500, 0);
    container.element.append(createGeometryAwareRow(container, 50, 0).row);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);
    for (let frame = 0; frame < 6; frame++) {
      await act(async () => runAnimationFrame());
    }
    assert.equal(store.fetchMore.mock.calls.length, 0, 'nothing is requested from an unlaid-out pane');

    container.setClientHeight(500);
    for (let frame = 0; frame < 4; frame++) {
      await act(async () => runAnimationFrame());
    }
    assert.equal(store.fetchMore.mock.calls.length, 1, 'the fill resumes once the pane has height');
  });

  /**
   * The reader sits at the top of a 20-message first page, which is where the
   * "showing N of M" bar is on screen. Every page below it in this session is
   * execution rows (thinking / tool calls / tool results), and a truncated
   * window collapses those into `display:none` members whose summary row lives
   * at the group's first member — an older row that has not been loaded yet.
   * The store therefore grows by 20 rows while the rendered geometry above the
   * reader grows by nothing at all.
   */
  it('keeps loading older pages when a page lands without adding scrollable height', async () => {
    const tail = buildMessages(20);
    const older = buildMessages(20).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages, { hasMore: true, total: 1941 });

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    // The scroll listener attaches on the effect that follows the first page's
    // load, so the container has to be in place before that state flush.
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);

    container.element.scrollTop = 0;
    container.writes.length = 0;

    store.fetchMore.mockImplementation(async (sessionId: string) => {
      messages.set(sessionId, [...older, ...(messages.get(sessionId) ?? [])]);
      return {
        slot: {
          fetchedAt: 1,
          status: 'idle' as const,
          total: 1941,
          hasMore: true,
          offset: messages.get(sessionId)?.length ?? 0,
          turnPageInfo: null,
        },
        prependedCount: older.length,
      };
    });

    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    assert.equal(
      store.fetchMore.mock.calls.length,
      1,
      'reaching the top must request the next page',
    );

    // Nothing appeared above the reader, so they push up again. That gesture is
    // a new request; a guard that latched on the invisible page would swallow it
    // and leave the pager dead while its bar stayed on screen.
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    assert.equal(
      store.fetchMore.mock.calls.length,
      2,
      'a page that inserted nothing the reader can scroll through must not lock the pager',
    );
  });

  it('stops retrying a page that left the loaded range where it was', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const store = createStore(messages, { hasMore: true, total: 1941 });

    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);

    // The server answers without moving the range: same offset, same cursor,
    // nothing prepended. (A truncated execution-row page can look like this.)
    store.fetchMore.mockImplementation(async (sessionId: string) => ({
      slot: store.getSessionSlot(sessionId),
      prependedCount: 0,
    }));

    container.element.scrollTop = 0;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(store.fetchMore.mock.calls.length, 1, 'the first reach must request a page');

    // The reader is still in the start band, so this is the same reach repeated.
    // A pager that only tracked "is a request running" would ask for the same
    // page again on every sample of the same gesture.
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      1,
      'a page that did not move the range must not be retried in place',
    );

    // Leaving the band and coming back is a new gesture, so the pager is armed
    // once more — the transcript stays reachable after a bad answer.
    container.element.scrollTop = 200;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    container.element.scrollTop = 0;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      2,
      'returning to the start band must offer the pager a new attempt',
    );
  });

  it('still serves one page per visit when the page does add scrollable height', async () => {
    const tail = buildMessages(20);
    const older = buildMessages(20).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages, { hasMore: true, total: 1941 });

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);

    container.element.scrollTop = 0;
    container.writes.length = 0;

    // The pinned row, scripted as in the render-window tests: 100px below the
    // container top before the page lands, 150px after — a page that pushes the
    // reader down far enough to release the guard, but not out of the top zone.
    const { row } = createGeometryAwareRow(container, 100, 50);
    container.element.appendChild(row);

    store.fetchMore.mockImplementation(async (sessionId: string) => {
      messages.set(sessionId, [...older, ...(messages.get(sessionId) ?? [])]);
      return {
        slot: {
          fetchedAt: 1,
          status: 'idle' as const,
          total: 1941,
          hasMore: true,
          offset: messages.get(sessionId)?.length ?? 0,
          turnPageInfo: null,
        },
        prependedCount: older.length,
      };
    });

    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    assert.equal(
      container.element.scrollTop,
      50,
      'the restore must move the reader down by the 50px the page inserted',
    );

    // Reading up at the top of the loaded window is the reader's state here;
    // it also stands the initial scroll-to-bottom loop down so the drained
    // frames below belong to the restore alone.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    // The settle loop the restore armed drains over the following frames
    // without writing anything (the geometry above is already stable), so it
    // cannot interfere with the pager guard exercised below.
    drainSettleLoop();
    assert.equal(frameCallbacks.size, 0);

    // Still inside the top zone, so the guard holds this gesture off...
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      1,
      'a page with real content above the reader keeps the one-page-per-visit rule',
    );

    // ...and releases when the reader actually moves down through the page it
    // inserted. A sample that lands back on the offset the restore wrote is not
    // that move — only the reader can supply it.
    await act(async () => {
      container.element.scrollTop = 60;
      container.element.dispatchEvent(new Event('scroll'));
    });
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      2,
      'a latched guard must stay releasable by the reader moving down',
    );

    container.element.remove();
  });

  it('keeps the reader\'s own drag out of the height it charges the page', async () => {
    const tail = buildMessages(20);
    const older = buildMessages(20).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages, { hasMore: true, total: 1941 });

    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);

    // The reader reaches the top zone and keeps dragging: the offset they leave
    // behind at the commit belongs to them, not to the page. The row's rect
    // follows the offset so the two are told apart by real geometry.
    const capturedAt = 60;
    let insertedAbove = 0;
    const row = document.createElement('div');
    row.setAttribute('data-message-timestamp', '2026-01-01T00:00:00.100Z');
    row.getBoundingClientRect = () => {
      const top = 120 + insertedAbove - (container.element.scrollTop - capturedAt);
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    };
    container.element.appendChild(row);
    container.element.scrollTop = capturedAt;
    container.writes.length = 0;

    // Hold the page on the wire so the drag can happen between capture and
    // commit — the window a phone keeps open for 150-450 ms.
    let landPage: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landPage = () => resolve({
        slot: {
          fetchedAt: 1,
          status: 'idle' as const,
          total: 1941,
          hasMore: true,
          offset: tail.length + older.length,
          turnPageInfo: null,
        },
        prependedCount: older.length,
      });
    }));

    act(() => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    // The reader drags 40 px further toward older rows while the page is in
    // flight, and the page then lands with 2000 px of rows above them. The
    // gesture is what makes the travel theirs: without it the same `scrollTop`
    // change is a page's own compensation landing behind the request, and
    // charging that to the reader pays it twice.
    container.element.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    container.element.scrollTop = 20;
    container.setScrollHeight(7000);
    insertedAbove = 2000;
    await act(async () => {
      landPage?.();
    });

    assert.deepEqual(
      container.writes,
      [20, 2020],
      `the restore must charge the page 2000 px, not the 180 the reader dragged; got ${JSON.stringify(container.writes)}`,
    );

    container.element.remove();
    drainSettleLoop();
  });

  /**
   * The pane sits past its top edge while the page is on the wire — the window a
   * phone holds for a few hundred milliseconds after the finger leaves. Every
   * rect is displaced by the spring itself and every write is dropped, so a page
   * committed there measures an insertion of zero and then lands as a visible
   * jump once the spring lets go. The commit has to wait for the edge.
   */
  it('holds a page that lands mid-spring until the edge comes back', async () => {
    const tail = buildMessages(20);
    const older = buildMessages(20).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages, { hasMore: true, total: 1941 });

    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);

    const { row } = createGeometryAwareRow(container, 100, 50);
    container.element.appendChild(row);
    container.element.scrollTop = 0;
    container.writes.length = 0;

    let landPage: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landPage = () => resolve({
        slot: {
          fetchedAt: 1,
          status: 'idle' as const,
          total: 1941,
          hasMore: true,
          offset: tail.length + older.length,
          turnPageInfo: null,
        },
        prependedCount: older.length,
      });
    }));

    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      1,
      'reaching the top of the window must request the next page',
    );

    // The finger lifts and the pane springs past its top edge: the platform
    // holds the offset and drops anything written to it.
    container.pinScrollTop(-80);
    await act(async () => {
      landPage?.();
    });
    assert.deepEqual(
      container.writes,
      [],
      'a page must not be committed while the spring owns the offset',
    );

    // The spring lands. The page is committed on the next frame, measured
    // against a rect the spring no longer shifts.
    container.releaseScrollTop(0);
    await act(async () => {
      runAnimationFrame();
    });
    await act(async () => undefined);

    assert.equal(
      container.element.scrollTop,
      50,
      'the restore must move the reader down by the 50px the page inserted',
    );

    container.element.remove();
    drainSettleLoop();
  });

  it('holds a page landing mid-coast until the lifted touch settles', async () => {
    const tail = buildMessages(20);
    const older = buildMessages(20).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages, { hasMore: true, total: 40 });
    const session = { id: SESSION_A } as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session, store });
    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session, isActive: false });
    });
    act(() => {
      rerender({ session, isActive: true });
    });

    const { row } = createGeometryAwareRow(container, 100, 50);
    container.element.appendChild(row);
    container.element.scrollTop = 0;
    container.writes.length = 0;

    let landPage: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landPage = () => resolve({
        slot: {
          fetchedAt: 1,
          status: 'idle' as const,
          total: 40,
          hasMore: false,
          offset: tail.length + older.length,
          turnPageInfo: null,
        },
        prependedCount: older.length,
      });
    }));

    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    // The finger lifts with momentum on the pane. The page lands while the
    // platform still owns the offset; committing it now would prepend rows and
    // write the restore into the deceleration.
    act(() => {
      container.element.dispatchEvent(new TouchEvent('touchstart'));
      container.element.dispatchEvent(new TouchEvent('touchmove'));
      container.element.dispatchEvent(new TouchEvent('touchend'));
    });
    await act(async () => {
      landPage?.();
      await Promise.resolve();
    });
    assert.deepEqual(
      container.writes,
      [],
      'a page must not be committed while the platform coasts',
    );

    await act(async () => {
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    await act(async () => {
      runAnimationFrame();
    });
    await act(async () => undefined);

    assert.equal(
      container.element.scrollTop,
      50,
      'once the coast settles, the restore moves by the 50px the page inserted',
    );

    container.element.remove();
    drainSettleLoop();
  });

  it('resumes older-page prefetch once a lifted touch coast settles', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const store = createStore(messages, { hasMore: true, total: 200 });
    const session = { id: SESSION_A } as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session, store });
    const container = createContainer(5000, 500);
    const pane = container.element;
    document.body.appendChild(pane);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session, isActive: false });
    });
    act(() => {
      rerender({ session, isActive: true });
    });

    pane.scrollTop = 400;
    container.writes.length = 0;
    act(() => {
      pane.dispatchEvent(new TouchEvent('touchstart'));
      pane.dispatchEvent(new TouchEvent('touchmove'));
      pane.dispatchEvent(new TouchEvent('touchend'));
      // Coasting frames emit scroll samples, but no request may start from them.
      pane.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      0,
      'a coasting scroll must not start the next page',
    );

    await act(async () => {
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      1,
      'the deferred prefetch resumes once the pane is stationary',
    );

    pane.remove();
    drainSettleLoop();
  });

});

describe('directional page prefetch and boundary wheel replay', () => {
  it('requests the older page from an upward wheel before the pane reaches the top', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const store = createStore(messages, { hasMore: true, total: 200 });
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    container.element.scrollTop = 700;
    await act(async () => {
      container.element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });

    assert.equal(
      store.fetchMore.mock.calls.length,
      1,
      'the request starts while older rows are still on screen',
    );
  });

  it('replays upward wheel travel parked at the top when the older page lands', async () => {
    const tail = buildMessages(20);
    const older = buildMessages(20).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages, { hasMore: true, total: 40 });
    let landPage: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landPage = () => {
        messages.set(SESSION_A, [...older, ...tail]);
        resolve({
          slot: {
            fetchedAt: 1,
            status: 'idle' as const,
            total: 40,
            hasMore: false,
            offset: 40,
            turnPageInfo: null,
          },
          prependedCount: older.length,
        });
      };
    }));

    let rowContentTop = 100;
    const getMessages = store.getMessages.getMockImplementation()!;
    store.getMessages.mockImplementation((sessionId: string) => {
      const list = getMessages(sessionId);
      if (list.length === 40) rowContentTop = 2100;
      return list;
    });

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(6000, 500);
    const pane = container.element;
    pane.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, width: 400 }) as DOMRect;
    pane.getClientRects = () => [pane.getBoundingClientRect()] as unknown as DOMRectList;
    const row = document.createElement('div');
    row.setAttribute('data-message-timestamp', '2026-01-01T00:00:00.000Z');
    row.getBoundingClientRect = () => {
      const top = rowContentTop - pane.scrollTop;
      return { top, bottom: top + 100, height: 100, width: 400 } as DOMRect;
    };
    pane.appendChild(row);
    document.body.appendChild(pane);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 90;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1, 'the wheel starts the prefetch');

    pane.scrollTop = 0;
    act(() => {
      for (let notch = 0; notch < 3; notch += 1) {
        pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      }
    });

    await act(async () => {
      landPage?.();
      await Promise.resolve();
    });
    drainSettleLoop();

    assert.equal(
      pane.scrollTop,
      1640,
      'the page restores the anchor and then replays the 360px the reader wheeled',
    );
    assert.equal(
      Math.round(row.getBoundingClientRect().top),
      460,
      'the anchor moves down by the parked wheel travel instead of staying put',
    );
    pane.remove();
  });

  it('carries parked wheel travel into the next older page when the first page is too short', async () => {
    const tail = buildMessages(20);
    const firstOlder = buildMessages(10).map((message, index) => ({
      ...message,
      id: `older-a-${index}`,
    }));
    const secondOlder = buildMessages(10).map((message, index) => ({
      ...message,
      id: `older-b-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages, { hasMore: true, total: 100 });
    const pendingPages: Array<() => void> = [];
    let pageIndex = 0;
    store.fetchMore.mockImplementation(() => new Promise((resolve) => {
      const extra = pageIndex === 0 ? firstOlder : secondOlder;
      const offset = 20 + (pageIndex + 1) * extra.length;
      pageIndex += 1;
      pendingPages.push(() => {
        messages.set(SESSION_A, [...extra, ...messages.get(SESSION_A)!]);
        resolve({
          slot: {
            fetchedAt: 1,
            status: 'idle' as const,
            total: 100,
            hasMore: true,
            offset,
            turnPageInfo: null,
          },
          prependedCount: extra.length,
        });
      });
    }));

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(2000, 500);
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);
    act(() => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    });

    // The first page only adds 138px, so 222px of the parked 360px cannot be
    // replayed yet and must wait for the following page.
    container.setScrollHeight(2000 + 138);
    await act(async () => {
      pendingPages.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(pane.scrollTop, 0, 'a 138px page cannot absorb 360px of wheel travel');

    // A new upward wheel at the physical top releases the pager guard and
    // combines its travel with the carried remainder.
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      2,
      'the guard must release at scrollTop 0 where a restore write emits no scroll event',
    );

    container.setScrollHeight(2000 + 138 + 800);
    await act(async () => {
      pendingPages.shift()?.();
      await Promise.resolve();
    });
    assert.equal(
      pane.scrollTop,
      458,
      'the 800px page applies the 222px remainder plus the new 120px notch',
    );
  });

  it('withdraws parked wheel travel when the reader reverses direction', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const store = createStore(messages, { hasMore: true, total: 100 });
    let landPage: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landPage = () => resolve({
        slot: {
          fetchedAt: 1,
          status: 'idle' as const,
          total: 100,
          hasMore: false,
          offset: 40,
          turnPageInfo: null,
        },
        prependedCount: 20,
      });
    }));

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const container = createContainer(2000, 500);
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    container.setScrollHeight(2000 + 500);
    await act(async () => {
      landPage?.();
      await Promise.resolve();
    });
    assert.equal(pane.scrollTop, 500, 'the reversed gesture drops the parked older travel');
  });

  it('replays downward wheel travel at a sought window bottom after the newer page appends', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(2)]]);
    const overrides: SlotOverrides = { total: 6, newerCursor: 'newer-1' };
    const store = createStore(messages, overrides);
    const container = createContainer(1000, 500);
    let finishNewer: (() => void) | null = null;
    store.fetchNewer.mockImplementation((sessionId: string) => new Promise((resolve) => {
      finishNewer = () => {
        const appended = buildMessages(4).slice(2);
        messages.set(SESSION_A, [...messages.get(SESSION_A)!, ...appended]);
        overrides.newerCursor = null;
        container.setScrollHeight(1500);
        resolve({ slot: store.getSessionSlot(sessionId), appendedCount: appended.length });
      };
    }));

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchNewer.mock.calls.length, 1);

    await act(async () => {
      finishNewer?.();
      await Promise.resolve();
    });
    assert.equal(
      pane.scrollTop,
      740,
      'the appended page keeps the reader at the old bottom and replays the 240px wheeled',
    );
  });

  it('carries unused downward wheel travel into the next newer page', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(2)]]);
    const overrides: SlotOverrides = { total: 10, newerCursor: 'newer-1' };
    const store = createStore(messages, overrides);
    const container = createContainer(1000, 500);
    const pendingPages: Array<() => void> = [];
    let pageIndex = 0;
    store.fetchNewer.mockImplementation((sessionId: string) => new Promise((resolve) => {
      const index = pageIndex;
      pageIndex += 1;
      pendingPages.push(() => {
        const appended = buildMessages(2 + (index + 1) * 2).slice(2 + index * 2);
        messages.set(SESSION_A, [...messages.get(SESSION_A)!, ...appended]);
        overrides.newerCursor = index === 0 ? 'newer-1' : null;
        container.setScrollHeight(index === 0 ? 1060 : 1400);
        resolve({ slot: store.getSessionSlot(sessionId), appendedCount: appended.length });
      });
    }));

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchNewer.mock.calls.length, 1);

    await act(async () => {
      pendingPages.shift()?.();
      await Promise.resolve();
    });
    assert.equal(
      pane.scrollTop,
      560,
      'a 60px appended page consumes only 60px of the parked 240px',
    );

    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchNewer.mock.calls.length, 2);

    await act(async () => {
      pendingPages.shift()?.();
      await Promise.resolve();
    });
    assert.equal(
      pane.scrollTop,
      860,
      'the next page applies the 180px remainder plus the new 120px notch',
    );
  });

  it('keeps newer wheel travel parked during an older response and resumes the newer page', async () => {
    const tail = buildMessages(20);
    const older = buildMessages(20).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const overrides: SlotOverrides = {
      hasMore: true,
      total: 100,
      newerCursor: 'newer-1',
    };
    const store = createStore(messages, overrides);
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => {
        messages.set(SESSION_A, [...older, ...messages.get(SESSION_A)!]);
        container.setScrollHeight(1500);
        resolve({
          slot: {
            fetchedAt: 1,
            status: 'idle' as const,
            total: 100,
            hasMore: true,
            offset: 40,
            turnPageInfo: {
              mode: 'turns' as const,
              snapshotVersion: 'snapshot-1',
              nextCursor: null,
              newerCursor: 'newer-1',
              partial: { older: false, newer: false },
            },
          },
          prependedCount: older.length,
        });
      };
    }));
    let landNewer: (() => void) | null = null;
    store.fetchNewer.mockImplementation((sessionId: string) => new Promise((resolve) => {
      landNewer = () => {
        const appended = buildMessages(24).slice(20);
        messages.set(SESSION_A, [...messages.get(SESSION_A)!, ...appended]);
        overrides.newerCursor = null;
        container.setScrollHeight(1800);
        resolve({ slot: store.getSessionSlot(sessionId), appendedCount: appended.length });
      };
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    // While the older page is on the wire the reader reverses to the window
    // bottom: the first downward wheel withdraws the older travel, the next two
    // park 240px for the newer page (the pager lock blocks starting it now).
    pane.scrollTop = 500;
    act(() => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
    });
    assert.equal(store.fetchNewer.mock.calls.length, 0);

    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      store.fetchNewer.mock.calls.length,
      1,
      'once the older restore commits, the parked newer page request starts',
    );

    await act(async () => {
      landNewer?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      pane.scrollTop,
      1240,
      'the newer commit replays the 240px parked during the older request',
    );
  });

  it('keeps older wheel travel parked during a newer response and resumes the older page', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(2)]]);
    const overrides: SlotOverrides = {
      hasMore: true,
      total: 100,
      newerCursor: 'newer-1',
    };
    const store = createStore(messages, overrides);
    let landNewer: (() => void) | null = null;
    store.fetchNewer.mockImplementation((sessionId: string) => new Promise((resolve) => {
      landNewer = () => {
        const appended = buildMessages(4).slice(2);
        messages.set(SESSION_A, [...messages.get(SESSION_A)!, ...appended]);
        overrides.newerCursor = null;
        container.setScrollHeight(1060);
        resolve({ slot: store.getSessionSlot(sessionId), appendedCount: appended.length });
      };
    }));
    const older = buildMessages(10).map((message, index) => ({
      ...message,
      id: `older-${index}`,
    }));
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => {
        messages.set(SESSION_A, [...older, ...messages.get(SESSION_A)!]);
        container.setScrollHeight(1060 + 500);
        resolve({
          slot: {
            fetchedAt: 1,
            status: 'idle' as const,
            total: 100,
            hasMore: false,
            offset: messages.get(SESSION_A)!.length,
            turnPageInfo: null,
          },
          prependedCount: older.length,
        });
      };
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchNewer.mock.calls.length, 1);

    // The reader reverses to the top while the newer page is in flight: the
    // first upward wheel withdraws the newer travel, the next two park 240px.
    pane.scrollTop = 0;
    act(() => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    });
    assert.equal(store.fetchMore.mock.calls.length, 0);

    await act(async () => {
      landNewer?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      1,
      'once the newer commit lands, the parked older page request starts',
    );

    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      pane.scrollTop,
      260,
      'the older commit replays the 240px parked during the newer request',
    );
  });
});

describe('render-window growth restore', () => {
  it('keeps the pinned row in place when "load earlier" widens the window', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    // The container has to be in the document for the pinned row to stay
    // connected, which is what the restore checks before using it.
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // jsdom has no layout, so the pinned row's rect is scripted: 120px below
    // the container top at the capture, pushed down by the 200px the widened
    // window inserts above it once the page lands.
    const { row } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    // The reader is up in the transcript (that is what "load earlier" is for),
    // which also keeps the initial scroll-to-bottom loop out of the frames the
    // assertions below pump.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });

    assert.deepEqual(
      container.writes,
      [4700],
      'the restore must follow the pinned row down by the 200px the inserted rows cost it',
    );

    // The settle loop the restore armed drains over the following frames
    // without writing anything — the geometry above the reader is stable —
    // and then stands down instead of leaving a frame armed.
    drainSettleLoop();
    assert.deepEqual(container.writes, [4700]);
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });

  it('widens without a restore when the transcript has not laid out', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    // The pane has mounted but nothing has measured yet: the box is exactly
    // viewport-tall and the rows in it are still zero-height. A restore built
    // from one would land on a clamped offset and then lose the viewport to the
    // session-open scroll-to-bottom.
    const container = createContainer(500, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const row = document.createElement('div');
    row.setAttribute('data-message-timestamp', '2026-01-01T00:00:00.100Z');
    row.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0 } as DOMRect);
    container.element.appendChild(row);

    // The reader is up in the transcript, which also keeps the initial
    // scroll-to-bottom loop out of the frames pumped below.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });

    act(() => runAnimationFrame());
    act(() => runAnimationFrame());

    assert.deepEqual(container.writes, [], 'a baseline with no measured row must not be armed');
    assert.equal(frameCallbacks.size, 0, 'and it must not leave a settle loop armed');

    container.element.remove();
  });

  it('arms a restore for a transcript that fits the viewport', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    // Nothing scrolls — every tool row is folded into a single line — but the
    // reader is looking at real rows, and a page landing above them pushes that
    // content 2685 px off the screen while `scrollTop` stays at 0. Fitting the
    // viewport is not the same thing as not having laid out.
    const container = createContainer(500, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // The rows above are already in place, so the height arrives with the lazy
    // rows that measure afterwards.
    const { row, settleMore } = createGeometryAwareRow(container, 120, 0);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });

    assert.deepEqual(
      container.writes,
      [0],
      'a transcript that fits the viewport still owes the reader a baseline',
    );
    assert.ok(frameCallbacks.size >= 1, 'and a settle loop to follow the rows it lands');

    settleMore(200);
    container.setScrollHeight(700);
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [0, 200],
      'the rows that then measure above the reader must be followed',
    );

    container.element.remove();
  });

  it('restores within the "load all" commit and never moves the viewport afterwards', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    assert.equal(result.current.currentSessionId, SESSION_A);

    // The reader is up in the transcript, which is where the "load all" prompt
    // appears and where ownership must stay with them.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    container.writes.length = 0;

    // Every message is already in the store, so widening the window to all of
    // them changes no store length anywhere — the geometry is the only signal.
    const slot = store.getSessionSlot(SESSION_A);
    let resolveFetch: (() => void) | null = null;
    store.fetchFromServer.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFetch = () => resolve(slot);
    }));

    act(() => {
      void result.current.loadAllMessages();
    });
    container.setScrollHeight(9000);
    await act(async () => {
      resolveFetch?.();
    });

    assert.deepEqual(
      container.writes,
      [8500],
      'the restore must complete in the commit that lands the full store',
    );
    assert.equal(result.current.allMessagesLoaded, true);
    assert.equal(
      result.current.visibleMessages.length,
      100,
      'load all must land the rows in the store without mounting all of them',
    );

    // A row streams in afterwards. The restore is spent, so nothing may move.
    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(300, '2026-01-01T00:05:00.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    assert.deepEqual(
      container.writes,
      [8500],
      'an armed restore must not outlive its own commit and fire on a later one',
    );
  });

  it('keeps paging when the server refuses a full load for size', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    // The mount effect also reads a page; only the rows-mode full read is
    // refused, so the refusal cannot be consumed by the other call.
    const resolvePage = store.fetchFromServer.getMockImplementation()!;
    store.fetchFromServer.mockImplementation(async (sessionId: string, options?: unknown) => {
      if ((options as { pageMode?: string } | undefined)?.pageMode !== 'turns') {
        // Only the server's code is the contract; matching by error class would
        // break under this file's `vi.resetModules()`.
        throw Object.assign(new Error('HTTP 413'), { code: 'HISTORY_TOO_LARGE' });
      }
      return resolvePage(sessionId, options);
    });

    await act(async () => {
      await result.current.loadAllMessages();
    });

    assert.equal(result.current.allMessagesLoaded, false, 'a refusal loads nothing');
    assert.equal(result.current.loadAllTooLarge, true);
    assert.equal(
      result.current.showLoadAllOverlay,
      true,
      'the refusal surfaces the explanation pill on the click that caused it',
    );

    // A second click is answered from the refusal already on record instead of
    // repeating a request the server will only refuse again.
    const requestsBeforeRetry = store.fetchFromServer.mock.calls.length;
    await act(async () => {
      await result.current.loadAllMessages();
    });
    assert.equal(store.fetchFromServer.mock.calls.length, requestsBeforeRetry);
  });

  it('asks for the phone byte cap only inside the native shell', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    // The mount effect's page is not the request under test; read only the
    // rows-mode full read the button sends.
    const loadAllRequest = () => store.fetchFromServer.mock.calls
      .filter(([, options]) => (options as { pageMode?: string } | undefined)?.pageMode !== 'turns')
      .at(-1)?.[1] as { maxBytes?: number } | undefined;

    await act(async () => {
      await result.current.loadAllMessages();
    });
    assert.equal(loadAllRequest()?.maxBytes, undefined, 'the desktop keeps the unbounded read');

    const capacitor = window as unknown as { Capacitor?: unknown };
    capacitor.Capacitor = { isNativePlatform: () => true };
    try {
      await act(async () => {
        await result.current.loadAllMessages();
      });
    } finally {
      delete capacitor.Capacitor;
    }
    assert.equal(loadAllRequest()?.maxBytes, 20 * 1024 * 1024);
  });
});

describe('render window alignment', () => {
  it('starts the tail window at the turn that owns its first row', async () => {
    const tail = buildMessages(300);
    // The 100-row tail slice starts at index 200, which is normally a user row.
    // Make that turn start one row earlier, so the slice would open on
    // assistant rows whose prompt sits just above the window.
    tail[199] = { ...tail[199]!, role: 'user' };
    for (let index = 200; index < tail.length; index += 1) {
      tail[index] = { ...tail[index]!, role: 'assistant' };
    }

    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, tail]]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    assert.equal(
      result.current.visibleMessageCount,
      100,
      'alignment must not change the window the growth paths maintain',
    );
    assert.equal(
      result.current.visibleMessages.length,
      101,
      'the window must include the turn start the slice would have cut off',
    );
    assert.equal(
      result.current.visibleMessages[0]?.type,
      'user',
      'the top row of the transcript must be the prompt, not a reply',
    );
    assert.equal(
      result.current.visibleMessages.at(-1)?.content,
      tail.at(-1)?.content,
      'alignment only moves the start; the tail stays pinned',
    );
  });
});

describe('bounded render window growth', () => {
  it('keeps the DOM bounded after "load all" and grows the history back on demand', async () => {
    const all = buildMessages(300);
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, all.slice(0, 100)]]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    // The reader asked for everything: the store gains the older rows, the
    // window keeps the rows that were already on screen.
    store.fetchFromServer.mockImplementationOnce(async () => {
      messages.set(SESSION_A, all);
      return store.getSessionSlot(SESSION_A);
    });
    await act(async () => {
      await result.current.loadAllMessages();
    });

    assert.equal(result.current.allMessagesLoaded, true);
    assert.equal(
      result.current.visibleMessages.length,
      100,
      'a full store must not become a full DOM',
    );

    // Scrolling up is now a window question, not a server one.
    container.element.scrollTop = 0;
    await act(async () => {
      await result.current.handleScroll();
    });
    assert.equal(result.current.visibleMessageCount, 200);
    assert.equal(
      store.fetchMore.mock.calls.length,
      0,
      'the rows were already fetched by "load all"',
    );
  });

  it('grows loaded-but-unrendered rows in place instead of requesting a page', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(300)]]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);

    // Reading up is the state that makes the top reach belong to the reader.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    container.element.scrollTop = 0;

    await act(async () => {
      await result.current.handleScroll();
    });
    assert.equal(
      result.current.visibleMessageCount,
      200,
      'the rows the store already holds must be shown before asking for more',
    );
    assert.equal(
      store.fetchMore.mock.calls.length,
      0,
      'growing the window is not a paging request',
    );

    // The same position sampled again is the same reach. Letting it grow would
    // mount the whole store on one gesture, one batch per sample.
    await act(async () => {
      await result.current.handleScroll();
    });
    assert.equal(result.current.visibleMessageCount, 200);

    // Moving down through the batch the growth inserted is a new reach.
    container.element.scrollTop = 60;
    await act(async () => {
      await result.current.handleScroll();
    });
    assert.equal(result.current.visibleMessageCount, 300);

    // Nothing is left above the window, so further reaches must stand down.
    container.element.scrollTop = 0;
    await act(async () => {
      await result.current.handleScroll();
    });
    assert.equal(result.current.visibleMessageCount, 300);
    assert.equal(store.fetchMore.mock.calls.length, 0);
  });
});

describe('restore settle loop', () => {
  it('re-pins the pinned row when lazy rows settle to real heights after the restore', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    // The reader is up in the transcript, which also keeps the initial
    // scroll-to-bottom loop out of the frames the assertions below pump.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    // The widened window commits: the restore follows the 200px that the
    // placeholder rows inserted above the reader.
    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // Those rows then mount real content and grow by another 500px — the drift
    // that on WebKit, with no browser scroll anchoring, used to leave the
    // reader's position ~1600px below the viewport. The settle loop must follow
    // the pinned row down again.
    settleMore(500);
    container.setScrollHeight(5700);
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [4700, 5200],
      'a lazy row landing real height above the reader must be followed by the settle loop',
    );

    // Once the geometry holds for long enough that nothing can land behind the
    // restore, the loop stands down and writes nothing more.
    drainSettleLoop();
    assert.deepEqual(container.writes, [4700, 5200]);
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });

  it('pays a same-commit height change before any frame, so a moving reader is not left off by it', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    // The restore measures the page while its rows are on their first pass.
    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // Short question bubbles then drop their fold toggle in a layout effect of
    // the same commit, 24px each, before the browser can paint: four of them
    // pull the pinned row 96px above where the restore meant to leave it.
    settleMore(-96);
    container.setScrollHeight(5104);
    // No animation frame runs here. A reader who keeps scrolling stands the
    // frame-driven loop down before its first frame, so the debt has to be paid
    // by the end of the commit's own task.
    await act(async () => undefined);
    assert.deepEqual(
      container.writes,
      [4700, 4604],
      'the restore commit owes the viewport the height its own second pass removed',
    );

    drainSettleLoop();
    assert.deepEqual(container.writes, [4700, 4604]);
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });

  it('stands down when a reader gesture arrives while the settle loop is armed', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);
    // The gesture listeners attach on the effect that follows a `handleScroll`
    // identity change, so re-render with a fresh session object to make that
    // effect re-run now that the container is in place.
    await act(async () => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    // The reader is up in the transcript, which also keeps the initial
    // scroll-to-bottom loop out of the frames the assertions below pump.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // The reader drags the transcript before the lazy rows above settle. The
    // gesture is what hands the viewport back, not the `scrollTop` it leaves
    // behind: the loop must not fight the reader for the viewport, so it writes
    // nothing more and ends itself instead of rescheduling.
    container.element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    container.element.scrollTop = 4300;
    settleMore(500);
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [4700, 4300],
      'a gesture the restore did not precede hands the viewport back to the reader',
    );
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });

  it('lets a coast keep the distance it travelled and corrects only the geometry', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // One frame with nothing to correct, so the loop has an offset to compare
    // the next one against.
    act(() => runAnimationFrame());

    // WebKit keeps the scroll view decelerating after the finger lifts, with no
    // `touchmove` behind it, and any write made into that animation ends it —
    // measured, 55 frozen frames (~1.3 s) on a fast flick against 1 on a slow
    // one. The fling is what the reader asked for, so the loop watches it go.
    container.coastTo(4610);
    act(() => runAnimationFrame());
    container.coastTo(4520);
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [4700],
      're-pinning during a coast is a brake, not a correction',
    );

    // The coast comes to rest and the rows above it settle 500 px. Only that
    // 500 belongs to the layout; the 180 px the fling travelled must stay put,
    // or the reader is thrown back down the transcript when the coast ends.
    settleMore(500);
    container.setScrollHeight(5700);
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [4700, 5020],
      'the correction owed after a coast is the geometry, not the fling',
    );

    drainSettleLoop();
    assert.deepEqual(container.writes, [4700, 5020]);
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });

  it('waits out a bounce before writing the restore', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    // The reader dragged past the top and the platform is springing the pane
    // back: it owns the offset and discards writes made into it, and a write
    // also ends the spring so the pane lands in one frame instead of animating.
    container.pinScrollTop(-30);

    act(() => {
      result.current.loadEarlierMessages();
    });

    assert.deepEqual(
      container.writes,
      [],
      'a restore written into the bounce would be discarded and would cut the spring short',
    );
    assert.ok(
      frameCallbacks.size >= 1,
      'the settle loop stays armed to land the compensation once the spring lets go',
    );

    container.element.remove();
    drainSettleLoop();
  });

  it('holds off writing while the pane sits past the top edge', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // The lazy rows land and the reader's own drag has pushed the pane past the
    // top edge, where the platform springs it back. Every write made there is
    // discarded and re-writing it each frame is the flicker the reader reports.
    container.element.scrollTop = -30;
    container.writes.length = 0;
    settleMore(500);
    container.setScrollHeight(5700);
    act(() => runAnimationFrame());
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [],
      'the settle loop must leave the offset to the spring instead of fighting it',
    );

    // The spring releases: the loop lands the correction on that frame.
    container.element.scrollTop = 4500;
    container.writes.length = 0;
    act(() => runAnimationFrame());
    assert.ok(
      container.writes.length > 0,
      'the queued correction must land as soon as the offset is back in range',
    );

    container.element.remove();
    drainSettleLoop();
  });

  it('lands the correction after a bounce even though the pre-bounce write was dropped', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // Lazy rows above the reader settle and the loop writes the 500px it owes.
    // This is the write whose "landed on my own write" state must not survive
    // the bounce below: the spring drops the offset it produced.
    settleMore(500);
    container.setScrollHeight(5700);
    act(() => runAnimationFrame());
    assert.deepEqual(container.writes, [4700, 5200]);

    // The reader drags past the top; the platform holds the offset and drops
    // that write while it springs back.
    container.pinScrollTop(-30);
    act(() => runAnimationFrame());

    // The spring lands at the offset the dropped write was meant to leave. The
    // compensation is still owed, so the loop must write it again instead of
    // reading the dropped write's drift as a stall and abandoning the page.
    container.releaseScrollTop(4700);
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [4700, 5200, 5200],
      'a write the spring dropped must be paid again once the offset is back in range',
    );

    container.element.remove();
    drainSettleLoop();
  });

  it('stops re-pinning when the platform keeps the offset it wrote', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // The scroll view takes the offset for itself ten pixels short of where the
    // restore put it and drops every write after that — a deceleration holding
    // its own offset. The drift stays at exactly 10px, so re-writing it can only
    // trade those pixels back and forth, which the reader sees as a shiver.
    container.setScrollHeight(5200);
    container.pinScrollTop(4690);
    for (let frame = 0; frame < 8; frame += 1) {
      act(() => runAnimationFrame());
    }
    assert.equal(
      container.writes.length,
      4,
      `a small drift the platform keeps overwriting is abandoned after three attempts; got ${JSON.stringify(container.writes)}`,
    );
    assert.equal(frameCallbacks.size, 0, 'the loop must stand down instead of fighting the offset');

    container.element.remove();
  });

  it('stops when its own write does not move the anchor it is pinning', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(8000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    container.coastTo(6000);

    const { row, detachFromScroll } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);
    detachFromScroll();

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    // The restore pays the 200px the widened window put above the reader, and
    // the next frame reads the same 200px again on a rect that never followed
    // the write. Charging it again is the whole of the "load all" jump: a phone
    // recording showed 2350px paid on four consecutive frames until the pane
    // was clamped against the tail, and the clamped write then repeated 60
    // times. The reader stays where the restore pinned them.
    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [6200]);

    drainSettleLoop();
    assert.deepEqual(container.writes, [6200], 'a rect that ignores the offset must not be chased');
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });

  it('leaves the offset alone when the compensation does not fit in the transcript', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5500, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    container.coastTo(4500);

    // 800px lands above the reader while the document stays the size it was:
    // the rows below it are still placeholders, so keeping the anchor at 120
    // would need an offset past the end, and a write there is clamped — which
    // is the tail the reader complained about.
    const { row, settleMore } = createGeometryAwareRow(container, 120, 0);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4500]);

    settleMore(800);
    drainSettleLoop();
    assert.deepEqual(
      container.writes,
      [4500],
      'a compensation the pane would clamp must be skipped, not written into the tail',
    );
    assert.equal(frameCallbacks.size, 0, 'the loop must stand down once the reach is known to be short');

    container.element.remove();
  });
});

describe('scroll ownership while the answer is streaming', () => {
  /**
   * A follow write and the reader's own movement both arrive as `scroll` events
   * on the same element, so the handler has to tell them apart without a
   * `wheel`/`touch` event to lean on. jsdom cannot lay out a transcript, so the
   * geometry is scripted: the follow write puts `scrollTop` at the bottom, the
   * answer then grows before the browser dispatches that write's own event, and
   * the latch is reached through a real `scroll` event into the production
   * handler rather than by calling `setIsUserScrolledUp` directly.
   */
  async function renderAtBottom() {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => undefined);
    // The container listeners attach on the effect that follows a `handleScroll`
    // identity change, so re-render with a fresh session object to make that
    // effect re-run now that the container is in place.
    await act(async () => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    // The reader is at the bottom and has been sampled there.
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    // A flush lands and the follow writes the new bottom.
    act(() => {
      container.setScrollHeight(5200);
      result.current.followTranscriptLayout();
    });
    act(() => runAnimationFrame());
    act(() => runAnimationFrame());

    // The write's own event reaches the handler, which is what makes the bottom
    // the position the next sample is compared against.
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    container.writes.length = 0;

    return { container, result };
  }

  it('keeps following when the answer grows after the follow write', async () => {
    const { container, result } = await renderAtBottom();

    // The answer grows again before the browser gets round to dispatching the
    // write's own `scroll` event. A handler that reads this as "the reader moved"
    // latches the transcript out of following for the rest of the answer, which
    // is the reported symptom: the follow works, then stops mid-answer and only
    // the "scroll to bottom" affordance can bring it back.
    container.setScrollHeight(6000);
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    assert.equal(
      result.current.isUserScrolledUp,
      false,
      'growth underneath a stationary viewport is not the reader taking over',
    );

    act(() => {
      container.setScrollHeight(6600);
      result.current.followTranscriptLayout();
    });
    assert.equal(
      container.writes.at(-1),
      6600,
      'the next flush must still be followed',
    );
  });

  it('keeps following when a shrinking transcript clamps the viewport to the tail', async () => {
    const { container, result } = await renderAtBottom();

    // The follow write put the viewport at the real bottom of 5200px of content.
    container.element.scrollTop = 4700;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    // Lazy rows settle from estimated to real heights and the transcript
    // shrinks 24px. The browser clamps `scrollTop` down to the new maximum, so
    // the drop is not a pull: the viewport is still exactly on the tail.
    container.setScrollHeight(5176);
    container.element.scrollTop = 4676;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    assert.equal(
      result.current.isUserScrolledUp,
      false,
      'a clamp to the tail after content shrinks is not the reader taking over',
    );

    // The top chrome then appears (57px) and the transcript must still be
    // followed; before the fix the clamp latched the session out of following
    // and left the last line clipped by the bottom edge.
    act(() => {
      container.setScrollHeight(5233);
      result.current.followTranscriptLayout();
    });
    assert.equal(
      container.writes.at(-1),
      5233,
      'the next layout growth must still be followed',
    );
  });

  it('stands down while the reader pulls, so the pull survives to be measured', async () => {
    const { container, result } = await renderAtBottom();
    container.setScrollHeight(6000);

    // The reader turns the wheel. The browser applies that scroll to `scrollTop`
    // before it dispatches the `scroll` event, and the event is dispatched after
    // this commit — so a follow write here would put them back at the bottom
    // first, and `handleScroll` would then measure a zero gap and never learn
    // that they moved. That race is why a pull had to be fast to escape.
    const wheel = new Event('wheel');
    Object.defineProperty(wheel, 'deltaY', { value: -120 });
    act(() => {
      container.element.dispatchEvent(wheel);
    });

    act(() => {
      result.current.followTranscriptLayout();
    });
    assert.deepEqual(
      container.writes,
      [],
      'the follow must not overwrite the position the reader is pulling away from',
    );

    // The browser finishes applying that notch, and the event it queues reaches
    // the handler with the movement still in the geometry.
    container.element.scrollTop -= 120;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    assert.equal(
      result.current.isUserScrolledUp,
      true,
      'the pull must be measurable once the follow has stopped overwriting it',
    );
  });

  it('latches a pull shorter than the near-bottom threshold', async () => {
    const { container, result } = await renderAtBottom();

    // The answer grew past the follow write, so the reader is at the bottom of
    // the new geometry and the gap is 0.
    container.setScrollHeight(6000);
    container.element.scrollTop = 5500;
    container.writes.length = 0;

    // A slow drag that moves the viewport only 20px. That leaves the gap at
    // 20px — inside the 50px near-bottom band — so a rule that required the gap
    // to pass the threshold never latched, and the follow took the viewport
    // back as soon as its gesture window expired.
    const wheel = new Event('wheel');
    Object.defineProperty(wheel, 'deltaY', { value: -20 });
    act(() => {
      container.element.dispatchEvent(wheel);
    });

    act(() => {
      result.current.followTranscriptLayout();
    });
    assert.deepEqual(
      container.writes,
      [],
      'the follow must stand down on the gesture itself',
    );

    container.element.scrollTop -= 20;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      result.current.isUserScrolledUp,
      true,
      'a pull inside the near-bottom band is still the reader taking over',
    );

    // Past the old gesture window the latch must still hold, or the answer
    // drags the reader back to the tail mid-read.
    container.writes.length = 0;
    vi.advanceTimersByTime(1500);
    act(() => {
      container.setScrollHeight(6400);
      result.current.followTranscriptLayout();
    });
    assert.deepEqual(
      container.writes,
      [],
      'the pull must stay latched instead of expiring by wall clock',
    );
  });

  it('releases the short-pull latch when the reader reaches the bottom again', async () => {
    const { container, result } = await renderAtBottom();
    container.setScrollHeight(6000);
    container.element.scrollTop = 5500;
    container.writes.length = 0;

    const pull = new Event('wheel');
    Object.defineProperty(pull, 'deltaY', { value: -20 });
    act(() => {
      container.element.dispatchEvent(pull);
    });
    container.element.scrollTop -= 20;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(result.current.isUserScrolledUp, true);

    // The reader pushes the transcript back down to the bottom. Nothing else
    // may clear the latch, or a brief downward flick would hand the viewport
    // back while the reader is still mid-history.
    container.element.scrollTop = 5500;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      result.current.isUserScrolledUp,
      false,
      'reaching the bottom is how the reader hands the viewport back',
    );
  });

  it('does not hand the viewport back to a coast that drifts to the tail', async () => {
    const { container, result } = await renderAtBottom();
    container.setScrollHeight(6000);
    container.element.scrollTop = 5500;
    container.writes.length = 0;

    const pull = new Event('wheel');
    Object.defineProperty(pull, 'deltaY', { value: -20 });
    act(() => {
      container.element.dispatchEvent(pull);
    });
    container.element.scrollTop -= 20;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(result.current.isUserScrolledUp, true);

    // The finger has been off the glass for a while and the release's inertia
    // carried the pane back to the tail on its own. Nothing the reader did is
    // behind this move, so it must not hand the viewport back — that is what
    // let a device report re-arm the follow 41px from the bottom, mid-coast,
    // and then fight the deceleration frame by frame.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 400);
    container.element.scrollTop = 5500;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    clock.mockRestore();

    assert.equal(
      result.current.isUserScrolledUp,
      true,
      'a coast is not the reader returning to the tail',
    );
    const beforeFollow = container.writes.length;
    act(() => {
      result.current.followTranscriptLayout();
    });
    assert.deepEqual(
      container.writes.length,
      beforeFollow,
      'the follow must stay down while the coast runs',
    );
  });

  it('still hands ownership to a gesture the growing answer outruns', async () => {
    const { container, result } = await renderAtBottom();

    // The reader pulls toward older messages. Here the follow write lands
    // between their movement and the event and puts `scrollTop` back at the
    // bottom, so the gesture is the only evidence left that they took over —
    // without it the transcript would drag them back down mid-read.
    container.setScrollHeight(6000);
    const wheel = new Event('wheel');
    Object.defineProperty(wheel, 'deltaY', { value: -120 });
    act(() => {
      container.element.dispatchEvent(wheel);
    });
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    assert.equal(
      result.current.isUserScrolledUp,
      true,
      'a reader gesture must still take ownership away from the follow',
    );

    act(() => {
      container.setScrollHeight(6600);
      result.current.followTranscriptLayout();
    });
    assert.deepEqual(
      container.writes,
      [],
      'a latched transcript must not be pulled back down',
    );
  });

  it('does not read the pane-height compensation as the reader taking over', async () => {
    // The pane compensates its scrollTop when its bottom edge moves, and the
    // observer is the only thing that runs that compensation.
    const observerCallbacks: Array<() => void> = [];
    class ResizeObserverStub {
      constructor(callback: () => void) {
        observerCallbacks.push(callback);
      }

      observe() {
        // The real observer reports the current size once on observe; the
        // hook ignores that zero-delta report, so the stub may too.
      }

      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);

    const { container, result } = await renderAtBottom();

    const { useBottomEdgeResizeCompensation } = await import(
      '@/modules/chat/hooks/useBottomEdgeResizeCompensation'
    );
    renderHook(() => useBottomEdgeResizeCompensation(
      result.current.scrollContainerRef,
      result.current.programmaticScrollTopRef,
    ));

    // The answer grows below the stationary viewport...
    container.setScrollHeight(6000);
    // ...and the pane gets taller as the keyboard drops, which moves the
    // viewport *up* by the same amount — the direction a pull takes.
    container.setClientHeight(700);
    act(() => {
      observerCallbacks.forEach((callback) => callback());
    });
    assert.equal(
      container.writes.at(-1),
      5000,
      'the compensation moved the viewport up and left it there',
    );

    // Its own `scroll` event reaches the handler with the growth in the gap.
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      result.current.isUserScrolledUp,
      false,
      'a fall that lands where our own writer put the viewport is not a pull',
    );

    act(() => {
      container.setScrollHeight(6600);
      result.current.followTranscriptLayout();
    });
    assert.equal(
      container.writes.at(-1),
      6600,
      'the next flush must still be followed',
    );
  });

  it('does not read the follow`s own shrink write as the reader taking over', async () => {
    const { container, result } = await renderAtBottom();

    // An automatic reasoning collapse takes height out of the transcript, so the
    // follow's own write to the new bottom is *lower* than the position it is
    // compared against — a fall that came from us, not from the reader.
    container.setScrollHeight(4600);
    act(() => {
      result.current.followTranscriptLayout(350);
    });
    assert.equal(container.writes.at(-1), 4600, 'the collapse moved the viewport up');

    // The answer then grows again before the browser dispatches that write's own
    // event, which is what puts the gap past the latch threshold.
    container.setScrollHeight(6000);
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      result.current.isUserScrolledUp,
      false,
      'a fall that lands where our own writer put the viewport is not a pull',
    );
  });
  describe('touching the transcript during the iOS rubber band', () => {
  /**
   * Past the end of the scrollable range, iOS stretches the content for the
   * rubber band without ever reporting a `scrollTop` beyond `scrollHeight -
   * clientHeight`. The events that region produces therefore look exactly like
   * a write of our own landing on the clamp, and the drag's real evidence — the
   * gap between the finger and the position — is invisible.
   *
   * Reading that as "our own write" let the follow keep writing
   * `scrollTop = scrollHeight` with the finger still on the glass. Every write
   * collapsed the stretched content back to the clamp, so the transcript jumped
   * once per write before settling down and only then started tracking the
   * finger. This is the reported "jumps once, then follows".
   */
  async function renderWithFingerDown() {
    const { container, result } = await renderAtBottom();
    act(() => {
      container.element.dispatchEvent(new TouchEvent('touchstart'));
    });
    return { container, result };
  }

  it('does not write the bottom back while a finger is on the glass', async () => {
    const { container, result } = await renderWithFingerDown();
    // The reader is at the bottom and the last sample is that position, so a
    // drag that leaves `scrollTop` there produces no fall for any rule to see.
    container.writes.length = 0;

    // The finger drags the content past the end. iOS parks `scrollTop` on the
    // clamp while the content is visibly away from it, so the sample is
    // identical to the one the last follow write produced.
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    // An answer flush lands mid-drag and asks to follow.
    act(() => {
      container.setScrollHeight(6000);
      result.current.followTranscriptLayout();
    });

    assert.deepEqual(
      container.writes,
      [],
      'writing the bottom back mid-drag is what collapses the rubber band on the reader',
    );
  });

  it('leaves the spring back alone when the lift finds the pane on the tail', async () => {
    const { container } = await renderWithFingerDown();
    // The drag went past the end of the range, so the browser parked the offset
    // on the clamp — where it stays for the whole rubber band — and the content
    // the reader stretched away is about to spring back on its own. No `scroll`
    // event carries that stretch: `scrollTop` never leaves the clamp, which is
    // why nothing here falls and nothing latches the reader out of following.
    container.element.scrollTop = 4700;
    container.writes.length = 0;

    act(() => {
      container.element.dispatchEvent(new TouchEvent('touchend'));
    });

    assert.deepEqual(
      container.writes,
      [],
      'rewriting the clamp on release ends the animation the browser is already running',
    );
  });

  it('still follows once the finger lifts', async () => {
    const { container, result } = await renderWithFingerDown();
    container.element.scrollTop = 5000;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });

    act(() => {
      container.element.dispatchEvent(new TouchEvent('touchend'));
      result.current.setIsUserScrolledUp(false);
    });
    container.writes.length = 0;

    // With the glass clear, a stationary position that happens to match our
    // last write is our write again, and the answer keeps being followed.
    container.element.scrollTop = 5000;
    await act(async () => {
      container.element.dispatchEvent(new Event('scroll'));
    });
    assert.equal(
      result.current.isUserScrolledUp,
      false,
      'lifting the finger must hand the viewport back to the follow',
    );

    act(() => {
      container.setScrollHeight(6000);
      result.current.followTranscriptLayout();
    });
    assert.equal(
      container.writes.at(-1),
      6000,
      'the answer must be followed again after the gesture ends',
    );
  });

  it('takes the tail back when the answer went quiet under the finger', async () => {
    const { container, result } = await renderWithFingerDown();
    container.writes.length = 0;

    // The answer flushes once more while the finger is still down and then goes
    // quiet. Refusing that write is correct, but it leaves the follow with
    // nothing to react to after the glass is clear, and a stationary finger
    // emits no `scroll` event to release anything.
    act(() => {
      container.setScrollHeight(6000);
      result.current.followTranscriptLayout();
    });
    assert.deepEqual(container.writes, [], 'a drag owns the viewport until it ends');

    act(() => {
      container.element.dispatchEvent(new TouchEvent('touchend'));
    });
    assert.equal(
      container.writes.at(-1),
      6000,
      'lifting the finger must resume the follow on its own',
    );
  });

  it('counts a write the pane rounded as landed, not as platform momentum', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500, { quantizeScrollTop: true });
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // One frame at rest, so the next one has an offset to compare against.
    act(() => runAnimationFrame());

    // A lazy row above the reader measures a fraction of a pixel past its
    // estimate: the loop writes 4900.859 and the pane stores 4900. The old
    // half-pixel test called that "the platform moved the offset", folded 200 px
    // of travel into the anchor's target, and then paid the same 200.859 on
    // every frame — 2368 px over five frames in a phone recording, until the
    // pane was clamped against the tail.
    settleMore(200.859);
    container.setScrollHeight(8000);
    act(() => runAnimationFrame());
    assert.deepEqual(container.writes, [4700, 4900]);

    drainSettleLoop();
    assert.deepEqual(
      container.writes,
      [4700, 4900],
      'rounding a write must not hand the viewport to the momentum branch',
    );
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });

  it('folds only the travel the platform added, not its own write', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    settleMore(200);
    container.setScrollHeight(8000);
    act(() => runAnimationFrame());
    assert.deepEqual(container.writes, [4700, 4900]);

    // The pane adds 200 px of its own after the write landed. Folding that into
    // the anchor's target is right for a coast, but measuring from where the
    // frame *started* would fold our own 200 as well — and the debt the next
    // frame measures would come back a page too large.
    container.coastTo(5100);
    act(() => runAnimationFrame());
    assert.deepEqual(container.writes, [4700, 4900], 'a coast is watched, not written');

    settleMore(200);
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [4700, 4900, 5300],
      'only the pane\'s own 200 px belongs to the coast',
    );

    container.element.remove();
  });

  it('pays a repeated page-sized drift once and then stands down', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
    ]);
    const store = createStore(messages);
    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    const { row, settleMore } = createGeometryAwareRow(container, 120, 200);
    container.element.appendChild(row);

    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    act(() => {
      result.current.loadEarlierMessages();
    });
    assert.deepEqual(container.writes, [4700]);

    // The pane holds an offset of its own: every write is recorded but reads
    // back as what it held before, the way WebKit keeps a deceleration. The row
    // above the reader still measures a full page more than it did.
    container.pinScrollTop(4700);
    settleMore(200);
    container.setScrollHeight(8000);
    act(() => runAnimationFrame());
    assert.deepEqual(container.writes, [4700, 4700]);

    // The same page-sized debt measured again after a write that did not land
    // is that write being re-paid, not new geometry. Paying it every frame is
    // what put five 2368 px writes in a row on a phone, each one a page further
    // down, until the pane was clamped against the tail.
    act(() => runAnimationFrame());
    assert.deepEqual(
      container.writes,
      [4700, 4700],
      'an identical page-sized drift is the previous payment coming back, not a new one',
    );
    assert.equal(frameCallbacks.size, 0);

    container.element.remove();
  });
});
});

describe('pagination ownership across a session switch', () => {
  /**
   * The top chrome reads `hasMoreMessages`/`totalMessages`, which are written
   * from whichever session's slot answered last. A page that started in the
   * long session and landed after the reader opened a short one used to be
   * folded into the short one: the bar read "显示 N / 1181 条消息" on a
   * three-message conversation, and the near-top loader could offer pages that
   * do not exist. Reported from a phone as "打开会话时显示加载全部消息 /
   * 正在加载更早的消息".
   */
  it('drops a page that lands after the reader opened another session', async () => {
    // Exactly the first render window, so reaching the top is a request for the
    // server rather than the local growth that pre-empts it.
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(100)],
      [SESSION_B, [buildMessage(0, '2026-01-02T00:00:00.000Z')]],
    ]);
    const slotFor = (sessionId: string, total: number, hasMore: boolean, offset: number) => ({
      fetchedAt: 1,
      status: 'idle' as const,
      total,
      hasMore,
      offset,
      turnPageInfo: null,
    });

    let releaseOlderPage: (() => void) | null = null;
    const base = createStore(messages);
    const store = {
      ...base,
      fetchFromServer: vi.fn(async (sessionId: string) => (
        sessionId === SESSION_A
          ? slotFor(SESSION_A, 1181, true, 300)
          : slotFor(SESSION_B, 1, false, 1)
      )),
      fetchMore: vi.fn((sessionId: string) => new Promise((resolve) => {
        releaseOlderPage = () => resolve({
          slot: slotFor(sessionId, 1181, true, 300),
          prependedCount: 42,
        });
      })),
    };

    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store: store as unknown as ReturnType<typeof createStore>,
    });
    await act(async () => {});
    assert.equal(result.current.hasMoreMessages, true, 'the long session has older pages');
    assert.equal(result.current.totalMessages, 1181);

    const container = createContainer(5000, 500);
    document.body.appendChild(container.element);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    // The reader is at the top, which is what arms the older-page request.
    container.coastTo(0);

    act(() => {
      void result.current.handleScroll();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);
    assert.equal(store.fetchMore.mock.calls[0]?.[0], SESSION_A);

    await act(async () => {
      rerender({ session: { id: SESSION_B } as ProjectSession, isActive: true });
    });
    assert.equal(result.current.hasMoreMessages, false, 'the short session has no older pages');

    await act(async () => {
      releaseOlderPage?.();
      await Promise.resolve();
    });

    assert.equal(
      result.current.hasMoreMessages,
      false,
      'a page requested by the session that is gone must not offer more pages here',
    );
    assert.equal(result.current.totalMessages, 1, 'nor overwrite this session\'s message total');
    assert.equal(
      result.current.visibleMessageCount,
      100,
      'nor widen this session\'s render window by the rows it prepended',
    );

    container.element.remove();
  });

  it('does not widen the render window with a "load all" result from the session that is gone', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(300)],
      [SESSION_B, [buildMessage(0, '2026-01-02T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const longSlot = store.getSessionSlot(SESSION_A);
    let resolveFetch: (() => void) | null = null;
    store.fetchFromServer.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFetch = () => resolve(longSlot);
    }));

    act(() => {
      void result.current.loadAllMessages();
    });
    await act(async () => {
      rerender({ session: { id: SESSION_B } as ProjectSession, isActive: true });
    });
    assert.equal(result.current.totalMessages, 1);
    assert.equal(result.current.visibleMessageCount, 100);
    assert.equal(result.current.allMessagesLoaded, false);

    await act(async () => {
      resolveFetch?.();
      await Promise.resolve();
    });

    assert.equal(
      result.current.visibleMessageCount,
      100,
      'the long session\'s "all" window must not become the short session\'s window',
    );
    assert.equal(
      result.current.allMessagesLoaded,
      false,
      'nor must it mark the short session as fully loaded',
    );
    assert.equal(result.current.totalMessages, 1, 'nor overwrite this session\'s message total');
    assert.equal(result.current.isLoadingAllMessages, false, 'the request still has to settle');
  });
});

describe('older-history restore', () => {
  // Issue #1574: the position to restore was captured when the request went
  // out, so the prepend undid whatever the reader scrolled while it loaded.
  it('keeps the scrolling the reader did while the older page was loading', async () => {
    const olderPage = Array.from({ length: 20 }, (_, index) => (
      buildMessage(index, new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString())
    ));
    const latestPage = Array.from({ length: 20 }, (_, index) => (
      buildMessage(20 + index, new Date(Date.UTC(2026, 0, 1, 0, 1, index)).toISOString())
    ));
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, latestPage]]);
    const store = createStore(messages);
    store.getSessionSlot.mockImplementation(() => ({
      fetchedAt: 1, status: 'idle' as const, total: 40, hasMore: true, offset: 20, turnPageInfo: null,
    }));
    store.fetchFromServer.mockImplementation(async () => ({
      fetchedAt: 1, status: 'idle' as const, total: 40, hasMore: true, offset: 20, turnPageInfo: null,
    }));

    // The older page lands only when the test says so, like a slow network.
    let deliverOlderPage: () => void = () => undefined;
    store.fetchMore.mockImplementation(() => new Promise((resolve) => {
      deliverOlderPage = () => {
        messages.set(SESSION_A, [...olderPage, ...latestPage]);
        resolve({
          slot: { fetchedAt: 1, status: 'idle' as const, total: 40, hasMore: false, offset: 40, turnPageInfo: null },
          prependedCount: 20,
        });
      };
    }) as never);

    // The first rendered row, laid out 100px down the content until the older
    // page renders above it and pushes it 2000px further down. React renders
    // the page when the hook reads the merged messages, so the model moves the
    // row then.
    let rowContentTop = 100;
    const getMessages = store.getMessages.getMockImplementation()!;
    store.getMessages.mockImplementation((sessionId: string) => {
      const list = getMessages(sessionId);
      if (list.length === 40) rowContentTop = 2100;
      return list;
    });

    const { result } = await renderChatSessionState({ session: { id: SESSION_A } as ProjectSession, store });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    const container = createContainer(6000, 500);
    const pane = container.element;
    pane.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, width: 400 }) as DOMRect;
    pane.getClientRects = () => [pane.getBoundingClientRect()] as unknown as DOMRectList;
    const row = document.createElement('div');
    row.className = 'chat-message';
    row.dataset.messageTimestamp = '2026-01-01T00:00:20.000Z';
    row.getBoundingClientRect = () => {
      const top = rowContentTop - pane.scrollTop;
      return { top, bottom: top + 300, height: 300, width: 400 } as DOMRect;
    };
    pane.appendChild(row);
    document.body.appendChild(pane);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;

    // Reaching the top asks for the older page...
    pane.scrollTop = 90;
    await act(async () => {
      void result.current.handleScroll();
      await vi.advanceTimersByTimeAsync(0);
    });
    assert.equal(store.fetchMore.mock.calls.length, 1, 'the older page must have been requested');

    // ...and the momentum carries the transcript another 60px while it loads.
    pane.scrollTop = 30;
    const offsetBeforePage = row.getBoundingClientRect().top;

    await act(async () => {
      deliverOlderPage();
      await vi.advanceTimersByTimeAsync(0);
    });

    assert.equal(
      row.getBoundingClientRect().top,
      offsetBeforePage,
      'the row on screen when the page arrived must stay where it was, not jump back to where it was at the request',
    );
    pane.remove();
  });
});

describe('pagination transaction ownership', () => {
  it('resumes the opposite page after a zero-row response with no window commit', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const overrides: SlotOverrides = {
      hasMore: true,
      total: 100,
      newerCursor: 'newer-1',
    };
    const store = createStore(messages, overrides);
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => resolve({
        slot: store.getSessionSlot(SESSION_A),
        prependedCount: 0,
      });
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    // Reverse to the window bottom while the older page is in flight: the
    // first wheel withdraws older travel and the next two park newer travel.
    pane.scrollTop = 500;
    act(() => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
    });
    assert.equal(store.fetchNewer.mock.calls.length, 0);

    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      store.fetchNewer.mock.calls.length,
      1,
      'a zero-row older response still resumes the newer wheel parked during it',
    );
    container.element.remove();
  });

  it('drops a page aborted by deactivation and releases its loading lock', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const overrides: SlotOverrides = { hasMore: true, total: 100 };
    const store = createStore(messages, overrides);
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => resolve({
        slot: store.getSessionSlot(SESSION_A),
        prependedCount: 20,
      });
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      result.current.visibleMessageCount,
      100,
      'the aborted response must not widen the render window',
    );
    assert.equal(result.current.isLoadingMoreMessages, false, 'the loading lock was released');

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      2,
      'a fresh gesture can start another page after the stale response settles',
    );
    container.element.remove();
  });

  it('does not start load-all while a paged request owns the loading lock', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const overrides: SlotOverrides = { hasMore: true, total: 100 };
    const store = createStore(messages, overrides);
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => resolve({
        slot: store.getSessionSlot(SESSION_A),
        prependedCount: 0,
      });
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);
    store.fetchFromServer.mockClear();

    await act(async () => {
      void result.current.loadAllMessages();
      await Promise.resolve();
    });
    assert.equal(
      store.fetchFromServer.mock.calls.length,
      0,
      'load-all must not share the page lock while a paged request is in flight',
    );

    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(result.current.isLoadingAllMessages, false);

    store.fetchFromServer.mockClear();
    await act(async () => {
      void result.current.loadAllMessages();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      store.fetchFromServer.mock.calls.length,
      1,
      'load-all can start once the page request releases the lock',
    );
    container.element.remove();
  });

  it('switches sessions without waiting for the old page and keeps the new lock intact', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, buildMessages(20)],
      [SESSION_B, buildMessages(20)],
    ]);
    const overrides: SlotOverrides = { hasMore: true, total: 100 };
    const store = createStore(messages, overrides);
    let landA: (() => void) | null = null;
    let landB: (() => void) | null = null;
    store.fetchMore.mockImplementation((sessionId: string) => new Promise((resolve) => {
      const land = () => resolve({
        slot: store.getSessionSlot(sessionId),
        prependedCount: 20,
      });
      if (sessionId === SESSION_A) landA = land;
      else landB = land;
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);
    assert.equal(store.fetchMore.mock.calls[0]?.[0], SESSION_A);
    const optionsA = (store.fetchMore.mock.calls[0] as unknown as [
      string,
      { canRequest?: () => boolean },
    ])[1];
    assert.equal(optionsA.canRequest?.(), true);

    await act(async () => {
      rerender({ session: { id: SESSION_B } as ProjectSession, isActive: true });
      await Promise.resolve();
    });
    assert.equal(result.current.hasMoreMessages, true, 'the next session has older pages');
    assert.equal(optionsA.canRequest?.(), false, 'leaving the session invalidates its request');

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      2,
      'the next session pages without waiting for the abandoned request',
    );
    assert.equal(store.fetchMore.mock.calls[1]?.[0], SESSION_B);
    assert.equal(result.current.isLoadingMoreMessages, true);
    const optionsB = (store.fetchMore.mock.calls[1] as unknown as [
      string,
      { canRequest?: () => boolean },
    ])[1];

    await act(async () => {
      landA?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(optionsB.canRequest?.(), true);
    assert.equal(
      result.current.isLoadingMoreMessages,
      true,
      'the old response must not release the new session\'s loading lock',
    );
    assert.equal(result.current.visibleMessageCount, 100, 'nor widen its render window');

    await act(async () => {
      landB?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(result.current.isLoadingMoreMessages, false);
    assert.equal(result.current.visibleMessageCount, 120);
    container.element.remove();
  });

  it('keeps a same-session request exclusive across deactivation and recovery', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const overrides: SlotOverrides = { hasMore: true, total: 100 };
    const store = createStore(messages, overrides);
    const lands: Array<() => void> = [];
    store.fetchMore.mockImplementation(() => new Promise((resolve) => {
      lands.push(() => resolve({
        slot: store.getSessionSlot(SESSION_A),
        prependedCount: 20,
      }));
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(
      store.fetchMore.mock.calls.length,
      2,
      'reactivation can page immediately without waiting for the aborted request',
    );
    const optionsOld = (store.fetchMore.mock.calls[0] as unknown as [
      string,
      { canRequest?: () => boolean },
    ])[1];
    const optionsNew = (store.fetchMore.mock.calls[1] as unknown as [
      string,
      { canRequest?: () => boolean },
    ])[1];
    assert.equal(optionsOld.canRequest?.(), false);
    assert.equal(optionsNew.canRequest?.(), true);

    await act(async () => {
      lands[0]?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      result.current.isLoadingMoreMessages,
      true,
      'the aborted response must not release the new request\'s lock',
    );
    assert.equal(result.current.visibleMessageCount, 100);
    assert.equal(optionsNew.canRequest?.(), true);

    await act(async () => {
      lands[1]?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(result.current.isLoadingMoreMessages, false);
    assert.equal(result.current.visibleMessageCount, 120);
    container.element.remove();
  });

  it('does not replay a consumed completion on a later unrelated commit', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const overrides: SlotOverrides = {
      hasMore: true,
      total: 100,
      newerCursor: 'newer-1',
    };
    const store = createStore(messages, overrides);
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => resolve({
        slot: store.getSessionSlot(SESSION_A),
        prependedCount: 0,
      });
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    // Park newer travel while the older request is in flight.
    pane.scrollTop = 500;
    act(() => {
      for (let index = 0; index < 3; index += 1) {
        pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      }
    });
    // Complete away from the bottom so the completion's one-shot resume cannot run.
    pane.scrollTop = 200;
    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(store.fetchNewer.mock.calls.length, 0);

    // A later unrelated commit at the bottom must not replay the consumed completion.
    pane.scrollTop = 500;
    act(() => {
      result.current.setIsUserScrolledUp(false);
    });
    assert.equal(
      store.fetchNewer.mock.calls.length,
      0,
      'an old completion must not drive a later commit\'s resume',
    );
    container.element.remove();
  });

  it('clears a pending restore and page lock when the container disappears', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const overrides: SlotOverrides = { hasMore: true, total: 100 };
    const store = createStore(messages, overrides);
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => resolve({
        slot: store.getSessionSlot(SESSION_A),
        prependedCount: 20,
      });
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    let pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    assert.equal(store.fetchMore.mock.calls.length, 1);

    container.setScrollHeight(1500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = null;
    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      result.current.isLoadingMoreMessages,
      false,
      'a commit with no container must release the page lock',
    );

    container.writes.length = 0;
    pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    act(() => {
      result.current.setIsUserScrolledUp(false);
    });
    assert.equal(
      container.writes.includes(500),
      false,
      'the abandoned restore must not replay on the remounted container',
    );
    container.element.remove();
  });

  it('drops parked wheel travel when the container disappears', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, buildMessages(20)]]);
    const overrides: SlotOverrides = {
      hasMore: true,
      total: 100,
      newerCursor: 'newer-1',
    };
    const store = createStore(messages, overrides);
    let landOlder: (() => void) | null = null;
    store.fetchMore.mockImplementationOnce(() => new Promise((resolve) => {
      landOlder = () => resolve({
        slot: store.getSessionSlot(SESSION_A),
        prependedCount: 0,
      });
    }));

    const container = createContainer(1000, 500);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    const pane = container.element;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    await act(async () => undefined);
    act(() => {
      result.current.setIsUserScrolledUp(true);
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: false });
    });
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession, isActive: true });
    });

    pane.scrollTop = 0;
    await act(async () => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await Promise.resolve();
    });
    pane.scrollTop = 500;
    act(() => {
      for (let index = 0; index < 3; index += 1) {
        pane.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      }
    });

    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = null;
    await act(async () => {
      landOlder?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    pane.scrollTop = 500;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = pane;
    act(() => {
      result.current.setIsUserScrolledUp(false);
    });
    assert.equal(
      store.fetchNewer.mock.calls.length,
      0,
      'wheel travel parked before the container vanished must not resume after remount',
    );
    container.element.remove();
  });
});
