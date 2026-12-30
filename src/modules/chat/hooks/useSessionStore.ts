/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays
 * (the one explicit exception is `dropSession`, for a deleted side-question copy).
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * No localStorage for messages. Backend JSONL is the source of truth.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type {
  LLMProvider,
  NormalizedMessage,
  SessionMessagesRequestOptions,
  SessionStoreMode,
  StreamChannel,
  StreamingChannelUpdate,
  TurnHistoryPageInfo,
} from '@/shared/types';
import { resolveSessionStoreMode } from '@/shared/utils';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { removeOptimisticUserEchoes, reportDuplicateServerIds, reportDuplicateUserRows, upsertRealtimeMessages } from '@/modules/chat/utils/sessionMessageReconciliation';
import { serverNowIso } from '@/shared/serverClock';
import {
  findLatestPageOverlapLength,
  hasReachedCachedTailTimeBoundary,
  isOlderPageShifted,
  mergeLatestServerPage,
  mergeOlderServerPage,
  olderPagePrecedesCachedHistory,
  planLatestPageBridge,
  resolveLatestPagePagination,
  SESSION_MESSAGES_PAGE_SIZE,
} from '@/modules/chat/utils/sessionMessagePagination';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────


// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

/**
 * Which directions of the loaded window still have rows to fetch, in one shape
 * for both paging contracts.
 *
 * The legacy rows contract only knows whether it stopped at the start of the
 * transcript; a paged window additionally reports both continuation cursors and
 * the `rowSeq` bounds of what it holds. `startSeq`/`endSeq` are absent when the
 * window was not loaded through a page snapshot.
 */
export type LoadedRange = {
  hasOlder: boolean;
  hasNewer: boolean;
  startSeq?: number;
  endSeq?: number;
};

/** Used by the chat session state and the store itself to read a slot's position in one shape. */
export function readLoadedRange(
  slot: Pick<SessionSlot, 'hasMore' | 'turnPageInfo'>,
): LoadedRange {
  const pageInfo = slot.turnPageInfo;
  return {
    // The store keeps `hasMore` in sync with whatever contract the slot was
    // loaded through, so it is the one field both contracts share.
    hasOlder: slot.hasMore,
    hasNewer: Boolean(pageInfo?.newerCursor),
    ...(pageInfo?.startSeq === undefined ? {} : { startSeq: pageInfo.startSeq }),
    ...(pageInfo?.endSeq === undefined ? {} : { endSeq: pageInfo.endSeq }),
  };
}

export type SessionSlot = {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
  /** Continuation state for the active snapshot when this slot was loaded through Turn pagination. */
  turnPageInfo: TurnHistoryPageInfo | null;
  /** Byte budget repeated on continuation requests so every page uses the same policy. */
  turnPageByteBudget?: number;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    turnPageInfo: null,
    // `undefined` means "no page has reported usage for this session yet", and
    // every consumer distinguishes that from a reported `null`. Initialising it
    // to `null` made the two indistinguishable, so a provider whose history
    // payload carries no usage looked like one reporting zero — and every
    // history refresh overwrote the value fetched from the token-usage
    // endpoint with it.
    tokenUsage: undefined,
    _historyMutationQueue: Promise.resolve(),
  };
}

type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
  pageInfo?: TurnHistoryPageInfo;
};

class SessionHistoryRequestError extends Error {
  readonly code?: string;
  readonly status: number;

