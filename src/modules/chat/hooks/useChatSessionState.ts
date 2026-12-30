import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import type { MarkSessionIdle, SessionActivityMap,Project,ProjectSession,LLMProvider,NormalizedMessage,ChatMessage,DiffCalculator,TranscriptRevealRequest,OutlineJumpTarget } from '@/shared/types';
import { readLoadedRange } from '@/modules/chat/hooks/useSessionStore';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import { createMessageHistoryRefreshCoordinator } from '@/modules/chat/utils/messageHistoryRefreshCoordinator';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { findSearchTargetIndex, hasCertainQuoteSource, resolveSearchWindowSize } from '@/modules/chat/utils/searchTargetLocator';
import { getTranscriptMessageKey } from '@/modules/chat/utils/messageKeys';
import { writeTranscriptScroll } from '@/modules/chat/utils/transcriptScrollWrite';
import { createTouchCoastMonitor } from '@/modules/chat/utils/touchCoast';
import type { TouchCoastMonitor } from '@/modules/chat/utils/touchCoast';
import {
  abortPageTransaction,
  accumulateBoundaryWheel as accumulateBoundaryWheelState,
  beginPageRequest,
  clearBoundaryWheel as clearBoundaryWheelState,
  completePageCommit,
  createTranscriptPaginationState,
  failPageRequest,
  finishPageWithoutCommit,
  isPageRequestLoading,
  parkBoundaryWheel,
  resolvePageRequest,
  takeBoundaryWheelForRestore,
  takeNewerBoundaryWheelForAppend,
  takePendingResumeDirection,
} from '@/modules/chat/utils/transcriptPaginationState';
import type {
  PageDirection,
  TranscriptPaginationState,
} from '@/modules/chat/utils/transcriptPaginationState';
import { alignWindowStartToTurn, tailWindowStart } from '@/modules/chat/utils/transcriptWindow';
import {
  runTranscriptJump,
  TRANSCRIPT_JUMP_ROW_WAIT_FRAMES,
} from '@/modules/chat/utils/transcriptJump';
import type { TranscriptJumpClaim } from '@/modules/chat/utils/transcriptJump';
import {
  canFollowTranscript,
  canRestoreTranscriptPosition,
} from '@/modules/chat/utils/transcriptScrollState';
import type { TranscriptViewportSignals } from '@/modules/chat/utils/transcriptScrollState';
import {
  canStartHistoryStartPage,
  failHistoryStartPage,
  finishHistoryStartPage,
  historyStartProgressKey,
  rearmHistoryStartPage,
  resetHistoryStartPage,
  startHistoryStartPage,
} from '@/modules/chat/utils/historyStartPagination';
import type { HistoryStartPageState } from '@/modules/chat/utils/historyStartPagination';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { getErrorCode, isCapacitorNativeShell } from '@/shared/utils';
import { NATIVE_FULL_TRANSCRIPT_MAX_BYTES } from '@/shared/constants';
import { noteScrollWrite, noteTranscriptEvent } from '@/shared/debug/scrollDiagnostics';
import { toServerTimeMs } from '@/shared/serverClock';
import type { SearchTarget } from '@/modules/chat/utils/searchTargetLocator';
import { takePendingQuoteJump } from '@/modules/chat/utils/quoteReply';
import { sideQuestionStore, useSideQuestions } from '@/modules/chat/hooks/useSideQuestions';
import { mergeSideQuestions } from '@/modules/chat/utils/sideQuestions';

const INITIAL_VISIBLE_MESSAGES = 100;
/** Gap to the tail still counted as reading the bottom. */
const NEAR_TAIL_GAP_PX = 50;
const MAX_INITIAL_FILL_STEPS = 8;
/** Bounded wait for the opening pane and its first rows to lay out. */
const INITIAL_FILL_LAYOUT_WAIT_FRAMES = 30;
/** Rows one local window growth adds; the same batch the "load earlier" button uses. */
const VISIBLE_WINDOW_GROWTH_ROWS = 100;
/** Screens from the top within which loaded-but-unrendered rows are grown in. */
const WINDOW_AUTO_EXPAND_SCREENS = 1.5;

/**
 * Whether a reported budget accounts for no tokens at all.
 *
 * Every route that publishes one already drops the empty payloads — the Claude
 * runtime no longer streams them and the history readers skip the rows behind
 * them — but a request that raced the turn can still land with zeros (a
 * `/token-usage` fetch that resolved before the transcript had a usage row).
 * Such a payload must not overwrite a reading the stream already published.
 */
const isZeroTokenUsage = (usage: Record<string, unknown> | null | undefined): boolean => {
  if (!usage) {
    return true;
  }
  const read = (value: unknown) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return read(usage.used) === 0 && read(usage.inputTokens) + read(usage.outputTokens) === 0;
};

/**
 * Height a page must insert above the reader before the pager latches its
 * one-page-per-visit guard, and the distance the reader must move back down to
 * release it.
 *
 * Both sides are the same number on purpose: latching on a page that the reader
 * cannot scroll through would make the release condition unreachable and the
 * pager would never serve another page. A page can insert nothing at all — a
 * truncated window collapses every execution row into a `display:none` member of
 * its turn's process group, and that group's summary row is drawn at its first
 * member, which lives in an older page that is not loaded yet. The store then
 * grows while the screen does not move, the reader stays pinned at the top, and
 * every later wheel/touch event is swallowed by the guard while the "showing N
 * of M" bar stays on screen.
 */
const TOP_LOAD_LOCK_MIN_PROGRESS_PX = 20;

/** How close to the start reading counts as "reaching for the next page". */
const HISTORY_START_TRIGGER_PX = 96;

/**
 * Loaded reading room kept above or below the viewport before the next page is
 * requested, so a slow page does not leave the reader wheel-stuck at the edge.
 */
const PAGE_PREFETCH_SCREENS = 1.5;

/** Whether the reader is close enough to the start of the loaded window to prefetch older rows. */
function isNearOlderPageBoundary(container: HTMLElement): boolean {
  return container.scrollTop <= Math.max(
    HISTORY_START_TRIGGER_PX,
    container.clientHeight * PAGE_PREFETCH_SCREENS,
  );
}

/** Whether the reader is close enough to the end of the loaded window to prefetch newer rows. */
function isNearNewerPageBoundary(container: HTMLElement): boolean {
  return container.scrollHeight - container.scrollTop - container.clientHeight <= Math.max(
    NEAR_TAIL_GAP_PX,
    container.clientHeight * PAGE_PREFETCH_SCREENS,
  );
}

/** Messages kept below a search hit so it lands mid-viewport rather than at the edge. */
const SEARCH_TARGET_CONTEXT_MESSAGES = 20;

/**
 * Whole Turns requested on each side of a search hit. The seek page must carry
 * content above and below the row, or the landing loop can only park it at the
 * page's edge — the page edge is what the viewport clamps against.
 */
const SEARCH_SEEK_BEFORE_TURNS = 2;
const SEARCH_SEEK_AFTER_TURNS = 1;

/**
 * How far `scrollTop` must fall between two `scroll` samples before the move
 * counts as the reader scrolling up rather than geometry changing underneath a
 * stationary viewport. Sub-pixel jitter and momentum rounding both sit well
 * below this — which is also the tolerance for a residual gap at the tail, where
 * a pane reporting a couple of pixels below the clamp is the tail.
 */
const SCROLL_UP_EPSILON_PX = 2;

/**
 * How far the viewport has to end up past the tail before the back-to-bottom
 * button is offered, and how close it has to come back before the button is
 * withdrawn.
 *
 * The ownership latch cannot decide this on its own: it sets after the first
 * couple of pixels so the follow loop never fights a drag, and a button at that
 * point lands over the message the reader has only just started to re-read. Two
 * thresholds rather than one keep a coast or a slow drag resting near the edge
 * from blinking the button in and out.
 */
const TAIL_AFFORDANCE_SHOW_GAP_PX = 120;
const TAIL_AFFORDANCE_HIDE_GAP_PX = 40;

/**
 * Pinned-row drift below which the restore's settle loop counts a frame as
 * stable.
 *
 * Two pixels, not one. iOS stores the scroll offset in device pixels and hands
 * back a value a fraction short of the one that was written, so a 1 px
 * tolerance turns every sub-pixel difference into a write; the offset then
 * overshoots by a pixel, the next frame measures the same difference the other
 * way, and the two trade places at frame rate. A phone recording showed exactly
 * that: 32 consecutive frames of `…1184 / …1185 / …1184` while the loop kept
 * writing the identical 1185.046875. Two pixels keeps that disagreement inside
 * the tolerance, where it is invisible, while a real placeholder settling by
 * hundreds of pixels still gets followed.
 */
const ANCHOR_SETTLE_EPSILON_PX = 2;

/**
 * Consecutive stable frames the restore's settle loop needs before it stands
 * down.
 *
 * Two frames is not enough. A phone's scroll view keeps its own offset while a
 * fling is still coasting or a rubber band is springing back, and it puts that
 * offset back one or two frames *after* the restore's write — later still if the
 * momentum is slow. A report from a real device showed the write surviving for
 * 18-36 ms and then being replaced by the platform's offset, with the loop
 * already gone. Ten frames (~170 ms) outlasts that window, and costs nothing
 * while the geometry is genuinely stable: the loop only reads a rect.
 */
const ANCHOR_SETTLE_STABLE_FRAMES = 10;

/**
 * Hard ceiling on the restore's settle loop. Prepended rows land as
 * estimated-height placeholders and settle to real heights within a few
 * hundred milliseconds; anything that takes longer than this is not settling
 * geometry, and the loop must not fight the reader over a stuck layout.
 */
const ANCHOR_SETTLE_MAX_MS = 2500;

/**
 * Frames in a row whose compensation does not fit in the transcript's range
 * before the settle loop stands down.
 *
 * A widened window can leave the rows below the reader as estimated
 * placeholders, so the correction has nowhere to land until those measure; ten
 * frames (~170 ms) lets that settle. A layout that cannot reach the target at
 * all stops the loop instead of retrying for the full ceiling.
 */
const ANCHOR_SETTLE_UNREACHABLE_FRAMES = 10;

/**
 * Writes the platform may swallow, with the drift unchanged, before the settle
 * loop concludes that something else owns the offset.
 *
 * iOS keeps its own scroll offset while the scroll view is decelerating or
 * rubber-banding and lays it back over ours on the next commit. Re-writing the
 * same 1–2 px every frame then becomes a tug of war: the reader sees the content
 * shiver at frame rate for as long as the loop runs, while `correctedPx` grows
 * into the thousands and the row never actually moves. Standing down after
 * three swallowed writes caps that at ~50 ms; the residual drift is a couple of
 * pixels, which nobody can see.
 */
const ANCHOR_SETTLE_CONTENDED_FRAMES = 3;

/**
 * Drift small enough that abandoning it costs the reader nothing. A large drift
 * that the platform keeps overwriting still gets retried for the full ceiling:
 * giving up there would throw the reader thousands of pixels away.
 */
const ANCHOR_SETTLE_CONTENDED_MAX_PX = 32;

/**
 * How far the offset may travel between two frames, without the settle loop
 * having written it, before the movement belongs to something else — a phone
 * keeps decelerating after the finger lifts, and no touch event marks it.
 *
 * Every write made into that animation ends it, so re-pinning at frame rate
 * does not hold the row, it brakes the fling: a recording measured 55 frozen
 * frames (~1.3 s) on a fast flick against 1 frame on a slow one, and the
 * threshold that separated them was the contended cap above, not anything
 * about the movement. Six pixels is far above the sub-pixel disagreement a
 * write leaves behind and far below any momentum frame.
 */
const ANCHOR_SETTLE_MOMENTUM_PX = 6;

/**
 * How close the offset has to be to the value the loop asked for, for a frame to
 * count as landing on that write.
 *
 * WebKit stores `scrollTop` on the device's layout grid rather than as the float
 * it was handed: a write of 2368.859375 read back as 2368. A half-pixel test
 * called that "something else moved the offset", handed the whole page to the
 * momentum branch, and shifted the anchor's target by exactly one page — which
 * the loop then paid again on the next frame, and the next, five times, until
 * the pane was clamped against the tail. 1.5 px covers the quantisation at dpr 3
 * and stays far below a real momentum frame.
 */
const ANCHOR_SETTLE_LANDING_SLOP_PX = 1.5;

/** Downward finger travel that makes a touch a read-up gesture rather than a tap. */
const TOUCH_UP_INTENT_MIN_TRAVEL_PX = 10;

/**
 * How recently the reader must have moved the viewport for a downward move to
 * count as handing it back.
 *
 * Momentum and the layout re-resolving under it both move `scrollTop` with no
 * input behind them, and a fling that has been pushed back near the tail looks
 * exactly like the reader returning to it: a device report showed a release
 * granting the follow 41 px from the bottom, mid-coast, which then fought the
 * deceleration for ten frames. Input arrives while the reader is driving, so the
 * move is only theirs when an input event landed within this window.
 */
const READER_INPUT_LIVE_MS = 300;

/**
 * Finds the rendered row for a resolved search target.
 *
 * Only an exact timestamp match counts while retries remain: the widened window
 * may not be committed yet, and accepting the nearest row then would scroll to
 * an arbitrary message and flash the highlight on it — the silent wrong answer
 * this rewrite exists to remove. `allowNearest` is used on the final attempt
 * because a hit on the second or later call of a collapsed tool group has no row
 * of its own; groupConsecutiveTools stamps the group with the run's FIRST
 * timestamp, so the group row is the nearest, not an exact, match.
 */
/** Normalizes a message timestamp to a string for outline jump targets. */
function toOutlineTimestamp(timestamp: ChatMessage['timestamp']): string {
  if (typeof timestamp === 'string') return timestamp;
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  return Number.isNaN(date.getTime()) ? String(timestamp) : date.toISOString();
}

function findRenderedMessageElement(
  container: HTMLElement,
  timestamp: unknown,
  allowNearest: boolean,
): HTMLElement | null {
  const targetTimestamp = String(timestamp);
  const targetTime = new Date(targetTimestamp).getTime();
  const candidates = container.querySelectorAll<HTMLElement>('[data-message-timestamp]');

  let nearest: HTMLElement | null = null;
  let nearestDistance = Infinity;

  for (const candidate of candidates) {
    const candidateTimestamp = candidate.getAttribute('data-message-timestamp');
    if (!candidateTimestamp) {
      continue;
    }
    if (candidateTimestamp === targetTimestamp) {
      return candidate;
    }

    if (!allowNearest) {
      continue;
    }

    const candidateTime = new Date(candidateTimestamp).getTime();
    if (!Number.isFinite(candidateTime) || !Number.isFinite(targetTime)) {
      continue;
    }

    const distance = Math.abs(candidateTime - targetTime);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = candidate;
    }
  }

  return nearest;
}
/** Stable empty list so `chatMessages` keeps its identity while no session is selected. */
const NO_MESSAGES: NormalizedMessage[] = [];

/**
 * The visible-window size that shows the row at `index` of `total` rows, with
 * a page of context above it; the current size when the row already shows.
 * The window is a tail slice, so a row is visible when at most `count` rows
 * follow it, itself included.
 */
export function visibleCountToReveal(total: number, index: number, current: number): number {
  const needed = total - index;
  return needed <= current ? current : needed + SESSION_MESSAGES_PAGE_SIZE;
}

type UseChatSessionStateArgs = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  processingSessions?: SessionActivityMap;
  onSessionIdle?: MarkSessionIdle;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  /** Highest live seq observed per session; sent as `lastSeq` on subscribe. */
  lastSeqRef: MutableRefObject<Map<string, number>>;
  sessionStore: SessionStore;
  /** Reports the message a jump actually landed on, so the outline can mark it current. */
  onJumpLanded?: (target: OutlineJumpTarget) => void;
};

type ScrollRestoreState = {
  height: number;
  top: number;
  /**
   * Pinned row wrapper (carries `data-message-timestamp`), the first one at or
   * below the viewport top. The wrapper — not the `.chat-message` inside it —
   * is the anchor because it stays in the DOM across lazy unmounts, so the
   * baseline survives the fetch and the settle loop that follows the restore.
   */
  anchor: HTMLElement | null;
  anchorOffset: number | null;
  /**
   * Last row wrapper, kept so the anchor-less fallback can still isolate the
   * above-insertion: its top is displaced only by content inserted above it,
   * never by streaming growth at the tail, which a whole-container
   * `scrollHeight` delta cannot distinguish.
   */
  tailAnchor: HTMLElement | null;
  tailAnchorOffset: number | null;
};

/** Wheel line-mode delta in CSS pixels; browsers vary, but this is close enough for an overscroll budget. */
const WHEEL_LINE_HEIGHT_PX = 16;

function wheelDeltaPixels(event: WheelEvent, container: HTMLElement): number {
  if (event.ctrlKey) return 0;
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) return 0;
  const scale = event.deltaMode === 1
    ? WHEEL_LINE_HEIGHT_PX
    : event.deltaMode === 2
      ? container.clientHeight
      : 1;
  return event.deltaY * scale;
}

