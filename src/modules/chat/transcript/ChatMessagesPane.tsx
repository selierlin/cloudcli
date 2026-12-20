import { useTranslation } from 'react-i18next';
import { Fragment, Suspense, lazy, memo, useCallback, useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';

import type { BackgroundTaskSummary,
  ChatMessage,
  Project,
  ProjectSession,
  LLMProvider,
  TranscriptRevealRequest,
  ProviderModelActions,
  ProviderModelsDefinition,
  QuoteReference,
} from '@/shared/types';
import { useAutoHideScrollbar } from '@/shared/hooks/useAutoHideScrollbar';
import {
  isDiagnosticsEnabled,
  subscribeDiagnosticsEnabled,
} from '@/shared/debug/diagnosticsPreference';
import {
  buildTailAnchoredMessageKeys,
  getIntrinsicMessageKey,
  getTranscriptMessageKey,
} from '@/modules/chat/utils/messageKeys';
import { getTurnDuration } from '@/modules/chat/utils/turnDurationRegistry';
import {
  deriveExecutionProcessProjection,
} from '@/modules/chat/utils/executionProcess';
import { collectTurnSelectionKeys } from '@/modules/chat/utils/transcriptSelection';
import {
  groupConsecutiveTools,
  isToolGroupItem,
  PROCESS_RUN_TOOL_COLLAPSE_ABOVE,
  shouldCollapseToolBatch,
} from '@/modules/chat/utils/toolGrouping';
import { deriveReasoningPresentations } from '@/modules/chat/utils/reasoningDisclosure';
import {
  disclosureRegistryReducer,
  resolveReasoningDisclosureState,
} from '@/modules/chat/utils/reasoningDisclosureRegistry';
import { useBottomEdgeResizeCompensation } from '@/modules/chat/hooks/useBottomEdgeResizeCompensation';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import LoadAllMessagesOverlay from '@/modules/chat/transcript/LoadAllMessagesOverlay';
import ScrollToBottomAffordance from '@/modules/chat/ScrollToBottomAffordance';
import ExecutionProcessSummary from '@/modules/chat/transcript/ExecutionProcessSummary';
import UserMessageStickyHeader from '@/modules/chat/transcript/UserMessageStickyHeader';
import { deriveUserMessageAnchors } from '@/modules/chat/utils/userMessageAnchors';
import type { TranscriptJumpClaim } from '@/modules/chat/utils/transcriptJump';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import QuoteSelectionMenu from '@/modules/chat/transcript/QuoteSelectionMenu';

/**
 * How many of the newest rows mount with real content on the first commit,
 * before the lazy-row observer has had a chance to report what is actually
 * near the viewport. Covers a bit more than one screen of typical rows.
 */
const INITIAL_MOUNTED_TAIL_ROWS = 30;

/**
 * Split out of the main bundle: the recorder is a debugging surface, so a reader
 * who never turns it on never downloads it.
 */
const ScrollDiagnosticsPanel = lazy(
  () => import('@/shared/debug/ScrollDiagnosticsPanel'),
);

const clampEstimatedRowHeight = (height: number, maximum: number) =>
  Math.min(maximum, Math.max(64, Math.round(height)));

function estimateTextLines(value: unknown): number {
  const text = typeof value === 'string' ? value : '';
  if (!text) return 1;
  return text.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 72)), 0);
}

/** Reserves plausible geometry before an old row has entered the render band. */
function estimateMessageRowHeight(message: ChatMessage): number {
  if (message.isToolUse) return 112;

  const lines = estimateTextLines(message.displayText || message.content || message.reasoning);
  if (message.isThinking) return clampEstimatedRowHeight(48 + lines * 18, 420);
  if (message.type === 'user') return clampEstimatedRowHeight(44 + lines * 20, 420);
  if (message.isCompactSummary) return clampEstimatedRowHeight(64 + lines * 19, 480);
  return clampEstimatedRowHeight(56 + lines * 21, 680);
}

/**
 * Reserves the geometry a tool batch will occupy before it has been measured.
 * `collapseAbove` mirrors the container's own rule: a batch that stays flat
 * inside a process run occupies its rows' real height, not one collapsed row.
 */
function estimateToolGroupRowHeight(messages: ChatMessage[], collapseAbove?: number): number {
  const hasIssue = messages.some(
    (message) =>
      message.toolResult?.isError ||
      ['error', 'denied', 'stopped'].includes(String(message.toolStatus || '')),
  );
  if (!hasIssue && shouldCollapseToolBatch(messages.length, collapseAbove)) return 64;
  return clampEstimatedRowHeight(
    messages.reduce((height, message) => height + estimateMessageRowHeight(message), 0),
    680,
  );
}