  constructor(status: number, code?: string) {
    super(`HTTP ${status}`);
    this.name = 'SessionHistoryRequestError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Reads the paged-history metadata of either page contract.
 *
 * `turns` and `cursor` share one shape and differ only in how a stale cursor
 * is answered, so both are accepted here; the cursor-only flags stay optional
 * and are simply absent on a `turns` page. A response without usable metadata
 * yields `undefined`, which tells the store to stay on its row-offset path.
 */
function readHistoryPageInfo(value: unknown): TurnHistoryPageInfo | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const pageInfo = value as Record<string, unknown>;
  const mode = pageInfo.mode;
  const partial = pageInfo.partial;
  const newerCursor = pageInfo.newerCursor;
  if (
    (mode !== 'turns' && mode !== 'cursor')
    || typeof pageInfo.snapshotVersion !== 'string'
    || (typeof pageInfo.nextCursor !== 'string' && pageInfo.nextCursor !== null)
    || (newerCursor !== undefined && typeof newerCursor !== 'string' && newerCursor !== null)
    || !partial
    || typeof partial !== 'object'
  ) {
    return undefined;
  }
  const partialRecord = partial as Record<string, unknown>;
  if (typeof partialRecord.older !== 'boolean' || typeof partialRecord.newer !== 'boolean') {
    return undefined;
  }
  return {
    mode,
    snapshotVersion: pageInfo.snapshotVersion,
    ...(typeof pageInfo.headVersion === 'string' ? { headVersion: pageInfo.headVersion } : {}),
    ...(typeof pageInfo.lineage === 'string' ? { lineage: pageInfo.lineage } : {}),
    ...(typeof pageInfo.startSeq === 'number' ? { startSeq: pageInfo.startSeq } : {}),
    ...(typeof pageInfo.endSeq === 'number' ? { endSeq: pageInfo.endSeq } : {}),
    ...(typeof pageInfo.targetSeq === 'number' ? { targetSeq: pageInfo.targetSeq } : {}),
    nextCursor: pageInfo.nextCursor,
    newerCursor: typeof newerCursor === 'string' ? newerCursor : null,
    partial: {
      older: partialRecord.older,
      newer: partialRecord.newer,
    },
    ...(typeof pageInfo.hasOlder === 'boolean' ? { hasOlder: pageInfo.hasOlder } : {}),
    ...(typeof pageInfo.hasNewer === 'boolean' ? { hasNewer: pageInfo.hasNewer } : {}),
    ...(pageInfo.reset === true ? { reset: true } : {}),
  };
}

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
): Promise<SessionHistoryPage> {
  const response = await api.providers.sessionMessages(sessionId, options, {
    signal: AbortSignal.timeout(SESSION_HISTORY_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    let code: string | undefined;
    try {
      const errorBody = await response.json();
      code = typeof errorBody?.error?.code === 'string' ? errorBody.error.code : undefined;
    } catch {
      // A non-JSON failure still carries its HTTP status.
    }
    throw new SessionHistoryRequestError(response.status, code);
  }

  const body = await response.json();
  const data = body?.data ?? body;
  const messages: NormalizedMessage[] = Array.isArray(data.messages) ? data.messages : [];
  const pageInfo = readHistoryPageInfo(data.pageInfo);

  // The server sends the session's whole side-question list on every page
  // (not just the page's own rows), so the store is replaced here rather
  // than merged, regardless of which page this request fetched.
  if (Array.isArray(data.sideQuestions)) {
    sideQuestionStore.replaceForSession(sessionId, data.sideQuestions);
  }

  return {
    messages,
    total: typeof data.total === 'number' ? data.total : messages.length,
    hasMore: Boolean(data.hasMore),
    ...(pageInfo ? { pageInfo } : {}),
    ...(
      data && typeof data === 'object' && 'tokenUsage' in data
        ? { tokenUsage: data.tokenUsage }
        : {}
    ),
  };
}

/**
 * Compute merged messages: server + realtime, deduped by id and by the same
 * echo rules a refresh applies, so a live or replayed stream row never stacks
 * on top of the persisted copy already in the page.
 */
function readMessageTime(m: NormalizedMessage): number | null {
  const time = Date.parse(m.timestamp);
  return Number.isFinite(time) ? time : null;
}

function compareMessagesChronologically(a: NormalizedMessage, b: NormalizedMessage): number {
  const timeA = readMessageTime(a) ?? 0;
  const timeB = readMessageTime(b) ?? 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  return 0;
}

/**
 * The time a row sorts by, which is its own except for one case.
 *
 * The optimistic echo of an edited message is the row whose clock cannot be
 * trusted against the rows around it. Providers that rewind by branching —
 * Codex has no way to resume a transcript partway, so an edit copies the kept
 * history into a new one — write the copy with the timestamps of the copy. So
 * every turn that survived the cut comes back from the next refresh stamped a
 * moment *after* the replacement was typed, and the message the user just sent
 * jumps to the top of the conversation.
 *
 * A replacement belongs right after the last row that survived the cut, so it
 * sorts as at least that row's time instead of by what the clock said when it
 * was typed. Not the newest time in the window: once the answer streams in,
 * the newest row belongs to the turn that follows the edit, and pinning the
 * replacement to it left the edited message sitting under its own answer until
 * a reload.
 */
function readSortTime(message: NormalizedMessage, replacementFloor: number): number {
  const time = readMessageTime(message) ?? 0;
  return message.replacesAnchorId ? Math.max(time, replacementFloor) : time;
}

/**
 * Count how many user turns precede `message` in a chronologically merged view
 * of server + realtime rows. Used to match a realtime row to the correct turn
 * on disk when several turns share identical assistant text.
 */
function getUserTurnOrdinalBefore(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): number {
  const messageTime = readMessageTime(message);
  let userCount = 0;

  for (const candidate of [...serverMessages, ...realtimeMessages].sort(compareMessagesChronologically)) {
    if (candidate.id === message.id) {
      break;
    }

    const candidateTime = readMessageTime(candidate);
    if (
      messageTime !== null
      && candidateTime !== null
      && candidateTime > messageTime
    ) {
      break;
    }

    if (candidate.kind === 'text' && candidate.role === 'user') {
      userCount++;
    }
  }

  return Math.max(0, userCount - 1);
}

function findServerTurnRangeByOrdinal(
  serverMessages: NormalizedMessage[],
  turnOrdinal: number,
): { start: number; end: number } | null {
  let userCount = -1;
  let start = -1;

  for (let index = 0; index < serverMessages.length; index++) {
    const message = serverMessages[index];
    if (message.kind === 'text' && message.role === 'user') {
      userCount++;
      if (userCount === turnOrdinal) {
        start = index;
        break;
      }
    }
  }

  if (start < 0) {
    return null;
  }

  let end = serverMessages.length;
  for (let index = start + 1; index < serverMessages.length; index++) {
    if (serverMessages[index].kind === 'text' && serverMessages[index].role === 'user') {
      end = index;
      break;
    }
  }

  return { start, end };
}

/**
 * Clock slack when matching a live row to its persisted copy without a turn
 * boundary. First-delta timestamps and persisted block timestamps come from
 * different moments of the same message, and the browser's server-clock
 * estimate can be off by a fraction of a second.
 */
const ECHO_CLOCK_TOLERANCE_MS = 5_000;

function isWithinEchoClockTolerance(
  message: NormalizedMessage,
  serverMessage: NormalizedMessage,
): boolean {
  const messageTime = readMessageTime(message);
  if (messageTime === null) return true;
  const serverTime = readMessageTime(serverMessage);
  return serverTime === null || serverTime >= messageTime - ECHO_CLOCK_TOLERANCE_MS;
}

function findContentEchoInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  matchesServerRow: (serverMessage: NormalizedMessage) => boolean,
): NormalizedMessage | undefined {
  const assistantText = (message.content || '').trim();
  if (!assistantText) {
    return undefined;
  }

  const matchesEcho = (serverMessage: NormalizedMessage) => (
    matchesServerRow(serverMessage)
    && (serverMessage.content || '').trim() === assistantText
  );

  const turnOrdinal = getUserTurnOrdinalBefore(message, serverMessages, realtimeMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    // A tail window can begin in the middle of a long turn, so the user row
    // that opened it is older than every loaded row. With no user row in the
    // window at all there is no neighbouring turn to confuse the match with;
    // the clock guard still keeps an identical answer from an earlier turn
    // from retiring a reply the transcript has not persisted yet.
    if (serverMessages.some((serverMessage) => serverMessage.kind === 'text' && serverMessage.role === 'user')) {
      return undefined;
    }
    return serverMessages.find((serverMessage) => (
      matchesEcho(serverMessage) && isWithinEchoClockTolerance(message, serverMessage)
    ));
  }

  // The clock guard also applies inside a turn: a provider can emit an earlier
  // assistant message with the same short text, and the live reply must not be
  // retired by it before its own persisted copy exists.
  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .find((serverMessage) => (
      matchesEcho(serverMessage) && isWithinEchoClockTolerance(message, serverMessage)
    ));
}

function isAssistantTextEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): boolean {
  return Boolean(findContentEchoInSameTurnOnServer(
    message,
    serverMessages,
    realtimeMessages,
    (serverMessage) => serverMessage.kind === 'text' && serverMessage.role === 'assistant',
  ));
}

