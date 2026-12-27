import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import type { ServerEvent,MarkSessionIdle,MarkSessionProcessing,PendingPermissionRequest,ProjectSession,LLMProvider,NormalizedMessage,GetSessionActivity,MarkSessionBackground,SideQuestionEvent,SteerOutcome } from '@/shared/types';
import { showCompletionIndicator, showFailureIndicator } from '@/shared/favicon';
import { i18n } from '@/modules/i18n';
import { localNotificationsEnabled, showLocalNotification, triggerNotificationHaptic } from '@/shared/utils';
import { getSpokenSessionName, playSessionNotification } from '@/shared/spokenSessionNames';
import { noteServerTime, serverNowIso } from '@/shared/serverClock';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { StreamingBufferRegistry } from '@/modules/chat/utils/streamingBufferRegistry';
import type { RevealPacer } from '@/modules/chat/utils/revealPacer';
import { WHOLE_SEGMENT_PROVIDERS } from '@/modules/chat/utils/revealPacer';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { collectRunningBackgroundTasks, listRunningBackgroundLaunches, readBackgroundTaskId, readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';
import { endTurn } from '@/modules/chat/utils/turnDurationRegistry';

const isActionablePermissionRequest = (request: { toolName?: unknown } | null | undefined): boolean => {
  return request?.toolName !== 'ExitPlanMode' && request?.toolName !== 'exit_plan_mode';
};

const hasActionablePermissionRequests = (requests: Array<{ toolName?: unknown }> | null | undefined): boolean => {
  return Array.isArray(requests) && requests.some((request) => isActionablePermissionRequest(request));
};

/**
 * Frame kinds that can only exist while a turn is producing its response.
 *
 * Deliberately narrow: `complete`, `error`, `protocol_error` and every gateway
 * event are excluded, because a frame that also means "this run ended" must
 * never be read as "this run started". User echoes are excluded too — they are
 * the client's own row coming back, not evidence of a run.
 */
const TURN_FRAME_KINDS = new Set<unknown>([
  'stream_delta',
  'stream_end',
  'status',
  'tool_use',
  'tool_result',
  'thinking',
  'permission_request',
  'task_status',
]);

const isTurnFrameKind = (kind: unknown): boolean => TURN_FRAME_KINDS.has(kind);

/**
 * Frame kinds that end the assistant message a session is streaming. Each one
 * lays down a row of its own, so whatever was streaming before it is a
 * finished message: without this boundary every reply in a turn keeps growing
 * into the single row parked at `__streaming_<sessionId>`, and a provider that
 * never emits `stream_end` (Cursor) shows one merged bubble per turn.
 */
const MESSAGE_BOUNDARY_KINDS = new Set(['text', 'thinking', 'tool_use', 'tool_result']);

type UseChatRealtimeHandlersArgs = {
  isActive: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /**
   * The viewed session's provider. Still used to stamp locally-synthesized
   * frames (e.g. `protocol_error`) — streaming deltas take their provider from
   * the frame itself, never from here.
   */
  provider: LLMProvider;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  pendingPermissionRequests: PendingPermissionRequest[];
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /**
   * Session-keyed streaming buffer. Replaces the old pair of pane-wide refs, so
   * each session's deltas are coalesced into their own row and a background
   * session no longer writes into the viewed session's placeholder.
   */
  streamBuffers: StreamingBufferRegistry;
  /**
   * Session-keyed reveal pacer for whole-segment providers (Codex / DSH).
   * Their prose arrives as complete messages, so it routes through the pacer
   * and plays over the same streaming rows as real deltas, converging on the
   * terminal/seal branches below.
   */
  revealPacer: RevealPacer;
  /**
   * Highest live `seq` observed per session. Essential for reconnect catch-up:
   * `chat.subscribe` sends this value as `lastSeq` so the server replays only
   * the events this client actually missed. Written here on every sequenced
   * frame; read wherever a `chat.subscribe` is sent (session open, reconnect).
   */
  lastSeqRef: MutableRefObject<Map<string, number>>;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  /** Reports the tasks a session still runs once its turn ends, so it reads as background work rather than idle. */
  onSessionBackground?: MarkSessionBackground;
  getSessionActivity?: GetSessionActivity;
  onWebSocketReconnect?: () => void;
  requestLatestMessages: (sessionId: string, allowNetwork?: boolean) => Promise<void>;
  sessionStore: SessionStore;
  /**
   * The open side-question copy, if any. Browser-side pending prompts are
   * global, so its requests are kept in their own list: rendering them in the
   * main banner (or the reverse) would let a reader authorize a tool in the
   * wrong conversation.
   */
  sideAskSessionId?: string | null;
  setSideAskPermissionRequests?: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /**
   * Reports that the server no longer holds the open side-question copy.
   *
   * A copy outlives its socket but not an idle sweep or a restart, and the
   * drawer keeps the id in React state with no other way to learn it died.
   * Without this the drawer would sit on a dead id: every send rejected by
   * `SESSION_NOT_FOUND` and every close answered with a 404.
   */
  onSideAskSessionGone?: (sessionId: string) => void;
  /**
   * Reports the ack of a subscription sent for the drawer's copy.
   *
   * A drawer restored after a reload subscribes again from its snapshot, and
   * the ack is the only thing that says whether the turn it was showing is
   * still running — the resumed stream continues it, an idle ack means it
   * ended during the reload and the half row has to be settled locally.
   */
  onSideAskSubscribed?: (sessionId: string, isProcessing: boolean) => void;
  /**
   * Marks a session as processing on the first live frame of a turn.
   *
   * The main composer marks its own session as soon as it sends; a session
   * with no composer of its own — the drawer's copy — would otherwise show
   * nothing at all between the send and the first frame that carries a status
   * line, which is exactly the wait the reader is staring at.
   */
  onSessionProcessingFromFrame?: MarkSessionProcessing;
  /**
   * Reports what became of a message sent into a running turn, so the
   * composer can settle its card: the server's acceptance or refusal, and —
   * for every live user message, steered or not — `delivered` with its id.
   */
  onSteerOutcome?: (sessionId: string, messageId: string, outcome: SteerOutcome) => void;
};

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

/**
 * Routes server events into the session store and processing-state map.
 *
 * This is intentionally a thin reducer over the unified `kind`-based
 * protocol: every frame is keyed by the stable app session id, so there is
 * no session-id handoff, no provider branching, and no navigation here.
 * Sidebar events (`session_upserted`, `loading_progress`) are handled by
 * `useProjectsState`, not in this hook.
 */
export function useChatRealtimeHandlers({
  isActive,
  subscribe,
  provider,
  selectedSession,
  currentSessionId,
  setTokenBudget,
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
  onWebSocketReconnect,
  requestLatestMessages,
  sessionStore,
  sideAskSessionId,
  setSideAskPermissionRequests,
  onSideAskSessionGone,
  onSideAskSubscribed,
  onSessionProcessingFromFrame,
  onSteerOutcome,
}: UseChatRealtimeHandlersArgs) {
  // Session switches can send `chat.subscribe` before this effect has a chance
  // to rebind the websocket listener. Read the visible session id from a ref
  // so a fast `chat_subscribed` ack is matched against the current view, not
  // the previous render's closed-over selection.
  const activeViewSessionIdRef = useRef<string | null>(selectedSession?.id || currentSessionId || null);
  activeViewSessionIdRef.current = selectedSession?.id || currentSessionId || null;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  // A ref, not an effect dependency: the drawer creates its copy mid-turn, and
  // resubscribing the socket listener at that moment could drop live frames.
  const sideAskSessionIdRef = useRef<string | null>(sideAskSessionId ?? null);
  sideAskSessionIdRef.current = sideAskSessionId ?? null;
  // Same reason: the drawer can be restored while this listener is bound.
  const onSideAskSubscribedRef = useRef(onSideAskSubscribed);
  onSideAskSubscribedRef.current = onSideAskSubscribed;
  // Read at frame time so the listener never re-binds for a new callback
  // identity (which would drop frames mid-run).
  const onSessionProcessingFromFrameRef = useRef(onSessionProcessingFromFrame);
  onSessionProcessingFromFrameRef.current = onSessionProcessingFromFrame;

  // Keep the latest pending-permission snapshot available to the websocket
  // listener so back-to-back permission events can dedupe and re-arm the
  // notification sound before React finishes a rerender.
  const pendingPermissionRequestsRef = useRef(pendingPermissionRequests);

  useEffect(() => {
    pendingPermissionRequestsRef.current = pendingPermissionRequests;
  }, [pendingPermissionRequests]);

  useEffect(() => {
    // What a session that has finished responding is left with: the tasks it
    // launched that are still running, or nothing, which marks it idle. The
    // store's records are what the transcript's cards fold their live status
    // from, so this reads the same answer they draw.
    const reportRemainingBackgroundWork = (sid: string) => {
      onSessionBackground?.(sid, collectRunningBackgroundTasks(normalizedToChatMessages(sessionStore.getMessages(sid))));
    };

    // The reply segment a finished turn's duration is parked under: the last
    // answer row of the current turn (rows after the last user message), so a
    // run that produced no text of its own neither borrows a previous turn's
    // segment nor leaves the turn's start behind unconsumed.
    const findTurnSegmentId = (sid: string): string | null => {
      const rows = sessionStore.getMessages(sid);
      let lastUserIndex = -1;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i];
        if (row.kind === 'text' && row.role === 'user') {
          lastUserIndex = i;
          break;
        }
      }
      for (let i = rows.length - 1; i > lastUserIndex; i -= 1) {
        const row = rows[i];
        if (row.kind === 'text' && row.role === 'assistant' && row.segmentId) {
          return row.segmentId;
        }
      }
      return null;
    };

    // Terminal/seal teardown shared by both streaming paths: converge the
    // pacer and the registry in one synchronous stack, finalize the streaming
    // rows once, then drop both. The same-stack ordering is what keeps a
    // `complete`'s follow-up `requestLatestMessages` from ever seeing
    // half-revealed rows next to their persisted counterparts.
    const sealStreaming = (sealSid: string) => {
      revealPacer.flushNow(sealSid);
      streamBuffers.flushNow(sealSid);
      sessionStore.finalizeStreaming(sealSid);
      revealPacer.drop(sealSid);
      streamBuffers.drop(sealSid);
    };

    const handleEvent = (msg: ServerEvent) => {
      if (!msg.kind) {
        return;
      }

      const activeViewSessionId = activeViewSessionIdRef.current;
      const sid = (typeof msg.sessionId === 'string' && msg.sessionId) || activeViewSessionId;
      // The notification sound may name only the event's own session: the
      // fallback to the viewed session above would name the wrong one.
      const soundSessionId = (typeof msg.sessionId === 'string' && msg.sessionId) || undefined;

      // Record replay progress for every sequenced live event.
      if (sid && typeof msg.seq === 'number') {
        const known = lastSeqRef.current.get(sid) ?? 0;
        if (msg.seq > known) {
          lastSeqRef.current.set(sid, msg.seq);
        }
      }

      // A turn's first frames are the answer streaming in, and providers only
      // send a `status` line later (or never). Without this the elapsed clock
      // in an indicator started at the first delta, and a copy that runs
      // entirely without one — a tool-only turn, or one whose deltas land
      // after a long silent pause — showed no indicator at all.
      if (sid && isTurnFrameKind(msg.kind)) {
        onSessionProcessingFromFrameRef.current?.(sid);
      }

      switch (msg.kind) {
        case 'websocket_reconnected':
          onWebSocketReconnect?.();
          return;

        case 'history_truncated': {
          // An already-sent message was replaced. Every client watching this
          // session drops the superseded turns before the replacement streams
          // in, so a second tab does not end up showing the question twice.
          if (sid && typeof msg.anchorId === 'string') {
            sessionStore.truncateAt(sid, msg.anchorId);
            // A mid-reveal segment belongs to the replaced turn: dropping the
            // pacer keeps its pending ticks from resurrecting a half row the
            // edit just cleared.
            revealPacer.drop(sid);
          }
          return;
        }

        case 'chat_subscribed': {
          // The server stamps this ack as it sends it, which makes it the
          // measure of how far the browser's clock is from the server's.
          noteServerTime(msg.timestamp);

          // Ack for chat.subscribe: authoritative processing state plus any
          // pending tool-permission prompts for the run.
          if (!sid) return;

          // The replay buffer no longer reaches back to our lastSeq, so the
          // server sent no replay at all. Pull the authoritative tail over
          // REST instead of running with a transcript that has holes.
          if (msg.snapshotRequired === true) {
            void requestLatestMessages(sid, isActiveRef.current);
          }

          if (msg.isProcessing) {
            onSessionProcessing?.(sid);
          } else {
            // Idle ack: ignore it if a newer request started after the
            // subscribe was sent — the ack describes the older state.
            onSessionIdle?.(sid, {
              ifStartedBefore: statusCheckSentAtRef.current.get(sid),
            });
          }

          const isViewedSession = sid === activeViewSessionId;
          if (isViewedSession && Array.isArray(msg.pendingPermissions)) {
            const nextPendingPermissionRequests = msg.pendingPermissions as PendingPermissionRequest[];
            const hadActionablePermissionRequests = hasActionablePermissionRequests(pendingPermissionRequestsRef.current);
            const hasPendingActionablePermissionRequests = hasActionablePermissionRequests(nextPendingPermissionRequests);

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);

            if (hasPendingActionablePermissionRequests && !hadActionablePermissionRequests) {
              void playSessionNotification({ event: 'attention', sessionId: soundSessionId });
            }
          }

          // The ack for the drawer's own subscribe seeds its banner from the
          // run's replay buffer, exactly as the viewed conversation's does.
          if (sid === sideAskSessionIdRef.current) {
            if (Array.isArray(msg.pendingPermissions)) {
              setSideAskPermissionRequests?.(msg.pendingPermissions as PendingPermissionRequest[]);
            }
            // Tells a restored drawer whether the turn it was showing before
            // the reload is still running.
            onSideAskSubscribedRef.current?.(sid, Boolean(msg.isProcessing));
          }
          return;
        }

        case 'chat_steer_accepted': {
          // Only the tab that sent the message gets this; it is not a
          // transcript row.
          if (sid && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'accepted');
          }
          return;
        }

        case 'protocol_error': {
          // A message sent into a turn that had already ended. The run is not
          // failing — it finished — so nothing is shown or idled here; the
          // composer sends the message as the next turn instead.
          if (sid && msg.code === 'STEER_UNAVAILABLE' && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'refused');
            return;
          }
          console.error('[Chat] Protocol error:', msg.code, msg.error);
          // The drawer's copy is gone from the server (a sweep or a restart
          // reclaimed it while this tab was away). No run can start, so drop
          // the dead id and let the drawer explain it in its own words rather
          // than appending a raw server line to a branch nobody can reopen.
          if (sid && msg.code === 'SESSION_NOT_FOUND' && sid === sideAskSessionIdRef.current) {
            onSessionIdle?.(sid);
            endTurn(sid, null, Date.now());
            onSideAskSessionGone?.(sid);
            return;
          }
          // The ✕ on a task whose end never reached this client (its process
          // went away, say): settle its card and chip instead of reporting a
          // failure the user can do nothing about.
          if (sid && msg.code === 'NO_SUCH_TASK' && typeof msg.taskId === 'string') {
            const rows = normalizedToChatMessages(sessionStore.getMessages(sid))
              .filter((message) => readBackgroundTaskId(message) === msg.taskId);
            // A resumed agent can name the task on more than one running row.
            const launches = listRunningBackgroundLaunches(rows);
            for (const launch of launches) {
              handleEvent({
                kind: 'task_status',
                event: 'updated',
                id: `task_gone_${launch.toolId}`,
                sessionId: sid,
                provider,
                timestamp: serverNowIso(),
                taskId: msg.taskId,
                toolUseId: launch.toolId,
                status: 'stopped',
              });
            }
            if (launches.length > 0) {
              return;
            }
            // Its end arrived before the refusal: the card has settled already.
            if (rows.some((message) => {
              const status = readBackgroundTaskStatus(message);
              return status !== undefined && status !== 'running';
            })) {
              return;
            }
          }
          if (sid) {
            // Surface the failure in the conversation and stop the spinner —
            // the run never started (or was rejected), so no `complete` follows.
            // A refused or failed stop request is not about the run, and
            // idling here would drop a response in flight on that session.
            if (msg.code !== 'NO_SUCH_TASK' && msg.code !== 'TASK_ID_REQUIRED' && msg.code !== 'TASK_STOP_FAILED') {
              onSessionIdle?.(sid);
              // The send was rejected before its run began, so no `complete`
              // follows; consume the turn's start here or it would time the
              // next one. A refused stop (`NO_SUCH_TASK`) leaves a live run's
              // start alone, which is why this is inside the guard.
              endTurn(sid, null, Date.now());
            }
            sessionStore.appendRealtime(sid, {
              id: `protocol_error_${Date.now()}`,
              sessionId: sid,
              timestamp: serverNowIso(),
              provider,
              kind: 'error',
              content: String(msg.error || 'Request failed'),
            } as NormalizedMessage);
          }
          return;
        }

        // An attachment was reclaimed before its turn started. The provider run
        // continues without it, so the transcript says which image is missing
        // instead of the reply silently lacking it.
        case 'attachment_missing': {
          if (!sid) return;
          const missingName = typeof msg.name === 'string' && msg.name
            ? msg.name
            : String(msg.path || '').split(/[\\/]/).pop() || 'attachment';
          sessionStore.appendRealtime(sid, {
            id: `attachment_missing_${Date.now()}`,
            sessionId: sid,
            timestamp: new Date().toISOString(),
            provider,
            kind: 'error',
            content: `Attachment no longer available: ${missingName}`,
          } as NormalizedMessage);
          return;
        }

        case 'side_question': {
          // A side question never touches the session's transcript: it goes
          // to the side-question store, for whichever session it names, and
          // never falls through to the message-kind handling below.
          sideQuestionStore.applyEvent(msg as unknown as SideQuestionEvent);
          return;
        }

        // Sidebar/global events — owned by useProjectsState.
        case 'session_upserted':
        case 'loading_progress':
        // Owned by useScheduledMessages, which reads the composer banner's
        // list again. Not a transcript row.
        case 'scheduled_messages_changed':
          return;

        // A reclaimed aside copy is invisible to the sidebar, so the only
        // consumer is the drawer showing it.
        case 'session_deleted': {
          if (sid && sid === sideAskSessionIdRef.current) {
            onSideAskSessionGone?.(sid);
          }
          return;
        }

        default:
          break;
      }

      /* -------------------------------------------------------------- */
      /*  Provider NormalizedMessage handling                            */
      /* -------------------------------------------------------------- */

      // --- Streaming: buffered per session ---
      // The provider travels with the frame; a background session running a
      // different provider must not be stamped with the viewed session's.
      if (msg.kind === 'stream_delta') {
        const text = (msg.content as string) || '';
        if (!sid || !text) return;
        // The channel travels with the frame: a `thinking` delta buffers into
        // its own row, anything else is the reply. Absent means reply, for
        // providers that only stream text.
        const channel = msg.streamChannel === 'thinking' ? 'thinking' : 'text';
        const eventTimestamp = typeof msg.timestamp === 'string' && msg.timestamp
          ? msg.timestamp
          : undefined;
        streamBuffers.append(sid, text, msg.provider as LLMProvider, channel, eventTimestamp);
        return;
      }

      if (msg.kind === 'stream_end') {
        if (!sid) return;
        sealStreaming(sid);
        return;
      }

      // Whole-segment prose from providers without token deltas: their
      // messages are complete on arrival, so they route through the reveal
      // pacer instead of `appendRealtime` and play over the same streaming
      // rows the registry publishes. Everything else (user echoes, tool
      // cards, errors) keeps its instant path.
      if (
        sid
        && (msg.kind === 'text' || msg.kind === 'thinking')
        && (msg as { role?: unknown }).role !== 'user'
        && WHOLE_SEGMENT_PROVIDERS.has(msg.provider as LLMProvider)
      ) {
        revealPacer.append(
          sid,
          typeof msg.content === 'string' ? msg.content : '',
          msg.provider as LLMProvider,
          msg.kind === 'thinking' ? 'thinking' : 'text',
          typeof msg.id === 'string' && msg.id ? msg.id : undefined,
        );
        return;
      }

      // --- Message boundary: the streamed row ends where a new row starts ---
      // Each boundary kind lays down a row of its own (a tool call, a whole
      // provider message, a reasoning block), so whatever streamed before it
      // is a finished message: without this boundary every reply in a turn
      // keeps growing into the single row parked at `__streaming_<sessionId>`,
      // and a provider that never emits `stream_end` (Cursor) shows one merged
      // bubble per turn. Whole-segment prose was already routed through the
      // pacer above and keeps its own reveal sequence.
      //
      // A subagent's rows are the exception. They go inside the card of the
      // call that started it, and a background subagent keeps sending them
      // while the main thread is mid-sentence, so they end nothing.
      if (
        sid
        && (streamBuffers.has(sid) || revealPacer.has(sid))
        && MESSAGE_BOUNDARY_KINDS.has(msg.kind)
        && !msg.parentToolUseId
      ) {
        sealStreaming(sid);
      }

      // --- All other messages: route to store ---
      const shouldPersist =
        msg.kind !== 'complete'
        && msg.kind !== 'status'
        && msg.kind !== 'permission_request'
        && msg.kind !== 'permission_resolved'
        && msg.kind !== 'permission_cancelled';

      if (sid && shouldPersist) {
        sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
      }

      // A user message on the live stream is a steered message the agent just
      // read (the turn's own prompt is never echoed); the composer drops its
      // card if it is one of its own.
      if (sid && msg.kind === 'text' && msg.role === 'user' && typeof msg.id === 'string') {
        onSteerOutcome?.(sid, msg.id, 'delivered');
      }

      const notifyLocally = (event: 'finished' | 'attention') => {
        if (!sid || !localNotificationsEnabled()) return;
        const session = selectedSession?.id === sid ? selectedSession : null;
        void showLocalNotification({
          title: i18n.t(`settings:notifications.local.${event}`),
          body: getSpokenSessionName(sid) || session?.title || session?.name || session?.summary || 'CloudCLI',
          sessionId: sid,
          url: `${window.location.origin}/session/${encodeURIComponent(sid)}`,
          incrementBadge: event === 'finished',
          interruptionLevel: event === 'attention' ? 'timeSensitive' : undefined,
        });
      };

      // --- UI side effects for specific kinds ---
      switch (msg.kind) {
        case 'complete': {
          // Flush and finalize only when this session still holds a stream.
          // Cursor never emits `stream_end`, so this is its only teardown path;
          // Claude/OpenCode already dropped theirs on `stream_end`, and
          // whole-segment providers converge here. `has` false on both objects
          // means nothing is finalized twice.
          if (sid && (streamBuffers.has(sid) || revealPacer.has(sid))) {
            sealStreaming(sid);
          }

          // `complete` is the unified terminal event — every provider run ends
          // with exactly one, regardless of success, failure, or abort. The
          // indicator derives from the processing map, so the entry changes
          // immediately and atomically: a turn that ended with tasks still
          // running leaves the session as background work — the CLI is held
          // open for them — and any other leaves it idle. An abort releases
          // the CLI and takes that work down with it.
          if (sid && !msg.aborted) {
            endTurn(sid, findTurnSegmentId(sid), Date.now());
            reportRemainingBackgroundWork(sid);
          } else {
            if (sid) {
              // An abort ends the turn too: consume its start so it cannot time
              // a later turn, but record nothing — the run was cut off.
              endTurn(sid, null, Date.now());
            }
            onSessionIdle?.(sid);
          }
          if (sid === activeViewSessionId) {
            pendingPermissionRequestsRef.current = [];
            setPendingPermissionRequests([]);
          }
          if (sid && sid === sideAskSessionIdRef.current) {
            setSideAskPermissionRequests?.([]);
          }

          if (msg.aborted) {
            // Abort was requested — the complete event confirms it. No
            // further UI action is needed beyond clearing the entry above.
            break;
          }

          // Celebrate only successful runs; a failed run ends with `success: false`
          // and raises the red failure mark instead.
          if (msg.success !== false) {
            showCompletionIndicator();
            void playSessionNotification({ event: 'finished', sessionId: soundSessionId });
            notifyLocally('finished');
            // 震动是 iOS 客户端的声音替代/补充，浏览器与桌面端在此为 no-op。
            void triggerNotificationHaptic();
          } else {
            showFailureIndicator();
          }

          // The session id is stable for the whole conversation (allocated
          // before the first send), so the only follow-up is syncing the
          // viewed conversation with the now-persisted transcript.
          if (sid && sid === activeViewSessionId) {
            void requestLatestMessages(sid, isActiveRef.current);
          }

          break;
        }

        // 'error' is an informational message row, not a terminal event —
        // providers emit it for mid-run stderr output too. Run teardown is
        // always signalled by the unified 'complete' that follows.

        case 'permission_request': {
          if (!msg.requestId) break;
          if (isActionablePermissionRequest({ toolName: msg.toolName })) {
            void playSessionNotification({ event: 'attention', sessionId: soundSessionId });
            notifyLocally('attention');
            // 需要处理的请求用 warning 触感，与「完成」的 success 触感区分开。
            void triggerNotificationHaptic({ type: 'warning' });
          }

          if (sid === activeViewSessionId) {
            const previousPendingPermissionRequests = pendingPermissionRequestsRef.current;
            if (!previousPendingPermissionRequests.some((request) => request.requestId === msg.requestId)) {
              const nextPendingPermissionRequests = [...previousPendingPermissionRequests, {
                requestId: msg.requestId as string,
                toolName: (msg.toolName as string) || 'UnknownTool',
                input: msg.input,
                context: msg.context,
                sessionId: sid || null,
                provider: msg.provider as PendingPermissionRequest['provider'],
                receivedAt: new Date(),
              }];

              pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
              setPendingPermissionRequests(nextPendingPermissionRequests);
            }
          }
          // The drawer's copy runs with the same permission mode as the
          // conversation it branched from, so its prompts have to reach the
          // drawer or its tools would wait forever for an answer no UI shows.
          if (sid && sid === sideAskSessionIdRef.current) {
            const request: PendingPermissionRequest = {
              requestId: msg.requestId as string,
              toolName: (msg.toolName as string) || 'UnknownTool',
              input: msg.input,
              context: msg.context,
              sessionId: sid,
              provider: msg.provider as PendingPermissionRequest['provider'],
              receivedAt: new Date(),
            };
            setSideAskPermissionRequests?.((previous) => (
              previous.some((entry) => entry.requestId === request.requestId)
                ? previous
                : [...previous, request]
            ));
          }
          if (sid) {
            onSessionProcessing?.(sid);
          }
          break;
        }

        // `permission_resolved` arrives when any client answers the prompt: it
        // retracts a replayed `permission_request` after a mid-run refresh and
        // clears the prompt in other tabs watching the same run.
        case 'permission_resolved':
        case 'permission_cancelled': {
          if (msg.requestId && sid === activeViewSessionId) {
            const nextPendingPermissionRequests = pendingPermissionRequestsRef.current.filter(
              (request: PendingPermissionRequest) => request.requestId !== msg.requestId,
            );

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);
          }
          if (msg.requestId && sid && sid === sideAskSessionIdRef.current) {
            setSideAskPermissionRequests?.((previous) => (
              previous.filter((request) => request.requestId !== msg.requestId)
            ));
          }
          break;
        }

        case 'status': {
          if (msg.text === 'token_budget' && msg.tokenBudget) {
            // The counter shows the viewed session's context; budgets from
            // other concurrently running sessions must not overwrite it.
            if (sid === activeViewSessionId) {
              setTokenBudget(msg.tokenBudget as Record<string, unknown>);
            }
          } else if (msg.text && sid) {
            onSessionProcessing?.(sid, {
              statusText: msg.text as string,
              canInterrupt: msg.canInterrupt !== false,
            });
          }
          break;
        }

        case 'task_status': {
          // A task's notification, or the patch that killed it, can leave a
          // session that was only doing background work with nothing left
          // to do. A turn in flight is left alone: its `complete` reports.
          if (
            sid
            && (msg.event === 'notification' || msg.event === 'updated')
            && getSessionActivity?.(sid)?.background
          ) {
            reportRemainingBackgroundWork(sid);
          }
          // The notification carries only a summary; the task's actual result
          // is folded onto its card by the history reader, so a card that
          // just settled live shows it only after a sync — the same sync a
          // turn's `complete` triggers. Without it the result waited for a
          // manual reload.
          if (sid && sid === activeViewSessionId && msg.event === 'notification') {
            void requestLatestMessages(sid, isActiveRef.current);
          }
          break;
        }

        // text, tool_use, tool_result, thinking, task_notification
        // → already routed to store above, no UI side effects needed
        default:
          break;
      }
    };

    return subscribe(handleEvent);
  }, [
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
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
    onWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
    onSideAskSessionGone,
    onSteerOutcome,
  ]);
}