/**
 * Outer geometry shared by the three mutually exclusive bars above the
 * transcript (loading older messages, "showing N of M", legacy count). They
 * swap while the reader is parked near them, so all visible variants keep one
 * height: any difference in padding, border or height moves every row below
 * and drifts the reading position. They previously rendered as separate
 * elements with `py-3` and `py-2`, a 7px jump on every finished page.
 *
 * Every variant is a single flex row whose text can shrink, because a wrapped
 * line would grow the slot past `min-h-10` and move the rows below again: the
 * longest locales wrap both count bars at phone widths and the legacy bar up to
 * tablet widths. The parts a reader can do without give up their room first —
 * the hint, then the sentence — and only the button labels themselves ellipsize
 * if a phone still cannot fit them. `min-h-10` is still a spacing token standing
 * in for a designed slot height rather than a value the design has signed off on.
 */
const TOP_CHROME_SLOT_CLASS =
  'min-h-10 border-b border-border py-2 text-center text-sm text-muted-foreground';

/** Lifted disclosure key for a Process Run's tool batch, named by its first member. */
function processToolDisclosureKey(firstMemberKey: string): string {
  return `process-tools:${firstMemberKey}`;
}

type ExecutionDisclosure = 'user_open' | 'user_closed';
type ExecutionDisclosureRegistry = Record<string, Record<string, ExecutionDisclosure>>;
const EMPTY_EXECUTION_DISCLOSURE: Record<string, ExecutionDisclosure> = {};
type ExecutionDisclosureAction =
  | { type: 'reset_session'; sessionKey: string }
  | {
      type: 'toggle';
      sessionKey: string;
      disclosureKey: string;
      open: boolean;
    };

function executionDisclosureReducer(
  state: ExecutionDisclosureRegistry,
  action: ExecutionDisclosureAction,
): ExecutionDisclosureRegistry {
  if (action.type === 'reset_session') {
    if (!(action.sessionKey in state)) return state;
    const nextState = { ...state };
    delete nextState[action.sessionKey];
    return nextState;
  }
  const sessionEntries = state[action.sessionKey] ?? {};
  const nextDisclosure = action.open ? 'user_open' : 'user_closed';
  const existing = sessionEntries[action.disclosureKey];
  if (existing === nextDisclosure) return state;
  return {
    ...state,
    [action.sessionKey]: {
      ...sessionEntries,
      [action.disclosureKey]: nextDisclosure,
    },
  };
}

type ChatMessagesPaneProps = {
  scrollContainerRef: RefObject<HTMLDivElement>;
  /** Receives every `scrollTop` the pane-height compensation writes, so the
   *  chat-owned ownership rule does not read them as the reader pulling away. */
  programmaticScrollTopRef: MutableRefObject<number | null>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  /** True while the viewed session has an active provider run in flight. */
  isProcessing?: boolean;
  /** Prevents disclosure layout changes while the user reads above the tail. */
  isUserScrolledUp?: boolean;
  /**
   * Whether the reader is far enough past the tail for the back-to-bottom
   * button to be useful. Chat owns the gap thresholds; the pane only decides
   * whether to draw.
   */
  showTailAffordance?: boolean;
  /** Fired by the tail affordance; chat owns the scroll writer. */
  onScrollToBottom: () => void;
  /** Asks the chat-owned scroll writer to follow an automatic reasoning collapse. */
  onReasoningAutoCollapseStart?: () => void;
  /** Row to disclose (search hit or in-session reveal) before it can be scrolled to. */
  revealRequest?: TranscriptRevealRequest | null;
  /** True while ChatComposer's floating activity/stop tab is rendered above the input. */
  hasActivityIndicator?: boolean;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  /** The app session id of the open transcript, for the background-tasks strip when no ProjectSession is loaded yet. */
  currentSessionId?: string | null;
  provider: LLMProvider;
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  isLoadingMoreMessages: boolean;
  hasMoreMessages: boolean;
  totalMessages: number;
  sessionMessagesCount: number;
  /** Rows the last "load earlier" prepended; the transcript mounts them on the
   *  commit that inserts them so the scroll restore measures real geometry. */
  prependedRowCount?: number;
  visibleMessages: ChatMessage[];
  loadEarlierMessages: () => void;
  revealMessage: (message: ChatMessage) => void;
  /** Claims the transcript viewport for a scripted landing; the sticky band uses it. */
  claimTranscriptJump: () => TranscriptJumpClaim;
  /** The session's running background tasks from the activity map, for the strip to list ones whose rows are not loaded. */
  backgroundTasks?: BackgroundTaskSummary[];
  /** The chat websocket's send, which the background-tasks strip stops a task over. */
  sendMessage: (message: unknown) => void;
  loadAllMessages: () => void;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  loadAllJustFinished: boolean;
  /** The server refused a full load because the transcript exceeds the device's byte cap. */
  loadAllTooLarge: boolean;
  showLoadAllOverlay: boolean;
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission: (suggestion: { entry: string; toolName: string }) => {
    success: boolean;
  };
  /** Apply the user's "final answer only" preference to the process projection. */
  showOnlyFinalAnswer?: boolean;
  selectedProject: Project;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Opens the side-question drawer anchored at a message. */
  onAskAsideFromMessage?: (message: ChatMessage) => void;
  /** True while the reader is picking rows for a partial export. */
  isExportSelecting?: boolean;
  /** Row keys currently picked for the partial export. */
  selectedExportRowKeys?: Set<string>;
  /** Adds or clears these rows; the turn entry passes its question and answers. */
  onToggleExportRows?: (messageKeys: string[]) => void;
  /** Fetches the whole transcript for an export, which otherwise only sees the loaded page. */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
  /** Puts text selected in a reply into the composer as a quote. */
  onQuoteInReply: (selectedText: string) => void;
  /** Starts a new session with the selected text quoted in its composer; absent when one cannot be started from here. */
  onQuoteInNewSession?: (selectedText: string) => void;
  /** The composer's positioning wrapper, where a touch selection's quote toolbar docks. */
  quoteDockRef?: RefObject<HTMLElement | null>;
  /** Goes to the reply a quote in a sent message was taken from. */
  onOpenQuoteSource: (reference: QuoteReference, message: ChatMessage) => void;
};