/**
 * Reasoning traces live on their own `thinking` rows, so the text echo check
 * never matches them. Without this, a thinking row streamed live stays beside
 * the persisted row it later becomes — the same duplicate the text channel
 * already guards against, just invisible until the panel is expanded.
 */
function isThinkingEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): boolean {
  return Boolean(findContentEchoInSameTurnOnServer(
    message,
    serverMessages,
    realtimeMessages,
    (serverMessage) => serverMessage.kind === 'thinking',
  ));
}

/** Keeps the UI segment mounted when a persisted row replaces its live echo. */
function carrySegmentIdentitiesIntoServerMessages(
  serverMessages: NormalizedMessage[],
  previousServerMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  const previousSegmentIds = new Map(
    previousServerMessages
      .filter((message) => message.segmentId)
      .map((message) => [message.id, message.segmentId] as const),
  );
  let next = serverMessages.map((message) => {
    const segmentId = previousSegmentIds.get(message.id);
    return segmentId && message.segmentId !== segmentId
      ? { ...message, segmentId }
      : message;
  });

  for (const realtimeMessage of realtimeMessages) {
    if (!realtimeMessage.segmentId) continue;
    const persistedMatch = realtimeMessage.kind === 'thinking'
      ? findContentEchoInSameTurnOnServer(
          realtimeMessage,
          next,
          realtimeMessages,
          (message) => message.kind === 'thinking',
        )
      : realtimeMessage.kind === 'text' && realtimeMessage.role === 'assistant'
        ? findContentEchoInSameTurnOnServer(
            realtimeMessage,
            next,
            realtimeMessages,
            (message) => message.kind === 'text' && message.role === 'assistant',
          )
        : undefined;
    if (!persistedMatch || persistedMatch.segmentId === realtimeMessage.segmentId) continue;
    next = next.map((message) => message === persistedMatch
      ? { ...message, segmentId: realtimeMessage.segmentId }
      : message);
  }

  return next;
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * A persisted-tail refresh reconciles realtime. Collapse same-text assistant rows and
 * stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of merged) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = prev.segmentId && !m.segmentId
            ? { ...m, segmentId: prev.segmentId }
            : m;
          continue;
        }
      }
      if (
        prev.kind === 'stream_delta'
        && prev.streamChannel === 'thinking'
        && m.kind === 'thinking'
      ) {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = prev.segmentId && !m.segmentId
            ? { ...m, segmentId: prev.segmentId }
            : m;
          continue;
        }
      }
      if (
        m.kind === 'text'
        && prev.kind === 'text'
        && m.role === 'assistant'
        && prev.role === 'assistant'
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          // The two copies of one answer: the row the client streamed and the
          // persisted row a tail refresh brought in. Only the persisted row
          // carries the provider's fork anchor and the answering model, so a
          // refresh that failed to retire the live row left the earlier copy
          // in charge and hid every anchor behind it until a full page
          // rebuild. Keep the anchored copy instead, carrying the live row's
          // segment identity so the turn's measured duration still attaches.
          out[out.length - 1] = m.forkAnchorId && !prev.forkAnchorId
            ? { ...m, ...(prev.segmentId && !m.segmentId ? { segmentId: prev.segmentId } : {}) }
            : prev;
          continue;
        }
      }
      if (prev.kind === 'thinking' && m.kind === 'thinking') {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const serverIds = new Set(serverMessages.map((message) => message.id));
  const reconciledRealtimeMessages = removeOptimisticUserEchoes(serverMessages, realtimeMessages);

  return reconciledRealtimeMessages.filter((message) => {
    if (serverIds.has(message.id)) {
      return false;
    }

    // A live reasoning row is superseded by the persisted `thinking` row the
    // same way a reply is; without this it survives every refresh and doubles.
    const isThinkingRow = message.kind === 'thinking'
      || (message.kind === 'stream_delta' && message.streamChannel === 'thinking');
    if (isThinkingRow) {
      return !isThinkingEchoedInSameTurnOnServer(message, serverMessages, reconciledRealtimeMessages);
    }

    if (message.kind === 'stream_delta' || message.id === `__streaming_${message.sessionId}`) {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, reconciledRealtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'assistant') {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, reconciledRealtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'user') {
      return true;
    }

    if (message.kind === 'tool_use' && message.toolId) {
      if (serverMessages.some((serverMessage) => serverMessage.kind === 'tool_use' && serverMessage.toolId === message.toolId)) {
        return false;
      }
    }

    return true;
  });
}

