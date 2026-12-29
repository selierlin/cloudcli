import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useTasksSettings } from '@/modules/task-master';
import { useAuth } from '@/modules/auth';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { api } from '@/shared/api';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { afterNextPaint, getSessionTitle, isImeKeyEvent } from '@/shared/utils';
import { readDraftText, writeDraftText } from '@/shared/chatDrafts';
import type {
  ChatMessage,
  PendingPermissionRequest,
  LLMProvider,
  Project,
  ProjectSession,
  OutlineJumpTarget,
  QuoteReference,
  SessionEstablishedContext,
  SessionNavigationOptions,
} from '@/shared/types';
import { appendQuoteToDraft, buildQuoteBlock, setPendingQuoteJump } from '@/modules/chat/utils/quoteReply';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { usePermissionModeCopy } from '@/shared/hooks/usePermissionModeCopy';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { createStreamingBufferRegistry } from '@/modules/chat/utils/streamingBufferRegistry';
import type { StreamingBufferRegistry } from '@/modules/chat/utils/streamingBufferRegistry';
import { createRevealPacer } from '@/modules/chat/utils/revealPacer';
import type { RevealPacer } from '@/modules/chat/utils/revealPacer';
import { getChatProviderLabel } from '@/modules/chat/utils/chatProviderLabel';
import { forkFailureMessageKey } from '@/modules/chat/utils/forkFailureMessage';
import { buildChatSendOptions } from '@/modules/chat/utils/sendOptions';
import { useBtwSession } from '@/modules/chat/hooks/useBtwSession';
import type { BtwAnchorRequest } from '@/modules/chat/hooks/useBtwSession';
import { useBtwRestore } from '@/modules/chat/hooks/useBtwRestore';
import { resolveSideAskDockedWidth, useSideAskPlacement } from '@/modules/chat/hooks/useSideAskPlacement';
import BtwDrawer from '@/modules/chat/btw/BtwDrawer';
import { downloadTranscriptExport } from '@/modules/chat/utils/chatExport';
import type { PartialExportFormat } from '@/modules/chat/utils/chatExport';
import { buildTailAnchoredMessageKeys, getTranscriptMessageKey } from '@/modules/chat/utils/messageKeys';
import { collectSelectedMessages } from '@/modules/chat/utils/transcriptSelection';
import { countVisibleTranscriptMessages } from '@/modules/chat/utils/executionProcess';
import { useEscapeToAbortSession } from '@/modules/chat/hooks/useEscapeToAbortSession';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { BackgroundTasksStrip } from '@/modules/chat/composer/BackgroundTasksStrip';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import TranscriptSelectionBar from '@/modules/chat/TranscriptSelectionBar';
import ShareTranscriptDialog from '@/modules/chat/ShareTranscriptDialog';

type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  /** The session id the route names, when it names one; see `routeSessionId` on the composer. */
  routeSessionId?: string | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  /** Opens a blank new session in a project, as the sidebar's New Session does. */
  onStartNewSession?: (project: Project) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onSessionForked?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showOnlyFinalAnswer?: boolean;
  sendByCtrlEnter?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  onTaskClick?: (...args: unknown[]) => void;
  onShowAllTasks?: (() => void) | null;
  /** Reports the message a transcript jump landed on, for the quick-settings outline marker. */
  onJumpLanded?: (target: OutlineJumpTarget) => void;
};

const REASONING_COLLAPSE_FOLLOW_MS = 350;

/**
 * Shared empty turn selection. A selection made in another session reads as
 * this set, so the bar disappears without an effect rewriting state after the
 * new transcript has painted. Never mutated.
 */
const EMPTY_EXPORT_ROW_KEYS: Set<string> = new Set();

/** Stable empty transcript for a drawer that has not forked yet. Never mutated. */
const EMPTY_CHAT_MESSAGES: ChatMessage[] = [];

/**
 * True when a keyboard event originated inside the side-question drawer.
 *
 * Used only by the Escape handler below, which has to leave the drawer's own
 * Escape alone while still aborting the watched turn for presses outside it.
 */
function isInsideSideAskDrawer(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-slot="btw-drawer"]') !== null;
}

const SIDE_ASK_EXPANDED_STORAGE_KEY = 'sideAskDrawerExpanded';