/**
 * Keys for the rows inside a collapsed tool group. They only have to be unique
 * among that group's own rows (ToolGroupContainer disambiguates repeats), so
 * they do not depend on the pane's per-render key map — and being a module
 * function, the prop keeps its identity, which is what lets
 * memo(ToolGroupContainer) skip a group on a stream tick that did not touch it.
 */
const getGroupedMessageKey = (message: ChatMessage): string =>
  getIntrinsicMessageKey(message) ?? 'message-generated';

/**
 * Rendered by chat's ChatInterface as the scrolling transcript: the message
 * list and tool groups, the provider empty state and the load-all-history
 * overlay.
 */
function ChatMessagesPane({
  scrollContainerRef,
  programmaticScrollTopRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  isProcessing = false,
  isUserScrolledUp = false,
  showTailAffordance = false,
  onScrollToBottom,
  onReasoningAutoCollapseStart,
  revealRequest,
  hasActivityIndicator = false,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  isLoadingMoreMessages,
  hasMoreMessages,
  totalMessages,
  sessionMessagesCount,
  prependedRowCount = 0,
  visibleMessages,
  loadEarlierMessages,
  revealMessage,
  claimTranscriptJump,
  backgroundTasks,
  sendMessage,
  loadAllMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  loadAllJustFinished,
  loadAllTooLarge,
  showLoadAllOverlay,
  createDiff,
  onEditMessage,
  onForkFromMessage,
  onAskAsideFromMessage,
  isExportSelecting = false,
  selectedExportRowKeys,
  onToggleExportRows,
  onLoadFullTranscript,
  onQuoteInReply,
  onQuoteInNewSession,
  quoteDockRef,
  onOpenQuoteSource,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showOnlyFinalAnswer = false,
  selectedProject,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  const sessionId = selectedSession?.id ?? null;
  const sessionDisclosureKey = sessionId ?? 'no-session';
  const lazyRows = useLazyRowObserver(scrollContainerRef, sessionId);
  // Off by default; flipped in Settings → Diagnostics, and read through a store
  // so the panel appears without leaving the session.
  const diagnosticsEnabled = useSyncExternalStore(
    subscribeDiagnosticsEnabled,
    isDiagnosticsEnabled,
  );
  // Keyboard/composer/window resizes move the container's bottom edge; this
  // keeps the transcript rows glued to it so the content beside the input
  // follows the input instead of being clipped behind it.
  useBottomEdgeResizeCompensation(scrollContainerRef, programmaticScrollTopRef);
  // The transcript is read far more than it is scrolled, so its bar only shows
  // while it moves — including while a streaming reply drags it along.
  const autoHideScrollbarRef = useAutoHideScrollbar(scrollContainerRef);
  // Retains user ownership and visible duration across lazy row unmounts.
  const [disclosureRegistry, dispatchDisclosure] = useReducer(disclosureRegistryReducer, {
    sessionId,
    entries: {},
  });
  // Keeps a user's process disclosure choice while stream updates recompute the projection.
  const [executionDisclosureRegistry, dispatchExecutionDisclosure] = useReducer(
    executionDisclosureReducer,
    {},
  );
  const executionDisclosure = executionDisclosureRegistry[sessionDisclosureKey] ?? EMPTY_EXECUTION_DISCLOSURE;
  const reasoningPresentations = useMemo(
    () => deriveReasoningPresentations(visibleMessages, sessionId ?? 'no-session', isProcessing),
    [isProcessing, sessionId, visibleMessages],
  );

  useLayoutEffect(() => {
    dispatchDisclosure({ type: 'reset', sessionId });
    dispatchExecutionDisclosure({
      type: 'reset_session',
      sessionKey: sessionDisclosureKey,
    });
  }, [sessionDisclosureKey, sessionId]);

  useLayoutEffect(() => {
    dispatchDisclosure({
      type: 'sync',
      rows: [...reasoningPresentations.entries()].map(([message, presentation]) => ({
        key: presentation.disclosureKey,
        content: String(message.content || ''),
        isStreaming: Boolean(message.isStreaming),
        timestamp: message.timestamp,
      })),
      now: Date.now(),
    });
  }, [reasoningPresentations]);

  const handleReasoningUserOpenChange = useCallback((key: string, open: boolean) => {
    dispatchDisclosure({ type: 'user', key, open });
  }, []);
  const handleReasoningProgramOpen = useCallback((key: string) => {
    dispatchDisclosure({ type: 'program_open', key, now: Date.now() });
  }, []);
  const handleReasoningProgramCollapse = useCallback(
    (key: string) => {
      onReasoningAutoCollapseStart?.();
      dispatchDisclosure({ type: 'program_collapse', key });
    },
    [onReasoningAutoCollapseStart],
  );
  // Stable, deterministic keys for the messages rendered this pass.
  //
  // A server refresh can replace source records with equivalent new objects, so
  // object identity is not a durable React key across pagination or hydration.
  // Deriving keys from this render's ordered messages (intrinsic key,
  // disambiguated by occurrence index on collision) preserves existing DOM
  // nodes and component state when older history is prepended.
  const messageKeyMap = useMemo(
    () => buildTailAnchoredMessageKeys(visibleMessages),
    [visibleMessages],
  );

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );
  // Rows that were just prepended by "load earlier" have never been measured,
  // so their placeholders carry only an estimate. Mounting that whole page on
  // the commit which inserts it means the scroll restore measures real geometry
  // instead of correcting the estimate afterwards: the correction lands
  // 150-300px off, because the reader is already dragging and the anchor-settle
  // loop stands down on the first touchmove.
  const mountPrependedRows = prependedRowCount > 0;
  const executionProjection = useMemo(
    () =>
      deriveExecutionProcessProjection(visibleMessages, getMessageKey, {
        isProcessing,
        showOnlyFinalAnswer,
      }),
    [getMessageKey, isProcessing, showOnlyFinalAnswer, visibleMessages],
  );
  // The menu entry on an answer picks its whole turn, question included; a row
  // click picks just that row. Resolving a turn needs the rows and the
  // projection above, which change on every stream tick — held in a ref so the
  // handler passed to every row keeps its identity and memoized rows stay
  // memoized.
  const resolveExportRowsRef = useRef<(message: ChatMessage, wholeTurn: boolean) => string[]>(
    () => [],
  );
  useLayoutEffect(() => {
    resolveExportRowsRef.current = (message, wholeTurn) => {
      const key = getMessageKey(message);
      if (!wholeTurn) return [key];
      return collectTurnSelectionKeys(
        visibleMessages,
        key,
        getMessageKey,
        // The same test the render performs: a key is a run member only when
        // its group exists, so a row drawn on its own is never silently
        // excluded from turn selection.
        (memberKey) => {
          const groupKey = executionProjection.memberDisclosureKeys.get(memberKey);
          return Boolean(groupKey && executionProjection.groups.get(groupKey));
        },
      );
    };
  }, [executionProjection, getMessageKey, visibleMessages]);
  const handleSelectExportRow = useCallback((message: ChatMessage, wholeTurn: boolean) => {
    onToggleExportRows?.(resolveExportRowsRef.current(message, wholeTurn));
  }, [onToggleExportRows]);
  const userMessageAnchors = useMemo(
    () => deriveUserMessageAnchors(visibleMessages, getMessageKey),
    [getMessageKey, visibleMessages],
  );
  // Detects a provisional answer becoming process narration so the scroll
  // owner can compensate for the row disappearing into the folded run.
  const previousProcessNarrationsRef = useRef<{
    sessionId: string | null;
    initialized: boolean;
    keys: Set<string>;
  }>({ sessionId, initialized: false, keys: new Set() });
  const groupedVisibleMessages = useMemo(
    () => groupConsecutiveTools(visibleMessages),
    [visibleMessages],
  );
  const revealedMessage = useMemo(() => {
    if (!revealRequest || revealRequest.sessionId !== sessionId) return undefined;
    // Match on the row's stable key: a timestamp can name several rows (tool
    // use and its result are often stamped alike), and picking the first one
    // discloses the wrong group.
    return visibleMessages.find(
      (message) => getTranscriptMessageKey(message) === revealRequest.messageKey,
    );
  }, [revealRequest, sessionId, visibleMessages]);
  const revealedMessageKey = revealedMessage ? getMessageKey(revealedMessage) : undefined;
  const resolveExecutionDisclosure = useCallback(
    (group: { disclosureKey: string; disclosureAliases: string[] }) =>
      executionDisclosure[group.disclosureKey] ??
      group.disclosureAliases.map((key) => executionDisclosure[key]).find(Boolean),
    [executionDisclosure],
  );

  useLayoutEffect(() => {
    const previous = previousProcessNarrationsRef.current;
    const nextKeys = new Set<string>();
    executionProjection.groups.forEach((group) => {
      group.narrationKeys.forEach((key) => nextKeys.add(key));
    });
    const sameSession = previous.sessionId === sessionId;
    const absorbedNarration =
      sameSession && previous.initialized && [...nextKeys].some((key) => !previous.keys.has(key));
    previousProcessNarrationsRef.current = {
      sessionId,
      initialized: true,
      keys: nextKeys,
    };
    if (absorbedNarration && isProcessing && !isUserScrolledUp) {
      onReasoningAutoCollapseStart?.();
    }
  }, [executionProjection, isProcessing, isUserScrolledUp, onReasoningAutoCollapseStart, sessionId]);

  const revealedExecutionDisclosureKey = revealedMessageKey
    ? executionProjection.memberDisclosureKeys.get(revealedMessageKey)
    : undefined;
  // The Process Run batch that holds the revealed row, when the row is one of
  // its tools. Its disclosure is lifted, so the reveal has to open it here.
  const revealedToolDisclosureKey = useMemo(() => {
    if (!revealedMessageKey) return undefined;
    for (const item of groupedVisibleMessages) {
      if (!isToolGroupItem(item)) continue;
      const keys = item.messages.map(getMessageKey);
      if (!keys.includes(revealedMessageKey)) continue;
      const nested = keys.some((key) => executionProjection.memberDisclosureKeys.has(key));
      return nested ? processToolDisclosureKey(keys[0]!) : undefined;
    }
    return undefined;
  }, [executionProjection, getMessageKey, groupedVisibleMessages, revealedMessageKey]);

  // A reveal is the reader asking to see one row, so it opens that row's run,
  // batch and reasoning block once. Writing the open into the disclosure state
  // — rather than forcing it while rendering — is what hands the fold back:
  // after this frame the reader's own toggle wins. A new request opens again.
  const seededRevealRef = useRef<{ sessionId: string | null; requestId: number } | null>(null);
  useLayoutEffect(() => {
    if (!revealRequest || revealRequest.sessionId !== sessionId) return;
    const seeded = seededRevealRef.current;
    if (seeded?.sessionId === sessionId && seeded.requestId === revealRequest.requestId) return;
    if (!revealedMessageKey) return;
    seededRevealRef.current = { sessionId, requestId: revealRequest.requestId };
    if (revealedExecutionDisclosureKey) {
      dispatchExecutionDisclosure({
        type: 'toggle',
        sessionKey: sessionDisclosureKey,
        disclosureKey: revealedExecutionDisclosureKey,
        open: true,
      });
    }
    if (revealedToolDisclosureKey) {
      dispatchExecutionDisclosure({
        type: 'toggle',
        sessionKey: sessionDisclosureKey,
        disclosureKey: revealedToolDisclosureKey,
        open: true,
      });
    }
    const reasoningPresentation = revealedMessage
      ? reasoningPresentations.get(revealedMessage)
      : undefined;
    if (reasoningPresentation) {
      dispatchDisclosure({
        type: 'user',
        key: reasoningPresentation.disclosureKey,
        open: true,
      });
    }
  }, [
    dispatchDisclosure,
    reasoningPresentations,
    revealRequest,
    revealedExecutionDisclosureKey,
    revealedMessage,
    revealedMessageKey,
    revealedToolDisclosureKey,
    sessionDisclosureKey,
    sessionId,
  ]);

  const hasTopChrome =
    (isLoadingMoreMessages && !isLoadingAllMessages && !allMessagesLoaded) ||
    (hasMoreMessages && !isLoadingMoreMessages && !allMessagesLoaded && totalMessages > 0) ||
    (!hasMoreMessages && chatMessages.length > visibleMessages.length);

  const toggleExecutionProcess = useCallback(
    (disclosureKey: string, currentlyCollapsed: boolean) => {
      dispatchExecutionDisclosure({
        type: 'toggle',
        sessionKey: sessionDisclosureKey,
        disclosureKey,
        open: currentlyCollapsed,
      });
    },
    [sessionDisclosureKey],
  );
  const isExecutionProcessCollapsed = useCallback(
    (group: { disclosureKey: string; disclosureAliases: string[]; defaultCollapsed: boolean }) => {
      const disclosure = resolveExecutionDisclosure(group);
      return disclosure !== 'user_open' && group.defaultCollapsed;
    },
    [resolveExecutionDisclosure],
  );

  return (
    <div
      ref={autoHideScrollbarRef}
      onWheel={onWheel}
      onTouchMove={onTouchMove}
      className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 ${
        hasActivityIndicator ? 'pb-12 sm:pb-14' : 'pb-3 sm:pb-4'
      }`}
    >
      {chatMessages.length > 0 && (
        /* Stuck at 40px: the fork's full-width UserMessageStickyHeader pins
           flush at the top (roughly its first 22px) at z-20; upstream placed
           this strip at top-3, which slides it under that opaque bar. Below
           the header band both stay fully visible. The data attribute marks
           this slot as a sticky band so ExecutionProcessSummary can stack the
           pinned process title below it when both show; it keeps zero height
           while no task runs, which self-guards it. */
        <div
          data-background-tasks-band
          className="pointer-events-none sticky right-4 top-10 z-10 mb-2 flex items-start justify-between gap-2 sm:px-4"
        >
          {/* Running background work stays in view while the transcript scrolls under it. */}
          <div className="pointer-events-auto min-w-0 pl-3 sm:pl-0">
            <BackgroundTasksStrip
              messages={chatMessages}
              tasks={backgroundTasks}
              sessionId={selectedSession?.id || currentSessionId || null}
              sendMessage={sendMessage}
              onReveal={revealMessage}
              onLoadAll={loadAllMessages}
            />
          </div>
        </div>
      )}
      {/* Both the transcript and the composer shell inset 12px on phones, so the
          message column stays flush with the input box below it while leaving
          more room for the text than the 16px gutter. */}
      <div className="mx-auto w-full max-w-[62.5rem] space-y-3 px-3 sm:space-y-4 sm:px-4">
        {(isLoadingSessionMessages || isProcessing) && chatMessages.length === 0 ? (
          <div className="mt-8 text-center text-muted-foreground">
            <div className="flex items-center justify-center space-x-2">
              <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-n-gray-400" />
              <p>{t('session.loading.sessionMessages')}</p>
            </div>
          </div>
        ) : chatMessages.length === 0 ? (
          <ProviderSelectionEmptyState
            selectedSession={selectedSession}
            provider={provider}
            setProvider={setProvider}
            textareaRef={textareaRef}
            providerModels={providerModels}
            setProviderModel={setProviderModel}
            providerModelCatalog={providerModelCatalog}
            providerModelActions={providerModelActions}
            providerModelsLoading={providerModelsLoading}
            tasksEnabled={tasksEnabled}
            isTaskMasterInstalled={isTaskMasterInstalled}
            onShowAllTasks={onShowAllTasks}
            setInput={setInput}
          />
        ) : (
          <>
            {hasTopChrome && (
              <div className={TOP_CHROME_SLOT_CLASS} data-transcript-top-chrome>
                {isLoadingMoreMessages && !isLoadingAllMessages && !allMessagesLoaded ? (
                  <div className="flex items-center justify-center gap-2">
                    <div className="h-4 w-4 shrink-0 animate-spin rounded-full border-b-2 border-n-gray-400" />
                    <p className="min-w-0 truncate">{t('session.loading.olderMessages')}</p>
                  </div>
                ) : hasMoreMessages && !isLoadingMoreMessages && !allMessagesLoaded ? (
                  totalMessages > 0 && (
                    <div className="flex items-center justify-center gap-2">
                      <span className="min-w-0 truncate">
                        {t('session.messages.showingOf', {
                          shown: sessionMessagesCount,
                          total: totalMessages,
                        })}
                      </span>
                      <span className="hidden min-w-0 truncate text-xs sm:inline-block">
                        {t('session.messages.scrollToLoad')}
                      </span>
                    </div>
                  )
                ) : !hasMoreMessages && chatMessages.length > visibleMessages.length ? (
                  <div className="flex items-center justify-center gap-2">
                    {/* Everything with text here shrinks rather than wraps. The
                    sentence gives up its room first; the button labels are the
                    last resort, and the longest locales need more room for them
                    than a phone can give. */}
                    <span className="hidden min-w-0 truncate md:inline-block">
                      {t('session.messages.showingLast', {
                        count: visibleMessages.length,
                        total: chatMessages.length,
                      })}
                    </span>
                    <button
                      className="min-w-0 truncate text-blue-600 underline hover:text-blue-700"
                      onClick={loadEarlierMessages}
                    >
                      {t('session.messages.loadEarlier')}
                    </button>
                    {/* "Load all" has already fetched every row into the store;
                    the remaining history is the window's, not the server's, so
                    offering the request again would only repeat it. */}
                    {!allMessagesLoaded && (
                      <>
                        <span className="shrink-0">|</span>
                        <button
                          className="min-w-0 truncate text-blue-600 underline hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                          onClick={loadAllMessages}
                        >
                          {t('session.messages.loadAll')}
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            )}

            {/* Rendered after every bar: a zero-height sticky sibling that sits
              before the rows would otherwise take the space-y first-child slot
              from whichever bar is showing and push the rows down by that gap
              when the legacy count is the visible one. */}
            <LoadAllMessagesOverlay
              showLoadAllOverlay={showLoadAllOverlay}
              isLoadingAllMessages={isLoadingAllMessages}
              loadAllJustFinished={loadAllJustFinished}
              loadAllTooLarge={loadAllTooLarge}
              totalMessages={totalMessages}
              onLoadAllMessages={loadAllMessages}
            />
            <UserMessageStickyHeader
              anchorTexts={userMessageAnchors}
              claimJump={claimTranscriptJump}
              programmaticScrollTopRef={programmaticScrollTopRef}
            />

            {(() => {
              let prevMessage: ChatMessage | null = null;
              const rowCount = groupedVisibleMessages.length;
              return groupedVisibleMessages.map((item, index) => {
                  // Rows near the tail mount their content on first commit so the
                  // initial scroll-to-bottom measures real heights; older rows
                  // start as placeholders and mount when scrolled toward.
                  const initiallyNearViewport = index >= rowCount - INITIAL_MOUNTED_TAIL_ROWS
                    || (mountPrependedRows && index < prependedRowCount);

                  if (isToolGroupItem(item)) {
                    const groupPrevMessage = prevMessage;
                    prevMessage = item.messages[item.messages.length - 1] || prevMessage;
                    const itemMessageKeys = item.messages.map(getMessageKey);
                    const executionDisclosureKey = itemMessageKeys
                      .map((key) => executionProjection.memberDisclosureKeys.get(key))
                      .find(Boolean);
                    const executionGroup = executionDisclosureKey
                      ? executionProjection.groups.get(executionDisclosureKey)
                      : undefined;
                    const isProcessCollapsed = Boolean(
                      executionGroup && isExecutionProcessCollapsed(executionGroup),
                    );
                    // A failed tool folds with the run; only a provider error
                    // banner or a card the turn is blocked on stays outside.
                    const hasKeepVisibleMember = Boolean(
                      executionGroup && itemMessageKeys.some((key) => executionGroup.keepVisibleKeys.has(key)),
                    );
                    const shouldHideProcessItem = isProcessCollapsed && !hasKeepVisibleMember;
                    // A process-run batch keeps up to three calls flat; only a
                    // longer one gets its own disclosure row.
                    const toolCollapseAbove = executionGroup
                      ? PROCESS_RUN_TOOL_COLLAPSE_ABOVE
                      : undefined;
                    const toolDisclosureKey = executionGroup
                      ? processToolDisclosureKey(itemMessageKeys[0]!)
                      : undefined;
                    const toolDisclosure = toolDisclosureKey
                      ? executionDisclosure[toolDisclosureKey]
                      : undefined;
                    const processEndKey = executionGroup
                      ? [...executionGroup.memberKeys].at(-1)
                      : undefined;

                    return (
                      <Fragment key={`tool-group-${getMessageKey(item.messages[0])}`}>
                        {executionGroup?.firstMemberKey === itemMessageKeys[0] && (
                          <ExecutionProcessSummary
                            collapsed={isProcessCollapsed}
                            activity={executionGroup.activity}
                            isActiveRun={executionGroup.isActiveRun}
                            isWindowTruncated={executionGroup.isWindowTruncated}
                            labelKind={executionGroup.labelKind}
                            narrationCount={executionGroup.narrationKeys.size}
                            provider={provider}
                            processEndKey={executionGroup.disclosureKey}
                            toolCount={executionGroup.toolCount}
                            thinkingCount={executionGroup.thinkingCount}
                            failureCount={executionGroup.failureCount}
                            onToggle={() => toggleExecutionProcess(executionGroup.disclosureKey, isProcessCollapsed)}
                          />
                        )}
                        <LazyMessageRow
                          lazyRows={lazyRows}
                          rowKey={`${sessionId ?? 'no-session'}:tool-group:${getMessageKey(item.messages[0])}`}
                          timestamp={item.timestamp}
                          initiallyNearViewport={initiallyNearViewport}
                          estimatedHeight={estimateToolGroupRowHeight(item.messages, toolCollapseAbove)}
                          isProcessCollapsed={shouldHideProcessItem}
                          programmaticScrollTopRef={programmaticScrollTopRef}
                        >
                          <ToolGroupContainer
                            group={item}
                            collapseAbove={toolCollapseAbove}
                            hidesProcessIdentity={Boolean(executionGroup)}
                            expanded={executionGroup ? toolDisclosure === 'user_open' : undefined}
                            onExpandedChange={
                              toolDisclosureKey
                                ? (open) =>
                                    dispatchExecutionDisclosure({
                                      type: 'toggle',
                                      sessionKey: sessionDisclosureKey,
                                      disclosureKey: toolDisclosureKey,
                                      open,
                                    })
                                : undefined
                            }
                            prevMessage={groupPrevMessage}
                            createDiff={createDiff}
                            getMessageKey={getGroupedMessageKey}
                            onFileOpen={onFileOpen}
                            onShowSettings={onShowSettings}
                            onGrantToolPermission={onGrantToolPermission}
                            selectedProject={selectedProject}
                            provider={provider}
                            revealRequestId={
                              revealedMessageKey && itemMessageKeys.includes(revealedMessageKey)
                                ? revealRequest?.requestId
                                : undefined
                            }
                          />
                        </LazyMessageRow>
                        {processEndKey && itemMessageKeys.includes(processEndKey) && (
                          <div data-execution-process-end={executionGroup?.disclosureKey} aria-hidden="true" />
                        )}
                      </Fragment>
                    );
                  }

                  const messagePrevMessage = prevMessage;
                  prevMessage = item;
                  const reasoningPresentation = reasoningPresentations.get(item);
                  const reasoningDisclosureState =
                    reasoningPresentation && disclosureRegistry.sessionId === sessionId
                      ? resolveReasoningDisclosureState(
                          disclosureRegistry,
                          reasoningPresentation.disclosureKey,
                          String(item.content || ''),
                        )
                      : undefined;
                  const messageKey = getMessageKey(item);
                  // Only the reply this client just measured carries a duration;
                  // every other row looks up nothing and shows nothing.
                  const turnDurationMs = sessionId && typeof item.id === 'string'
                    ? getTurnDuration(sessionId, item.id)
                    : undefined;
                  const executionDisclosureKey = executionProjection.memberDisclosureKeys.get(messageKey);
                  const executionGroup = executionDisclosureKey
                    ? executionProjection.groups.get(executionDisclosureKey)
                    : undefined;
                  const isProcessCollapsed = Boolean(
                    executionGroup && isExecutionProcessCollapsed(executionGroup),
                  );
                  const shouldHideProcessItem = Boolean(
                    executionGroup && isProcessCollapsed && !executionGroup.keepVisibleKeys.has(messageKey),
                  );
                  const isUserAnchor = item.type === 'user' && userMessageAnchors.has(messageKey);

                  return (
                    <Fragment key={messageKey}>
                      {executionGroup?.firstMemberKey === messageKey && (
                        <ExecutionProcessSummary
                          collapsed={isProcessCollapsed}
                          activity={executionGroup.activity}
                          isActiveRun={executionGroup.isActiveRun}
                          isWindowTruncated={executionGroup.isWindowTruncated}
                          labelKind={executionGroup.labelKind}
                          narrationCount={executionGroup.narrationKeys.size}
                          provider={provider}
                          processEndKey={executionGroup.disclosureKey}
                          toolCount={executionGroup.toolCount}
                          thinkingCount={executionGroup.thinkingCount}
                          failureCount={executionGroup.failureCount}
                          onToggle={() => toggleExecutionProcess(executionGroup.disclosureKey, isProcessCollapsed)}
                        />
                      )}
                      <LazyMessageRow
                        lazyRows={lazyRows}
                        rowKey={`${sessionId ?? 'no-session'}:${messageKey}`}
                        timestamp={item.timestamp}
                        initiallyNearViewport={initiallyNearViewport}
                        estimatedHeight={estimateMessageRowHeight(item)}
                        isProcessCollapsed={shouldHideProcessItem}
                        dataAnchor={isUserAnchor ? messageKey : undefined}
                        programmaticScrollTopRef={programmaticScrollTopRef}
                      >
                        <MessageComponent
                          message={item}
                          prevMessage={messagePrevMessage}
                          createDiff={createDiff}
                          onFileOpen={onFileOpen}
                          onShowSettings={onShowSettings}
                          onGrantToolPermission={onGrantToolPermission}
                          selectedProject={selectedProject}
                          provider={provider}
                          reasoningPresentation={reasoningPresentation}
                          reasoningDisclosureState={reasoningDisclosureState}
                          isProcessRunMember={Boolean(executionGroup)}
                          hidesProcessIdentity={Boolean(executionGroup && item.type === 'assistant')}
                          suppressReasoningAutoCollapse={isUserScrolledUp}
                          onReasoningUserOpenChange={handleReasoningUserOpenChange}
                          onReasoningProgramOpen={handleReasoningProgramOpen}
                          onReasoningProgramCollapse={handleReasoningProgramCollapse}
                          onEditMessage={onEditMessage}
                          onForkFromMessage={onForkFromMessage}
                          onAskAsideFromMessage={onAskAsideFromMessage}
                          onOpenQuoteSource={onOpenQuoteSource}
                          isExportSelecting={isExportSelecting}
                          isExportSelected={Boolean(selectedExportRowKeys?.has(messageKey))}
                          onSelectExportRow={handleSelectExportRow}
                          turnDurationMs={turnDurationMs}
                        />
                      </LazyMessageRow>
                      {executionGroup && [...executionGroup.memberKeys].at(-1) === messageKey && (
                        <div data-execution-process-end={executionGroup.disclosureKey} aria-hidden="true" />
                      )}
                    </Fragment>
                  );
              });
            })()}
          </>
        )}
      </div>
      {/* The tail affordance is laid out inside the scroller on purpose: iOS
          spends a touch on the transcript on braking its own coast, but only
          when the touch hit-tests into the scrolling content. As a sibling
          above the composer it received the touch and answered it while the
          coast carried the view away from the jump anyway. Zero height and
          absolute placement keep it out of the transcript's geometry; when the
          pane is at its static end it is not rendered at all. */}
      {showTailAffordance && !isExportSelecting && chatMessages.length > 0 && (
        <div data-transcript-tail-affordance className="pointer-events-none sticky bottom-0 z-20 h-0">
          <div className="absolute inset-x-0 bottom-11 flex justify-center">
            <ScrollToBottomAffordance
              isThinking={hasActivityIndicator}
              onScrollToBottom={onScrollToBottom}
            />
          </div>
        </div>
      )}
      {diagnosticsEnabled && (
        <Suspense fallback={null}>
          <ScrollDiagnosticsPanel containerRef={scrollContainerRef} />
        </Suspense>
      )}
      <QuoteSelectionMenu
        containerRef={scrollContainerRef}
        dockContainerRef={quoteDockRef}
        onQuoteInReply={onQuoteInReply}
        onQuoteInNewSession={onQuoteInNewSession}
      />
    </div>
  );
}

export default memo(ChatMessagesPane);