function computeMerged(server: NormalizedMessage[], realtime: NormalizedMessage[]): NormalizedMessage[] {
  reportDuplicateServerIds(server);

  if (realtime.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }
  if (server.length === 0) {
    return dedupeAdjacentAssistantEchoes(realtime);
  }

  // Prune on every merge, not only after a history fetch: a live or replayed
  // row can arrive after the REST page already holds its persisted copy.
  const extra = pruneRealtimeSupersededByServer(server, realtime);

  if (extra.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }

  // Interleave by timestamp so live rows stay with their turn instead of
  // piling up at the bottom after every refresh. Sorting is stable and the
  // live rows come second, so a replacement that ties with the row it follows
  // still lands after it.
  const messageTimeById = new Map<string, number>();
  for (const message of server) {
    const time = readMessageTime(message);
    if (time !== null) messageTimeById.set(message.id, time);
  }
  const replacementFloor = (message: NormalizedMessage): number => (
    message.replacesKeptTailId
      ? messageTimeById.get(message.replacesKeptTailId) ?? 0
      : 0
  );
  return dedupeAdjacentAssistantEchoes(
    [...server, ...extra].sort(
      (a, b) => readSortTime(a, replacementFloor(a)) - readSortTime(b, replacementFloor(b)),
    ),
  );
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  reportDuplicateUserRows(slot.merged);
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Fetches and atomically applies a bounded persisted-tail reconciliation.
 * Every request is finite. Claude/Codex bridge discovery may use more than one
 * bounded chunk because their response `total` omits paginated tool results.
 */
async function refreshLatestSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const previousServerMessages = slot.serverMessages;
  const previousTotal = slot.total;
  const previousHasMore = slot.hasMore;
  const latestPage = await requestSessionHistoryPage(sessionId, {
    limit,
    offset: 0,
  });

  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0) {
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(sessionId, bridgeRequest);
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }

      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  // Every request above may have outlived the caller's interest; check once
  // more before the first slot write.
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false };
  }

  slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
    nextServerMessages,
    previousServerMessages,
    slot.realtimeMessages,
  );
  slot.total = latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.hasMore = nextHasMore;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

/** How many tail pages a catch-up will walk back before giving up on bridging. */
const MAX_CURSOR_CATCH_UP_PAGES = 20;

/**
 * Stitches a caught-up tail onto the held window by coordinate.
 *
 * Cursor pages name their boundaries in `rowSeq`, so contiguity is a question
 * about positions rather than an identity search: the tail must start at or
 * before the window's `endSeq`. Starting after it means rows are missing, and
 * the caller keeps its window rather than splicing a hole; legacy rows without
 * `rowSeq` cannot be placed and are refused the same way.
 */
function mergeCaughtUpTail(
  held: NormalizedMessage[],
  tailMessages: NormalizedMessage[],
  windowEndSeq: number | undefined,
  tailStartSeq: number | undefined,
): NormalizedMessage[] | null {
  if (windowEndSeq === undefined || tailStartSeq === undefined) return null;
  if (tailStartSeq > windowEndSeq) return null;
  if (held.some((message) => message.rowSeq === undefined)) return null;
  return [
    ...held.filter((message) => (message.rowSeq ?? Number.POSITIVE_INFINITY) < tailStartSeq),
    ...tailMessages,
  ];
}

/**
 * Cursor-mode catch-up for the window that sits at the tail.
 *
 * The stored pageInfo pins the read the window was cut from, so rows appended
 * since then are invisible to a `newer` request; only a cursor-less read sees
 * them. That fresh tail can start after the window's end when more than one
 * page landed while the client was away, so the gap is walked back page by
 * page before merging — a hole is never stitched over.
 */