/** Reads the drawer's expanded preference; storage may be unavailable (private mode, quota). */
function readStoredSideAskExpanded(): boolean {
  try {
    return window.localStorage.getItem(SIDE_ASK_EXPANDED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Persists the drawer's expanded preference; a failed write only stops it surviving a reload. */
function writeStoredSideAskExpanded(expanded: boolean): void {
  try {
    window.localStorage.setItem(SIDE_ASK_EXPANDED_STORAGE_KEY, String(expanded));
  } catch {
    // Storage unavailable — the drawer just stops remembering the width.
  }
}

/** Resolves the provider name shown in chat empty states and composer hints. */
/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; it owns the session, provider, realtime and
 * composer state that ChatMessagesPane and ChatComposer render.
 */
function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  routeSessionId = null,
  ws,
  sendMessage,
  onFileOpen,
  onNavigateToSession,
  onStartNewSession,
  onSessionEstablished,
  onSessionForked,
  onShowSettings,
  showOnlyFinalAnswer,
  sendByCtrlEnter,
  externalMessageUpdate,
  newSessionTrigger,
  onShowAllTasks,
  onJumpLanded,
}: ChatInterfaceProps) {
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe, isConnected } = useWebSocket();
  const { user } = useAuth();
  const { t } = useTranslation('chat');
  const processingSessions = useProcessingSessions();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
    markSessionBackground: onSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();

  const sessionStore = useSessionStore();
  // Latest store handle for the streaming buffer's flush callback. Kept current
  // in an effect so the callback never captures a stale `sessionStore` while
  // the registry itself is created once for the pane's lifetime.
  const sessionStoreRef = useRef(sessionStore);
  useEffect(() => {
    sessionStoreRef.current = sessionStore;
  }, [sessionStore]);
  const visibleStreamingSessionIdRef = useRef<string | null>(
    isActive ? selectedSession?.id ?? null : null,
  );
  // The side-question copy is visible in its own drawer even though it is not
  // the selected conversation; treating it as visible gives it the same
  // foreground streaming cadence instead of the 5 Hz background one.
  const sideAskStreamingSessionIdRef = useRef<string | null>(null);
  const publishStreamingBatch = useCallback<Parameters<typeof createStreamingBufferRegistry>[0]>(
    (sessionId, updates, provider) => {
      sessionStoreRef.current.updateStreamingBatch(sessionId, updates, provider);
    },
    [],
  );
  const isStreamingSessionVisible = useCallback(
    (sessionId: string) => (
      visibleStreamingSessionIdRef.current === sessionId
      || sideAskStreamingSessionIdRef.current === sessionId
    ),
    [],
  );
  // Session-keyed streaming buffer. The lazy initializer runs exactly once, so
  // a single registry backs every render.
  const [streamBuffers] = useState<StreamingBufferRegistry>(() =>
    createStreamingBufferRegistry(publishStreamingBatch, isStreamingSessionVisible));
  // Session-keyed reveal pacer for whole-segment providers (Codex / DSH):
  // same publish channel and visibility as the registry, so their prose plays
  // through identical streaming rows and shares the teardown paths.
  const [revealPacer] = useState<RevealPacer>(() =>
    createRevealPacer(publishStreamingBatch, isStreamingSessionVisible));
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());
  /** Wrapper around the composer, made inert while the reader picks rows. */
  const composerShellRef = useRef<HTMLDivElement | null>(null);
  /** Positioning wrapper above the composer where floating chat toolbars dock. */
  const composerDockRef = useRef<HTMLDivElement | null>(null);

  const {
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
    showTailAffordance,
    tokenBudget,
    setTokenBudget,
    applyTokenBudget,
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
  } = useChatSessionState({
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
  });

  const handleReasoningAutoCollapseStart = useCallback(() => {
    followTranscriptLayout(REASONING_COLLAPSE_FOLLOW_MS);
  }, [followTranscriptLayout]);

  const visibleStreamingSessionId = isActive
    ? selectedSession?.id || currentSessionId || null
    : null;
  useLayoutEffect(() => {
    const previousSessionId = visibleStreamingSessionIdRef.current;
    visibleStreamingSessionIdRef.current = visibleStreamingSessionId;

    // Cancel any foreground schedule owned by the session that just became
    // hidden, then publish the newly visible session before its first paint.
    if (previousSessionId && previousSessionId !== visibleStreamingSessionId) {
      streamBuffers.flushNow(previousSessionId);
      revealPacer.flushNow(previousSessionId);
    }
    if (visibleStreamingSessionId) {
      streamBuffers.flushNow(visibleStreamingSessionId);
      revealPacer.flushNow(visibleStreamingSessionId);
    }
  }, [streamBuffers, revealPacer, visibleStreamingSessionId]);
  const {
    provider,
    setProvider,
    providerModels,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    seedSessionSelection,
    savesPickOnSession,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
    supportsSideQuestions,
    supportsSteering,
    supportsContextClearing,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
    newSessionTrigger,
    currentSessionId,
  });

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    seedSessionSelection({
      provider: context.provider,
      sessionId,
      selection: context.selection,
      projectPath: context.project.fullPath,
      newSessionTrigger: context.newSessionTrigger,
    });
    setCurrentSessionId(sessionId);
    onSessionEstablished?.(sessionId, context);
    onNavigateToSession?.(sessionId);
  }, [seedSessionSelection, setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const [clearContextConfirmOpen, setClearContextConfirmOpen] = useState(false);

  /**
   * Clears the open session's context: the conversation stays on screen, with
   * a divider where the clear happened, and the next message starts fresh.
   */
  const handleClearContext = useCallback(async () => {
    const sessionId = selectedSession?.id || currentSessionId;
    if (routeSessionId && routeSessionId !== sessionId) return;
    if (!supportsContextClearing) {
      addMessage({ type: 'assistant', content: t('misc.clearContextUnsupported'), timestamp: Date.now() });
      return;
    }
    // A chat that has not sent its first message has no context yet.
    if (!sessionId) {
      addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
      return;
    }

    try {
      const response = await api.clearSessionContext(sessionId);
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      }
      if (!payload?.data?.cleared) {
        addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
        return;
      }
      // The counter described the context that was just left behind.
      setTokenBudget(null);
      // Brings in the divider the server now ends the history with.
      await requestLatestMessages(sessionId, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addMessage({ type: 'error', content: t('misc.clearContextFailed', { message }), timestamp: Date.now() });
    }
  }, [addMessage, currentSessionId, requestLatestMessages, routeSessionId, selectedSession?.id, setTokenBudget, supportsContextClearing, t]);

  // The button asks first: unlike a typed `/clear`, a click can be a slip.
  const handleClearContextClick = useCallback(() => {
    setClearContextConfirmOpen(true);
  }, []);

  const {
    input,
    setInput,
    submitDraftAction,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    removeAttachment,
    uploadVersion,
    getAttachmentUpload,
    isUploadingAttachments,
    isSubmitting,
    attachmentRejections,
    dismissAttachmentRejections,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    handleSendMenuChoice,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    queuedDraft,
    editQueuedDraft,
    deleteQueuedDraft,
    pendingSteers,
    handleSteerOutcome,
    handleVoiceTranscript,
    handleQuickReplySend,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    hasInput,
    onClearInput,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    newSessionTrigger,
    provider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    processingSessions,
    canAbortSession,
    tokenBudget,
    sendMessage,
    isConnected,
    sendByCtrlEnter,
    supportsSteering,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onFileOpen,
    onShowSettings,
    scrollToLatest,
    onClearContext: handleClearContext,
    addMessage,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
    supportsSideQuestions,
    routeSessionId,
  });

  /* ---------------------------------------------------------------- */
  /*  Side question (btw)                                              */
  /* ---------------------------------------------------------------- */

  // Whether the drawer is on screen. Independent of `btw.sessionId`: the drawer
  // opens first, and the first question is what creates the hidden copy.
  const [sideAskOpen, setSideAskOpen] = useState(false);
  // The message an explicit "ask from here" picked; null lets the server use
  // the conversation's latest user message at send time.
  const [sideAskAnchor, setSideAskAnchor] = useState<BtwAnchorRequest>(null);
  // Tool prompts belonging to the copy. Kept apart from the viewed
  // conversation's list so neither surface shows the other's requests.
  const [sideAskPermissionRequests, setSideAskPermissionRequests] = useState<PendingPermissionRequest[]>([]);
  // Set when the reader tucks the drawer away to work in the main conversation
  // again. Available in every layout: on a phone the full-width sheet would
  // otherwise keep the main composer out of reach for as long as the branch
  // lives, and a docked panel still costs 420px the reader may not want to pay.
  const [sideAskMinimized, setSideAskMinimized] = useState(false);
  // Whether the reader widened the docked drawer to read long answers. A
  // reading preference persisted across reloads; a full-width sheet ignores it.
  const [sideAskExpanded, setSideAskExpanded] = useState<boolean>(readStoredSideAskExpanded);
  // True when this drawer came back from a reload without its earliest turns.
  // Only the restored drawer can say so, so it is cleared with every teardown.
  const [sideAskRestoredPartial, setSideAskRestoredPartial] = useState(false);
  // Whether the drawer sits beside the transcript or floats over it, decided by
  // the chat column's own width rather than the viewport's — the sidebar can be
  // dragged and the editor can take half the page.
  const sideAskLayout = useSideAskPlacement();

  const sideAskSourceSessionId = currentSessionId || selectedSession?.id || null;
  // The inline side-question shortcut (Option/Alt+Enter) still works while D17
  // hides the send menu's own row; name it in the composer hint and /help once
  // the provider supports it and there is a session to ask on.
  const sideQuestionShortcutAvailable = supportsSideQuestions && Boolean(selectedSession?.id || currentSessionId);

  // Same builder the main composer uses, fed the values it currently sends
  // with: the drawer must not be able to run under a different permission mode
  // (or model/effort) than the conversation it branched from.
  const buildSideAskOptions = useCallback((text: string) => buildChatSendOptions({
    provider,
    model: currentProviderModel,
    effort: currentProviderEffort,
    permissionMode,
    resolvePermissionModeForProvider,
    selectedSession,
  }, text), [
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
  ]);

  const btw = useBtwSession({
    sourceSessionId: sideAskSourceSessionId,
    provider,
    anchor: sideAskAnchor,
    sendMessage,
    sessionStore,
    buildOptions: buildSideAskOptions,
  });

  // Read straight from the activity map so a frame that changes this copy's
  // state re-renders the drawer, exactly as the viewed conversation does.
  const sideAskActivity = btw.sessionId ? processingSessions.get(btw.sessionId) : undefined;
  const sideAskProcessing = Boolean(sideAskActivity && !sideAskActivity.background);
  const sideAskCanAbort = sideAskProcessing && Boolean(sideAskActivity?.canInterrupt);
  sideAskStreamingSessionIdRef.current = btw.sessionId;

  // Read on every render rather than memoized: the store mutates its slot in
  // place, so a memo on the session id alone would freeze the transcript.
  const sideAskMessages = btw.sessionId
    ? normalizedToChatMessages(sessionStore.getMessages(btw.sessionId))
    : EMPTY_CHAT_MESSAGES;

  // Brings the drawer back after a reload: the copy is a hidden session whose
  // id lives only in React state, so a refresh would otherwise strand it (and
  // its transcript) until the sweep collects it. Auth and the socket are both
  // prerequisites — a reload resolves them asynchronously, after the first
  // render — and the snapshot only applies to the conversation it came from.
  const handleBtwRestored = useCallback(({ anchor, minimized, truncated }: {
    anchor: BtwAnchorRequest;
    minimized: boolean;
    truncated: boolean;
  }) => {
    setSideAskAnchor(anchor);
    setSideAskMinimized(minimized);
    setSideAskRestoredPartial(truncated);
    setSideAskOpen(true);
  }, []);

  const { handleSubscribeAck: handleBtwSubscribeAck } = useBtwRestore({
    btw,
    sessionStore,
    lastSeqRef,
    streamBuffers,
    sendMessage,
    processing: sideAskProcessing,
    // The same value the fork was created from: a brand-new conversation has
    // no `selectedSession` yet, and its copy is keyed by `currentSessionId`.
    sourceSessionId: sideAskSourceSessionId,
    anchor: sideAskAnchor,
    minimized: sideAskMinimized,
    isAuthReady: Boolean(user),
    isConnected,
    onRestored: handleBtwRestored,
  });

  const handleToggleSideAskExpanded = useCallback(() => {
    const next = !sideAskExpanded;
    setSideAskExpanded(next);
    writeStoredSideAskExpanded(next);
  }, [sideAskExpanded]);

  const handleSideAskClose = useCallback(async () => {
    const closed = await btw.close();
    if (!closed) {
      // The copy is still doing something or the request failed: the drawer
      // stays up with its retry, so the reader never loses the only control.
      return;
    }
    setSideAskOpen(false);
    setSideAskAnchor(null);
    setSideAskPermissionRequests([]);
    setSideAskMinimized(false);
    setSideAskRestoredPartial(false);
  }, [btw]);

  // The copy was reclaimed server-side (an idle sweep or a restart). The drawer
  // stays open on its empty state so the reader can ask again, and the pending
  // tool approvals for a branch that no longer exists are dropped.
  const forgetLostBtwSession = btw.handleSessionLost;
  const handleSideAskGone = useCallback(() => {
    forgetLostBtwSession();
    setSideAskPermissionRequests([]);
  }, [forgetLostBtwSession]);

  // The drawer's "start over": discard the copy and fork a fresh one at the
  // same cut point. Clearing the anchor here would quietly widen the context to
  // the newest message, and the reader would have to re-open the drawer from
  // the row they picked to get their branch back.
  const handleSideAskRefork = useCallback(async () => {
    const closed = await btw.refork();
    if (!closed) {
      return;
    }
    setSideAskPermissionRequests([]);
    // A fresh branch has its whole transcript again.
    setSideAskRestoredPartial(false);
  }, [btw]);

  const handleSideAskPromote = useCallback(async () => {
    const promotedSessionId = await btw.promote();
    if (!promotedSessionId) {
      return;
    }
    setSideAskOpen(false);
    setSideAskAnchor(null);
    setSideAskPermissionRequests([]);
    setSideAskMinimized(false);
    setSideAskRestoredPartial(false);
    const promotedProvider = selectedSession?.__provider;
    if (promotedProvider && selectedProject) {
      // The conversations feed does not receive `session_upserted`, so the new
      // visible row is bridged the same way a formal fork is. It is a fork of
      // the session the aside was asked beside, so that row carries the same
      // "derived from" reference the server will return on the next refetch.
      onSessionForked?.(promotedSessionId, {
        provider: promotedProvider,
        project: selectedProject,
        parentSessionId: selectedSession?.id ?? null,
        parentTitle: selectedSession?.title || selectedSession?.summary || selectedSession?.name || null,
      });
    }
    onNavigateToSession?.(promotedSessionId);
  }, [
    btw,
    onNavigateToSession,
    onSessionForked,
    selectedProject,
    selectedSession?.__provider,
    selectedSession?.id,
    selectedSession?.title,
    selectedSession?.summary,
    selectedSession?.name,
  ]);

  const handleSideAskPermissionDecision = useCallback((
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => {
    const ids = (Array.isArray(requestIds) ? requestIds : [requestIds]).filter(Boolean);
    if (ids.length === 0) {
      return;
    }
    ids.forEach((requestId) => {
      sendMessage({
        type: 'chat.permission-response',
        requestId,
        allow: Boolean(decision?.allow),
        updatedInput: decision?.updatedInput,
        message: decision?.message,
        rememberEntry: decision?.rememberEntry,
      });
    });
    setSideAskPermissionRequests((previous) =>
      previous.filter((request) => !ids.includes(request.requestId)));
  }, [sendMessage]);

  // A message-level entry always branches from that message. Asking again while
  // the drawer is open replaces the copy rather than stacking a second one.
  const handleSideAskFromMessage = useCallback(async (message: ChatMessage) => {
    const nextAnchor: BtwAnchorRequest = {
      forkAnchorId: message.forkAnchorId,
      messageId: message.id,
    };
    if (btw.sessionId) {
      const closed = await btw.refork();
      if (!closed) {
        return;
      }
      setSideAskPermissionRequests([]);
    }
    // A notice from the previous copy (e.g. one the server reclaimed while the
    // drawer was closed) must not sit above the branch about to open.
    btw.clearCreateError();
    setSideAskAnchor(nextAnchor);
    setSideAskOpen(true);
    setSideAskMinimized(false);
    setSideAskRestoredPartial(false);
  }, [btw]);

  // The cut point, resolved against the transcript the reader can see: the
  // server answers with a display id only after the fork exists.
  const sideAskAnchorLabel = useMemo(() => {
    // The server moves the cut to the end of the requested row's turn, so its
    // answer names the real boundary; the request is the fallback until the
    // copy exists.
    const messageId = btw.anchorInfo?.anchorMessageId ?? sideAskAnchor?.messageId ?? null;
    if (!messageId) {
      return null;
    }
    const index = chatMessages.findIndex((message) => message.id === messageId);
    return index >= 0 ? t('sideAsk.anchorAt', { index: index + 1 }) : null;
  }, [btw.anchorInfo?.anchorMessageId, chatMessages, sideAskAnchor?.messageId, t]);

  // Providers that can only cut at a coarser boundary say so, because "why can
  // it not see my last message" is otherwise read as a bug.
  const sideAskAnchorNotice = btw.anchorInfo?.anchorDegraded
    ? (provider === 'codex'
      ? t('sideAsk.anchorDegradedCodex')
      : provider === 'zcode'
        ? t('sideAsk.anchorDegradedZcode')
        : null)
    : null;

  // Named through the same module as the composer menu and settings, so this
  // header cannot reintroduce a second word for the same mode.
  const permissionModeCopy = usePermissionModeCopy(provider, permissionMode);

  const sideAskPermissionModeLabel = t('sideAsk.permissionMode', {
    mode: permissionModeCopy.label,
  });

  // The branch's own model, not the composer's: the composer follows whichever
  // conversation is selected, and this branch keeps answering on the model it
  // forked from.
  const sideAskModelLabel = btw.runParams
    ? t('sideAsk.model', { model: btw.runParams.model })
    : null;

  // On WebSocket reconnect, request a bounded persisted-tail sync (deferred
  // while Chat is hidden), then re-subscribe — the
  // `chat_subscribed` ack restores or clears the activity indicator, replays
  // missed live events, and re-attaches a still-running stream to this socket.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    await requestLatestMessages(selectedSession.id, isActive);
    statusCheckSentAtRef.current.set(selectedSession.id, Date.now());

    // The aside copy holds its own subscription, and a subscription does not
    // survive the socket. Re-subscribing it here keeps a live drawer streaming
    // after a blip and is also what tells the server the copy still has a
    // watcher, so its idle reclaim never fires under an open drawer.
    const asideSessionId = sideAskStreamingSessionIdRef.current;
    const sessionIds = asideSessionId && asideSessionId !== selectedSession.id
      ? [selectedSession.id, asideSessionId]
      : [selectedSession.id];

    sendMessage({
      type: 'chat.subscribe',
      sessions: sessionIds.map((sessionId) => ({
        sessionId,
        lastSeq: lastSeqRef.current.get(sessionId) ?? 0,
      })),
    });
  }, [isActive, requestLatestMessages, selectedProject, selectedSession, sendMessage]);

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    // Merged rather than overwritten: a zero the server reports mid-turn must
    // not erase the reading the stream already published.
    setTokenBudget: applyTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamBuffers,
    revealPacer,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect: handleWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
    sideAskSessionId: btw.sessionId,
    setSideAskPermissionRequests,
    onSideAskSessionGone: handleSideAskGone,
    // The ack of a restored copy's subscribe says whether the turn that was
    // generating before the reload is still going.
    onSideAskSubscribed: handleBtwSubscribeAck,
    onSessionProcessingFromFrame: onSessionProcessing,
    onSteerOutcome: handleSteerOutcome,
  });

  // Puts the caret under a quote that was just handed to the composer. The
  // quote may not be in the textarea yet — one taken to a new session arrives
  // with that session's draft, a few renders later — so this waits for it,
  // and gives up rather than focus a composer that never received it.
  const focusComposerAfterQuote = useCallback((quoteBlock: string) => {
    // Focused at once as well, while the tap that asked for the quote is still
    // being handled: a phone only raises its keyboard for a focus made then.
    textareaRef.current?.focus({ preventScroll: true });
    let framesLeft = 30;
    const focusWhenQuoted = () => {
      const textarea = textareaRef.current;
      if (textarea && textarea.value.includes(quoteBlock)) {
        textarea.focus();
        const caretPosition = textarea.value.length;
        textarea.setSelectionRange(caretPosition, caretPosition);
        textarea.scrollTop = textarea.scrollHeight;
        return;
      }
      framesLeft -= 1;
      if (framesLeft > 0) {
        window.requestAnimationFrame(focusWhenQuoted);
      }
    };
    window.requestAnimationFrame(focusWhenQuoted);
  }, [textareaRef]);

  /** Quotes text selected in a reply into this session's composer, ready to be answered. */
  const handleQuoteInReply = useCallback((selectedText: string) => {
    const quoteBlock = buildQuoteBlock(selectedText);
    setInput((previous) => appendQuoteToDraft(previous, quoteBlock));
    focusComposerAfterQuote(quoteBlock);
  }, [focusComposerAfterQuote, setInput]);

  const quoteSourceSessionId = selectedSession?.id || currentSessionId;
  const quoteSourceTitle = selectedSession?.summary || selectedSession?.title;
  /**
   * Opens a new session in this project with the selected text quoted in its
   * composer. The quote is written to the new chat's draft first, so it is
   * what the composer shows when it gets there, and it names this session so
   * the new one can lead back to the reply.
   */
  const handleQuoteInNewSession = useCallback((selectedText: string) => {
    if (!selectedProject || !onStartNewSession) return;
    const quoteBlock = buildQuoteBlock(selectedText, quoteSourceSessionId ? {
      sessionId: quoteSourceSessionId,
      title: quoteSourceTitle || t('quote.untitledSource'),
    } : undefined);
    // An edit of a sent message belongs to the session being left. Kept, it
    // would turn the new session's first send into an edit of a message that
    // session does not have, which the server refuses after the composer has
    // already let go of the text.
    if (editingAnchorId) {
      cancelEditMessage();
    }
    // A chat that has not been sent yet keeps its draft under its project.
    const newChatDraftScope = `project:${selectedProject.projectId}`;
    writeDraftText(newChatDraftScope, appendQuoteToDraft(readDraftText(newChatDraftScope), quoteBlock));
    onStartNewSession(selectedProject);
    focusComposerAfterQuote(quoteBlock);
  }, [
    cancelEditMessage,
    editingAnchorId,
    focusComposerAfterQuote,
    onStartNewSession,
    quoteSourceSessionId,
    quoteSourceTitle,
    selectedProject,
    t,
  ]);

  /**
   * Goes to the reply a quote in a sent message was taken from: a scroll when
   * it was said in this session, a switch to its own session — which scrolls
   * once it has loaded — when the quote names another one.
   */
  const handleOpenQuoteSource = useCallback((reference: QuoteReference, message: ChatMessage) => {
    if (reference.sessionId && reference.sessionId !== quoteSourceSessionId) {
      if (reference.quote) {
        setPendingQuoteJump(reference.sessionId, { quote: reference.quote, quotedAt: message.timestamp });
      }
      onNavigateToSession?.(reference.sessionId);
      return;
    }
    if (reference.quote) {
      revealQuoteSource(reference.quote, message.timestamp);
    }
  }, [onNavigateToSession, quoteSourceSessionId, revealQuoteSource]);

  useEscapeToAbortSession({
    canAbortSession,
    onAbortSession: handleAbortSession,
    composerRef: textareaRef,
    isEscapeIgnored: (event) =>
      // Escape cancels a pinyin candidate while the user is composing; aborting
      // the turn on that press would end their answer mid-word.
      isImeKeyEvent(event) ||
      // The drawer owns Escape for presses that land inside it, because
      // "close this panel" must not read as "stop the watched turn". Desktop
      // keeps the drawer beside a still-usable composer, so a press in the
      // conversation behind it keeps aborting, exactly as before the drawer
      // existed.
      (sideAskOpen && isInsideSideAskDrawer(event.target)),
  });

  // On unmount, cancel every pending flush so a timer cannot write into a
  // torn-down store. Per-session buffers are otherwise dropped by
  // `stream_end` / `complete`.
  useEffect(() => () => {
    streamBuffers.dropAll();
    revealPacer.dropAll();
  }, [streamBuffers, revealPacer]);

  /**
   * Branches the conversation into a new session that ends at this message,
   * then opens it. The session being viewed is left exactly as it was.
   *
   * A refusal is surfaced rather than swallowed: ZCode's guard rejects the whole
   * branch when it would revert workspace files, and a silent no-op would read
   * as a dead button. The server's code picks the wording.
   */
  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.forkAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;

    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json().catch(() => null);
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        if (forkFailureMessageKey(payload?.error?.code) === 'message.forkWorkspaceRewind') {
          addMessage({ type: 'error', content: t('message.forkWorkspaceRewind'), timestamp: Date.now() });
          return;
        }
        throw new Error(payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      }
      // Bridge the new session into the sidebar's Conversations feed, which the
      // server's `session_upserted` broadcast never reaches, so the forked row
      // shows there without a refetch.
      const provider = selectedSession?.__provider;
      if (provider && selectedProject) {
        onSessionForked?.(forkedSessionId, {
          provider,
          project: selectedProject,
          summary: payload?.data?.sessionName,
          parentSessionId: selectedSession?.id ?? null,
          parentTitle: selectedSession?.title || selectedSession?.summary || selectedSession?.name || null,
        });
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      // A provider can refuse a fork, as Codex does for a turn it never
      // finished. Nothing else changes on screen then, so the reason is said
      // in the transcript instead of only in the console.
      console.error('Error forking session:', error);
      const message = error instanceof Error ? error.message : String(error);
      addMessage({ type: 'error', content: t('misc.forkFailed', { message }), timestamp: Date.now() });
    }
  }, [
    addMessage,
    onNavigateToSession,
    onSessionForked,
    selectedProject,
    selectedSession?.__provider,
    selectedSession?.id,
    selectedSession?.title,
    selectedSession?.summary,
    selectedSession?.name,
    t,
  ]);

  const boundScheduleSessionId = selectedSession?.id || currentSessionId || null;
  const scheduledSessionId = routeSessionId && routeSessionId !== boundScheduleSessionId ? null : boundScheduleSessionId;
  const { scheduledMessages, schedule: scheduleMessage, cancel: cancelScheduledMessage } =
    useScheduledMessages(scheduledSessionId, subscribe);

  /**
   * Hands the composer's current text to the server to send later, and clears
   * the box as a send would — the message has left the composer either way.
   */
  const handleScheduleMessage = useCallback(async (scheduledFor: Date) => {
    if (!scheduledSessionId || (routeSessionId && routeSessionId !== scheduledSessionId)) return;
    await submitDraftAction(async (content) => Boolean(await scheduleMessage({
      content,
      scheduledFor,
      options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
    })));
  }, [currentProviderEffort, currentProviderModel, permissionMode, routeSessionId, scheduledSessionId, scheduleMessage, submitDraftAction]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  // Lets markdown image paths in the transcript resolve against this project.
  const markdownWorkspaceValue = useMemo(() => ({
    projectId: selectedProject?.projectId ?? null,
  }), [selectedProject?.projectId]);

  // Lets a workflow card fetch its agents' timelines for this session.
  const transcriptSessionValue = useMemo(() => ({ sessionId: currentSessionId }), [currentSessionId]);

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  // The empty state picks for any provider, the composer for its own. Either
  // pick also replaces the model a new chat takes from its project.
  const pickProviderModel = useCallback((targetProvider: LLMProvider, model: string) => {
    selectProviderModel(targetProvider, model)
      .catch((error) => console.error('Error changing the model:', error));
  }, [selectProviderModel]);
  const handleSelectComposerModel = useCallback((model: string) => {
    pickProviderModel(provider, model);
  }, [pickProviderModel, provider]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [provider, selectProviderEffort]);

  // Only the foreground turn drives the transcript's thinking glyph.
  const hasActivityIndicator = Boolean(sessionActivity && !sessionActivity.background && pendingPermissionRequests.length === 0);

  // Partial-export selection. `sessionKey` scopes the picked row keys to the
  // transcript they came from, so switching sessions cannot match an unrelated
  // row in the next one. `active` keeps the mode on while the reader clears and
  // re-picks rows; `rowKeys` holds one key per picked question or answer.
  const exportSessionKey = currentSessionId ?? selectedSession?.id ?? null;
  const [exportSelection, setExportSelection] = useState<{
    sessionKey: string | null;
    active: boolean;
    rowKeys: Set<string>;
  }>({ sessionKey: null, active: false, rowKeys: new Set() });
  // The format currently being built, which keeps both bar buttons disabled
  // while one synchronous transcript render owns the main thread.
  const [selectionExportFormat, setSelectionExportFormat] = useState<PartialExportFormat | null>(null);
  // Set when the last attempt threw; the bar reports it until the next attempt
  // or until the reader leaves the mode.
  const [selectionExportFailed, setSelectionExportFailed] = useState(false);
  // Publishing has its own dialog, so it stays open independently of the export
  // buttons and never touches the downloaded file.
  const [shareSelectionOpen, setShareSelectionOpen] = useState(false);

  // Same tail-anchored keys the pane renders, so a row picked before older
  // history is prepended keeps pointing at the same row.
  const exportMessageKeys = useMemo(
    () => buildTailAnchoredMessageKeys(chatMessages),
    [chatMessages],
  );
  const getExportMessageKey = useCallback(
    (message: ChatMessage) => exportMessageKeys.get(message) || getTranscriptMessageKey(message),
    [exportMessageKeys],
  );

  const exportSelectionActive = exportSelection.active && exportSelection.sessionKey === exportSessionKey;
  // A selection made in another session reads as no selection, without an
  // effect resetting state after the transcript has already painted.
  const exportRowKeys = exportSelection.sessionKey === exportSessionKey
    ? exportSelection.rowKeys
    : EMPTY_EXPORT_ROW_KEYS;
  // What the selection actually resolves to, resolved once for both the bar
  // and the export. Keys can drift out of the transcript while an answer
  // streams (tail-anchored duplicates, a row without an id), and a bar that
  // counted the key set would keep promising rows the export can no longer
  // find — the click would then do nothing at all.
  const selectedExportMessages = useMemo(
    () => (exportRowKeys.size === 0
      ? []
      : collectSelectedMessages(chatMessages, exportRowKeys, getExportMessageKey)),
    [chatMessages, exportRowKeys, getExportMessageKey],
  );
  // The exported header names the conversation's size, so the denominator has
  // to be the session, not the page. A paginated session keeps only a window in
  // memory (a search hit can even leave newer rows out); there the export says
  // "excerpt" without a total instead of publishing a number that is too small.
  //
  // Both directions have to be checked, and neither can be read off a count:
  // `chatMessages` drops control rows and folds tool results into their call,
  // while `totalMessages` counts the server's rows, so the two never match for
  // a session that used a tool.
  const wholeTranscriptLoaded = !hasMoreMessages && !hasNewerMessages;
  // "I picked everything" is a different question from "the whole transcript is
  // in memory", and array lengths cannot answer it: the pickable rows are a
  // strict subset of the transcript (process rows are picked through their
  // turn), and rows above the loaded window's first turn belong to no turn at
  // all. Compare the two tallies the header itself uses instead, so picking
  // every row a reader would count reads as the whole conversation.
  const selectionIsWholeTranscript = useMemo(
    () => wholeTranscriptLoaded
      && countVisibleTranscriptMessages(selectedExportMessages, getExportMessageKey)
        === countVisibleTranscriptMessages(chatMessages, getExportMessageKey),
    [chatMessages, getExportMessageKey, selectedExportMessages, wholeTranscriptLoaded],
  );

  // Turning the mode on gives every pickable row a mark, which narrows its
  // content and can push the tail below the fold. A reader who was at the tail
  // stays there; one who was reading further up is left where they are.
  useLayoutEffect(() => {
    if (exportSelectionActive) followTranscriptLayout();
  }, [exportSelectionActive, followTranscriptLayout]);

  const handleToggleExportRows = useCallback((messageKeys: string[]) => {
    if (messageKeys.length === 0) return;
    setSelectionExportFailed(false);
    setExportSelection((previous) => {
      const rowKeys = new Set(
        previous.sessionKey === exportSessionKey ? previous.rowKeys : [],
      );
      // The turn entry arrives as several keys at once: it clears only when
      // every row it names is already picked, so one deselect cannot leave a
      // question behind without its answer.
      const clearAll = messageKeys.every((key) => rowKeys.has(key));
      messageKeys.forEach((key) => {
        if (clearAll) rowKeys.delete(key);
        else rowKeys.add(key);
      });
      return { sessionKey: exportSessionKey, active: true, rowKeys };
    });
  }, [exportSessionKey]);

  const handleCancelExportSelection = useCallback(() => {
    setSelectionExportFailed(false);
    setExportSelection({ sessionKey: exportSessionKey, active: false, rowKeys: new Set() });
  }, [exportSessionKey]);

  const handleExportSelectedRows = useCallback(async (format: PartialExportFormat) => {
    if (selectionExportFormat !== null) return;
    if (selectedExportMessages.length === 0) return;

    setSelectionExportFailed(false);
    setSelectionExportFormat(format);
    try {
      // The busy label must paint before the synchronous render starts.
      await afterNextPaint();
      await downloadTranscriptExport(format, {
        messages: selectedExportMessages,
        sessionTitle: getSessionTitle(selectedSession, t('export.untitled', { defaultValue: 'Conversation' })),
        provider,
        selectedProject,
        createDiff,
        // The file names its own subset, so the reader can tell a pick from a
        // short conversation.
        totalMessages: wholeTranscriptLoaded ? chatMessages : undefined,
        isExcerpt: !selectionIsWholeTranscript,
      }, t('export.filePrefix', { defaultValue: 'conversation' }));
      // Same rule as sharing: the file exists now, so the picking has done its
      // job and the transcript goes back to the reader instead of leaving them
      // in a mode with nothing left to do.
      handleCancelExportSelection();
    } catch (error) {
      // The bar is the only confirmation surface this mode has, so a failure
      // has to be said there: resetting the busy state silently would look
      // exactly like a successful download that produced no file.
      console.error('[Chat] Failed to export the selected messages:', error);
      setSelectionExportFailed(true);
    } finally {
      setSelectionExportFormat(null);
    }
  }, [
    chatMessages,
    createDiff,
    handleCancelExportSelection,
    provider,
    selectedExportMessages,
    selectedProject,
    selectedSession,
    selectionExportFormat,
    selectionIsWholeTranscript,
    t,
    wholeTranscriptLoaded,
  ]);

  // Picking rows is a mode, not a panel: the composer must not accept text,
  // focus or drops while it is on. `inert` covers pointer, keyboard and focus
  // in one attribute, and it also blurs whatever input had focus on entry.
  useLayoutEffect(() => {
    const shell = composerShellRef.current;
    if (!shell) return;
    if (exportSelectionActive) shell.setAttribute('inert', '');
    else shell.removeAttribute('inert');
  }, [exportSelectionActive]);

  const selectedProviderLabel = getChatProviderLabel(provider, t);

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }


  return (
    <PermissionContext.Provider value={permissionContextValue}>
      {/* The drawer is a sibling of the conversation, not an overlay on it: at
          this width the transcript gives up 420px instead of losing it. */}
      <div ref={sideAskLayout.ref} className="relative flex h-full min-h-0">
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
          <TranscriptSessionContext.Provider value={transcriptSessionValue}>
            <ChatMessagesPane
              scrollContainerRef={scrollContainerRef}
              programmaticScrollTopRef={programmaticScrollTopRef}
              // Not redundant with the `scroll` listener. A first page is 20 rows,
              // tool results fold into their calls, and the "load earlier" link is
              // hidden while more pages exist — so a short transcript is often not
              // scrollable at all and never emits `scroll`. Wheel and touch are
              // then the only way to reach the top pager or the "load all" overlay.
              onWheel={handleScroll}
              onTouchMove={handleScroll}
              isLoadingSessionMessages={isLoadingSessionMessages}
              isProcessing={isProcessing}
              isUserScrolledUp={isUserScrolledUp}
              showTailAffordance={showTailAffordance}
              onScrollToBottom={scrollToBottomAndReset}
              onReasoningAutoCollapseStart={handleReasoningAutoCollapseStart}
              revealRequest={revealRequest}
              hasActivityIndicator={hasActivityIndicator}
              chatMessages={chatMessages}
              selectedSession={selectedSession}
              provider={provider}
              setProvider={setProvider}
              textareaRef={textareaRef}
              providerModels={providerModels}
              setProviderModel={pickProviderModel}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              providerModelsLoading={providerModelsLoading}
              tasksEnabled={tasksEnabled}
              isTaskMasterInstalled={isTaskMasterInstalled}
              onShowAllTasks={onShowAllTasks}
              setInput={setInput}
              isLoadingMoreMessages={isLoadingMoreMessages}
              hasMoreMessages={hasMoreMessages}
              totalMessages={totalMessages}
              sessionMessagesCount={chatMessages.length}
              prependedRowCount={prependedRowCount}
              visibleMessages={visibleMessages}
              loadEarlierMessages={loadEarlierMessages}
              claimTranscriptJump={claimTranscriptJump}
              loadAllMessages={loadAllMessages}
              allMessagesLoaded={allMessagesLoaded}
              isLoadingAllMessages={isLoadingAllMessages}
              loadAllJustFinished={loadAllJustFinished}
              loadAllTooLarge={loadAllTooLarge}
              showLoadAllOverlay={showLoadAllOverlay}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              onShowSettings={onShowSettings}
              onGrantToolPermission={handleGrantToolPermission}
              showOnlyFinalAnswer={showOnlyFinalAnswer}
              selectedProject={selectedProject}
              // Editing replaces the turn and everything after it, so it is only
              // offered when the session is idle — a half-truncated transcript with
              // a live stream writing into it is not recoverable.
              onEditMessage={supportsMessageEditing && !isProcessing ? beginEditMessage : undefined}
              onForkFromMessage={supportsSessionForking ? handleForkFromMessage : undefined}
              onAskAsideFromMessage={supportsSessionForking ? handleSideAskFromMessage : undefined}
              isExportSelecting={exportSelectionActive}
              selectedExportRowKeys={exportRowKeys}
              onToggleExportRows={handleToggleExportRows}
              onLoadFullTranscript={loadFullTranscript}
              onQuoteInReply={handleQuoteInReply}
              onQuoteInNewSession={onStartNewSession ? handleQuoteInNewSession : undefined}
              quoteDockRef={composerDockRef}
              onOpenQuoteSource={handleOpenQuoteSource}
            />
          </TranscriptSessionContext.Provider>
        </MarkdownWorkspaceContext.Provider>

        <div ref={composerDockRef} className="relative flex-shrink-0">
          {exportSelectionActive && (
            /* Floats over the tail of the transcript instead of taking a row of
               its own: the band either side of the pill stays transparent, so
               the reader still sees the conversation around the controls. It
               must not be laid out in flow: growing the composer's column
               shrinks the pane, and the browser's scroll anchoring then moves
               the reader several screens away from where they were. */
            <div className="pointer-events-none absolute bottom-full left-0 right-0 z-20 mb-2 flex justify-center px-3">
              <TranscriptSelectionBar
                selectedCount={selectedExportMessages.length}
                failed={selectionExportFailed}
                busyFormat={selectionExportFormat}
                onExport={(format) => { void handleExportSelectedRows(format); }}
                onShare={() => setShareSelectionOpen(true)}
                onCancel={handleCancelExportSelection}
              />
            </div>
          )}


          <div ref={composerShellRef}>
          <ChatComposer
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          backgroundTasksStrip={
            <BackgroundTasksStrip
              key={selectedSession?.id || currentSessionId}
              messages={chatMessages}
              tasks={sessionActivity?.tasks}
              selectedProject={selectedProject}
              onFileOpen={onFileOpen}
              loadingHistory={isLoadingAllMessages}
              sessionId={selectedSession?.id || currentSessionId || null}
              sendMessage={sendMessage}
              onReveal={revealMessage}
              onLoadAll={loadAllMessages}
            />
          }
          activity={sessionActivity}
          isLoading={isProcessing}
          onAbortSession={handleAbortSession}
          canAbortSession={canAbortSession}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={selectPermissionMode}
          providerLabel={selectedProviderLabel}
          provider={provider}
          effort={currentProviderEffort}
          availableEffortOptions={currentProviderEffortOptions}
          onSelectEffort={handleSelectComposerEffort}
          model={currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          modelCatalogNotice={providerModelCatalog[provider]?.notice}
          onSelectModel={handleSelectComposerModel}
          modelsLoading={providerModelsLoading}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          onClearContext={supportsContextClearing && (currentSessionId || selectedSession?.id) ? handleClearContextClick : undefined}
          isEditingSentMessage={Boolean(editingAnchorId)}
          onCancelEditMessage={cancelEditMessage}
          scheduledMessages={scheduledMessages}
          onScheduleMessage={handleScheduleMessage}
          onCancelScheduledMessage={cancelScheduledMessage}
          slashCommandsCount={slashCommandsCount}
          onToggleCommandMenu={handleToggleCommandMenu}
          onSendQuickReply={handleQuickReplySend}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          queuedDraft={queuedDraft}
          backgroundSendPrompt={backgroundSendPrompt}
          onResolveBackgroundSendPrompt={resolveBackgroundSendPrompt}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          onSendMenuChoice={handleSendMenuChoice}
          supportsSteering={supportsSteering}
          pendingSteers={pendingSteers}
          attachedFiles={attachedFiles}
          onRemoveAttachment={removeAttachment}
          getAttachmentUpload={getAttachmentUpload}
          uploadVersion={uploadVersion}
          isUploadingAttachments={isUploadingAttachments}
          isSubmitting={isSubmitting}
          attachmentRejections={attachmentRejections}
          onDismissAttachmentRejections={dismissAttachmentRejections}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          onVoiceTranscript={handleVoiceTranscript}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          onInputFocusChange={handleInputFocusChange}
          placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
          hasInput={hasInput}
          onClearInput={onClearInput}
          // D17: the btw drawer is the fork's only side-question entry, so the
          // send menu and the background-send dialog never offer their own row.
          supportsSideQuestions={false}
          // Only the hint/help name the shortcut; the entry stays the drawer.
          sideQuestionShortcutAvailable={sideQuestionShortcutAvailable}
        />
          </div>
        </div>
      </div>

      {/* The drawer reads the copy's own session id for workflow cards, and the
          project's id so markdown images resolve the same way they do in the
          main transcript. */}
      <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
        <TranscriptSessionContext.Provider value={{ sessionId: btw.sessionId }}>
          <BtwDrawer
            open={sideAskOpen}
            btw={btw}
            placement={sideAskLayout.placement}
            expanded={sideAskExpanded}
            dockedWidth={resolveSideAskDockedWidth(sideAskLayout.width, sideAskExpanded)}
            onToggleExpanded={handleToggleSideAskExpanded}
            minimized={sideAskMinimized}
            restoredPartial={sideAskRestoredPartial}
            onMinimize={() => setSideAskMinimized(true)}
            onRestore={() => setSideAskMinimized(false)}
            sourceTitle={selectedSession?.title || selectedSession?.summary || selectedSession?.name || ''}
            // The branch's harness, not the composer's: opening a conversation
            // on a different harness must not relabel rows this one answered.
            provider={btw.runParams?.provider ?? provider}
            selectedProject={selectedProject}
            messages={sideAskMessages}
            isProcessing={sideAskProcessing}
            canAbort={sideAskCanAbort}
            sourceIsProcessing={isProcessing}
            anchorLabel={sideAskAnchorLabel}
            anchorNotice={sideAskAnchorNotice}
            activity={sideAskActivity ?? null}
            onAbort={btw.abort}
            permissionModeLabel={sideAskPermissionModeLabel}
            modelLabel={sideAskModelLabel}
            permissionRequests={sideAskPermissionRequests}
            onPermissionDecision={handleSideAskPermissionDecision}
            onGrantToolPermission={handleGrantToolPermission}
            onSend={btw.send}
            onClose={() => { void handleSideAskClose(); }}
            onRefork={() => { void handleSideAskRefork(); }}
            onPromote={() => { void handleSideAskPromote(); }}
            createDiff={createDiff}
            onFileOpen={onFileOpen}
            showOnlyFinalAnswer={showOnlyFinalAnswer}
          />
        </TranscriptSessionContext.Provider>
      </MarkdownWorkspaceContext.Provider>
      </div>

      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        savesPickOnSession={savesPickOnSession}
        onSelectProviderModel={selectProviderModel}
        sideQuestionShortcutAvailable={sideQuestionShortcutAvailable}
      />

      <Dialog open={clearContextConfirmOpen} onOpenChange={setClearContextConfirmOpen}>
        <DialogContent aria-describedby="clear-context-dialog-description" className="p-5">
          <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
            {t('misc.clearContext')}
          </DialogTitle>
          <p id="clear-context-dialog-description" className="mt-3 text-sm text-muted-foreground">
            {t('misc.clearContextConfirm')}
          </p>
          {/* Cancel comes first so Dialog's open-focus lands on it: Enter right
              after the click that opened the prompt cancels instead of
              clearing. */}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setClearContextConfirmOpen(false)}>
              {t('common:buttons.cancel')}
            </Button>
            <Button
              type="button"
              variant="default"
              onClick={() => {
                setClearContextConfirmOpen(false);
                void handleClearContext();
              }}
            >
              {t('common:buttons.confirm')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {shareSelectionOpen && (
        <ShareTranscriptDialog
          onClose={() => setShareSelectionOpen(false)}
          // Publishing finishes the pick, so the reader leaves the mode as soon
          // as the link exists instead of coming back to a transcript they can
          // no longer type into.
          onShared={handleCancelExportSelection}
          messages={selectedExportMessages}
          sessionTitle={getSessionTitle(selectedSession, t('export.untitled', { defaultValue: 'Conversation' }))}
          provider={provider}
          selectedProject={selectedProject}
          sessionId={selectedSession?.id ?? null}
          totalMessages={wholeTranscriptLoaded ? chatMessages : undefined}
          isExcerpt={!selectionIsWholeTranscript}
        />
      )}
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