/** Whether a nested scrollable element under the pointer consumes this wheel before the transcript does. */
function isWheelConsumedByInnerScroller(
  event: WheelEvent,
  container: HTMLElement,
  deltaY: number,
): boolean {
  let node = event.target instanceof Element ? event.target : null;
  while (node && node !== container) {
    if (node instanceof HTMLElement) {
      const overflowY = window.getComputedStyle(node).overflowY;
      if (/(auto|scroll)/.test(overflowY) && node.scrollHeight > node.clientHeight + 1) {
        if (deltaY < 0 && node.scrollTop > 0) return true;
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function captureScrollRestoreState(container: HTMLDivElement): ScrollRestoreState | null {
  const containerBounds = container.getBoundingClientRect();
  const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-message-timestamp]'));
  // A transcript that has not laid out has no position worth restoring: that is
  // the pane mounting before its rows have measured, and a hidden tab. Both
  // report a viewport-tall box at `scrollTop` 0 with no measured row in it, so
  // an anchor taken from one would be the first row of a stack that does not
  // exist yet, and the restore would land on a clamped offset that the
  // session-open scroll-to-bottom then drags away from — the reader sees the
  // transcript jump instead of opening at the bottom.
  //
  // A transcript that merely fits the viewport is a different thing and does
  // need a baseline: the reader can be reading it, and a page prepended above
  // pushes that content off the screen — measured, 2685 px in one frame, with
  // the viewport left at the top. The measured-row test separates the two.
  if (
    container.scrollHeight <= container.clientHeight
    && !rows.some((row) => row.getBoundingClientRect().height > 0)
  ) {
    return null;
  }

  const anchor = rows
    .find((element) => element.getBoundingClientRect().bottom >= containerBounds.top)
    ?? null;
  const tailAnchor = rows.length > 0 ? rows[rows.length - 1] : null;
  const anchorOffset = anchor ? anchor.getBoundingClientRect().top - containerBounds.top : null;
  const tailAnchorOffset = tailAnchor
    ? tailAnchor.getBoundingClientRect().top - containerBounds.top
    : null;

  return {
    height: container.scrollHeight,
    top: container.scrollTop,
    anchor,
    anchorOffset,
    tailAnchor,
    tailAnchorOffset,
  };
}

/**
 * Resolves once the pane is back inside its own scroll range.
 *
 * A page that lands while the pane sits past its top edge is measured and paid
 * for against a viewport the platform is still animating: the spring displaces
 * every rect by its own travel (so the insertion can measure as zero) and
 * discards the write that pays for it, which then lands half a second later as
 * a visible jump. `overscroll-behavior-y: none` keeps WebKit from producing
 * that window at all, but iOS 15 and any host that ignores the property still
 * can, so the commit waits for the edge instead. The request has already run by
 * then; the only cost is the few frames the spring needs, and geometry is
 * either clean or the deadline gives up and commits as before.
 */
function waitForScrollableEdge(container: HTMLDivElement, deadlineMs = 600): Promise<void> {
  // The common case: no spring, nothing to wait for. Checked synchronously so
  // the commit is not pushed a frame behind the request on a desktop engine.
  if (!container.isConnected || container.scrollTop >= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const tick = () => {
      if (
        !container.isConnected
        || container.scrollTop >= 0
        || Date.now() - startedAt >= deadlineMs
      ) {
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/**
 * The scroll state a prepend should restore, taken once the older page is in
 * hand. The scroll that triggered the load keeps going while the request is in
 * flight (momentum on a phone, a slow link anywhere); restoring what was
 * captured when the request went out undid that scrolling (#1574). The page
 * renders after this synchronous continuation, so the layout read here is
 * still the one the reader sees. A Chat tab hidden meanwhile has no layout to
 * read, so the request-time state stands in.
 */
function latestScrollRestoreState(
  container: HTMLDivElement,
  requestState: ScrollRestoreState | null,
): ScrollRestoreState | null {
  return container.getClientRects().length > 0 ? captureScrollRestoreState(container) : requestState;
}

/* ------------------------------------------------------------------ */
/*  Helper: Convert a ChatMessage to a NormalizedMessage for the store */
/* ------------------------------------------------------------------ */

function chatMessageToNormalized(
  msg: ChatMessage,
  sessionId: string,
  provider: LLMProvider,
): NormalizedMessage | null {
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  // The composer stamps its rows with the browser's clock. They are sorted and
  // matched against saved rows, which carry the server's, so the time is moved
  // onto the server's timeline here, the one place every composer row passes.
  const ts = msg.timestamp instanceof Date
    ? new Date(toServerTimeMs(msg.timestamp.getTime())).toISOString()
    : typeof msg.timestamp === 'number'
      ? new Date(toServerTimeMs(msg.timestamp)).toISOString()
      : String(msg.timestamp);
  const base = { id, sessionId, timestamp: ts, provider };

  if (msg.isToolUse) {
    return {
      ...base,
      kind: 'tool_use',
      toolName: msg.toolName,
      toolInput: msg.toolInput,
      toolId: msg.toolId || id,
    } as NormalizedMessage;
  }
  if (msg.isThinking) {
    return { ...base, kind: 'thinking', content: msg.content || '' } as NormalizedMessage;
  }
  if (msg.isTaskNotification) {
    return {
      ...base,
      kind: 'task_notification',
      status: msg.taskNotificationStatus || 'completed',
      summary: msg.content || '',
    } as NormalizedMessage;
  }
  if (msg.type === 'error') {
    return { ...base, kind: 'error', content: msg.content || '' } as NormalizedMessage;
  }
  return {
    ...base,
    kind: 'text',
    role: msg.type === 'user' ? 'user' : 'assistant',
    content: msg.content || '',
    // Keep attachment references on the local echo so the user bubble shows
    // its files immediately, before the server-backed copy replaces it.
    images: Array.isArray(msg.images) && msg.images.length > 0 ? msg.images : undefined,
    files: Array.isArray(msg.files) && msg.files.length > 0 ? msg.files : undefined,
    // Survives the truncation that follows an edit, which clears every other
    // live row.
    replacesAnchorId: msg.replacesAnchorId,
  } as NormalizedMessage;
}

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

export function useChatSessionState({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  externalMessageUpdate,
  newSessionTrigger,
  processingSessions,
  onSessionIdle,
  statusCheckSentAtRef,
  lastSeqRef,
  sessionStore,
  onJumpLanded,
}: UseChatSessionStateArgs) {
  const { t } = useTranslation('chat');
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(selectedSession?.id || null);
  const activeSessionId = selectedSession?.id || currentSessionId || null;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  /** Single owner of the page transaction, parked edge wheel, and last completion. */
  const paginationRef = useRef<TranscriptPaginationState>(createTranscriptPaginationState());
  /** Monotonic identity for page requests; stale responses must not mutate a newer transaction. */
  const nextPageRequestIdRef = useRef(1);
  /** Page request that currently owns the shared `isLoadingMoreRef` lock, if any. */
  const loadingPageRequestIdRef = useRef<number | null>(null);
  /**
   * Whether the loaded window stops before the real transcript tail. Read from
   * the live store slot so async callbacks see a newer page the moment it has
   * landed, even before React state catches up.
   */
  const hasUnloadedNewerMessages = useCallback(() => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return false;
    const slot = sessionStore.getSessionSlot?.(sessionId);
    return slot ? readLoadedRange(slot).hasNewer : false;
  }, [sessionStore]);
  const hasUnloadedOlderMessages = useCallback(() => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return false;
    const slot = sessionStore.getSessionSlot?.(sessionId);
    return slot ? readLoadedRange(slot).hasOlder : false;
  }, [sessionStore]);
  const clearBoundaryWheel = useCallback((direction?: PageDirection) => {
    paginationRef.current = clearBoundaryWheelState(paginationRef.current, direction);
  }, []);
  const [isLoadingSessionMessages, setIsLoadingSessionMessages] = useState(false);
  const [isLoadingMoreMessages, setIsLoadingMoreMessages] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  // The forward half of "is this the whole transcript". Kept beside
  // `hasMoreMessages` because every writer sets the two from the same slot;
  // export and share need both ends to call a selection complete, and a row
  // count cannot stand in for either (the UI drops control rows and folds tool
  // results into their call).
  const [hasNewerMessages, setHasNewerMessages] = useState(false);
  const [totalMessages, setTotalMessages] = useState(0);
  const [isUserScrolledUp, setIsUserScrolledUpState] = useState(false);
  /**
   * Whether the back-to-bottom button is on screen. Kept apart from
   * `isUserScrolledUp` because that latch has to set on the first pixel of an
   * upward move, while the button only belongs on screen once the reader has
   * actually left the tail behind; see `TAIL_AFFORDANCE_SHOW_GAP_PX`.
   */
  const [showTailAffordance, setShowTailAffordance] = useState(false);
  /**
   * The viewed session's token reading, as last reported by the stream, a
   * history page or the token-usage endpoint. Reported values go through
   * `applyTokenBudget` so an empty payload cannot erase a real reading; only an
   * explicit context reset clears it outright.
   */
  const [tokenBudget, setTokenBudget] = useState<Record<string, unknown> | null>(null);
  const applyTokenBudget = useCallback((budget: Record<string, unknown> | null) => {
    setTokenBudget((previous) => (
      isZeroTokenUsage(budget) && !isZeroTokenUsage(previous) ? previous : budget
    ));
  }, []);
  const [visibleMessageCount, setVisibleMessageCount] = useState(INITIAL_VISIBLE_MESSAGES);
  /**
   * How many rows the last "load earlier" prepended. The transcript mounts that
   * whole page on the commit which inserts it: a prepended row has never been
   * measured, so its placeholder is only an estimate, and the scroll restore
   * would otherwise compensate against geometry that changes under it once the
   * lazy rows mount their real content.
   */
  const [prependedRowCount, setPrependedRowCount] = useState(0);
  const [allMessagesLoaded, setAllMessagesLoaded] = useState(false);
  const [isLoadingAllMessages, setIsLoadingAllMessages] = useState(false);
  const [loadAllJustFinished, setLoadAllJustFinished] = useState(false);
  /**
   * The server refused a full load because the transcript exceeds the phone's
   * byte cap. Stays true for the session so the affordance explains itself
   * instead of offering the same doomed request again.
   */
  const [loadAllTooLarge, setLoadAllTooLarge] = useState(false);
  const [showLoadAllOverlay, setShowLoadAllOverlay] = useState(false);
  /**
   * Explicit commit version for layout work: every armed restore, and every
   * pagination window change that needs no restore, bumps it. It is the single
   * consuming layout effect's driver because the target commit cannot be
   * identified reliably from row counts — local window growth and page appends
   * both change geometry and the render window without changing the store.
   */
  const [transcriptLayoutEpoch, setTranscriptLayoutEpoch] = useState(0);
  /** Mirrors `transcriptLayoutEpoch` synchronously so a page transaction can record its commit version. */
  const transcriptLayoutEpochRef = useRef(0);
  const requestTranscriptLayoutCommit = useCallback((): number => {
    const nextVersion = transcriptLayoutEpochRef.current + 1;
    transcriptLayoutEpochRef.current = nextVersion;
    setTranscriptLayoutEpoch(nextVersion);
    return nextVersion;
  }, []);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const wasNearTopRef = useRef(false);
  // The sidebar-search hit this transcript still owes the user a scroll to.
  // State rather than a ref because resolving it widens the render window,
  // and it is cleared once the row is on screen or the retries run out.
  const [searchTarget, setSearchTarget] = useState<SearchTarget | null>(null);
  const searchScrollActiveRef = useRef(false);
  // Identifies the row the pane must disclose (expand its process run and tool
  // group) before a landing or highlight step runs; the rising requestId lets
  // the pane distinguish a new request from a repeated one. Sidebar search and
  // in-session reveals share it, so both expand the same way.
  const [revealRequest, setRevealRequest] = useState<TranscriptRevealRequest | null>(null);
  const revealRequestIdRef = useRef(0);
  const requestTranscriptReveal = useCallback((sessionId: string | null | undefined, message: ChatMessage) => {
    if (!sessionId) return;
    revealRequestIdRef.current += 1;
    setRevealRequest({
      sessionId,
      messageKey: getTranscriptMessageKey(message),
      requestId: revealRequestIdRef.current,
    });
  }, []);
  /**
   * Whether a scripted landing (search hit, reveal, sticky-band click) holds the
   * viewport. The state machine reads it as `jumping`, and `handleScroll` waits
   * before it pages or offers "load all" under a moving landing.
   */
  const jumpActiveRef = useRef(false);
  /** Bumped by every claim; a landing loop only runs while its generation is current. */
  const jumpGenerationRef = useRef(0);
  /** Latest user scroll ownership, read synchronously by queued animation frames. */
  const isUserScrolledUpRef = useRef(false);
  /**
   * `scrollTop` at the previous `scroll` sample. A programmatic follow write and
   * content growth both produce `scroll` events, and neither means the reader
   * asked to stop following; a fall between samples does.
   */
  const lastScrollTopSampleRef = useRef<number | null>(null);
  /**
   * `scrollTop` as our own code last left the viewport. `handleScroll` reads a
   * fall between samples as the reader pulling away, but the follow is not the
   * only writer: `useBottomEdgeResizeCompensation` moves `scrollTop` *up* by the
   * amount the pane grows (the keyboard dropping, the composer shrinking), and
   * that is the same direction a pull takes. The write's own event is dispatched
   * after whatever content landed in between, so the sample can carry a gap past
   * the latch threshold while the position is exactly the one we wrote. A fall
   * that lands where we put the viewport is therefore ours, not the reader's.
   */
  const programmaticScrollTopRef = useRef<number | null>(null);
  /**
   * Whether the reader has asked for the viewport by pulling the transcript
   * down. It is sticky on purpose: a pull of only a few pixels leaves the gap
   * under the latch threshold, so a time-boxed window would expire while the
   * reader is still holding the transcript away from the bottom and the follow
   * would drag it back. Only a downward move that reaches the bottom, or a send,
   * clears it.
   */
  const upwardIntentRef = useRef(false);
  /** `clientY` where the current touch drag began, or null between drags. */
  const touchOriginYRef = useRef<number | null>(null);
  /**
   * Whether a finger that has not lifted is resting on the pane.
   *
   * A gesture cannot always be read from `scrollTop`: during the iOS rubber
   * band the content keeps moving visually while `scrollTop` stays clamped, so a
   * drag through that region produces `scroll` events that look exactly like a
   * write of our own landing on the clamp. Without this flag the follow treats
   * the rubber band as its own write, keeps writing `scrollTop = scrollHeight`
   * mid-drag, and every write collapses the stretched content back to the clamp
   * — the transcript jumps once, repeatedly, before it settles down and only
   * then starts tracking the finger.
   */
  const touchActiveRef = useRef(false);
  /**
   * Bumped on every reader gesture (wheel or touch) as it arrives. The restore's
   * settle loop captures this at start and stands down only once it changes: a
   * touch's inertia tail keeps writing `scrollTop` for hundreds of ms with no
   * finger on the glass and no further `touchmove`, so reading `scrollTop` alone
   * cannot tell that apart from the reader taking over.
   */
  const readerInputSeqRef = useRef(0);
  /** Wall clock of the last reader input, for `READER_INPUT_LIVE_MS`. */
  const lastReaderInputAtRef = useRef(0);
  /**
   * Tracks a lifted touch's coast on the transcript container. iOS owns the
   * offset while decelerating, so page and window restores must wait for the
   * coast to settle rather than write `scrollTop` into the animation.
   */
  const touchCoastRef = useRef<TouchCoastMonitor | null>(null);
  /** Latest settle handler, so the touch monitor stays attached across callback identity changes. */
  const coastSettleHandlerRef = useRef<(() => void) | null>(null);
  /** The sole queued streaming follow write, shared across transcript updates. */
  const followFrameRef = useRef<number | null>(null);
  /** Minimum deadline before an animated handoff may be considered settled. */
  const followUntilRef = useRef(0);
  /** Last post-write geometry observed by the single transcript follow loop. */
  const followGeometryRef = useRef<string | null>(null);
  /** Consecutive rendered frames whose post-write geometry matched. */
  const followStableFramesRef = useRef(0);
  const isLoadingMoreRef = useRef(false);
  const allMessagesLoadedRef = useRef(false);
  const topLoadLockRef = useRef(false);
  /**
   * One grown window per gesture. A growth whose rows measure zero height leaves
   * the reader at the top, and the restore's own scroll event would otherwise
   * grow again and eventually mount every loaded row (the same chain the pager
   * latch prevents).
   */
  const windowGrowthLockRef = useRef(false);
  /** Whether the store holds rows above the render window (see the growth block in `handleScroll`). */
  const unrenderedRowsRef = useRef(false);
  /** Whether the viewed session has any row to follow; part of the viewport signals (P5). */
  const hasMessagesRef = useRef(false);
  /** Older-history request lifecycle; see `historyStartPagination`. */
  const historyStartPageRef = useRef<HistoryStartPageState>({ status: 'ready', requestKey: null });
  const pendingScrollRestoreRef = useRef<ScrollRestoreState | null>(null);
  /** Layout commit version that armed the pending restore; future commits must wait for it. */
  const pendingRestoreVersionRef = useRef<number | null>(null);
  /**
   * Cancels pagination owned by the transcript leaving the screen. Only a page
   * request's own loading lock is released; load-all shares `isLoadingMoreRef`
   * but owns it through a null page-request id, so it is left to its own
   * settlement. The pending restore belongs to the abandoned render window.
   */
  const abortActivePagination = useCallback(() => {
    if (loadingPageRequestIdRef.current !== null) {
      loadingPageRequestIdRef.current = null;
      isLoadingMoreRef.current = false;
      setIsLoadingMoreMessages(false);
    }
    historyStartPageRef.current = resetHistoryStartPage();
    paginationRef.current = clearBoundaryWheelState(
      abortPageTransaction(paginationRef.current),
    );
    pendingScrollRestoreRef.current = null;
    pendingRestoreVersionRef.current = null;
  }, []);
  /** The queued frame of the restore's pinned-row settle loop. */
  const anchorSettleFrameRef = useRef<number | null>(null);
  /**
   * Live state of the restore's pinned-row settle loop: the wrapper row to
   * hold at `anchorOffset` while prepended placeholder rows settle to real
   * heights, plus the reader-input counter captured when the loop started, so
   * only a gesture that arrives after the restore stands the loop down.
   */
  const anchorSettleRef = useRef<{
    sessionId: string;
    anchor: HTMLElement;
    anchorOffset: number;
    inputSeq: number;
    stableFrames: number;
    startedAt: number;
    /** Frames the loop actually ran, and how much it had to correct in total. */
    frames: number;
    correctedPx: number;
    /** Offset the last write asked for, and the drift it was answering. */
    lastTarget: number | null;
    lastDrift: number;
    /** Writes in a row that the offset itself did not keep. */
    contended: number;
    /** Offset seen on the previous frame, or null before the first one. */
    lastOffset: number | null;
    /**
     * Whether the previous frame was spent past the top edge, where the
     * platform owns the offset. The jump that follows is the spring landing,
     * not momentum, so it must not be absorbed.
     */
    bounced: boolean;
    /**
     * What the previous write was for — the distance the pane was moved, where
     * the anchor sat on screen before it, and the document height at the time.
     * A write that lands has to show up in the anchor's screen position or in
     * that height; a recording showed neither (see the responsiveness check in
     * `tick`), and the loop paid the same 2350 px four times over until the
     * pane was pinned against the end of the transcript.
     */
    lastWrite: { delta: number; anchorTop: number; scrollHeight: number } | null;
    /** Frames in a row whose compensation did not fit in the transcript's range. */
    unreachable: number;
    /**
     * Whether the previous frame actually wrote an offset. A page-sized drift
     * that comes back unchanged after a write is the same debt being measured
     * again — a target the offset never kept, or a rect that absorbed the write
     * somewhere else — and paying it once per frame walks the reader down the
     * document; a phone recording put five 2368 px writes in a row that way.
     */
    wroteLastFrame: boolean;
  } | null>(null);
  /** Stands the pinned-row settle loop down, e.g. on a session change. */
  const cancelAnchorSettle = useCallback(() => {
    if (anchorSettleFrameRef.current !== null) {
      window.cancelAnimationFrame(anchorSettleFrameRef.current);
      anchorSettleFrameRef.current = null;
    }
    anchorSettleRef.current = null;
  }, []);
  const setIsUserScrolledUp = useCallback((next: boolean) => {
    isUserScrolledUpRef.current = next;
    if (next) {
      followUntilRef.current = 0;
      followGeometryRef.current = null;
      followStableFramesRef.current = 0;
      if (followFrameRef.current !== null) {
        window.cancelAnimationFrame(followFrameRef.current);
        followFrameRef.current = null;
      }
    } else {
      // Giving the viewport back also withdraws the button, whoever asked for
      // it: a jump to the tail can land without a `scroll` event, and leaving
      // the flag set would show the button on the next pixel of an upward drag.
      setShowTailAffordance(false);
    }
    setIsUserScrolledUpState(next);
  }, []);
  /**
   * Claims the viewport for one scripted landing. A newer claim (the next hit,
   * a different jump) or a cancel stands the older loop down on its next frame,
   * so only one landing ever writes.
   */
  const claimTranscriptJump = useCallback((): TranscriptJumpClaim => {
    jumpGenerationRef.current += 1;
    const generation = jumpGenerationRef.current;
    jumpActiveRef.current = true;
    clearBoundaryWheel();
    return {
      canContinue: () => jumpGenerationRef.current === generation,
      release: () => {
        if (jumpGenerationRef.current !== generation) return;
        jumpActiveRef.current = false;
        // A landing away from the tail is the reader asking for that row, not
        // for the newest one. Leaving the latch clear would hand the very next
        // finger lift or layout commit to the follow, which would drag the
        // viewport straight back to the bottom under them. A landing back on
        // the tail restores the follow an upward scroll had latched off, or
        // the reader would sit at the bottom while new rows never scroll.
        const container = scrollContainerRef.current;
        if (!container) return;
        const gap = container.scrollHeight - container.scrollTop - container.clientHeight;
        // A turning window stops short of the real tail, so landing on its
        // bottom still leaves the reader away from the newest rows.
        if (hasUnloadedNewerMessages() || gap >= NEAR_TAIL_GAP_PX) setIsUserScrolledUp(true);
        else if (isUserScrolledUpRef.current) setIsUserScrolledUp(false);
      },
    };
  }, [clearBoundaryWheel, hasUnloadedNewerMessages, setIsUserScrolledUp]);
  /**
   * Drops a jump's claim on the viewport. Called when the reader asks for the
   * tail, when the session changes, and when the jump itself has landed.
   */
  const cancelTranscriptJump = useCallback(() => {
    jumpGenerationRef.current += 1;
    jumpActiveRef.current = false;
    clearBoundaryWheel();
  }, [clearBoundaryWheel]);
  // Bound automatic work even if whole pages collapse into one process summary.
  const initialFillStepsRef = useRef(MAX_INITIAL_FILL_STEPS);
  const pendingInitialScrollRef = useRef(true);
  const scrollPositionRef = useRef({ height: 0, top: 0 });
  const loadAllFinishedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadAllOverlayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLoadedSessionKeyRef = useRef<string | null>(null);

  /**
   * Tracks the last processed value from `useProjectsState.newSessionTrigger`.
   *
   * The trigger itself is intentionally increment-only and routed via:
   * useProjectsState -> ProjectWorkspaceRoute -> WorkspaceMain -> ChatInterface -> this hook.
   * We compare values to ensure each explicit New Session click runs exactly one
   * reset pass in this local chat state domain.
   */
  const previousNewSessionTriggerRef = useRef(newSessionTrigger ?? 0);

  const createDiff = useMemo<DiffCalculator>(() => createCachedDiffCalculator(), []);

  useLayoutEffect(() => {
    const trigger = newSessionTrigger ?? 0;
    if (trigger === previousNewSessionTriggerRef.current) {
      return;
    }
    previousNewSessionTriggerRef.current = trigger;

    setCurrentSessionId(null);
    setPendingUserMessage(null);
    setHasMoreMessages(false);
    setHasNewerMessages(false);
    setTotalMessages(0);

    setTokenBudget(null);
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    setPrependedRowCount(0);
    setAllMessagesLoaded(false);
    allMessagesLoadedRef.current = false;
    setIsLoadingAllMessages(false);
    setLoadAllJustFinished(false);
    setLoadAllTooLarge(false);
    setShowLoadAllOverlay(false);
    setSearchTarget(null);
    wasNearTopRef.current = false;
    windowGrowthLockRef.current = false;
    cancelTranscriptJump();
    topLoadLockRef.current = false;
    abortActivePagination();
    cancelAnchorSettle();
    initialFillStepsRef.current = MAX_INITIAL_FILL_STEPS;
    pendingInitialScrollRef.current = true;
    lastLoadedSessionKeyRef.current = null;

    if (loadAllOverlayTimerRef.current) {
      clearTimeout(loadAllOverlayTimerRef.current);
      loadAllOverlayTimerRef.current = null;
    }
    if (loadAllFinishedTimerRef.current) {
      clearTimeout(loadAllFinishedTimerRef.current);
      loadAllFinishedTimerRef.current = null;
    }
  }, [abortActivePagination, newSessionTrigger, onSessionIdle, cancelAnchorSettle, cancelTranscriptJump]);

  /* ---------------------------------------------------------------- */
  /*  Derive processing state for the viewed session                  */
  /* ---------------------------------------------------------------- */

  // The activity indicator always reflects the latest status of the session
  // being viewed — never stale local UI state from the last time it was
  // open. Session ids are concrete before any send, so no pending
  // placeholder entry exists anymore. Background-only work shows in the
  // indicator but is not a response in flight: the composer can send.
  const sessionActivity = (activeSessionId && processingSessions?.get(activeSessionId)) || null;
  const isProcessing = sessionActivity !== null && !sessionActivity.background;
  const canAbortSession = isProcessing && sessionActivity.canInterrupt;

  // Ref mirror so effects can read the latest map without re-running on
  // every activity transition.
  const processingSessionsRef = useRef(processingSessions);
  processingSessionsRef.current = processingSessions;

  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  const latestRefreshExecutorRef = useRef<(sessionId: string) => Promise<boolean | void>>(
    async () => true,
  );
  latestRefreshExecutorRef.current = async (sessionId: string) => {
    const result = await sessionStore.refreshLatestFromServer(sessionId, {
      limit: SESSION_MESSAGES_PAGE_SIZE,
      canRequest: () => (
        isActiveRef.current
        && activeSessionIdRef.current === sessionId
      ),
    });
    const slot = result.slot;
    if (slot && activeSessionIdRef.current === sessionId) {
      const range = readLoadedRange(slot);
      setHasMoreMessages(range.hasOlder);
      setHasNewerMessages(range.hasNewer);
      setTotalMessages(slot.total);
      if (slot.tokenUsage !== undefined) {
        applyTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
      }
    }
    return !result.deferred;
  };

  const refreshCoordinatorRef = useRef<ReturnType<typeof createMessageHistoryRefreshCoordinator> | null>(null);
  if (!refreshCoordinatorRef.current) {
    refreshCoordinatorRef.current = createMessageHistoryRefreshCoordinator(
      (sessionId) => latestRefreshExecutorRef.current(sessionId),
      (sessionId) => isActiveRef.current && activeSessionIdRef.current === sessionId,
    );
  }

  const requestLatestMessages = useCallback((sessionId: string, allowNetwork = isActiveRef.current) => (
    refreshCoordinatorRef.current?.request(sessionId, allowNetwork) ?? Promise.resolve()
  ), []);

  /* ---------------------------------------------------------------- */
  /*  Derive chatMessages from the store                              */
  /* ---------------------------------------------------------------- */
  const [pendingUserMessage, setPendingUserMessage] = useState<ChatMessage | null>(null);
  const flushedPendingUserMessageRef = useRef<ChatMessage | null>(null);

  // Hidden Chat tabs keep collecting realtime rows without re-rendering the
  // CSS-hidden tree. Activation itself renders once and reads the latest cache.
  const activeSessionForStore = isActive ? activeSessionId : null;
  const prevActiveForStoreRef = useRef<string | null>(null);
  if (activeSessionForStore !== prevActiveForStoreRef.current) {
    prevActiveForStoreRef.current = activeSessionForStore;
    sessionStore.setActiveSession(activeSessionForStore);
  }

  useEffect(() => {
    if (!pendingUserMessage) {
      flushedPendingUserMessageRef.current = null;
      return;
    }

    if (!activeSessionId) {
      return;
    }

    if (flushedPendingUserMessageRef.current === pendingUserMessage) {
      return;
    }

    const prov = readSelectedProvider();
    const normalized = chatMessageToNormalized(pendingUserMessage, activeSessionId, prov);
    if (normalized) {
      sessionStore.appendRealtime(activeSessionId, normalized);
    }

    flushedPendingUserMessageRef.current = pendingUserMessage;
    setPendingUserMessage(null);
  }, [activeSessionId, pendingUserMessage, sessionStore]);

  const storeMessages = activeSessionId ? sessionStore.getMessages(activeSessionId) : NO_MESSAGES;
  const sideQuestions = useSideQuestions(activeSessionId);

  const chatMessages = useMemo(() => {
    const all = normalizedToChatMessages(storeMessages);
    // Show pending user message when no session data exists yet (new session, pre-backend-response)
    if (pendingUserMessage && all.length === 0) {
      return [pendingUserMessage];
    }
    // Older pages not loaded yet (`hasMoreMessages`) means a pair older than
    // the oldest loaded row is left out, so it does not jump to the top of
    // the window and move again once those older pages arrive.
    return mergeSideQuestions(all, sideQuestions, {
      hasOlder: hasMoreMessages,
      failedText: t('sideQuestion.failed'),
    });
  }, [storeMessages, pendingUserMessage, sideQuestions, hasMoreMessages, t]);

  /* ---------------------------------------------------------------- */
  /*  addMessage                                                       */
  /* ---------------------------------------------------------------- */

  const addMessage = useCallback((msg: ChatMessage) => {
    if (!activeSessionId) {
      // No session yet — show as pending until the backend creates one
      setPendingUserMessage(msg);
      return;
    }
    const prov = readSelectedProvider();
    const normalized = chatMessageToNormalized(msg, activeSessionId, prov);
    if (normalized) {
      sessionStore.appendRealtime(activeSessionId, normalized);
    }
  }, [activeSessionId, sessionStore]);

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    writeTranscriptScroll(container, { source: 'follow', target: container.scrollHeight });
    noteScrollWrite('follow', container);
    // Read back instead of trusting the request: the browser clamps the write to
    // the scrollable range, and the sample has to match what it actually holds.
    programmaticScrollTopRef.current = container.scrollTop;
  }, []);

  /**
   * The single answer to "who owns the viewport right now", read from the refs
   * the gesture and restore paths write (see `transcriptScrollState`). Automatic
   * writes happen only when it comes back `following`.
   */
  const readViewportSignals = useCallback((): TranscriptViewportSignals => {
    const container = scrollContainerRef.current;
    return {
      active: isActiveRef.current,
      hasSession: Boolean(activeSessionIdRef.current),
      hasContainer: Boolean(container),
      hasMessages: hasMessagesRef.current,
      loadingPage: isLoadingMoreRef.current,
      restorePending: pendingScrollRestoreRef.current !== null,
      jumpActive: jumpActiveRef.current,
      readerOwnsViewport: isUserScrolledUpRef.current,
      // A finger on the glass owns the viewport for as long as it is there, in
      // either direction. `isUserScrolledUp` cannot cover the down direction
      // (there is nothing to scroll up to), and the rubber band produces exactly
      // the position our own write would, so nothing else can tell this drag
      // apart from a flush that just landed.
      gestureActive: touchActiveRef.current,
      // The restore's settle loop owns the viewport while it pins a row; a
      // follow write here would race it between frames.
      settlePending: anchorSettleRef.current !== null,
      upwardIntent: upwardIntentRef.current,
      hasNewer: hasUnloadedNewerMessages(),
      outOfRange: (container?.scrollTop ?? 0) < 0,
    };
  }, [hasUnloadedNewerMessages]);

  const followTranscriptLayout = useCallback((durationMs = 0) => {
    const scheduledSessionId = activeSessionIdRef.current;
    // The gesture terms keep this writer out of the reader's way. A wheel notch
    // or a drag is applied to `scrollTop` before the browser dispatches the
    // `scroll` event, and the event is dispatched after this commit — so a write
    // here puts the reader back at the bottom first, and `handleScroll` then
    // measures a zero gap and never learns that they moved. A deliberate pull
    // must therefore survive until it can be measured: standing down leaves the
    // gap in place, and the ordinary rule latches on it once it passes 50 px.
    // Only the input's own direction arms this, so growth on its own never can.
    if (!canFollowTranscript(readViewportSignals())) return;

    followUntilRef.current = Math.max(
      followUntilRef.current,
      Date.now() + Math.max(0, durationMs),
    );
    followGeometryRef.current = null;
    followStableFramesRef.current = 0;
    // Requests triggered from a layout effect must correct the newly committed
    // geometry before the browser can paint a one-frame tail gap.
    scrollToBottom();
    if (followFrameRef.current !== null) return;

    const tick = () => {
      followFrameRef.current = null;
      if (
        activeSessionIdRef.current !== scheduledSessionId
        || !canFollowTranscript(readViewportSignals())
      ) {
        followUntilRef.current = 0;
        followGeometryRef.current = null;
        followStableFramesRef.current = 0;
        return;
      }

      scrollToBottom();
      const container = scrollContainerRef.current;
      // `scrollHeight` alone, not the whole geometry: the point of this sample is
      // to know when the transcript has finished changing shape under the tail.
      // Folding `scrollTop` into it made every write compare unequal to the last
      // one, so the loop could never see two stable frames — and on the commits
      // that mount a page of rows, `initialScroll` writes the same offset beside
      // it, which reset this counter on each other's behalf.
      const geometry = container ? `${container.scrollHeight}:${container.clientHeight}` : null;
      if (geometry !== null && geometry === followGeometryRef.current) {
        followStableFramesRef.current += 1;
      } else {
        followGeometryRef.current = geometry;
        followStableFramesRef.current = 0;
      }

      // Wall time is only a minimum window. Completion requires stable
      // post-write geometry across separate rendered frames, so a blocked main
      // thread cannot skip straight past the coordination period.
      if (Date.now() < followUntilRef.current || followStableFramesRef.current < 2) {
        followFrameRef.current = window.requestAnimationFrame(tick);
      } else {
        followUntilRef.current = 0;
        followGeometryRef.current = null;
        followStableFramesRef.current = 0;
      }
    };

    followFrameRef.current = window.requestAnimationFrame(tick);
  }, [readViewportSignals, scrollToBottom]);

  /**
   * Holds the restore's pinned row at the offset the reader was reading at
   * while the just-prepended rows settle.
   *
   * A prepended page mounts as estimated-height placeholders, so the restore's
   * initial compensation is measured against estimated geometry. The lazy-row
   * observer then mounts real content within the viewport band and the anchor
   * moves again — on WebKit, where the browser has no scroll anchoring of its
   * own, by thousands of pixels on a long page. This loop re-pins the anchor
   * every frame until that geometry is stable, and stands down the moment a
   * gesture arrives that the restore did not precede (`inputSeq`). It does not
   * stand down on a `scrollTop` it did not write: on a phone the touch that
   * reached the top is still coasting when the page lands, and WKWebView keeps
   * overwriting the restore's write from that animation, which is not the
   * reader steering and must not end the pin.
   *
   * `anchorOffset` is the target this loop holds, not the one the capture took:
   * an offset that travels without a write of ours is folded into it (see the
   * coast handling in `tick`), so what the loop corrects from then on is the
   * geometry the page changed, never the distance the reader travelled.
   */
  const startAnchorSettle = useCallback((
    anchor: HTMLElement,
    anchorOffset: number,
    committedWrite?: {
      delta: number;
      anchorTop: number;
      scrollHeight: number;
      targetOffset: number;
    },
  ) => {
    cancelAnchorSettle();
    const scheduledSessionId = activeSessionIdRef.current;
    const container = scrollContainerRef.current;
    if (!scheduledSessionId || !container) return;

    anchorSettleRef.current = {
      sessionId: scheduledSessionId,
      anchor,
      anchorOffset,
      inputSeq: readerInputSeqRef.current,
      stableFrames: 0,
      startedAt: Date.now(),
      frames: 0,
      correctedPx: 0,
      lastTarget: committedWrite?.targetOffset ?? null,
      lastDrift: 0,
      contended: 0,
      lastOffset: null,
      bounced: false,
      lastWrite: committedWrite ?? null,
      unreachable: 0,
      wroteLastFrame: false,
    };
    noteTranscriptEvent(
      'AS0', container,
      anchor.getAttribute('data-message-timestamp') ?? 'none',
      Math.round(anchorOffset),
    );

    const tick = () => {
      anchorSettleFrameRef.current = null;
      const settle = anchorSettleRef.current;
      const currentContainer = scrollContainerRef.current;
      if (
        !settle
        || !currentContainer
        || !isActiveRef.current
        || activeSessionIdRef.current !== settle.sessionId
        || !settle.anchor.isConnected
        || settle.inputSeq !== readerInputSeqRef.current
      ) {
        // Why the loop stopped decides whether the drift it was holding gets
        // corrected at all: a reader gesture deliberately hands control back,
        // while a disconnected anchor or a session swap means nobody will.
        if (settle && currentContainer) {
          const reason = !settle.anchor.isConnected
            ? 'anchorGone'
            : settle.inputSeq !== readerInputSeqRef.current
              ? 'readerInput'
              : 'sessionGone';
          noteTranscriptEvent(
            'AS1', currentContainer, reason, settle.frames, Math.round(settle.correctedPx),
          );
        }
        anchorSettleRef.current = null;
        return;
      }

      // Past the top edge the platform owns the offset: it is springing the
      // content back and lays its own value over ours a frame later, for as long
      // as the spring runs. Writing through that is the tug of war a phone
      // recording showed — a 2000 px restore re-written on 50 consecutive frames
      // while the offset never left the bounce. Wait for it to come back in
      // range; the correction lands on the first frame after the spring lets go.
      if (currentContainer.scrollTop < 0) {
        settle.stableFrames = 0;
        settle.bounced = true;
        // The offset is the platform's until the spring lets go, so whatever
        // the last write asked for is not comparable to what the next frame
        // will read. Clear all of it: a stale `lastDrift` plus `wroteLastFrame`
        // reads as a stalled write once the spring lands, and the loop then
        // abandons a page-sized correction it still owes.
        settle.lastWrite = null;
        settle.lastTarget = null;
        settle.wroteLastFrame = false;
        settle.lastDrift = 0;
        settle.contended = 0;
        settle.unreachable = 0;
        if (Date.now() - settle.startedAt > ANCHOR_SETTLE_MAX_MS) {
          noteTranscriptEvent(
            'AS1', currentContainer, 'bounce',
            settle.frames, Math.round(settle.correctedPx),
          );
          anchorSettleRef.current = null;
          return;
        }
        anchorSettleFrameRef.current = window.requestAnimationFrame(tick);
        return;
      }

      const offset = currentContainer.scrollTop;
      const previousOffset = settle.lastOffset;
      const springLanded = settle.bounced;
      const wroteLastFrame = settle.wroteLastFrame;
      settle.wroteLastFrame = false;
      settle.bounced = false;
      settle.lastOffset = offset;
      // Has the offset travelled since the previous frame without the loop
      // writing it? A finger lift leaves the scroll view decelerating with no
      // touch event behind it, and a write made into that animation ends it:
      // the old loop re-pinned at frame rate and a recording caught 55 frozen
      // frames (~1.3 s) on a fast flick against 1 frame on a slow one. The
      // travel is the reader's momentum, so it is folded into the target — that
      // keeps the correction owed to the insertion rather than to the fling —
      // and nothing is written until the coast comes to rest, where the drift
      // that is left is geometry and gets paid in one write.
      const landedOnOwnWrite = (
        settle.lastTarget !== null
        && Math.abs(offset - settle.lastTarget) <= ANCHOR_SETTLE_LANDING_SLOP_PX
      );
      const anchorTop = (
        settle.anchor.getBoundingClientRect().top
        - currentContainer.getBoundingClientRect().top
      );
      // A write the pane kept has to move the anchor with it, or the document
      // has to have grown by as much. Neither means the rect is not answering
      // `scrollTop` — a phone recording showed the same 2350 px paid on four
      // consecutive frames while `scrollHeight` never moved a pixel — and every
      // further write only walks the reader away from where they were, until
      // the pane is pinned against the tail.
      const lastWrite = settle.lastWrite;
      settle.lastWrite = null;
      if (landedOnOwnWrite && lastWrite) {
        const travelled = lastWrite.anchorTop - anchorTop;
        const grew = currentContainer.scrollHeight - lastWrite.scrollHeight;
        if (
          Math.abs(travelled - lastWrite.delta) > ANCHOR_SETTLE_EPSILON_PX
          && Math.abs(grew) <= ANCHOR_SETTLE_EPSILON_PX
        ) {
          noteTranscriptEvent(
            'AS1', currentContainer, 'detached',
            settle.frames, Math.round(settle.correctedPx), Math.round(lastWrite.delta),
          );
          anchorSettleRef.current = null;
          return;
        }
      }
      if (
        !springLanded
        && previousOffset !== null
        && !landedOnOwnWrite
        && Math.abs(offset - previousOffset) > ANCHOR_SETTLE_MOMENTUM_PX
      ) {
        settle.anchorOffset -= offset - previousOffset;
        settle.stableFrames = 0;
        settle.lastTarget = null;
        settle.lastDrift = 0;
        settle.contended = 0;
        if (Date.now() - settle.startedAt > ANCHOR_SETTLE_MAX_MS) {
          noteTranscriptEvent(
            'AS1', currentContainer, 'coasting',
            settle.frames, Math.round(settle.correctedPx),
          );
          anchorSettleRef.current = null;
          return;
        }
        anchorSettleFrameRef.current = window.requestAnimationFrame(tick);
        return;
      }

      const drift = anchorTop - settle.anchorOffset;
      settle.frames += 1;
      if (Math.abs(drift) > ANCHOR_SETTLE_EPSILON_PX) {
        // A correction this large coming back at exactly the same size means the
        // previous write never reached the geometry it was paying for. The phone
        // recording behind this: 2368.859 px charged on five consecutive frames,
        // each write a page further down, until the pane was clamped at the
        // tail. One payment stands; an identical second one is a loop, and the
        // loop costs the reader a page every frame it runs.
        const stalled = (
          wroteLastFrame
          && settle.lastDrift !== 0
          && Math.sign(drift) === Math.sign(settle.lastDrift)
          && Math.abs(Math.abs(drift) - Math.abs(settle.lastDrift)) <= ANCHOR_SETTLE_EPSILON_PX
          && Math.abs(drift) > ANCHOR_SETTLE_CONTENDED_MAX_PX
        );
        if (stalled) {
          noteTranscriptEvent(
            'AS1', currentContainer, 'stalled',
            settle.frames, Math.round(settle.correctedPx), Math.round(drift),
          );
          anchorSettleRef.current = null;
          return;
        }
        // Did the previous write survive to this frame? If the offset is not
        // where we put it while the drift still has the same size and sign, the
        // platform is holding an offset of its own (deceleration, rubber band)
        // and writing again only trades the same pixels every frame.
        const swallowed = (
          settle.lastTarget !== null
          && Math.abs(offset - settle.lastTarget) > ANCHOR_SETTLE_LANDING_SLOP_PX
          && Math.sign(drift) === Math.sign(settle.lastDrift)
          && Math.abs(Math.abs(drift) - Math.abs(settle.lastDrift)) < 1
        );
        settle.contended = swallowed ? settle.contended + 1 : 0;
        if (
          Math.abs(drift) <= ANCHOR_SETTLE_CONTENDED_MAX_PX
          && settle.contended >= ANCHOR_SETTLE_CONTENDED_FRAMES
        ) {
          noteTranscriptEvent(
            'AS1', currentContainer, 'contended',
            settle.frames, Math.round(settle.correctedPx), Math.round(drift),
          );
          anchorSettleRef.current = null;
          return;
        }
        settle.stableFrames = 0;
        const target = offset + drift;
        // The compensation can outgrow what the transcript can hold: a widened
        // window that mounts everything above the reader leaves rows below it
        // as estimated placeholders, and their real heights arrive later. A
        // write past the end is clamped by the pane, which parks the reader on
        // the tail and leaves the drift uncorrected, so it is skipped here and
        // re-measured on the next frame instead.
        if (target > currentContainer.scrollHeight - currentContainer.clientHeight) {
          settle.lastTarget = null;
          settle.lastDrift = drift;
          settle.unreachable += 1;
          if (settle.unreachable >= ANCHOR_SETTLE_UNREACHABLE_FRAMES) {
            noteTranscriptEvent(
              'AS1', currentContainer, 'unreachable',
              settle.frames, Math.round(settle.correctedPx), Math.round(drift),
            );
            anchorSettleRef.current = null;
            return;
          }
          anchorSettleFrameRef.current = window.requestAnimationFrame(tick);
          return;
        }
        settle.unreachable = 0;
        const before = currentContainer.scrollTop;
        writeTranscriptScroll(currentContainer, { source: 'anchorSettle', target });
        // Read the offset back instead of trusting the float that was written:
        // WebKit quantises it to the device's layout grid, and the next frame
        // compares against whatever it actually stored. A read-back that is
        // further off than that grid means the pane kept an offset of its own,
        // and the target is what it will be measured against next frame.
        const landed = currentContainer.scrollTop;
        settle.lastTarget = Math.abs(landed - target) <= ANCHOR_SETTLE_LANDING_SLOP_PX
          ? landed
          : target;
        // The frame's travel is measured from where this write put the offset,
        // not from where it found it: otherwise the next frame reads our own
        // correction as momentum and folds it into the anchor's target again.
        settle.lastOffset = landed;
        settle.lastWrite = {
          delta: landed - before,
          anchorTop,
          scrollHeight: currentContainer.scrollHeight,
        };
        settle.lastDrift = drift;
        settle.correctedPx += drift;
        settle.wroteLastFrame = true;
        noteScrollWrite('anchorSettle', currentContainer);
      } else {
        settle.stableFrames += 1;
        settle.lastTarget = null;
        settle.lastDrift = 0;
        settle.contended = 0;
      }

      if (
        settle.stableFrames >= ANCHOR_SETTLE_STABLE_FRAMES
        || Date.now() - settle.startedAt > ANCHOR_SETTLE_MAX_MS
      ) {
        noteTranscriptEvent(
          'AS1', currentContainer,
          Date.now() - settle.startedAt > ANCHOR_SETTLE_MAX_MS ? 'timeout' : 'stable',
          settle.frames, Math.round(settle.correctedPx), Math.round(drift),
        );
        anchorSettleRef.current = null;
        return;
      }
      anchorSettleFrameRef.current = window.requestAnimationFrame(tick);
    };

    anchorSettleFrameRef.current = window.requestAnimationFrame(tick);
  }, [cancelAnchorSettle]);

  /**
   * Takes the viewport back to the tail because the reader asked for it in the
   * only way that cannot be ambiguous — they sent a message.
   *
   * Two things separate this from a bare `scrollToBottom()`. First, the intent
   * outranks a pull: a send clears the ownership latch *and* the gesture
   * stand-down latch, so a message typed while reading history still lands on
   * the tail instead of staying pinned where the reader left it.
   *
   * Second, it does not settle for one write. The write that reaches the bottom
   * is measured against the geometry of that instant, and a long transcript
   * answers with placeholders and unmeasured rows; the lazy rows, markdown and
   * images then settle to real heights and nothing corrects the position, so the
   * view ends up short of — or nowhere near — the message just sent. This is the
   * same race the session-open scroll lost, and it is answered the same way:
   * hand the position to `followTranscriptLayout`, which re-pins the bottom every
   * frame until the geometry holds still, and still stands down the moment the
   * reader takes the viewport back.
   */
  const scrollToLatest = useCallback(() => {
    setIsUserScrolledUp(false);
    upwardIntentRef.current = false;
    clearBoundaryWheel();
    scrollToBottom();
    followTranscriptLayout();
  }, [clearBoundaryWheel, followTranscriptLayout, scrollToBottom, setIsUserScrolledUp]);

  const isNearBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return false;
    const { scrollTop, scrollHeight, clientHeight } = container;
    return scrollHeight - scrollTop - clientHeight < NEAR_TAIL_GAP_PX;
  }, []);

  /**
   * Arms the one-shot restore that every render-window change needs: pagination
   * widening, "load earlier", and "load all" all insert rows and change the
   * transcript's geometry, and the reader's position must survive that.
   *
   * The state captured by `captureScrollRestoreState` is the baseline, so it is
   * taken before the window is widened — the caller may hold it across an await
   * and hand it in once the page has landed. Bumping the layout epoch is what
   * makes the restore land on that commit. A capture that found no baseline
   * (`null`) arms nothing: the window still widens, it just does so without this
   * commit owing the viewport a position.
   *
   * Returns the commit version the restore is tied to, or null when unarmed.
   */
  const armScrollRestore = useCallback((state: ScrollRestoreState | null): number | null => {
    if (!state) return null;
    pendingScrollRestoreRef.current = state;
    const version = requestTranscriptLayoutCommit();
    pendingRestoreVersionRef.current = version;
    return version;
  }, [requestTranscriptLayoutCommit]);

  /**
   * Grows the render window by `rows` and keeps the reader on the row they were
   * reading. Every row the growth inserts sits above them, so this arms the
   * same one-shot restore a prepended page uses.
   */
  const growVisibleWindow = useCallback((rows: number) => {
    const container = scrollContainerRef.current;
    armScrollRestore(container ? captureScrollRestoreState(container) : null);
    setVisibleMessageCount((previous) => previous + rows);
  }, [armScrollRestore]);

  const loadOlderMessages = useCallback(
    async (container: HTMLDivElement, reason: 'scroll' | 'initial' = 'scroll') => {
      if (!isActive) return;
      const session = selectedSession;
      if (!container || isLoadingMoreRef.current) return;
      if (allMessagesLoadedRef.current) return;
      if (!hasMoreMessages || !session || !selectedProject) return;

      const slotBeforeRequest = sessionStore.getSessionSlot(session.id);
      // No slot means the transcript has not been hydrated yet, so there is no
      // range to compare a page against.
      if (!slotBeforeRequest) return;
      if (!canStartHistoryStartPage(historyStartPageRef.current, hasMoreMessages)) return;
      if (paginationRef.current.transaction.status !== 'idle') return;
      const requestKey = historyStartProgressKey(session.id, slotBeforeRequest);
      historyStartPageRef.current = startHistoryStartPage(
        historyStartPageRef.current,
        requestKey,
      );

      const requestId = nextPageRequestIdRef.current;
      nextPageRequestIdRef.current += 1;
      paginationRef.current = beginPageRequest(paginationRef.current, {
        requestId,
        sessionId: session.id,
        direction: 'older',
      });
      isLoadingMoreRef.current = true;
      loadingPageRequestIdRef.current = requestId;
      setIsLoadingMoreMessages(true);
      // Capture a baseline for both paths. An opening fill normally follows the
      // tail, but if the reader takes the viewport while the page is in flight,
      // the row they moved to has to be pinned like any other prepend.
      const scrollRestoreState = captureScrollRestoreState(container);
      const requestStartedAt = Date.now();
      noteTranscriptEvent('P0', container, SESSION_MESSAGES_PAGE_SIZE);

      try {
        const result = await sessionStore.fetchMore(session.id, {
          limit: SESSION_MESSAGES_PAGE_SIZE,
          canRequest: () => (
            isActiveRef.current
            && activeSessionIdRef.current === session.id
            && loadingPageRequestIdRef.current === requestId
            && isPageRequestLoading(paginationRef.current, requestId, session.id)
          ),
        });
        const { slot, prependedCount } = result;
        const ownsRequest = isPageRequestLoading(paginationRef.current, requestId, session.id);
        // The reader can switch sessions, or the tab can deactivate, while the
        // page is in flight. A stale answer must not fold its totals into the
        // transcript now on screen, nor mutate whatever transaction is current.
        if (!isActiveRef.current || activeSessionIdRef.current !== session.id) {
          if (ownsRequest) {
            historyStartPageRef.current = resetHistoryStartPage();
            paginationRef.current = failPageRequest(paginationRef.current, {
              requestId,
              sessionId: session.id,
            });
            paginationRef.current = clearBoundaryWheelState(paginationRef.current);
          }
          return;
        }
        if (!ownsRequest) return;
        const range = readLoadedRange(slot);
        historyStartPageRef.current = finishHistoryStartPage(historyStartPageRef.current, {
          requestedKey: requestKey,
          progressKey: historyStartProgressKey(session.id, slot),
          hasOlderHistory: range.hasOlder,
        }).state;
        setHasMoreMessages(range.hasOlder);
        setHasNewerMessages(range.hasNewer);
        setTotalMessages(slot.total);
        if (slot.tokenUsage !== undefined) {
          applyTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
        }

        if (prependedCount === 0) {
          clearBoundaryWheel('older');
          const finished = finishPageWithoutCommit(paginationRef.current, {
            requestId,
            sessionId: session.id,
          });
          paginationRef.current = finished.state;
          // Zero rows have no window commit to wait for, but the resume check
          // still runs after this render, exactly as the commit path's does.
          requestTranscriptLayoutCommit();
          if (!slot.hasMore && !slot.turnPageInfo?.newerCursor) {
            allMessagesLoadedRef.current = true;
            setAllMessagesLoaded(true);
            if (loadAllOverlayTimerRef.current) {
              clearTimeout(loadAllOverlayTimerRef.current);
              loadAllOverlayTimerRef.current = null;
            }
            setShowLoadAllOverlay(false);
          }
          return;
        }

        // The lock that keeps this to one page per visit is applied by the
        // restore, once the page's geometry is known (see `armScrollRestore`).
        // Committing inside a spring measures against a viewport that is moving
        // by itself, so wait for the edge first — see `waitForScrollableEdge`.
        await waitForScrollableEdge(container);
        if (!isActiveRef.current || activeSessionIdRef.current !== session.id) {
          if (isPageRequestLoading(paginationRef.current, requestId, session.id)) {
            historyStartPageRef.current = resetHistoryStartPage();
            paginationRef.current = failPageRequest(paginationRef.current, {
              requestId,
              sessionId: session.id,
            });
            paginationRef.current = clearBoundaryWheelState(paginationRef.current);
          }
          return;
        }
        if (!isPageRequestLoading(paginationRef.current, requestId, session.id)) {
          return;
        }
        // A page that landed while the reader's lifted touch is still coasting
        // waits the coast out: committing now would prepend rows and write the
        // restore into the platform's deceleration.
        const coast = touchCoastRef.current;
        if (coast?.isCoasting()) {
          await coast.whenSettled();
          if (!isActiveRef.current || activeSessionIdRef.current !== session.id) {
            if (isPageRequestLoading(paginationRef.current, requestId, session.id)) {
              historyStartPageRef.current = resetHistoryStartPage();
              paginationRef.current = failPageRequest(paginationRef.current, {
                requestId,
                sessionId: session.id,
              });
              paginationRef.current = clearBoundaryWheelState(paginationRef.current);
            }
            return;
          }
          if (!isPageRequestLoading(paginationRef.current, requestId, session.id)) {
            return;
          }
        }
        noteTranscriptEvent(
          'P1', container, prependedCount, Date.now() - requestStartedAt,
          scrollRestoreState ? Math.round(scrollRestoreState.height) : -1,
        );
        const viewport = readViewportSignals();
        // The page lock is still held here, so `canFollowTranscript` would
        // refuse. Only the reader's own claim decides whether an opening fill
        // needs the same restore as a pager load: while they still follow the
        // tail it should land on the new bottom, not the first row. A jump or
        // another restore already owns the commit and must not be replaced.
        const readerTookOver = viewport.readerOwnsViewport
          || viewport.upwardIntent
          || viewport.gestureActive
          || viewport.outOfRange;
        const otherWriterPending = viewport.jumpActive
          || viewport.restorePending
          || viewport.settlePending;
        let commitVersion: number | null = null;
        if (reason === 'scroll' || (readerTookOver && !otherWriterPending)) {
          commitVersion = armScrollRestore(
            latestScrollRestoreState(container, scrollRestoreState),
          );
        }
        if (commitVersion === null) {
          // The window still grows even without an anchor restore; its commit
          // must be identifiable so the transaction can finish on this render.
          clearBoundaryWheel('older');
          commitVersion = requestTranscriptLayoutCommit();
        }
        paginationRef.current = resolvePageRequest(paginationRef.current, {
          requestId,
          sessionId: session.id,
          commitVersion,
        });
        // A Turn page holds however many rows fit the byte budget — often far
        // more than the legacy row-page size — so the render window must grow
        // by the rows actually prepended, or the window top would fall further
        // behind the loaded content on every upward page.
        setVisibleMessageCount((prev) => prev + Math.max(prependedCount, SESSION_MESSAGES_PAGE_SIZE));
        setPrependedRowCount(prependedCount);
        if (!slot.hasMore && !slot.turnPageInfo?.newerCursor) {
          allMessagesLoadedRef.current = true;
          setAllMessagesLoaded(true);
          if (loadAllOverlayTimerRef.current) {
            clearTimeout(loadAllOverlayTimerRef.current);
            loadAllOverlayTimerRef.current = null;
          }
          setShowLoadAllOverlay(false);
        }
      } catch (error) {
        // Only the live owner may fail the history request; an abandoned or
        // superseded request's error must not disturb a newer request's state.
        if (isPageRequestLoading(paginationRef.current, requestId, session.id)) {
          historyStartPageRef.current = failHistoryStartPage(historyStartPageRef.current);
          paginationRef.current = failPageRequest(paginationRef.current, {
            requestId,
            sessionId: session.id,
          });
          paginationRef.current = clearBoundaryWheelState(paginationRef.current, 'older');
        }
        throw error;
      } finally {
        if (loadingPageRequestIdRef.current === requestId) {
          loadingPageRequestIdRef.current = null;
          isLoadingMoreRef.current = false;
          setIsLoadingMoreMessages(false);
        }
      }
    },
    [applyTokenBudget, armScrollRestore, clearBoundaryWheel, hasMoreMessages, isActive,
      readViewportSignals, requestTranscriptLayoutCommit, selectedProject, selectedSession, sessionStore],
  );

  const loadNewerMessages = useCallback(async () => {
    if (!isActive || !selectedSession || !selectedProject) return;
    const session = selectedSession;
    if (isLoadingMoreRef.current) return;
    if (paginationRef.current.transaction.status !== 'idle') return;
    const currentSlot = sessionStore.getSessionSlot(session.id);
    if (!currentSlot?.turnPageInfo?.newerCursor) return;

    // Fetching a newer page must never hand the viewport to the follow writer:
    // the appended page grows the document below a reader who is still inside
    // the turning window, not at the live tail.
    setIsUserScrolledUp(true);
    const requestId = nextPageRequestIdRef.current;
    nextPageRequestIdRef.current += 1;
    paginationRef.current = beginPageRequest(paginationRef.current, {
      requestId,
      sessionId: session.id,
      direction: 'newer',
    });
    isLoadingMoreRef.current = true;
    loadingPageRequestIdRef.current = requestId;
    setIsLoadingMoreMessages(true);
    try {
      const { slot, appendedCount } = await sessionStore.fetchNewer(session.id, {
        canRequest: () => (
          isActiveRef.current
          && activeSessionIdRef.current === session.id
          && loadingPageRequestIdRef.current === requestId
          && isPageRequestLoading(paginationRef.current, requestId, session.id)
        ),
      });
      const ownsRequest = isPageRequestLoading(paginationRef.current, requestId, session.id);
      // Same rule as the older page: the answer belongs to the session that
      // asked for it (see `loadOlderMessages`).
      if (!isActiveRef.current || activeSessionIdRef.current !== session.id) {
        if (ownsRequest) {
          paginationRef.current = failPageRequest(paginationRef.current, {
            requestId,
            sessionId: session.id,
          });
          paginationRef.current = clearBoundaryWheelState(paginationRef.current, 'newer');
        }
        return;
      }
      if (!ownsRequest) return;
      const range = readLoadedRange(slot);
      setHasMoreMessages(range.hasOlder);
      setHasNewerMessages(range.hasNewer);
      setTotalMessages(slot.total);
      if (slot.tokenUsage !== undefined) {
        applyTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
      }
      if (appendedCount > 0) {
        const commitVersion = requestTranscriptLayoutCommit();
        paginationRef.current = resolvePageRequest(paginationRef.current, {
          requestId,
          sessionId: session.id,
          commitVersion,
        });
        setVisibleMessageCount((previous) => previous + appendedCount);
      } else {
        clearBoundaryWheel('newer');
        const finished = finishPageWithoutCommit(paginationRef.current, {
          requestId,
          sessionId: session.id,
        });
        paginationRef.current = finished.state;
        requestTranscriptLayoutCommit();
      }

      const loadedEveryDirection = !slot.hasMore && !slot.turnPageInfo?.newerCursor;
      allMessagesLoadedRef.current = loadedEveryDirection;
      setAllMessagesLoaded(loadedEveryDirection);
    } catch (error) {
      if (isPageRequestLoading(paginationRef.current, requestId, session.id)) {
        paginationRef.current = failPageRequest(paginationRef.current, {
          requestId,
          sessionId: session.id,
        });
        paginationRef.current = clearBoundaryWheelState(paginationRef.current, 'newer');
      }
      throw error;
    } finally {
      if (loadingPageRequestIdRef.current === requestId) {
        loadingPageRequestIdRef.current = null;
        isLoadingMoreRef.current = false;
        setIsLoadingMoreMessages(false);
      }
    }
  }, [applyTokenBudget, clearBoundaryWheel, isActive, requestTranscriptLayoutCommit, selectedProject, selectedSession, sessionStore, setIsUserScrolledUp]);

  /**
   * Starts the next page from a reader gesture while loaded content still forms
   * a prefetch reserve. The reader keeps scrolling natively during the request
   * instead of hitting the edge and parking there until the page lands.
   */
  const prefetchOlderPage = useCallback((container: HTMLDivElement) => {
    if (!isActiveRef.current || !isNearOlderPageBoundary(container)) return;
    if (touchCoastRef.current?.isCoasting()) return;
    if (
      isLoadingMoreRef.current
      || jumpActiveRef.current
      || pendingScrollRestoreRef.current
      || paginationRef.current.transaction.status !== 'idle'
    ) return;
    if (container.scrollTop < 0 || allMessagesLoadedRef.current) return;
    // Local rows are cheaper than a request and must be rendered first.
    if (unrenderedRowsRef.current) {
      if (windowGrowthLockRef.current) {
        // Symmetric with the pager guard: at a physical top the restore write
        // emits no scroll event, so a fresh wheel gesture releases the guard.
        if (container.scrollTop > 0) return;
        windowGrowthLockRef.current = false;
      }
      windowGrowthLockRef.current = true;
      growVisibleWindow(VISIBLE_WINDOW_GROWTH_ROWS);
      return;
    }
    if (topLoadLockRef.current) {
      // At a physical top a restore write produces no further scroll event, so
      // a fresh upward wheel gesture is what releases the previous page's guard.
      if (container.scrollTop > 0) return;
      topLoadLockRef.current = false;
    }
    void loadOlderMessages(container).catch((error) => {
      console.error('Error prefetching older messages:', error);
    });
  }, [growVisibleWindow, loadOlderMessages]);

  const prefetchNewerPage = useCallback((container: HTMLDivElement) => {
    if (!isActiveRef.current || !isNearNewerPageBoundary(container)) return;
    if (touchCoastRef.current?.isCoasting()) return;
    if (
      jumpActiveRef.current
      || pendingScrollRestoreRef.current
      || paginationRef.current.transaction.status !== 'idle'
    ) return;
    void loadNewerMessages().catch((error) => {
      console.error('Error prefetching newer messages:', error);
    });
  }, [loadNewerMessages]);

  /**
   * Starts the opposite-direction page whose wheel travel was parked while the
   * previous request held the pager lock. It only resumes at the matching
   * physical boundary, so an interrupted request never chains pages by itself.
   */
  const resumeParkedBoundaryPage = useCallback((direction: PageDirection) => {
    if (!isActiveRef.current || isLoadingMoreRef.current) return;
    if (paginationRef.current.transaction.status !== 'idle') return;
    const wheel = paginationRef.current.pendingWheel;
    if (!wheel || wheel.direction !== direction) return;
    if (wheel.sessionId !== activeSessionIdRef.current) {
      paginationRef.current = clearBoundaryWheelState(paginationRef.current);
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) return;
    if (direction === 'older') {
      if (container.scrollTop > 0) return;
      prefetchOlderPage(container);
      return;
    }
    if (container.scrollHeight - container.scrollTop - container.clientHeight > 0) return;
    prefetchNewerPage(container);
  }, [prefetchNewerPage, prefetchOlderPage]);

  /** Parks wheel travel that arrives after the loaded window has already hit its edge. */
  const accumulateBoundaryWheel = useCallback((
    direction: PageDirection,
    deltaPixels: number,
    container: HTMLDivElement,
  ) => {
    if (!isActiveRef.current || deltaPixels === 0) return;
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    const atBoundary = direction === 'older'
      ? container.scrollTop <= 0
      : container.scrollHeight - container.scrollTop - container.clientHeight <= 0;
    const canAccumulate = !jumpActiveRef.current && (
      direction === 'older'
        ? !allMessagesLoadedRef.current && hasUnloadedOlderMessages()
        : hasUnloadedNewerMessages()
    );
    paginationRef.current = accumulateBoundaryWheelState(paginationRef.current, {
      sessionId,
      direction,
      deltaPixels,
      atBoundary,
      canAccumulate,
      containerHeight: container.clientHeight,
    });
  }, [hasUnloadedNewerMessages, hasUnloadedOlderMessages]);

  /**
   * Drops a search jump's claim on the viewport.
   *
   * The tail affordance is the opposite request: the reader asked for the
   * newest row. If a jump is still landing, its loop would otherwise keep
   * writing toward the target after the tail request. The highlight flash is
   * left to expire on its own so it does not disappear mid-fade.
   */
  const releaseSearchScrollOwnership = useCallback(() => {
    cancelTranscriptJump();
  }, [cancelTranscriptJump]);

  /**
   * The reader asked for the tail with the affordance above the composer.
   *
   * The loaded window is not always the tail. A search or outline jump replaces
   * it with a window around the hit and leaves everything after the hit behind
   * a `newerCursor`, so scrolling to the end of that window lands on the newest
   * *loaded* row — usually the middle of the conversation. A tail request
   * therefore swaps the window for a fresh tail page, exactly as opening the
   * session does. That is one request rather than a walk through every newer
   * page: the fresh page carries its own older cursor, so scrolling back up
   * re-serves the rows the swap dropped.
   *
   * Both latches are dropped before the work, exactly as a send does: leaving
   * `isUserScrolledUp` to the scroll handler cannot work, because the jump lands
   * precisely on the offset this writer recorded and `handleScroll` excludes a
   * landing on our own write from the evidence that the reader moved down — the
   * latch would survive and the affordance would stay on screen. Clearing it also
   * hands the position to `followTranscriptLayout`, which keeps the tail pinned
   * while the rows above it settle.
   */
  const scrollToBottomAndReset = useCallback(() => {
    setIsUserScrolledUp(false);
    upwardIntentRef.current = false;
    releaseSearchScrollOwnership();

    const finish = () => {
      scrollToBottom();
      followTranscriptLayout();
      if (allMessagesLoaded) {
        setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
        setAllMessagesLoaded(false);
        allMessagesLoadedRef.current = false;
        windowGrowthLockRef.current = false;
      }
    };

    const sessionId = selectedSession?.id;
    const needsTailPage = Boolean(
      sessionId
      && !allMessagesLoadedRef.current
      && sessionStore.getSessionSlot(sessionId)?.turnPageInfo?.newerCursor,
    );
    if (!sessionId || !needsTailPage) {
      finish();
      return;
    }

    void (async () => {
      const slot = await sessionStore.fetchFromServer(sessionId, {
        pageMode: 'turns',
        canRequest: () => (
          isActiveRef.current
          && activeSessionIdRef.current === sessionId
        ),
      });
      // The reader may have switched sessions or pulled the transcript while the
      // page was in flight; landing at the bottom then would override them.
      if (!slot || !isActiveRef.current || activeSessionIdRef.current !== sessionId) return;
      if (upwardIntentRef.current || isUserScrolledUpRef.current) return;
      const range = readLoadedRange(slot);
      setHasMoreMessages(range.hasOlder);
      setHasNewerMessages(range.hasNewer);
      setTotalMessages(slot.total);
      const loadedEveryDirection = !slot.hasMore && !slot.turnPageInfo?.newerCursor;
      allMessagesLoadedRef.current = loadedEveryDirection;
      setAllMessagesLoaded(loadedEveryDirection);
      finish();
    })();
  }, [
    allMessagesLoaded,
    followTranscriptLayout,
    releaseSearchScrollOwnership,
    scrollToBottom,
    selectedSession,
    sessionStore,
    setIsUserScrolledUp,
  ]);

  /**
   * Answers a tail press that arrived while the transcript was coasting.
   *
   * iOS stops dispatching touches to the foreground page once its own
   * deceleration starts, so such a press reaches no DOM listener at all: the
   * only native reaction is the brake that stops the coast, which is why the
   * affordance stayed inert until the pane came to rest. The app's native side
   * (see `TailTapPlugin.swift`) forwards the point of every tap it sees, and the
   * hit test below decides whether the finger landed on the affordance — a press
   * anywhere else is the reader stopping the scroll, not asking for the tail.
   */
  useEffect(() => {
    const host = window as Window & { __cloudcliTailTap?: (x: number, y: number) => void };
    const handleTap = (x: number, y: number): void => {
      const target = document.elementFromPoint(x, y);
      if (!target?.closest('[data-transcript-tail-affordance]')) return;
      scrollToBottomAndReset();
    };
    host.__cloudcliTailTap = handleTap;
    return () => {
      if (host.__cloudcliTailTap === handleTap) delete host.__cloudcliTailTap;
    };
  }, [scrollToBottomAndReset]);

  const handleScroll = useCallback(async () => {
    if (!isActive) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const nearBottom = isNearBottom();
    const previousTop = lastScrollTopSampleRef.current;
    lastScrollTopSampleRef.current = container.scrollTop;

    // The button is offered only once the tail is properly out of view, and
    // withdrawn only after the reader has come back close to it. The ownership
    // latch below cannot answer this: it sets on the first pixel of an upward
    // move, which is well before the reader has left anything behind to return
    // to.
    const gapPastTail = container.scrollHeight - container.scrollTop - container.clientHeight;
    setShowTailAffordance((wasVisible) => (
      wasVisible
        ? gapPastTail > TAIL_AFFORDANCE_HIDE_GAP_PX
        : gapPastTail > TAIL_AFFORDANCE_SHOW_GAP_PX
    ));

    // A `scroll` event cannot say who moved the viewport. A follow write only
    // ever moves it down to the new bottom, and content arriving below a
    // stationary viewport leaves `scrollTop` untouched, so a mere gap is not
    // evidence that the reader took over — reading it as such is what let a
    // single sample of growth latch the transcript out of following for the rest
    // of the answer. Only a fall since the previous sample, or a gesture that is
    // pulling the transcript down, counts.
    //
    // A fall is the reader's only if it did not land where our own writer put
    // the viewport (see `programmaticScrollTopRef`): the pane-height
    // compensation moves it up when the pane grows, and a fast answer can push
    // the gap past the threshold before that write's own event is dispatched.
    const landedOnOurOwnWrite = (
      // A finger that has not lifted owns the viewport even when the position it
      // produced is one we also wrote. In the rubber band `scrollTop` sits on
      // the clamp for hundreds of ms while the content is visibly away from it,
      // so `landedOnOurOwnWrite` is true the whole time and the gap-based rules
      // below would go on calling the drag ours.
      !touchActiveRef.current
      && programmaticScrollTopRef.current !== null
      && Math.abs(container.scrollTop - programmaticScrollTopRef.current) <= SCROLL_UP_EPSILON_PX
    );
    const movedUp = (
      previousTop !== null
      && container.scrollTop < previousTop - SCROLL_UP_EPSILON_PX
      && !landedOnOurOwnWrite
      // A browser clamp after the transcript shrinks (lazy rows settling from
      // estimated heights, a collapsed run) drops `scrollTop` from where our
      // write left it to the new maximum. The viewport is still on the tail, but
      // the fall can be tens of pixels, so the absolute match above misses it
      // and the open of a session latched the reader out of following before
      // the top chrome had even appeared.
      && !(
        !touchActiveRef.current
        && container.scrollTop
          >= container.scrollHeight - container.clientHeight - SCROLL_UP_EPSILON_PX
      )
    );
    // A downward move is how the reader gives the viewport back. It has to be
    // observed directly: the follow stops writing the moment the latch is set,
    // so `scrollTop` can only rise again because the reader pushed it, and
    // `nearBottom` alone would release the latch on the very next event after a
    // pull shorter than the threshold — the viewport would still be a few pixels
    // off the bottom and the follow would yank it back. A landing on our own
    // write is excluded for the mirror-image reason: a shrinking pane (the
    // keyboard rising) compensates `scrollTop` downward, and that is not the
    // reader handing the viewport back either.
    const movedDown = (
      previousTop !== null
      && container.scrollTop > previousTop + SCROLL_UP_EPSILON_PX
      && !landedOnOurOwnWrite
    );
    const readerOwnsViewport = movedUp || upwardIntentRef.current;
    if (isUserScrolledUpRef.current) {
      // Latching stays sticky. The reader may keep reading further up while the
      // answer grows below them, and that growth must not read as "back at the
      // bottom" and drag them down.
      //
      // Only input can hand the viewport back. A coasting fling, or the layout
      // resolving under it, moves `scrollTop` down through the same range, and
      // releasing on that let a release 41 px from the bottom re-arm the follow
      // mid-deceleration.
      // The bottom of a turning window is not the live tail: handing the
      // viewport back here let the next newer page pin the reader to its end.
      if (nearBottom && movedDown && !hasUnloadedNewerMessages()
        && Date.now() - lastReaderInputAtRef.current <= READER_INPUT_LIVE_MS) {
        upwardIntentRef.current = false;
        setIsUserScrolledUp(false);
      }
    } else if (readerOwnsViewport) {
      // The gesture itself is enough. Requiring a gap past the threshold let a
      // slow drag lose the race: the follow wrote the bottom back before the gap
      // could grow, no latch was set, and the transcript snapped back once the
      // gesture window expired.
      setIsUserScrolledUp(true);
    }

    scrollPositionRef.current = {
      height: container.scrollHeight,
      top: container.scrollTop,
    };

    // The platform owns the offset until a lifted touch stops coasting. Paging
    // and window growth would prepend rows and write a restore `scrollTop`
    // into that animation, which WebKit discards or uses to end the coast — the
    // flash the reader sees. `onSettle` re-emits a scroll sample so the pager
    // runs once the pane is stationary.
    if (touchCoastRef.current?.isCoasting()) return;

    const scrolledNearTop = container.scrollTop < HISTORY_START_TRIGGER_PX;
    // A tail write in a barely scrollable pane is not a request for history.
    // Let the opening fill own this range instead of racing it with a restore.
    if (scrolledNearTop && landedOnOurOwnWrite && nearBottom && !readerOwnsViewport) return;
    // "Near the top" only means something while the transcript is taller than
    // the pane. Below that the viewport has nowhere to be but 0, so every sample
    // — including the ones a session switch emits before its rows have mounted —
    // reads as a reach for the top and the pager spends a page on a transcript
    // the reader cannot even scroll. The page then lands on an empty pane, no
    // anchor survives, and the restore gives up reporting `detached`.
    const transcriptScrollable = container.scrollHeight > container.clientHeight + 1;

    // A jump moves the viewport without the reader asking to go further back.
    // Its landing loop can pass the top edge, and a page inserted there fights
    // the landing, so the pager and the "load all" prompt wait until the jump
    // has released the viewport.
    if (jumpActiveRef.current) {
      wasNearTopRef.current = false;
      return;
    }

    // "Load all" prompt: appear (with fade-in) when the user reaches the top
    if (scrolledNearTop && hasMoreMessages && !allMessagesLoadedRef.current) {
      if (!wasNearTopRef.current) {
        wasNearTopRef.current = true;
        if (loadAllOverlayTimerRef.current) clearTimeout(loadAllOverlayTimerRef.current);

        setShowLoadAllOverlay(true);
        loadAllOverlayTimerRef.current = setTimeout(() => {
          setShowLoadAllOverlay(false);
          loadAllOverlayTimerRef.current = null;
        }, 2500);
      }
    } else if (!scrolledNearTop) {
      wasNearTopRef.current = false;
      // Leaving the start band is the reader's new gesture; a pager that gave
      // up after a page made no progress gets one more try when they return.
      historyStartPageRef.current = rearmHistoryStartPage(historyStartPageRef.current);
    }

    // Loaded rows that the window is not rendering are cheaper than a request:
    // grow locally and keep the reader on the row they were reading. This is
    // what makes a bounded "load all" reachable without a click; the pager
    // below stays reserved for rows that are not in the store at all.
    if (unrenderedRowsRef.current && !isLoadingMoreRef.current) {
      if (windowGrowthLockRef.current) {
        // Same release rule as the pager latch: only content the reader moved
        // down through counts, never the landing on the restore's own write.
        const landingOnRestore = (
          programmaticScrollTopRef.current !== null
          && Math.abs(container.scrollTop - programmaticScrollTopRef.current) <= SCROLL_UP_EPSILON_PX
        );
        if (container.scrollTop > TOP_LOAD_LOCK_MIN_PROGRESS_PX && !landingOnRestore) {
          windowGrowthLockRef.current = false;
        }
      }
      if (
        !windowGrowthLockRef.current
        && container.scrollTop >= 0
        && container.scrollTop < container.clientHeight * WINDOW_AUTO_EXPAND_SCREENS
      ) {
        windowGrowthLockRef.current = true;
        growVisibleWindow(VISIBLE_WINDOW_GROWTH_ROWS);
        return;
      }
    }

    if (
      movedDown
      && Date.now() - lastReaderInputAtRef.current <= READER_INPUT_LIVE_MS
      && isNearNewerPageBoundary(container)
    ) {
      prefetchNewerPage(container);
    }

    if (!allMessagesLoadedRef.current) {
      if (!isNearOlderPageBoundary(container)) { topLoadLockRef.current = false; return; }
      if (!transcriptScrollable) return;
      // Past the top edge the pane is rubber-banding, not sitting still: the
      // position belongs to the platform's spring, and a page inserted into it
      // cannot be compensated until the spring lets go. Waiting for the return
      // to 0 costs the fraction of a second the bounce takes.
      if (container.scrollTop < 0) return;
      if (topLoadLockRef.current) {
        // The reader moved back down through the page that was just inserted, so
        // the next reach for the top is a new request. A latched guard is always
        // releasable here: it is only set by a page that inserted more than this
        // much above the reader (see TOP_LOAD_LOCK_MIN_PROGRESS_PX).
        //
        // The landing on the restore's own write is not that move. Counting it
        // released the guard during the insert itself, so when the platform put
        // `scrollTop` back at the top a moment later (WebKit drops a write made
        // mid-bounce) the next sample started another page — four pages and 413
        // rows in under a second on iOS, each one throwing the reader further up.
        const landingOnRestore = (
          programmaticScrollTopRef.current !== null
          && Math.abs(container.scrollTop - programmaticScrollTopRef.current) <= SCROLL_UP_EPSILON_PX
        );
        if (container.scrollTop > TOP_LOAD_LOCK_MIN_PROGRESS_PX && !landingOnRestore) {
          topLoadLockRef.current = false;
        }
        return;
      }
      // Prefetch may start well below the top, but a restore landing there must
      // not chain requests without the reader still heading up.
      const readerHeadingUp = movedUp || (
        upwardIntentRef.current
        && Date.now() - lastReaderInputAtRef.current <= READER_INPUT_LIVE_MS
      );
      if (!scrolledNearTop && !readerHeadingUp) return;
      await loadOlderMessages(container);
    }
  }, [growVisibleWindow, hasMoreMessages, hasUnloadedNewerMessages, isActive, isNearBottom, loadOlderMessages, prefetchNewerPage, setIsUserScrolledUp]);

  const wasChatActiveRef = useRef(isActive);

  /**
   * Pays, before anything can paint, the height that rows of the restore's own
   * commit gave up after the restore had measured.
   *
   * The restore reads the pinned row inside a layout effect, and children that
   * settle in a layout effect of the same commit re-render synchronously after
   * it: a short question drops its fold toggle and shrinks 24px, per question
   * in the page. The settle loop would pay that a frame later, and not at all
   * once the reader's next wheel notch stands it down, which left the content
   * 24-96px off for good while the reader kept scrolling. A microtask runs after
   * the whole commit and before any input event or frame, so neither can
   * intervene.
   */
  const payRestoreCommitDrift = useCallback((anchor: HTMLElement, targetOffset: number) => {
    queueMicrotask(() => {
      const container = scrollContainerRef.current;
      const settle = anchorSettleRef.current;
      // A cancelled or replaced loop means the session changed or a newer restore
      // owns the pin.
      if (!container || !settle || settle.anchor !== anchor || !anchor.isConnected) return;
      // Past the top edge the platform owns the offset; the settle loop waits that out.
      if (container.scrollTop < 0) return;
      const drift = (
        anchor.getBoundingClientRect().top
        - container.getBoundingClientRect().top
        - targetOffset
      );
      if (Math.abs(drift) <= ANCHOR_SETTLE_EPSILON_PX) return;
      const target = container.scrollTop + drift;
      // Not reachable yet: rows below the reader are still estimates, and the settle loop retries.
      if (target > container.scrollHeight - container.clientHeight) return;
      writeTranscriptScroll(container, { source: 'restoreCommit', target });
      noteScrollWrite('restoreCommit', container);
      programmaticScrollTopRef.current = container.scrollTop;
      // The loop's first frame must read this write as its own, not as the restore's
      // write moved by someone else.
      settle.lastTarget = container.scrollTop;
      settle.lastWrite = null;
    });
  }, []);

  // Single layout commit for restore, page append replay, and opposite-page
  // resume. The order is explicit rather than left to the declaration order of
  // three effects: a restore lands first, a reactivated tab only restores when
  // no restore owned this commit, a newer append replays its wheel, the
  // transaction tied to this exact commit version finishes, and only then may
  // an opposite-direction page resume from parked input.
  useLayoutEffect(() => {
    const becameActive = isActive && !wasChatActiveRef.current;
    wasChatActiveRef.current = isActive;
    if (!isActive) return;

    const container = scrollContainerRef.current;
    if (!container) {
      // A commit that owns no container can never finish; do not leave the
      // pager locked or replay the abandoned window's restore/wheel if the pane
      // mounts again later.
      if (
        paginationRef.current.transaction.status !== 'idle'
        || paginationRef.current.pendingWheel !== null
        || pendingScrollRestoreRef.current !== null
        || pendingRestoreVersionRef.current !== null
        || loadingPageRequestIdRef.current !== null
      ) {
        abortActivePagination();
      }
      return;
    }

    let handledRestore = false;
    const pendingRestore = pendingScrollRestoreRef.current;
    const pendingRestoreVersion = pendingRestoreVersionRef.current;
    if (
      pendingRestore
      && (pendingRestoreVersion === null || pendingRestoreVersion <= transcriptLayoutEpoch)
    ) {
      handledRestore = true;
      const { height, top, anchor, anchorOffset, tailAnchor, tailAnchorOffset } = pendingRestore;
      // Wheel travel that hit the top while the older page was in flight is
      // replayed on top of the anchor compensation, so those gestures are not
      // swallowed by the wait. If the page cannot absorb all of it at the
      // physical top, keep the remainder for the next page instead of dropping
      // the reader's input.
      const takenWheel = takeBoundaryWheelForRestore(
        paginationRef.current,
        activeSessionIdRef.current ?? '',
      );
      paginationRef.current = takenWheel.state;
      const parkedWheel = takenWheel.wheel;
      let remainingBoundaryWheel = 0;
      if (
        parkedWheel?.direction === 'older'
        && parkedWheel.sessionId === activeSessionIdRef.current
        && container.scrollTop >= 0
      ) {
        remainingBoundaryWheel = parkedWheel.pixels;
      }
      const applyBoundaryShift = (restoredTop: number): { target: number; applied: number } => {
        if (remainingBoundaryWheel === 0) return { target: restoredTop, applied: 0 };
        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const target = Math.max(0, Math.min(maxTop, restoredTop - remainingBoundaryWheel));
        const applied = target - restoredTop;
        remainingBoundaryWheel = Math.max(0, remainingBoundaryWheel + applied);
        return { target, applied };
      };
      // How far the reader moved the pane themselves while the page was in
      // flight. `top` and `anchorOffset` were sampled when the request started,
      // so a drag in between is counted twice by the rect comparison — once as
      // the row's new offset, which is how the insertion is measured, and once
      // in the offset itself. Left in, the reader's own travel is added to the
      // page's height: a 12 px/frame drag landed the restore 48 px off and a
      // 24 px/frame one 48-72 px off, permanently, because the settle loop then
      // started from the same stale offset. Splitting them keeps the correction
      // to the rows that were actually inserted, and makes every branch below a
      // relative write so the reader's position is not overwritten by `top`.
      const readerShift = container.scrollTop - top;
      let insertedAbove: number;
      if (anchor?.isConnected && anchorOffset !== null) {
        const nextAnchorOffset = (
          anchor.getBoundingClientRect().top
          - container.getBoundingClientRect().top
        );
        insertedAbove = nextAnchorOffset - anchorOffset + readerShift;
        // Where the row has to sit once the page's height is paid for: the
        // offset it has now, less the insertion. Derived rather than read back
        // because the write below is skipped while the pane is past the top
        // edge, and the settle loop still has to know what it is aiming at.
        const anchorTargetOffset = nextAnchorOffset - insertedAbove;
        const topBefore = container.scrollTop;
        const restoredTop = topBefore + insertedAbove;
        const { target, applied } = applyBoundaryShift(restoredTop);
        // Moving the viewport up for the parked wheel travel shifts the anchor
        // down by the same amount; the settle loop must aim at that position,
        // not pull it back to the unshifted offset.
        const landingAnchorTarget = anchorTargetOffset - applied;
        const writeSource = applied !== 0 ? 'boundaryWheel' : 'restoreAnchor';
        // A pane past the top edge is mid-spring: the platform owns the offset
        // and discards any write made there, and a write also ends the spring so
        // the content lands in one frame instead of animating home. Leave the
        // offset alone and let the settle loop land the compensation once the
        // spring releases.
        if (container.scrollTop >= 0) {
          writeTranscriptScroll(container, {
            source: writeSource,
            target,
          });
          noteScrollWrite(writeSource, container);
          // Recorded so the pager's guard can tell a landing on this write from
          // the reader moving down again (see the guard in `handleScroll`).
          programmaticScrollTopRef.current = container.scrollTop;
        }
        noteTranscriptEvent(
          'RS', container, 'anchor', Math.round(insertedAbove),
          Math.round(anchorOffset), Math.round(nextAnchorOffset),
        );
        // The page just mounted as estimated-height placeholders (see
        // ChatMessagesPane's lazy rows), so this compensation is measured
        // against estimated geometry. The settle loop re-pins the anchor while
        // the real heights land; on WebKit nothing else will. The write itself
        // is handed over, so the loop's first frame can tell a repeat of this
        // insertion from geometry that is still settling.
        startAnchorSettle(
          anchor,
          landingAnchorTarget,
          container.scrollTop >= 0
            ? {
                delta: target - topBefore,
                anchorTop: nextAnchorOffset,
                scrollHeight: container.scrollHeight,
                targetOffset: container.scrollTop,
              }
            : undefined,
        );
        payRestoreCommitDrift(anchor, landingAnchorTarget);
      } else if (tailAnchor?.isConnected && tailAnchorOffset !== null) {
        // No pinned row survived to the commit. The tail wrapper's top only
        // moves when content is inserted above it, so its displacement is the
        // above-insertion without the streaming growth a scrollHeight delta
        // would wrongly include.
        insertedAbove = Math.max(
          (tailAnchor.getBoundingClientRect().top - container.getBoundingClientRect().top)
            - tailAnchorOffset + readerShift,
          0,
        );
        const { target, applied } = applyBoundaryShift(container.scrollTop + insertedAbove);
        const writeSource = applied !== 0 ? 'boundaryWheel' : 'restoreTail';
        writeTranscriptScroll(container, {
          source: writeSource,
          target,
        });
        noteScrollWrite(writeSource, container);
        programmaticScrollTopRef.current = container.scrollTop;
        noteTranscriptEvent('RS', container, 'tail', Math.round(insertedAbove), top);
      } else {
        // `scrollHeight` growth is the insertion plus whatever lazy rows above
        // measured, and no part of it is the reader's own travel.
        insertedAbove = Math.max(container.scrollHeight - height, 0);
        const { target, applied } = applyBoundaryShift(container.scrollTop + insertedAbove);
        const writeSource = applied !== 0 ? 'boundaryWheel' : 'restoreHeight';
        writeTranscriptScroll(container, {
          source: writeSource,
          target,
        });
        noteScrollWrite(writeSource, container);
        programmaticScrollTopRef.current = container.scrollTop;
        noteTranscriptEvent('RS', container, 'height', Math.round(insertedAbove), top);
      }
      // Latching the pager's guard belongs to this commit rather than to the
      // request that armed it: only here is the page's geometry known, and only
      // a page the reader can actually scroll through may latch it.
      topLoadLockRef.current = insertedAbove > TOP_LOAD_LOCK_MIN_PROGRESS_PX;
      if (
        remainingBoundaryWheel > 0
        && activeSessionIdRef.current
        && hasUnloadedOlderMessages()
      ) {
        paginationRef.current = parkBoundaryWheel(paginationRef.current, {
          sessionId: activeSessionIdRef.current,
          direction: 'older',
          pixels: remainingBoundaryWheel,
        });
      }
      pendingScrollRestoreRef.current = null;
      pendingRestoreVersionRef.current = null;
    }

    // A jump or an armed settle loop owns the offset across the tab switch too:
    // the jump's retry chain keeps running while the tab is hidden and the
    // settle loop's frames resume on the first visible one, so writing a saved
    // position here would fight whichever lands next. A restore on this commit
    // already handled the viewport and keeps this lowest-priority branch out,
    // and a page commit still owed to a later epoch must not be overwritten.
    if (
      !handledRestore
      && pendingScrollRestoreRef.current === null
      && paginationRef.current.transaction.status !== 'awaitingCommit'
      && becameActive
      && canRestoreTranscriptPosition(readViewportSignals())
    ) {
      writeTranscriptScroll(container, {
        source: 'tabReactivate',
        target: isUserScrolledUp
          ? scrollPositionRef.current.top
          : container.scrollHeight,
      });
    }

    // Replays wheel travel parked at a sought window's bottom once the appended
    // newer page is actually in the DOM, rather than scrolling during the fetch.
    const awaitingNewer = paginationRef.current.transaction;
    if (
      awaitingNewer.status === 'awaitingCommit'
      && awaitingNewer.direction === 'newer'
      && awaitingNewer.commitVersion <= transcriptLayoutEpoch
    ) {
      const takenWheel = takeNewerBoundaryWheelForAppend(paginationRef.current);
      paginationRef.current = takenWheel.state;
      const wheel = takenWheel.wheel;
      if (
        wheel
        && isActiveRef.current
        && wheel.sessionId === activeSessionIdRef.current
        && container.scrollTop >= 0
      ) {
        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const target = Math.min(maxTop, container.scrollTop + wheel.pixels);
        const applied = Math.max(0, target - container.scrollTop);
        if (applied > 0) {
          writeTranscriptScroll(container, { source: 'boundaryWheel', target });
          noteScrollWrite('boundaryWheel', container);
          programmaticScrollTopRef.current = container.scrollTop;
        }
        const leftover = wheel.pixels - applied;
        if (leftover > 0 && hasUnloadedNewerMessages()) {
          paginationRef.current = parkBoundaryWheel(paginationRef.current, {
            sessionId: wheel.sessionId,
            direction: 'newer',
            pixels: leftover,
          }, container.clientHeight);
        }
      }
    }

    // Only a transaction whose commit is present in this render may finish; a
    // future epoch waits for its own commit, and a coalesced later epoch still
    // includes its target rows.
    const committing = paginationRef.current.transaction;
    if (
      committing.status === 'awaitingCommit'
      && committing.commitVersion <= transcriptLayoutEpoch
    ) {
      paginationRef.current = completePageCommit(
        paginationRef.current,
        { requestId: committing.requestId, sessionId: committing.sessionId },
        transcriptLayoutEpoch,
      ).state;
    }

    // Consume the completion's resume decision once, whether or not a parked
    // wheel can resume, so a later unrelated commit cannot replay it.
    const resume = takePendingResumeDirection(paginationRef.current);
    paginationRef.current = resume.state;
    if (resume.direction) resumeParkedBoundaryPage(resume.direction);
  }, [abortActivePagination, hasUnloadedNewerMessages, hasUnloadedOlderMessages, isActive, isUserScrolledUp, payRestoreCommitDrift, readViewportSignals, resumeParkedBoundaryPage, startAnchorSettle, transcriptLayoutEpoch]);

  // Resume any prefetch the coast held back once the pane is stationary, so a
  // fling that stops within the prefetch reserve still loads the next page
  // without requiring another gesture.
  useEffect(() => {
    coastSettleHandlerRef.current = () => {
      const container = scrollContainerRef.current;
      if (!container || !isActiveRef.current) return;
      if (isNearOlderPageBoundary(container) && hasUnloadedOlderMessages()) {
        prefetchOlderPage(container);
      }
      if (isNearNewerPageBoundary(container) && hasUnloadedNewerMessages()) {
        prefetchNewerPage(container);
      }
    };
    return () => {
      coastSettleHandlerRef.current = null;
    };
  }, [hasUnloadedNewerMessages, hasUnloadedOlderMessages, prefetchNewerPage, prefetchOlderPage]);

  // Tracks the transcript's post-touch coast so paging and window growth do not
  // restore the viewport while iOS is still decelerating it. Re-created when
  // the chat pane activates or its project changes, since the container may
  // only exist once a project is selected.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return undefined;
    const monitor = createTouchCoastMonitor(container, {
      onSettle: () => {
        if (!container.isConnected) return;
        coastSettleHandlerRef.current?.();
        container.dispatchEvent(new Event('scroll'));
      },
    });
    touchCoastRef.current = monitor;
    return () => {
      monitor.dispose();
      if (touchCoastRef.current === monitor) touchCoastRef.current = null;
    };
  }, [isActive, selectedProject?.projectId]);

  // Reset scroll/pagination state on session change
  useEffect(() => {
    // A search jump belongs to the transcript it was requested against. Left
    // armed across a session change it did two visible things to the session
    // the user actually opened: the initial scroll bailed (it declines while a
    // jump is pending) so the transcript opened part-way up, and then, once the
    // retries ran out and started accepting the nearest row by timestamp, it
    // scrolled to an unrelated message and flashed the search highlight on it.
    //
    // Clearing it here is safe for the jump itself: the effect that reads
    // `__searchTargetSnippet` off the newly selected session runs after this
    // one, so a session opened *from* a search result re-arms immediately.
    cancelTranscriptJump();
    setSearchTarget(null);

    initialFillStepsRef.current = MAX_INITIAL_FILL_STEPS;
    pendingInitialScrollRef.current = true;
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    setPrependedRowCount(0);
    topLoadLockRef.current = false;
    windowGrowthLockRef.current = false;
    abortActivePagination();
    cancelAnchorSettle();
    wasNearTopRef.current = false;
    lastScrollTopSampleRef.current = null;
    programmaticScrollTopRef.current = null;
    upwardIntentRef.current = false;
    touchOriginYRef.current = null;
    touchActiveRef.current = false;
    setIsUserScrolledUp(false);
  }, [abortActivePagination, selectedProject?.projectId, selectedSession?.id, setIsUserScrolledUp, cancelAnchorSettle, cancelTranscriptJump]);

  // A background tab must not keep parked wheel travel, a pending restore, or
  // a page request whose loading lock would block the next paged gesture when
  // the tab becomes active again.
  useEffect(() => {
    if (isActive) return;
    abortActivePagination();
  }, [abortActivePagination, isActive]);

  // Initial scroll to bottom — robust to lazy content reflow.
  // The previous implementation fired one scrollToBottom() at +200ms and
  // cleared the pending flag. When markdown blocks, code highlighting, or
  // images finished rendering after that window, scrollHeight grew but
  // nothing re-anchored the viewport, leaving the chat tab visually
  // "scrolled way up" with the latest assistant message off-screen.
  //
  // This version re-scrolls every animation frame while scrollHeight is
  // still growing, capped at ~1s (60 frames) or 3 consecutive stable
  // frames. Cancels cleanly on session change via the pending flag.
  useEffect(() => {
    if (!isActive) return;
    if (!pendingInitialScrollRef.current || !scrollContainerRef.current || isLoadingSessionMessages) return;
    if (chatMessages.length === 0) { pendingInitialScrollRef.current = false; return; }
    if (jumpActiveRef.current) { pendingInitialScrollRef.current = false; return; }

    const container = scrollContainerRef.current;
    let frame = 0;
    let lastHeight = 0;
    let stableCount = 0;
    let rafId = 0;

    const scheduledSessionId = activeSessionId;
    const tick = () => {
      if (
        !pendingInitialScrollRef.current
        || !scrollContainerRef.current
        || !isActiveRef.current
        || activeSessionIdRef.current !== scheduledSessionId
      ) return;
      // Opening a session pins the tail while the transcript settles, but the
      // reader's first gesture has to win: a pull that arrives during those
      // frames must not be written back to the bottom.
      if (isUserScrolledUpRef.current || upwardIntentRef.current) {
        pendingInitialScrollRef.current = false;
        return;
      }
      // A window that still has newer pages was opened by a jump, not a tail
      // load; its bottom is not where the reader should land.
      if (hasUnloadedNewerMessages()) {
        pendingInitialScrollRef.current = false;
        return;
      }
      writeTranscriptScroll(container, { source: 'initialScroll', target: container.scrollHeight });
      noteScrollWrite('initialScroll', container);
      programmaticScrollTopRef.current = container.scrollTop;
      if (container.scrollHeight === lastHeight) {
        stableCount++;
      } else {
        stableCount = 0;
        lastHeight = container.scrollHeight;
      }
      frame++;
      if (stableCount < 3 && frame < 60) {
        rafId = requestAnimationFrame(tick);
      } else {
        pendingInitialScrollRef.current = false;
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [activeSessionId, chatMessages.length, hasUnloadedNewerMessages, isActive, isLoadingSessionMessages, scrollToBottom]);

  // Session replay/subscription remains active regardless of which main tab is
  // visible. Only persisted-history HTTP traffic is visibility-gated below.
  useEffect(() => {
    if (!selectedSession || !selectedProject || !ws) return;

    statusCheckSentAtRef.current.set(selectedSession.id, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: selectedSession.id,
        lastSeq: lastSeqRef.current.get(selectedSession.id) ?? 0,
      }],
    });
  }, [lastSeqRef, selectedProject, selectedSession, sendMessage, statusCheckSentAtRef, ws]);

  /**
   * Pagination the top chrome and the near-top loader read belongs to the
   * session whose transcript is on screen. Every field here is written from
   * that session's slot, so a switch has to clear it in the same commit that
   * swaps the rows: the load effect below runs after paint, and until it did,
   * the first frame paired the new (short) transcript with the previous
   * session's `hasMoreMessages`/`totalMessages` — the bar read "显示 3 / 1181
   * 条消息" for a three-message conversation, and because `scrollTop` is 0 in a
   * transcript shorter than the pane, the near-top handler could also spend a
   * page request on the old cursor, showing "正在加载更早的消息".
   */
  const resetPaginationState = useCallback(() => {
    setHasMoreMessages(false);
    setHasNewerMessages(false);
    setTotalMessages(0);
    setVisibleMessageCount(INITIAL_VISIBLE_MESSAGES);
    setPrependedRowCount(0);
    setAllMessagesLoaded(false);
    allMessagesLoadedRef.current = false;
    setIsLoadingAllMessages(false);
    setLoadAllJustFinished(false);
    setLoadAllTooLarge(false);
    setShowLoadAllOverlay(false);
    wasNearTopRef.current = false;
    // The lock is a promise about the page that was just inserted above the
    // reader; a different transcript has no such page.
    topLoadLockRef.current = false;
    windowGrowthLockRef.current = false;
    abortActivePagination();
    if (loadAllOverlayTimerRef.current) {
      clearTimeout(loadAllOverlayTimerRef.current);
      loadAllOverlayTimerRef.current = null;
    }
    if (loadAllFinishedTimerRef.current) {
      clearTimeout(loadAllFinishedTimerRef.current);
      loadAllFinishedTimerRef.current = null;
    }
  }, [abortActivePagination]);

  const paginatedSessionIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const nextSessionId = selectedSession?.id ?? null;
    if (paginatedSessionIdRef.current === nextSessionId) return;
    paginatedSessionIdRef.current = nextSessionId;
    resetPaginationState();
  }, [resetPaginationState, selectedSession?.id]);

  // Main session loading effect — store-based.
  //
  // The dependency list is deliberately narrower than the values the body
  // reads. `selectedSession` is tracked by id only, so a websocket-driven list
  // refresh that hands back a new object for the same session does not reload
  // it; `currentSessionId` is read as the previously-loaded session (the body
  // itself is what advances it), so listing it would re-enter the effect right
  // after every load. Both are always current when the effect does run,
  // because React recreates the closure on each render.
  useEffect(() => {
    if (!selectedSession || !selectedProject) {
      // A freshly created session can be mid-run before the router has a
      // canonical selectedSession (the URL effect synthesizes one on the
      // next render). Keep the active view intact instead of wiping it — but
      // only for a response in flight: a session whose turn has ended with
      // background work still running has a canonical id, so a missing
      // selection there is a real navigation away.
      const activity = currentSessionId ? processingSessionsRef.current?.get(currentSessionId) : undefined;
      if (activity && !activity.background) {
        return;
      }

      setCurrentSessionId(null);
      setHasMoreMessages(false);
      setHasNewerMessages(false);
      setTotalMessages(0);
      setTokenBudget(null);
      lastLoadedSessionKeyRef.current = null;
      return;
    }

    if (!isActive) {
      setIsLoadingSessionMessages(false);
      return;
    }

    const selectedSessionId = selectedSession.id;
    const sessionKey = `${selectedSessionId}:${selectedProject.projectId}`;

    const existingSlot = sessionStore.getSessionSlot(selectedSessionId);
    const isCurrentHydratedSession =
      lastLoadedSessionKeyRef.current === sessionKey
      && Boolean(existingSlot?.fetchedAt);

    // Returning from another tab must not reset pagination or scroll. Refresh
    // a stale hydrated session through the bounded tail path instead.
    if (isCurrentHydratedSession) {
      if (sessionStore.isStale(selectedSessionId)) {
        void requestLatestMessages(selectedSessionId);
      }
      return;
    }

    const sessionChanged = currentSessionId !== null && currentSessionId !== selectedSessionId;

    // Reset pagination/scroll state. The layout effect above has already done
    // this before the switch painted; repeating it keeps the other entry
    // points (a project change under the same session id) on the same path.
    resetPaginationState();

    if (sessionChanged) {
      setTokenBudget(null);
    }

    setCurrentSessionId(selectedSessionId);

    lastLoadedSessionKeyRef.current = sessionKey;

    // Fetch from server → store updates → chatMessages re-derives automatically
    setIsLoadingSessionMessages(true);
    sessionStore.fetchFromServer(selectedSessionId, {
      pageMode: 'turns',
      canRequest: () => (
        isActiveRef.current
        && activeSessionIdRef.current === selectedSessionId
      ),
    }).then(slot => {
      // A slower first page can land after the reader moved on; its totals
      // belong to the session that asked for them.
      if (slot && isActiveRef.current && activeSessionIdRef.current === selectedSessionId) {
        const range = readLoadedRange(slot);
        setHasMoreMessages(range.hasOlder);
        setHasNewerMessages(range.hasNewer);
        setTotalMessages(slot.total);
        if (slot.tokenUsage !== undefined) {
          applyTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
        }
      }
      if (activeSessionIdRef.current === selectedSessionId) {
        setIsLoadingSessionMessages(false);
      }
    }).catch(() => {
      if (activeSessionIdRef.current === selectedSessionId) {
        setIsLoadingSessionMessages(false);
      }
    });
  }, [
    applyTokenBudget,
    isActive,
    requestLatestMessages,
    resetPaginationState,
    selectedProject,
    selectedSession?.id,
    sessionStore,
  ]);

  // Hidden refresh signals are coalesced. An initial page load supersedes a
  // pending latest refresh for an unhydrated/loading slot; otherwise activation
  // flushes exactly one request for the selected session.
  useEffect(() => {
    if (!isActive || !activeSessionId) return;

    const slot = sessionStore.getSessionSlot(activeSessionId);
    if (!slot?.fetchedAt || slot.status === 'loading') {
      refreshCoordinatorRef.current?.discardPending(activeSessionId);
      return;
    }

    void refreshCoordinatorRef.current?.flushPending(activeSessionId);
  }, [activeSessionId, isActive, sessionStore]);

  // External message update (e.g. WebSocket reconnect, background refresh)
  useEffect(() => {
    if (!externalMessageUpdate || !selectedSession || !selectedProject) return;

    const requestedSessionId = selectedSession.id;
    const reloadExternalMessages = async () => {
      try {
        // Skip store refresh during active streaming
        if (!isProcessing) {
          const shouldStickToBottom = isActiveRef.current && isNearBottom() && !hasUnloadedNewerMessages();
          await requestLatestMessages(requestedSessionId);

          if (shouldStickToBottom) {
            setTimeout(() => {
              if (
                isActiveRef.current &&
                activeSessionIdRef.current === requestedSessionId &&
                !isUserScrolledUpRef.current &&
                !hasUnloadedNewerMessages()
              ) {
                scrollToBottom();
              }
            }, 200);
          }
        }
      } catch (error) {
        console.error('Error reloading messages from external update:', error);
      }
    };

    reloadExternalMessages();
  }, [
    externalMessageUpdate,
    hasUnloadedNewerMessages,
    requestLatestMessages,
    scrollToBottom,
    selectedProject,
    selectedSession,
    isProcessing,
  ]);

  // Search navigation target
  useEffect(() => {
    const session = selectedSession as Record<string, unknown> | null;
    const targetSnippet = session?.__searchTargetSnippet;
    const targetTimestamp = session?.__searchTargetTimestamp;
    const targetAnchorId = session?.__searchTargetAnchorId;
    if (typeof targetSnippet === 'string' && targetSnippet) {
      // Claim the viewport as soon as the hit is known: the session's tail pin
      // and the pager must keep out of the way while the window is fetched.
      claimTranscriptJump();
      setSearchTarget({
        snippet: targetSnippet,
        timestamp: typeof targetTimestamp === 'string' ? targetTimestamp : undefined,
        ...(typeof targetAnchorId === 'string'
          ? { transcriptAnchorId: targetAnchorId }
          : {}),
      });
      return;
    }

    // A quote whose source is in this session was clicked in another one; the
    // jump was left waiting for this session to open.
    const pendingQuoteJump = takePendingQuoteJump(selectedSession?.id);
    if (pendingQuoteJump) {
      searchScrollActiveRef.current = true;
      setSearchTarget(pendingQuoteJump);
    }
  }, [claimTranscriptJump, selectedSession]);

  // Scroll to search target
  useEffect(() => {
    if (!isActive || !searchTarget || chatMessages.length === 0 || isLoadingSessionMessages) return;

    const target = searchTarget;
    setSearchTarget(null);

    const scrollToTarget = async () => {
      // A quote is usually taken from a reply still on screen, so the loaded
      // page is tried first; a search hit can be anywhere and always needs
      // the whole transcript. Only a reply that says all of the quote settles
      // it: one that shares a part of it may be standing in for the real
      // source further back.
      const isLoadedQuoteSource = hasCertainQuoteSource(chatMessages, target);
      // Whether the transcript will still be missing its older pages once
      // this has run, which decides where side questions are drawn in it.
      let hasOlderPages = hasMoreMessages;
      if (!allMessagesLoadedRef.current && !isLoadedQuoteSource && selectedSession && selectedProject) {
          try {
            // A quote has no seek anchor of its own and can be anywhere in the
            // transcript, so it needs the whole transcript. A search hit has
            // an anchor and only needs the bounded Turn window around it.
            const canRequest = () => (
              isActiveRef.current
              && activeSessionIdRef.current === selectedSession.id
            );
            const slot = await sessionStore.fetchFromServer(
              selectedSession.id,
              target.quote !== undefined
                ? {
                  limit: null,
                  offset: 0,
                  ...(isCapacitorNativeShell() ? { maxBytes: NATIVE_FULL_TRANSCRIPT_MAX_BYTES } : {}),
                  canRequest,
                }
                : {
                  pageMode: 'turns',
                  seek: {
                    ...target,
                    beforeTurns: SEARCH_SEEK_BEFORE_TURNS,
                    afterTurns: SEARCH_SEEK_AFTER_TURNS,
                  },
                  canRequest,
                },
            );
            if (slot) {
              // A full transcript has nothing older to fetch; a Turn window
              // reports each direction independently.
              const loadedEveryDirection = !slot.hasMore && !slot.turnPageInfo?.newerCursor;
              const range = readLoadedRange(slot);
              setHasMoreMessages(range.hasOlder);
              setHasNewerMessages(range.hasNewer);
              hasOlderPages = range.hasOlder;
              setTotalMessages(slot.total);
              setAllMessagesLoaded(loadedEveryDirection);
              allMessagesLoadedRef.current = loadedEveryDirection;
            } else if (!isActiveRef.current) {
              setSearchTarget(target);
              return;
            }
          } catch {
            // Fall through and scroll in current messages
          }
      }
      // Resolve the target against the loaded transcript rather than the DOM.
      // The store is the freshest source here: the `fetchFromServer` above has
      // landed but `chatMessages` is from the render that scheduled this effect.
      const searchedSessionId = activeSessionIdRef.current;
      let messagesForSearch = searchedSessionId
        ? normalizedToChatMessages(sessionStore.getMessages(searchedSessionId))
        : chatMessages;
      if (target.quote !== undefined && searchedSessionId) {
        // A side question's answer can be quoted too, and the store holds only
        // the session's own turns. They are merged in here, the way the
        // transcript will draw them, rather than taken from `chatMessages`:
        // that list predates the fetch above and leaves out the side
        // questions older than the page that was loaded then. One list also
        // lets a reply that says the whole quote win over one that shares a
        // part of it, whichever of the two kinds each is.
        messagesForSearch = mergeSideQuestions(
          messagesForSearch,
          sideQuestionStore.forSession(searchedSessionId),
          { hasOlder: hasOlderPages, failedText: t('sideQuestion.failed') },
        );
      }
      const targetIndex = findSearchTargetIndex(messagesForSearch, target);
      if (targetIndex < 0) {
        // The target is not in the transcript at all. Scrolling somewhere
        // plausible would claim a hit that does not exist.
        cancelTranscriptJump();
        return;
      }

      // Widen the window so the target is rendered. `visibleMessages` is a tail
      // slice, so covering index N means rendering everything after it.
      const requiredVisibleCount = resolveSearchWindowSize(
        messagesForSearch.length,
        targetIndex,
        SEARCH_TARGET_CONTEXT_MESSAGES,
      );
      setVisibleMessageCount((previous) => Math.max(previous, requiredVisibleCount));

      const targetMessage = messagesForSearch[targetIndex];
      const targetTimestamp = targetMessage.timestamp;
      // Disclose the row's process run and tool group before the loop lands, so
      // it measures the expanded row instead of the folded summary.
      requestTranscriptReveal(selectedSession?.id, targetMessage);

      const jumpSessionId = selectedSession?.id ?? activeSessionIdRef.current;
      const inputSeqAtStart = readerInputSeqRef.current;
      const jump = claimTranscriptJump();

      // Opening a session pins the tail while the transcript settles; this jump
      // is an explicit position request, so that loop must stand down before it
      // drags the viewport back to the newest row.
      pendingInitialScrollRef.current = false;
      runTranscriptJump({
        source: 'jumpLanding',
        getContainer: () => scrollContainerRef.current,
        // The target is inside the window by construction, so the loop only
        // waits for React to commit the widened list. On the last attempt a hit
        // inside a collapsed tool group resolves to the nearest row: the group
        // carries the run's FIRST timestamp, not the hit's.
        resolveTarget: (attempt) => {
          const container = scrollContainerRef.current;
          if (!container) return null;
          return findRenderedMessageElement(
            container,
            targetTimestamp,
            attempt >= TRANSCRIPT_JUMP_ROW_WAIT_FRAMES,
          );
        },
        // A jump belongs to the transcript it was requested against, and reader
        // input hands the viewport back immediately: they want the scroll, not
        // the hit.
        canContinue: () => (
          jump.canContinue()
          && isActiveRef.current
          // A session id that has not landed yet is not a switch away from this
          // one; a real switch is already caught by the reset's cancel.
          && (activeSessionIdRef.current === null || activeSessionIdRef.current === jumpSessionId)
          && readerInputSeqRef.current === inputSeqAtStart
        ),
        waitFrames: TRANSCRIPT_JUMP_ROW_WAIT_FRAMES,
        onTargetFound: (row) => {
          row.classList.add('search-highlight-flash');
          setTimeout(() => row.classList.remove('search-highlight-flash'), 4000);
          if (jumpSessionId) {
            onJumpLanded?.({
              sessionId: jumpSessionId,
              timestamp: toOutlineTimestamp(targetTimestamp),
              snippet: target.snippet ?? target.quote ?? targetMessage.displayText ?? targetMessage.content ?? '',
            });
          }
        },
        onWrite: (container) => {
          programmaticScrollTopRef.current = container.scrollTop;
        },
        onDone: jump.release,
      });
    };

    scrollToTarget();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- The listed values decide when a pending scroll resolves; callbacks would re-trigger every render.
  }, [chatMessages.length, isActive, isLoadingSessionMessages, searchTarget]);

  // Initial token usage fetch for providers with file-backed usage data.
  useEffect(() => {
    if (!selectedSession?.id) {
      setTokenBudget(null);
      return;
    }
    const requestedSessionId = selectedSession.id;
    // Reading a large transcript can take long enough for the reader to move
    // on first; that answer belongs to the session that asked for it. The
    // history path guards the same case with `activeSessionIdRef`; a local flag
    // is enough here because this effect re-runs exactly when the selection
    // changes.
    let cancelled = false;
    const fetchInitialTokenUsage = async () => {
      try {
        // The provider module resolves storage and provider details from the session id.
        const response = await api.providers.sessionTokenUsage(requestedSessionId);
        if (cancelled) return;
        // A session whose first turn is still generating can answer with zeros,
        // or with a 404 because the transcript is not on disk yet. Both land
        // after the stream may have published the turn's real reading, so this
        // request never overwrites one.
        applyTokenBudget(response.ok ? (await response.json()).data ?? null : null);
      } catch (error) {
        console.error('Failed to fetch initial token usage:', error);
      }
    };
    void fetchInitialTokenUsage();
    return () => {
      cancelled = true;
    };
  }, [applyTokenBudget, selectedSession?.id]);

  const visibleMessages = useMemo(() => {
    if (chatMessages.length <= visibleMessageCount) return chatMessages;
    // A tail slice lands wherever the row count falls, which is often in the
    // middle of a turn: the top row would then be an assistant or tool row
    // whose prompt is just outside the window. Walk the start back to the turn
    // that owns it (bounded, see `TRANSCRIPT_TURN_ALIGN_LIMIT`).
    const start = alignWindowStartToTurn(
      chatMessages,
      tailWindowStart(chatMessages.length, visibleMessageCount),
    );
    return chatMessages.slice(start);
  }, [chatMessages, visibleMessageCount]);

  // `handleScroll`'s closure is created above this memo, so the "store holds
  // rows above the window" answer reaches it through a ref, refreshed on the
  // commit that changes either side.
  useLayoutEffect(() => {
    unrenderedRowsRef.current = chatMessages.length > visibleMessages.length;
    hasMessagesRef.current = chatMessages.length > 0;
  }, [chatMessages.length, visibleMessages.length]);

  // A page of tool calls can render as a single line. Wait for the rows to
  // mount and settle, then remeasure after each increase of the render window.
  useEffect(() => {
    if (!isActive || !activeSessionId || isLoadingSessionMessages || isLoadingMoreMessages
      || !visibleMessages.length || !initialFillStepsRef.current) return;
    if (searchTarget || hasNewerMessages || isUserScrolledUp || isLoadingAllMessages) {
      initialFillStepsRef.current = 0;
      return;
    }
    if (!unrenderedRowsRef.current && !hasMoreMessages) return;

    let frames = 0;
    let layoutWaitFrames = 0;
    let frameId = requestAnimationFrame(measure);
    // A pane that is not laid out yet (hidden tab, rows still mounting) has
    // nothing to measure. Poll a bounded number of frames on the next layout
    // pass instead of returning for good; the usual deps do not change when
    // that layout finally arrives.
    function retryAfterLayoutWait() {
      if (layoutWaitFrames >= INITIAL_FILL_LAYOUT_WAIT_FRAMES) return;
      layoutWaitFrames += 1;
      frameId = requestAnimationFrame(measure);
    }
    function measure() {
      if (++frames < 3) {
        frameId = requestAnimationFrame(measure);
        return;
      }
      if (activeSessionIdRef.current !== activeSessionId) return;
      const container = scrollContainerRef.current;
      if (!container || !container.clientHeight) {
        retryAfterLayoutWait();
        return;
      }
      // A few pixels of overflow still leave the history prompt on screen.
      // At the tail we should be clear of the entire top paging band.
      const overflow = container.scrollHeight - container.clientHeight;
      if (!canFollowTranscript(readViewportSignals()) || overflow >= HISTORY_START_TRIGGER_PX) {
        initialFillStepsRef.current = 0;
        return;
      }
      const rows = container.querySelectorAll<HTMLElement>('[data-message-timestamp]');
      if (!Array.from(rows).some(row => row.getBoundingClientRect().height > 0)) {
        retryAfterLayoutWait();
        return;
      }

      initialFillStepsRef.current--;
      if (unrenderedRowsRef.current) {
        setVisibleMessageCount(previous => previous + VISIBLE_WINDOW_GROWTH_ROWS);
      } else if (canStartHistoryStartPage(historyStartPageRef.current, hasMoreMessages)) {
        void loadOlderMessages(container, 'initial').catch(error => {
          console.error('Error filling initial transcript:', error);
        });
      }
    }
    return () => cancelAnimationFrame(frameId);
  }, [activeSessionId, hasMoreMessages, hasNewerMessages, isActive, isLoadingAllMessages,
    isLoadingMoreMessages, isLoadingSessionMessages, isUserScrolledUp, loadOlderMessages,
    readViewportSignals, searchTarget, visibleMessageCount, visibleMessages.length]);

  useEffect(() => {
    if (!isActive) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    scrollPositionRef.current = { height: container.scrollHeight, top: container.scrollTop };
  });

  useLayoutEffect(() => {
    // A pull is already known to be coming, even if the `scroll` event that
    // latches it has not been dispatched yet; the signals carry that as
    // `upwardIntent`, so this commit does not write the bottom back before the
    // event can measure the gap.
    if (!canFollowTranscript(readViewportSignals())) {
      if (followFrameRef.current !== null) {
        window.cancelAnimationFrame(followFrameRef.current);
        followFrameRef.current = null;
      }
      followUntilRef.current = 0;
      followGeometryRef.current = null;
      followStableFramesRef.current = 0;
      return;
    }

    followTranscriptLayout();

    // Cancel the frame loop when any dependency changes; the next effect run
    // (or the unmount effect below) is what restarts or stops it. The tick
    // itself self-cancels, but an explicit cleanup keeps a pending frame from
    // outliving the state that scheduled it.
    return () => {
      if (followFrameRef.current !== null) {
        window.cancelAnimationFrame(followFrameRef.current);
        followFrameRef.current = null;
      }
    };
  }, [activeSessionId, chatMessages, followTranscriptLayout, isActive, isLoadingMoreMessages, isUserScrolledUp, readViewportSignals, visibleMessageCount]);

  useEffect(() => () => {
    if (followFrameRef.current !== null) {
      window.cancelAnimationFrame(followFrameRef.current);
      followFrameRef.current = null;
    }
    followUntilRef.current = 0;
    followGeometryRef.current = null;
    followStableFramesRef.current = 0;
    if (anchorSettleFrameRef.current !== null) {
      window.cancelAnimationFrame(anchorSettleFrameRef.current);
      anchorSettleFrameRef.current = null;
    }
    anchorSettleRef.current = null;
  }, []);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // A sample only means something relative to the previous one, so the attach
    // that starts the stream of samples is also what seeds the first of them.
    lastScrollTopSampleRef.current = container.scrollTop;
    container.addEventListener('scroll', handleScroll);

    // Gestures are the one piece of evidence a `scroll` sample cannot always
    // carry: a follow write landing between the reader's movement and the event
    // puts `scrollTop` back at the bottom, and a fast stream can grow the
    // transcript faster than a slow drag moves it. Both leave a sample that
    // looks untouched, so the gesture is tracked separately.
    //
    // The intent is a latch, not a deadline: a pull shorter than the gap
    // threshold leaves `scrollTop` a few pixels off the bottom, so a window
    // would expire while the reader is still holding the transcript away from
    // the bottom and the follow would snap it back. It is cleared by the
    // opposite gesture (pushing the transcript back down) or, in `handleScroll`,
    // when the reader actually reaches the bottom again.
    const armUpwardIntent = () => {
      upwardIntentRef.current = true;
    };
    const releaseUpwardIntent = () => {
      upwardIntentRef.current = false;
    };
    const handleWheel = (event: WheelEvent) => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const deltaPixels = wheelDeltaPixels(event, container);
      if (deltaPixels === 0) return;
      if (isWheelConsumedByInnerScroller(event, container, deltaPixels)) return;
      readerInputSeqRef.current += 1;
      lastReaderInputAtRef.current = Date.now();
      if (deltaPixels < 0) {
        armUpwardIntent();
        accumulateBoundaryWheel('older', deltaPixels, container);
        prefetchOlderPage(container);
      } else {
        releaseUpwardIntent();
        accumulateBoundaryWheel('newer', deltaPixels, container);
        prefetchNewerPage(container);
      }
    };
    const handleTouchStart = (event: TouchEvent) => {
      touchActiveRef.current = true;
      // A finger that lands while the pane is still coasting brakes it without
      // emitting a move; that press is reader input too.
      lastReaderInputAtRef.current = Date.now();
      touchOriginYRef.current = event.touches[0]?.clientY ?? null;
    };
    const handleTouchMove = (event: TouchEvent) => {
      readerInputSeqRef.current += 1;
      lastReaderInputAtRef.current = Date.now();
      const originY = touchOriginYRef.current;
      const currentY = event.touches[0]?.clientY;
      const container = scrollContainerRef.current;
      // A finger travelling down pulls the transcript down, so the reader is
      // heading toward older messages.
      if (originY !== null && currentY !== undefined && currentY - originY > TOUCH_UP_INTENT_MIN_TRAVEL_PX) {
        armUpwardIntent();
        clearBoundaryWheel('newer');
        if (container) prefetchOlderPage(container);
      }
      // Travelling back up is the reader returning to the tail. Releasing the
      // latch itself still waits for the viewport to reach the bottom, so a
      // brief downward flick mid-read does not hand the viewport back.
      if (originY !== null && currentY !== undefined && originY - currentY > TOUCH_UP_INTENT_MIN_TRAVEL_PX) {
        releaseUpwardIntent();
        clearBoundaryWheel('older');
        if (container) prefetchNewerPage(container);
      }
    };
    const handleTouchEnd = () => {
      touchActiveRef.current = false;
      touchOriginYRef.current = null;
      // Lifting the finger hands the viewport back. If the answer went quiet
      // while the finger was down, nothing else asks for the tail again: every
      // flush was refused by `touchActiveRef`, and a stationary finger emits no
      // `scroll` event afterwards to release anything. A reader who is actually
      // up in the transcript keeps their position — the latch and the upward
      // intent both still stand the follow down.
      // Nothing to close when the pane is already on the tail, and the write
      // would not be free: past the end of the range the rubber band is springing
      // the content back, and any write to `scrollTop` — including the clamp the
      // viewport is parked on — ends that gesture, so the blank the drag opened
      // disappears in one frame instead of animating home.
      const container = scrollContainerRef.current;
      const gap = container
        ? container.scrollHeight - container.scrollTop - container.clientHeight
        : 0;
      if (gap > SCROLL_UP_EPSILON_PX && !isUserScrolledUpRef.current) {
        followTranscriptLayout();
      }
    };

    // Dragging the desktop scrollbar emits no wheel event, so the drag has to
    // count as reader input on its own; otherwise dragging back to the tail
    // never releases the latch and the follow stays off until the affordance is
    // tapped.
    const handlePointerDown = () => {
      lastReaderInputAtRef.current = Date.now();
    };

    container.addEventListener('wheel', handleWheel, { passive: true });
    container.addEventListener('touchstart', handleTouchStart, { passive: true });
    container.addEventListener('touchmove', handleTouchMove, { passive: true });
    container.addEventListener('touchend', handleTouchEnd, { passive: true });
    container.addEventListener('touchcancel', handleTouchEnd, { passive: true });
    container.addEventListener('pointerdown', handlePointerDown, { passive: true });
    return () => {
      container.removeEventListener('scroll', handleScroll);
      container.removeEventListener('wheel', handleWheel);
      container.removeEventListener('touchstart', handleTouchStart);
      container.removeEventListener('touchmove', handleTouchMove);
      container.removeEventListener('touchend', handleTouchEnd);
      container.removeEventListener('touchcancel', handleTouchEnd);
      container.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [accumulateBoundaryWheel, clearBoundaryWheel, followTranscriptLayout, handleScroll, prefetchNewerPage, prefetchOlderPage]);

  // "Load all" overlay visibility is driven by scroll-to-top in handleScroll;
  // timers are cleared on session change via the reset effect above.

  /** Shows the load-all pill for its fixed dwell, replacing any earlier timer. */
  const showLoadAllPill = useCallback(() => {
    if (loadAllOverlayTimerRef.current) clearTimeout(loadAllOverlayTimerRef.current);
    setShowLoadAllOverlay(true);
    loadAllOverlayTimerRef.current = setTimeout(() => {
      setShowLoadAllOverlay(false);
      loadAllOverlayTimerRef.current = null;
    }, 2500);
  }, []);

  const loadAllMessages = useCallback(async () => {
    if (!isActive) return;
    if (!selectedSession || !selectedProject) return;
    if (isLoadingAllMessages) return;
    if (isLoadingMoreRef.current) return;
    if (paginationRef.current.transaction.status !== 'idle') return;
    if (loadAllTooLarge) {
      // Already refused for size: asking again would only refuse again. The
      // click still deserves an answer, so surface the explanation pill.
      showLoadAllPill();
      return;
    }
    const requestSessionId = selectedSession.id;
    allMessagesLoadedRef.current = true;
    loadingPageRequestIdRef.current = null;
    isLoadingMoreRef.current = true;
    setIsLoadingAllMessages(true);
    setShowLoadAllOverlay(true);
    if (loadAllOverlayTimerRef.current) {
      clearTimeout(loadAllOverlayTimerRef.current);
      loadAllOverlayTimerRef.current = null;
    }

    const container = scrollContainerRef.current;
    // The affordance only appears at the top of the transcript, so the reader is
    // reading history, not following the tail. Latching here keeps the follow
    // out of the commit: widening the window can make an intermediate commit
    // report a much shorter document, and a phone recording showed the follow
    // parking the pane 2400 px lower the moment that commit landed.
    setIsUserScrolledUp(true);
    const scrollRestoreState = container ? captureScrollRestoreState(container) : null;

    try {
      const slot = await sessionStore.fetchFromServer(requestSessionId, {
        limit: null,
        offset: 0,
        // The phone shell caps the payload; either side of the cap the request
        // is the same, and the server refuses over-size reads before sending.
        ...(isCapacitorNativeShell() ? { maxBytes: NATIVE_FULL_TRANSCRIPT_MAX_BYTES } : {}),
        canRequest: () => (
          isActiveRef.current
          && activeSessionIdRef.current === requestSessionId
        ),
        throwOnError: true,
      });

      if (activeSessionIdRef.current !== requestSessionId) return;

      if (slot) {
        armScrollRestore(container ? latestScrollRestoreState(container, scrollRestoreState) : scrollRestoreState);

        setHasMoreMessages(false);
        setHasNewerMessages(false);
        setTotalMessages(slot.total);
        // Every row is now in the store, but the DOM stays bounded (D1): the
        // window keeps the rows the reader already had, and the history above
        // it is grown in on demand. Mounting the full set here is what turns a
        // 100 MB transcript into a multi-second commit on a phone.
        setAllMessagesLoaded(true);

        setLoadAllJustFinished(true);
        if (loadAllFinishedTimerRef.current) clearTimeout(loadAllFinishedTimerRef.current);
        loadAllFinishedTimerRef.current = setTimeout(() => {
          setLoadAllJustFinished(false);
          setShowLoadAllOverlay(false);
          loadAllFinishedTimerRef.current = null;
        }, 2500);
      } else {
        allMessagesLoadedRef.current = false;
        setShowLoadAllOverlay(false);
      }
    } catch (error) {
      // A size refusal is an answer, not a failure: keep the transcript as it
      // is and let the pill explain why the request will not be offered again.
      if (getErrorCode(error) === 'HISTORY_TOO_LARGE') {
        setLoadAllTooLarge(true);
        showLoadAllPill();
      } else {
        console.error('Error loading all messages:', error);
        setShowLoadAllOverlay(false);
      }
      allMessagesLoadedRef.current = false;
    } finally {
      if (loadingPageRequestIdRef.current === null) {
        isLoadingMoreRef.current = false;
      }
      setIsLoadingAllMessages(false);
    }
  }, [armScrollRestore, isActive, selectedSession, selectedProject, isLoadingAllMessages, loadAllTooLarge, sessionStore, setIsUserScrolledUp, showLoadAllPill]);

  const loadEarlierMessages = useCallback(() => {
    // Pure render-window growth: the store already holds every message, so this
    // only inserts rows above the viewport. `growVisibleWindow` arms the restore
    // that keeps the reader on the row they chose.
    growVisibleWindow(VISIBLE_WINDOW_GROWTH_ROWS);
  }, [growVisibleWindow]);

  // Brings one row into view even when it is outside the visible window or
  // sits in a lazy row that has not mounted: widen the window to include it,
  // disclose its process run/tool group, then land on the row's wrapper, which
  // is in the DOM as soon as the row is inside the window, mounted or not.
  // Background-task chips and in-session "go to this row" entry points use it.
  const revealMessage = useCallback((message: ChatMessage) => {
    const index = chatMessages.indexOf(message);
    if (index >= 0) {
      setVisibleMessageCount((prev) => visibleCountToReveal(chatMessages.length, index, prev));
    }

    const jump = claimTranscriptJump();
    const jumpSessionId = selectedSession?.id ?? activeSessionIdRef.current;
    // Same disclosure the sidebar search asks for: a row folded inside a tool
    // group only exists in the DOM once the group is open.
    requestTranscriptReveal(jumpSessionId, message);
    const inputSeqAtStart = readerInputSeqRef.current;
    runTranscriptJump({
      source: 'revealLanding',
      getContainer: () => scrollContainerRef.current,
      // The widened window commits after this frame, so the row can be absent
      // on the first attempts; only the last one may settle for the nearest
      // row (a row collapsed inside a tool group carries the group's
      // timestamp), or the first attempt lands on an unrelated row.
      resolveTarget: (attempt) => {
        const container = scrollContainerRef.current;
        if (!container) return null;
        return findRenderedMessageElement(
          container,
          message.timestamp,
          attempt >= TRANSCRIPT_JUMP_ROW_WAIT_FRAMES,
        );
      },
      canContinue: () => (
        jump.canContinue()
        && isActiveRef.current
        && (activeSessionIdRef.current === null || activeSessionIdRef.current === jumpSessionId)
        && readerInputSeqRef.current === inputSeqAtStart
      ),
      waitFrames: TRANSCRIPT_JUMP_ROW_WAIT_FRAMES,
      onTargetFound: () => {
        if (jumpSessionId) {
          onJumpLanded?.({
            sessionId: jumpSessionId,
            timestamp: toOutlineTimestamp(message.timestamp),
            snippet: message.displayText ?? message.content ?? '',
          });
        }
      },
      onWrite: (container) => {
        programmaticScrollTopRef.current = container.scrollTop;
      },
      onDone: jump.release,
    });
  }, [chatMessages, claimTranscriptJump, onJumpLanded, requestTranscriptReveal, selectedSession?.id]);

  // Scrolls to the reply a quote in a later turn was taken from, and flashes
  // it. Goes through the search jump because it needs the same things: the
  // rest of the transcript when the reply is on an older page, a window wide
  // enough to render it, and no scroll at all when nothing matches.
  const revealQuoteSource = useCallback((quote: string, quotedAt?: ChatMessage['timestamp']) => {
    searchScrollActiveRef.current = true;
    setSearchTarget({ quote, quotedAt });
  }, []);

  /**
   * Fetches the whole transcript into the store and returns it, without
   * touching the render window.
   *
   * Export needs every message; the screen does not. Keeping those separate is
   * why exporting a long conversation no longer silently produces a file
   * containing only its last page.
   */
  const loadFullTranscript = useCallback(async (): Promise<ChatMessage[]> => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) {
      return [];
    }

    await sessionStore.fetchFromServer(sessionId, {
      limit: null,
      offset: 0,
      ...(isCapacitorNativeShell() ? { maxBytes: NATIVE_FULL_TRANSCRIPT_MAX_BYTES } : {}),
      canRequest: () => activeSessionIdRef.current === sessionId,
    });

    // The whole transcript is loaded (`limit: null`), so there is no older
    // page left to protect a pair against: `hasOlder` is false here even
    // though the live view may still have more pages pending.
    return mergeSideQuestions(
      normalizedToChatMessages(sessionStore.getMessages(sessionId)),
      sideQuestionStore.forSession(sessionId),
      { hasOlder: false, failedText: t('sideQuestion.failed') },
    );
  }, [sessionStore, t]);

  return {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    hasNewerMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    showTailAffordance,
    tokenBudget,
    setTokenBudget,
    applyTokenBudget,
    visibleMessageCount,
    prependedRowCount,
    visibleMessages,
    loadEarlierMessages,
    revealMessage,
    claimTranscriptJump,
    revealQuoteSource,
    loadFullTranscript,
    loadAllMessages,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    loadAllTooLarge,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    programmaticScrollTopRef,
    scrollToLatest,
    scrollToBottomAndReset,
    followTranscriptLayout,
    handleScroll,
    requestLatestMessages,
    revealRequest,
  };
}