async function refreshCursorSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  canRequest: CanRequestHistory = () => true,
): Promise<LatestHistoryRefreshResult> {
  const pageInfo = slot.turnPageInfo;
  if (!pageInfo || pageInfo.mode !== 'cursor') {
    return { applied: false, changed: false, deferred: false };
  }
  // A middle window is not the tail. Pulling the tail would leave the rows
  // between them unloaded, so a middle window catches up forward through
  // `newer` when the reader asks for it.
  if (pageInfo.newerCursor) {
    return { applied: true, changed: false, deferred: false };
  }
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const requestOptions: SessionMessagesRequestOptions = {
    pageMode: 'cursor',
    ...(slot.turnPageByteBudget === undefined ? {} : { byteBudget: slot.turnPageByteBudget }),
  };
  const tail = await requestSessionHistoryPage(sessionId, requestOptions);
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }
  let tailInfo = tail.pageInfo;
  if (!tailInfo || tailInfo.mode !== 'cursor') {
    return { applied: false, changed: false, deferred: false };
  }

  const previousServerMessages = slot.serverMessages;
  let changed = false;
  if (
    tail.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(tail.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = tail.tokenUsage;
    changed = true;
  }

  const replaceWithTail = (messages: NormalizedMessage[], info: TurnHistoryPageInfo, total: number) => {
    slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
      messages,
      previousServerMessages,
      slot.realtimeMessages,
    );
    slot.turnPageInfo = info;
    slot.total = total;
    slot.hasMore = Boolean(info.nextCursor);
    slot.fetchedAt = Date.now();
    slot.realtimeMessages = pruneRealtimeSupersededByServer(
      slot.serverMessages,
      slot.realtimeMessages,
    );
    recomputeMergedIfNeeded(slot);
    return { applied: true, changed: true, deferred: false };
  };

  // A different lineage means the transcript was rewritten or forked under the
  // window; nothing held can be stitched onto it.
  if (tailInfo.lineage && pageInfo.lineage && tailInfo.lineage !== pageInfo.lineage) {
    return replaceWithTail(tail.messages, tailInfo, tail.total);
  }

  if (tailInfo.headVersion && tailInfo.headVersion === pageInfo.headVersion) {
    return { applied: true, changed, deferred: false };
  }

  let tailMessages = tail.messages;
  const windowEndSeq = pageInfo.endSeq;
  for (
    let pages = 0;
    windowEndSeq !== undefined
    && tailInfo.startSeq !== undefined
    && tailInfo.startSeq > windowEndSeq;
    pages += 1
  ) {
    if (pages >= MAX_CURSOR_CATCH_UP_PAGES || !tailInfo.nextCursor || !canRequest()) {
      // The gap is wider than this catch-up will walk, or the reader moved on:
      // keep the contiguous window instead of splicing missing rows out.
      return {
        applied: false,
        changed,
        deferred: !canRequest(),
      };
    }
    const older = await requestSessionHistoryPage(sessionId, {
      ...requestOptions,
      cursor: tailInfo.nextCursor,
    });
    if (!canRequest()) {
      return { applied: false, changed, deferred: true };
    }
    if (!older.pageInfo) {
      return { applied: false, changed, deferred: false };
    }
    if (older.pageInfo.reset) {
      // The transcript changed mid-walk, so the pages gathered so far describe
      // a read that no longer exists. The reset page is authoritative.
      return replaceWithTail(older.messages, older.pageInfo, older.total);
    }
    tailMessages = [...older.messages, ...tailMessages];
    tailInfo = { ...older.pageInfo, newerCursor: tailInfo.newerCursor };
  }

  const mergedMessages = mergeCaughtUpTail(
    previousServerMessages,
    tailMessages,
    windowEndSeq,
    tailInfo.startSeq,
  );
  if (!mergedMessages) {
    // The walk stopped without touching the window (a boundary row was folded
    // away). Refusing to stitch keeps loaded rows contiguous.
    return { applied: false, changed, deferred: false };
  }

  slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
    mergedMessages,
    previousServerMessages,
    slot.realtimeMessages,
  );
  slot.turnPageInfo = tailInfo;
  // The fresh read is authoritative: a truncation shrinks the total, an append
  // grows it, and the held window has just been reconciled against it.
  slot.total = tail.total;
  slot.hasMore = Boolean(tailInfo.nextCursor);
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);
  return { applied: true, changed: true, deferred: false };
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore(
  options: { mode?: SessionStoreMode } = {},
) {
  const storeRef = useRef(new Map<string, SessionSlot>());
  // Resolved once per store instance: the mode is a diagnostic switch read at
  // startup, and re-reading it per render would let one session change contract
  // in the middle of a page sequence.
  const pagedModeRef = useRef<SessionStoreMode | null>(null);
  if (pagedModeRef.current === null) {
    pagedModeRef.current = options.mode ?? resolveSessionStoreMode();
  }
  const pagedMode = pagedModeRef.current;
  // Allocates a new stable projected identity for each streaming cycle in a channel.
  const streamingSegmentSequenceRef = useRef(new Map<string, number>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Sessions rendered while they are not the selected conversation (the side
  // question drawer). They repaint this tree on updates without becoming the
  // active session, which would redirect history fetches and selection.
  const observedSessionIdsRef = useRef(new Set<string>());
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current || observedSessionIdsRef.current.has(sessionId)) {
      setTick(n => n + 1);
    }
  }, []);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = storeRef.current;
    if (!store.has(sessionId)) {
      store.set(sessionId, createEmptySlot());
    }
    return store.get(sessionId)!;
  }, []);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: SessionMessagesRequestOptions & {
      canRequest?: CanRequestHistory;
      /** Rethrows a failed request so the caller can read the server's error code. */
      throwOnError?: boolean;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    slot.status = 'loading';
    notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, throwOnError = false, ...requestOptions } = opts;
      if (!canRequest()) {
        slot.status = 'idle';
        notify(sessionId);
        return null;
      }

      // Callers ask for "a paged history" by naming the legacy contract; which
      // contract that means is this store's decision, so the switch has one
      // owner. An explicit `cursor` request is already the new contract.
      const pageMode = requestOptions.pageMode === 'turns'
        ? pagedMode
        : requestOptions.pageMode;

      try {
        const data = await requestSessionHistoryPage(sessionId, { ...requestOptions, pageMode });
        slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
          data.messages,
          slot.serverMessages,
          slot.realtimeMessages,
        );
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        // A cursor page has no row offset, and writing one would mix the two
        // paging contracts on the same slot.
        if (pageMode !== 'cursor') {
          slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        }
        slot.turnPageInfo = (pageMode === 'turns' || pageMode === 'cursor') && data.pageInfo
          ? data.pageInfo
          : null;
        slot.turnPageByteBudget = slot.turnPageInfo ? requestOptions.byteBudget : undefined;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          slot.serverMessages,
          slot.realtimeMessages,
        );
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        notify(sessionId);
        return slot;
      } catch (error) {
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        notify(sessionId);
        if (throwOnError) throw error;
        return slot;
      }
    });
  }, [getSlot, notify, pagedMode]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        const cursorPageInfo = slot.turnPageInfo;
        if (cursorPageInfo?.mode === 'cursor') {
          if (!cursorPageInfo.nextCursor) {
            slot.hasMore = false;
            return { slot, prependedCount };
          }
          const cursorRequestOptions: SessionMessagesRequestOptions = {
            pageMode: 'cursor',
            ...(slot.turnPageByteBudget === undefined
              ? {}
              : { byteBudget: slot.turnPageByteBudget }),
          };
          const data = await requestSessionHistoryPage(sessionId, {
            ...cursorRequestOptions,
            cursor: cursorPageInfo.nextCursor,
          });
          if (!canRequest()) return { slot, prependedCount };

          if (data.pageInfo?.reset) {
            // The cursor named rows the transcript no longer has. The server
            // already answered with a fresh tail, so the window is replaced
            // rather than stitched.
            slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
              data.messages,
              slot.serverMessages,
              slot.realtimeMessages,
            );
            slot.turnPageInfo = data.pageInfo;
            slot.total = data.total;
          } else {
            const olderMerge = mergeOlderServerPage(slot.serverMessages, data.messages);
            slot.serverMessages = olderMerge.messages;
            slot.turnPageInfo = data.pageInfo
              ? { ...data.pageInfo, newerCursor: cursorPageInfo.newerCursor }
              : null;
            slot.total = Math.max(slot.total, data.total);
            prependedCount = olderMerge.prependedCount;
          }

          slot.hasMore = Boolean(slot.turnPageInfo?.nextCursor);
          slot.fetchedAt = Date.now();
          slot.realtimeMessages = pruneRealtimeSupersededByServer(
            slot.serverMessages,
            slot.realtimeMessages,
          );
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          notify(sessionId);
          return { slot, prependedCount };
        }

        if (slot.turnPageInfo) {
          const cursor = slot.turnPageInfo.nextCursor;
          const newerCursor = slot.turnPageInfo.newerCursor;
          if (!cursor) {
            slot.hasMore = false;
            return { slot, prependedCount };
          }
          const turnRequestOptions: SessionMessagesRequestOptions = {
            pageMode: 'turns',
            ...(slot.turnPageByteBudget === undefined
              ? {}
              : { byteBudget: slot.turnPageByteBudget }),
          };
          let data: SessionHistoryPage;
          try {
            data = await requestSessionHistoryPage(sessionId, {
              ...turnRequestOptions,
              cursor,
            });
            if (!canRequest()) return { slot, prependedCount };
          } catch (error) {
            if (!canRequest()) return { slot, prependedCount };
            if (!(error instanceof SessionHistoryRequestError) || error.code !== 'STALE_HISTORY_CURSOR') {
              throw error;
            }
            const fresh = await requestSessionHistoryPage(sessionId, turnRequestOptions);
            if (!canRequest()) return { slot, prependedCount };
            slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
              fresh.messages,
              slot.serverMessages,
              slot.realtimeMessages,
            );
            slot.turnPageInfo = fresh.pageInfo ?? null;
            slot.hasMore = fresh.hasMore && Boolean(fresh.pageInfo?.nextCursor);
            slot.total = fresh.total;
            slot.offset = fresh.messages.length;
            slot.fetchedAt = Date.now();
            slot.realtimeMessages = pruneRealtimeSupersededByServer(
              slot.serverMessages,
              slot.realtimeMessages,
            );
            if (fresh.tokenUsage !== undefined) {
              slot.tokenUsage = fresh.tokenUsage;
            }
            recomputeMergedIfNeeded(slot);
            notify(sessionId);
            return { slot, prependedCount };
          }
          const olderMerge = mergeOlderServerPage(slot.serverMessages, data.messages);
          slot.serverMessages = olderMerge.messages;
          slot.turnPageInfo = data.pageInfo
            ? { ...data.pageInfo, newerCursor }
            : null;
          slot.hasMore = data.hasMore && Boolean(data.pageInfo?.nextCursor);
          slot.total = Math.max(slot.total, data.total);
          slot.offset = slot.serverMessages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          notify(sessionId);
          return { slot, prependedCount };
        }

        // A tail-relative offset can shift while JSONL is still growing. One
        // bounded latest-page reconciliation realigns the cache, after which
        // the older-page request is retried once with the new raw-row offset.
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const cachedMessages = slot.serverMessages;
          const data = await requestSessionHistoryPage(sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset: slot.offset,
          });
          if (!canRequest()) break;
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          // A smaller `total` than the rows we already hold means the transcript
          // was truncated (e.g. a Claude/Codex rewind). In that case we refresh
          // the latest tail before continuing. Live WorkBuddy growth increases
          // `total`; as long as the fetched page is older than the cached suffix
          // it can be prepended without a full realignment.
          const shiftedWhileFetching = data.total < cachedMessages.length
            || isOlderPageShifted(cachedMessages, data.messages);

          if (shiftedWhileFetching) {
            if (attempt > 0 || !canRequest()) break;
            const latestResult = await refreshLatestSlotFromServer(
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.offset = slot.serverMessages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          break;
        }

        if (changed) notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [getSlot, notify]);

  /** Appends the next bounded Turn page when a search seek opened a middle history window. */
  const fetchNewer = useCallback(async (
    sessionId: string,
    opts: { canRequest?: CanRequestHistory } = {},
  ) => {
    const slot = getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      const cursorPageInfo = slot.turnPageInfo;
      if (cursorPageInfo?.mode === 'cursor') {
        const canRequest = opts.canRequest ?? (() => true);
        if (!cursorPageInfo.newerCursor || !canRequest()) return { slot, appendedCount: 0 };

        const cursorRequestOptions: SessionMessagesRequestOptions = {
          pageMode: 'cursor',
          ...(slot.turnPageByteBudget === undefined
            ? {}
            : { byteBudget: slot.turnPageByteBudget }),
        };
        const data = await requestSessionHistoryPage(sessionId, {
          ...cursorRequestOptions,
          cursor: cursorPageInfo.newerCursor,
        });
        if (!canRequest()) return { slot, appendedCount: 0 };

        if (data.pageInfo?.reset) {
          // Same rule as the older direction: a stale cursor is answered with a
          // fresh tail, which replaces the window instead of being appended to.
          slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
            data.messages,
            slot.serverMessages,
            slot.realtimeMessages,
          );
          slot.turnPageInfo = data.pageInfo;
          slot.total = data.total;
          slot.hasMore = Boolean(data.pageInfo.nextCursor);
          slot.fetchedAt = Date.now();
          slot.realtimeMessages = pruneRealtimeSupersededByServer(
            slot.serverMessages,
            slot.realtimeMessages,
          );
          if (data.tokenUsage !== undefined) slot.tokenUsage = data.tokenUsage;
          recomputeMergedIfNeeded(slot);
          notify(sessionId);
          return { slot, appendedCount: 0 };
        }

        const overlapLength = findLatestPageOverlapLength(slot.serverMessages, data.messages);
        const appendedMessages = data.messages.slice(overlapLength);
        slot.serverMessages = [...slot.serverMessages, ...appendedMessages];
        slot.turnPageInfo = data.pageInfo
          ? { ...data.pageInfo, nextCursor: cursorPageInfo.nextCursor }
          : null;
        slot.hasMore = Boolean(cursorPageInfo.nextCursor);
        slot.total = Math.max(slot.total, data.total);
        slot.fetchedAt = Date.now();
        if (data.tokenUsage !== undefined) slot.tokenUsage = data.tokenUsage;
        recomputeMergedIfNeeded(slot);
        notify(sessionId);
        return { slot, appendedCount: appendedMessages.length };
      }

      const cursor = slot.turnPageInfo?.newerCursor;
      const canRequest = opts.canRequest ?? (() => true);
      if (!cursor || !canRequest()) return { slot, appendedCount: 0 };

      const turnRequestOptions: SessionMessagesRequestOptions = {
        pageMode: 'turns',
        ...(slot.turnPageByteBudget === undefined
          ? {}
          : { byteBudget: slot.turnPageByteBudget }),
      };
      try {
        const data = await requestSessionHistoryPage(sessionId, {
          ...turnRequestOptions,
          cursor,
        });
        if (!canRequest()) return { slot, appendedCount: 0 };
        const overlapLength = findLatestPageOverlapLength(slot.serverMessages, data.messages);
        const appendedMessages = data.messages.slice(overlapLength);
        const olderCursor = slot.turnPageInfo?.nextCursor ?? null;
        slot.serverMessages = [...slot.serverMessages, ...appendedMessages];
        slot.turnPageInfo = data.pageInfo
          ? { ...data.pageInfo, nextCursor: olderCursor }
          : null;
        slot.hasMore = Boolean(olderCursor);
        slot.total = Math.max(slot.total, data.total);
        slot.offset = slot.serverMessages.length;
        slot.fetchedAt = Date.now();
        if (data.tokenUsage !== undefined) slot.tokenUsage = data.tokenUsage;
        recomputeMergedIfNeeded(slot);
        notify(sessionId);
        return { slot, appendedCount: appendedMessages.length };
      } catch (error) {
        if (!canRequest()) return { slot, appendedCount: 0 };
        if (error instanceof SessionHistoryRequestError && error.code === 'STALE_HISTORY_CURSOR') {
          const fresh = await requestSessionHistoryPage(sessionId, turnRequestOptions);
          if (!canRequest()) return { slot, appendedCount: 0 };
          slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
            fresh.messages,
            slot.serverMessages,
            slot.realtimeMessages,
          );
          slot.turnPageInfo = fresh.pageInfo ?? null;
          slot.hasMore = fresh.hasMore && Boolean(fresh.pageInfo?.nextCursor);
          slot.total = fresh.total;
          slot.offset = fresh.messages.length;
          slot.fetchedAt = Date.now();
          slot.realtimeMessages = pruneRealtimeSupersededByServer(
            slot.serverMessages,
            slot.realtimeMessages,
          );
          if (fresh.tokenUsage !== undefined) slot.tokenUsage = fresh.tokenUsage;
          recomputeMergedIfNeeded(slot);
          notify(sessionId);
          return { slot, appendedCount: 0 };
        }
        console.error(`[SessionStore] newer-page fetch failed for ${sessionId}:`, error);
        return { slot, appendedCount: 0 };
      }
    });
  }, [getSlot, notify]);

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  /**
   * Drops the message carrying `anchorId` and everything after it.
   *
   * Sent when an already-sent message is edited: the replacement streams in
   * from the provider, so the rows it supersedes have to go first or the
   * transcript shows the question twice. Runs on every subscribed client, not
   * just the one that made the edit.
   */
  const truncateAt = useCallback((sessionId: string, anchorId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    // Anything already streamed belonged to the turn being replaced — except
    // the replacement itself. The client that made the edit appends its
    // optimistic echo before the server acknowledges, so clearing live rows
    // outright took the message the user had just sent with it, and it only
    // came back when the run finished and the transcript was re-read.
    // Only the last one: a send that was refused leaves its echo behind, so a
    // second attempt at the same message would otherwise survive the cut
    // alongside the abandoned first and show the user both.
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    slot.realtimeMessages = replacements.length > 0
      // Stamped here because this is the only place that knows which rows
      // survived the cut, which is what tells the echo apart from the turns it
      // now sits after. The id, not the index: refreshes replace the window.
      ? [{
          ...replacements[replacements.length - 1],
          replacesKeptTailId: slot.serverMessages[slot.serverMessages.length - 1]?.id,
        }]
      : EMPTY;
    // `total` counts what the server would serve; it is about to be re-fetched
    // anyway, but leaving it high makes the pager offer pages that do not exist.
    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    slot.turnPageInfo = null;
    slot.turnPageByteBudget = undefined;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify]);

  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    const normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    // Upsert by id/toolId rather than always appending: a tool item's lifecycle
    // updates reuse its tool id, so each update replaces the row instead of
    // stacking a duplicate run of the same tool in the live transcript.
    let updated = upsertRealtimeMessages(slot.realtimeMessages, [normalizedMessage]);
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Restores a transcript that outlived a reload (the side question's
   * snapshot) in one merge and one notify.
   *
   * Batched on purpose: replaying the rows through `appendRealtime` would merge
   * and repaint once per row, which is quadratic for a long transcript and
   * visibly janky on the frame the drawer comes back.
   */
  const seedSession = useCallback((sessionId: string, messages: NormalizedMessage[]) => {
    const slot = getSlot(sessionId);
    let seeded = upsertRealtimeMessages(slot.realtimeMessages, messages.map(
      (message) => (message.sessionId === sessionId ? message : { ...message, sessionId }),
    ));
    if (seeded.length > MAX_REALTIME_MESSAGES) {
      seeded = seeded.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = seeded;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      try {
        const result = slot.turnPageInfo?.mode === 'cursor'
          ? await refreshCursorSlotFromServer(sessionId, slot, opts.canRequest)
          : await refreshLatestSlotFromServer(
              sessionId,
              slot,
              opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
              opts.canRequest,
            );
        if (result.changed) notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        return { slot, applied: false, changed: false, deferred: false };
      }
    });
  }, [getSlot, notify]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /** Atomically update every dirty streaming channel with one merge and notify. */
  const updateStreamingBatch = useCallback((
    sessionId: string,
    updates: StreamingChannelUpdate[],
    msgProvider: LLMProvider,
  ) => {
    if (updates.length === 0) return;

    const slot = getSlot(sessionId);
    const next = [...slot.realtimeMessages];
    for (const update of updates) {
      const streamId = update.channel === 'thinking'
        ? `__streaming_thinking_${sessionId}`
        : `__streaming_${sessionId}`;
      const idx = next.findIndex(message => message.id === streamId);
      const sequenceKey = `${sessionId}:${update.channel}`;
      let segmentId = idx >= 0 ? next[idx].segmentId : undefined;
      if (!segmentId) {
        const sequence = (streamingSegmentSequenceRef.current.get(sequenceKey) ?? 0) + 1;
        streamingSegmentSequenceRef.current.set(sequenceKey, sequence);
        segmentId = `stream-segment:${sequenceKey}:${sequence}`;
      }
      const eventTimestamp = typeof update.timestamp === 'string'
        && Number.isFinite(Date.parse(update.timestamp))
        ? update.timestamp
        : null;
      const msg: NormalizedMessage = {
        id: streamId,
        segmentId,
        sessionId,
        // Each row freezes its own first timestamp. Existing rows stay in
        // place; new rows append in batch order even when timestamps match.
        // A replayed delta carries its original server time so the finalized
        // row lands beside its persisted copy instead of at "now".
        timestamp: idx >= 0 ? next[idx].timestamp : eventTimestamp ?? serverNowIso(),
        provider: msgProvider,
        kind: 'stream_delta',
        streamChannel: update.channel,
        content: update.text,
      };
      if (idx >= 0) {
        next[idx] = msg;
      } else {
        next.push(msg);
      }
    }

    slot.realtimeMessages = next;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /** Backward-compatible single-channel wrapper used by existing store consumers. */
  const updateStreaming = useCallback((
    sessionId: string,
    accumulatedText: string,
    msgProvider: LLMProvider,
    channel: StreamChannel = 'text',
  ) => {
    updateStreamingBatch(sessionId, [{ channel, text: accumulatedText }], msgProvider);
  }, [updateStreamingBatch]);

  /**
   * Finalize streaming: convert each channel's placeholder to a regular row.
   * The reply becomes an assistant `text` row; the reasoning trace becomes a
   * `thinking` row, matching how history normalization represents it. The
   * well-known ids are replaced with unique ids.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;

    const targets: Array<{ streamId: string; finalKind: 'text' | 'thinking' }> = [
      { streamId: `__streaming_${sessionId}`, finalKind: 'text' },
      { streamId: `__streaming_thinking_${sessionId}`, finalKind: 'thinking' },
    ];

    let next = slot.realtimeMessages;
    let changed = false;
    for (const { streamId, finalKind } of targets) {
      const idx = next.findIndex(m => m.id === streamId);
      if (idx < 0) continue;
      if (!changed) {
        next = [...next];
        changed = true;
      }
      const stream = next[idx];
      next[idx] = {
        ...stream,
        id: `${finalKind}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: finalKind,
        streamChannel: undefined,
        role: finalKind === 'text' ? 'assistant' : undefined,
      };
    }

    // Defensive net: a stream_delta row outside the well-known ids (a future
    // publisher, or a row that survived an id change) settles through the
    // same path instead of surviving as a live streaming row.
    for (let i = 0; i < next.length; i++) {
      const stream = next[i];
      if (stream.kind !== 'stream_delta') continue;
      if (!changed) {
        next = [...next];
        changed = true;
      }
      const finalKind: 'text' | 'thinking' = stream.streamChannel === 'thinking' ? 'thinking' : 'text';
      next[i] = {
        ...stream,
        id: `${finalKind}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: finalKind,
        streamChannel: undefined,
        role: finalKind === 'text' ? 'assistant' : undefined,
      };
    }

    if (changed) {
      slot.realtimeMessages = next;
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return storeRef.current.get(sessionId)?.merged ?? EMPTY;
  }, []);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return storeRef.current.get(sessionId);
  }, []);

  /**
   * Drops one session's cached state after its copy is gone.
   *
   * The store otherwise keeps every slot for the life of the tab, which is
   * right for conversations a reader can return to and wrong for a side-question
   * copy: closing the drawer deletes it server-side, and the messages would
   * stay resident until a reload.
   */
  const dropSession = useCallback((sessionId: string) => {
    if (!storeRef.current.delete(sessionId)) {
      return;
    }
    for (const sequenceKey of streamingSegmentSequenceRef.current.keys()) {
      if (sequenceKey.startsWith(`${sessionId}:`)) {
        streamingSegmentSequenceRef.current.delete(sequenceKey);
      }
    }
    if (sessionId === activeSessionIdRef.current || observedSessionIdsRef.current.has(sessionId)) {
      setTick(n => n + 1);
    }
  }, []);

  /**
   * Marks a session whose live updates must repaint this tree even though it is
   * not the selected conversation — today, the open side-question copy. Without
   * it, `notify` only bumps the active session and the drawer would sit frozen
   * while the copy streams.
   */
  const setObservedSession = useCallback((sessionId: string | null, observed: boolean) => {
    if (!sessionId) {
      return;
    }
    if (observed) {
      observedSessionIdsRef.current.add(sessionId);
      setTick(n => n + 1);
    } else {
      observedSessionIdsRef.current.delete(sessionId);
    }
  }, []);

  return useMemo(() => ({
    fetchFromServer,
    fetchMore,
    fetchNewer,
    appendRealtime,
    seedSession,
    truncateAt,
    refreshLatestFromServer,
    setActiveSession,
    isStale,
    updateStreamingBatch,
    updateStreaming,
    finalizeStreaming,
    getMessages,
    getSessionSlot,
    dropSession,
    setObservedSession,
  }), [
    fetchFromServer, fetchMore, fetchNewer, appendRealtime, seedSession, truncateAt, refreshLatestFromServer,
    setActiveSession, isStale, updateStreamingBatch, updateStreaming, finalizeStreaming,
    getMessages, getSessionSlot, dropSession, setObservedSession,
  ]);
}

/** Full store API returned by useSessionStore; chat hooks take it as a parameter. */
export type SessionStore = ReturnType<typeof useSessionStore>;
