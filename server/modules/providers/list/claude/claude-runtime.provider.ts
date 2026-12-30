/**
 * Claude SDK Integration
 *
 * This module provides SDK-based integration with Claude using the @anthropic-ai/claude-agent-sdk.
 * It mirrors the interface of claude-cli.js but uses the SDK internally for better performance
 * and maintainability.
 *
 * Key features:
 * - Direct SDK integration without child processes
 * - Session management with abort capability
 * - Options mapping between CLI and SDK formats
 * - WebSocket message streaming
 */

import crypto from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ElicitationRequest, ElicitationResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  appendFilesInputTag,
  buildClaudeUserContent,
  normalizeImageDescriptors
} from '@/shared/image-attachments.js';
import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT
} from '@/modules/providers/list/claude/claude-models.provider.js';
import { withAgentMcpParentSessionId } from '@/shared/index.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import { readClaudeConfiguredModel } from '@/modules/providers/list/claude/claude-configured-model.provider.js';
import { askClaudeSideQuestion } from '@/modules/providers/list/claude/claude-side-question.provider.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled
} from '@/modules/notifications/index.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import {
  ClaudeQueryPool,
  type ClaudePooledQuery,
} from '@/modules/providers/list/claude/claude-query-pool.js';
import {
  getReportedClaudeContextWindow,
  rememberClaudeContextWindow
} from '@/modules/providers/services/provider-token-usage.service.js';
import { reportUnknownProviderEvent } from '@/modules/providers/services/unknown-provider-events.service.js';
import {
  createCompleteMessage,
  createDeltaBatcher,
  createNormalizedMessage,
  errorMessage,
  omitStreamedAssistantBlocks,
} from '@/shared/utils.js';
import { createToolApprovalRegistry, MCP_ELICITATION_TOOL_NAME, toElicitationAnswer } from '@/shared/tool-approval.js';
import type {
  AnyRecord,
  BackgroundTaskSummary,
  MessageKind,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
  ToolApprovalDecision,
} from '@/shared/types.js';

// The notifications module is still JavaScript, and its defaults (`dedupeKey = null`)
// infer as the only accepted types; this states the shape callers really pass.
const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;

/**
 * Every top-level SDK message type this build knows about — rendered or
 * deliberately absorbed. Mirrors the installed SDK's `SDKMessage` union; a
 * type outside it means the CLI moved ahead of this server, which deserves
 * one log line rather than silence.
 */
const KNOWN_CLAUDE_SDK_MESSAGE_TYPES = new Set([
  'assistant',
  'user',
  'result',
  'system',
  'stream_event',
  'active_goal',
  'auth_status',
  'control_request',
  'control_response',
  'conversation_reset',
  'prompt_suggestion',
  'rate_limit_event',
  'tool_progress',
  'tool_use_summary',
]);

type ClaudeQuery = ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;

/** The run's writer: the WebSocket writer adds a socket swap for reconnects. */
type ClaudeRuntimeWriter = ProviderRuntimeWriter & { updateWebSocket?(rawWs: unknown): void };

type ActiveSession = {
  connection: LiveClaudeConnection;
  instance: ClaudeQuery;
  startTime: number;
  status: 'active' | 'idle' | 'aborted';
  writer: ClaudeRuntimeWriter | null;
  // Set the moment stdin is released (abort, supersede, discard or the idle
  // ceiling). A native side question writes into that same stdin, and the SDK
  // drops a write after it has been released rather than erroring, so this
  // flag is the only signal `askSideQuestion` has to fall back to the
  // read-only fork instead.
  inputReleased: boolean;
  // Count of `askSideQuestion` native calls currently in flight against
  // this entry's live query. Carried across the mid-run re-registration
  // below (same process, same question), reset only when superseded.
  pendingNativeSideQuestions: number;
  /**
   * Delivers a user message into the running turn (see steerClaudeSDKSession).
   * Resolves false once the turn has ended and the message can no longer join
   * it; the caller then falls back to an ordinary next turn.
   */
  steerInput: SteerInput | null;
  /** Forces a parked idle connection with a hung side question to release eventually. */
  sideQuestionTimer: ReturnType<typeof setTimeout> | null;
};

type ClaudeTurn = {
  connection: LiveClaudeConnection;
  appSessionId: string | null;
  sessionSummary: string | undefined;
  writer: ClaudeRuntimeWriter;
  options: AnyRecord;
  context: ProviderRuntimeContext;
  deltaBatcher: ReturnType<typeof createDeltaBatcher>;
  terminalSent: boolean;
  turnCompleteSent: boolean;
  backgroundWorkPending: boolean;
  sawTaskEventThisTurn: boolean;
  heldForBackgroundWork: boolean;
  assistantBudgetSent: boolean;
  lastSentTokenBudget: TokenBudget | null;
  mainThreadModel: string | null;
  steeredMessageIds: Set<string>;
  pendingSteerIds: Set<string>;
  steerFollowUpTimer: ReturnType<typeof setTimeout> | null;
  idleReleaseTimer: ReturnType<typeof setTimeout> | null;
  steerIntoTurn: SteerInput;
  streamStats: StreamStats | null;
  assistantStreamFilter: (message: AnyRecord) => AnyRecord;
  superseded: boolean;
  settled: boolean;
  resolveRun: () => void;
  runPromise: Promise<void>;
};

type LiveClaudeConnection = ClaudePooledQuery & {
  appSessionId: string | null;
  pooled: boolean;
  signature: string;
  query: ClaudeQuery;
  stream: { push: (message: unknown) => boolean; release: () => void };
  turn: ClaudeTurn | null;
  state: 'turn' | 'background' | 'idle' | 'closing';
  providerSessionId: string | null;
  sessionCreatedSent: boolean;
  inputReleased: boolean;
  reportedContextWindow: number | null;
  entry: ActiveSession | null;
  lastSessionSummary: string | undefined;
  lastUserId: string | number | null;
  disposed: boolean;
  close: () => Promise<void>;
};

/** Per-run counters for `CLAUDE_STREAM_DEBUG=1`; see {@link streamStats}. */
type StreamStats = {
  sdkTypes: Record<string, number>;
  kinds: Partial<Record<MessageKind, number>>;
  textDeltas: number;
  thinkingDeltas: number;
  subagentDrops: number;
  framesSent: number;
  maxGapMs: number;
  firstDeltaAt: number | null;
  lastDeltaAt: number | null;
};

/** What a steered message carries: its text, attachments, and the id it is tracked by. */
type SteerRequest = {
  command: string;
  images?: unknown;
  files?: unknown;
  messageId: string;
};

type SteerInput = (request: SteerRequest) => Promise<boolean>;

/**
 * A context-window reading. `used` is what the window holds; `total` is its size.
 */
type TokenBudget = {
  used: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: { input: number; output: number };
};

const activeSessions = new Map<string, ActiveSession>();
// Outstanding background tasks per live session, keyed like activeSessions. An
// entry lives exactly as long as the map entry it shadows: cleared when the
// session is removed, and reset when a newer run takes the key over.
const backgroundWork = createBackgroundWorkTracker();
// Sessions cancelled via abort-session. The abort handler already sent the
// terminal `complete` (aborted: true) to the client, so the run loop must not
// emit a second one when its generator winds down.
const abortedSessionIds = new Set<string>();
const TOOL_APPROVAL_TIMEOUT_MS = parseInt(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS ?? '', 10) || 55000;

// How long background work is allowed to keep running after a turn ends. This drives
// two halves of the same behaviour:
//
//  1. Passed to the spawned CLI as CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, which is how
//     long it waits for still-running background *agents* before killing them.
//  2. A backstop on how long we hold the SDK's stdin open after a turn's `result`.
//     The SDK closes stdin as soon as a turn ends, and the CLI reads that EOF as
//     "print wind-down" — killing background *shells* after a short grace period,
//     which the ceiling above does not cover. Holding stdin open also lets the CLI
//     push follow-up turns (background-task completions, Monitor notifications,
//     scheduled wake-ups).
//
// The hold normally ends long before this: a turn with nothing outstanding closes
// stdin immediately, background work releases it as soon as it reports back, and a
// new turn supersedes the previous hold. This ceiling only catches background work
// that never reports at all, so an abandoned session cannot leak a CLI process
// forever. The timer resets on every message, so it measures silence, not total time.
const BG_WAIT_CEILING_MS = 30 * 60 * 1000;

// How long a turn that ended with steered messages still unread waits for the
// follow-up turn the CLI runs them in, before giving up and ending the run.
// That turn normally starts within milliseconds of the `result`; this only
// bounds a CLI that dropped them, so the session is not left processing.
const STEER_FOLLOW_UP_GRACE_MS = 30 * 1000;

const TOOLS_REQUIRING_INTERACTION = new Set(['AskUserQuestion', 'ExitPlanMode']);

/**
 * Turns the client's answer to an McpElicitation request into the MCP result.
 * The panel accepts with `updatedInput.content` and declines with a denial. No
 * answer at all (an abort, a closed run) is `cancel`, never an invented accept.
 */
function toElicitationResult(decision: ToolApprovalDecision, mode: ElicitationRequest['mode']): ElicitationResult {
  return toElicitationAnswer(decision, mode);
}

// Ultracode is a session-scoped setting rather than an SDK effort level: it pairs xhigh
// effort with standing dynamic-workflow orchestration, and the CLI only honours it when
// Workflows are enabled. The catalog offers it as an effort choice for the picker, so the
// selection is translated back into the two options the SDK actually understands here.
const ULTRACODE_SDK_EFFORT = 'xhigh';

function resolveClaudeEffort(
  model: string,
  effort: unknown,
  modelsDefinition: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS,
): string | undefined {
  const selectedModel = modelsDefinition?.OPTIONS?.find((option) => option.value === model) || null;
  const allowedEfforts = selectedModel?.effort?.values
    ?.map((value) => value.value) || [];
  return typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;
}

/**
 * Writes the resolved effort choice onto the SDK options, expanding `ultracode` into the
 * xhigh effort level plus the session-scoped settings it requires.
 * @param {Object} sdkOptions - SDK options being built
 * @param {string|undefined} resolvedEffort - Catalog-validated effort selection
 */
function applyClaudeEffort(sdkOptions: AnyRecord, resolvedEffort: string | undefined) {
  if (!resolvedEffort) {
    return;
  }

  if (resolvedEffort !== CLAUDE_ULTRACODE_EFFORT) {
    sdkOptions.effort = resolvedEffort;
    return;
  }

  sdkOptions.effort = ULTRACODE_SDK_EFFORT;
  sdkOptions.settings = {
    ...(sdkOptions.settings || {}),
    ultracode: true,
    enableWorkflows: true
  };
}

function createRequestId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

// Outstanding permission questions, answered by the chat transport and listed
// back to a reconnecting tab. One registry per runtime: ids are unique across
// providers, but a provider must never list another's prompts.
const claudeApprovals = createToolApprovalRegistry(TOOL_APPROVAL_TIMEOUT_MS);
const waitForToolApproval = claudeApprovals.wait;
const resolveToolApproval = claudeApprovals.resolve;
const getPendingApprovalsForSession = claudeApprovals.listPending;

// Match stored permission entries against a tool + input combo.
// This only supports exact tool names and the Bash(command:*) shorthand
// used by the UI; it intentionally does not implement full glob semantics,
// introduced to stay consistent with the UI's "Allow rule" format.
function matchesToolPermission(entry: string, toolName: string, input: unknown) {
  if (!entry || !toolName) {
    return false;
  }

  if (entry === toolName) {
    return true;
  }

  const bashMatch = entry.match(/^Bash\((.+):\*\)$/);
  if (toolName === 'Bash' && bashMatch) {
    const allowedPrefix = bashMatch[1];
    let command = '';

    if (typeof input === 'string') {
      command = input.trim();
    } else if (input && typeof input === 'object' && typeof (input as AnyRecord).command === 'string') {
      command = (input as AnyRecord).command.trim();
    }

    if (!command) {
      return false;
    }

    return command.startsWith(allowedPrefix);
  }

  return false;
}

/**
 * Environment for the spawned CLI. Forwards all host env vars (e.g. ANTHROPIC_BASE_URL);
 * since SDK 0.2.113, options.env replaces process.env instead of overlaying it.
 *
 * Claude Code turns the Artifact tools off for SDK-driven sessions unless
 * CLAUDE_CODE_ARTIFACT is set, so a session continued from this UI would lose them.
 * Default it on; a host value (e.g. CLAUDE_CODE_ARTIFACT=0) still wins.
 *
 * @param {NodeJS.ProcessEnv} [hostEnv] - Environment to forward, `process.env` by default
 * @returns {NodeJS.ProcessEnv} Environment for the spawned CLI
 */
export function buildClaudeSdkEnv(hostEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    CLAUDE_CODE_ARTIFACT: '1',
    CLAUDE_CODE_ENTRYPOINT: 'claudecodeui',
    ...hostEnv,
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(BG_WAIT_CEILING_MS),
  };
}

export function mapCliOptionsToSDK(options: AnyRecord = {}) {
  const {
    providerSessionId,
    cwd,
    toolsSettings,
    permissionMode,
    effort,
    resumeAnchorId,
    resumeFromScratch,
    enforcePermissionMode,
    settingsFile,
    unattended,
  } = options;

  const sdkOptions: AnyRecord = {};

  sdkOptions.env = buildClaudeSdkEnv();

  // Resolve the executable eagerly on Windows because the SDK uses raw child_process.spawn,
  // which does not reliably follow npm's shell wrappers like cross-spawn does.
  // When nothing resolves the option stays unset on purpose: the SDK then falls back to the
  // binary it ships, which beats handing it a bare `claude` that raw spawn can never launch.
  const claudeExecutablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (claudeExecutablePath) {
    sdkOptions.pathToClaudeCodeExecutable = claudeExecutablePath;
  }

  if (cwd) {
    sdkOptions.cwd = cwd;
  }

  // Nobody is watching a scheduled run, and plan mode ends by waiting on
  // `ExitPlanMode` indefinitely. A stored plan preference is therefore run as
  // the default mode instead of hanging the task forever.
  const requestedPermissionMode = unattended && permissionMode === 'plan' ? 'default' : permissionMode;

  // A chat turn's 'default' means "whatever the user's settings say", so it is left unset and the SDK applies
  // permissions.defaultMode. A caller that explicitly asked for a mode (the Agent API) gets exactly that mode,
  // including 'default', so a user-level bypass setting cannot silently skip the approvals it asked for.
  if (requestedPermissionMode && (requestedPermissionMode !== 'default' || enforcePermissionMode === true)) {
    sdkOptions.permissionMode = requestedPermissionMode;
  }

  const settings = toolsSettings || {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false
  };

  if (settings.skipPermissions && requestedPermissionMode !== 'plan') {
    sdkOptions.permissionMode = 'bypassPermissions';
  }

  let allowedTools = [...(settings.allowedTools || [])];

  if (requestedPermissionMode === 'plan') {
    const planModeTools = ['Read', 'Task', 'exit_plan_mode', 'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch'];
    for (const tool of planModeTools) {
      if (!allowedTools.includes(tool)) {
        allowedTools.push(tool);
      }
    }
  }

  sdkOptions.allowedTools = allowedTools;

  // Use the tools preset to make all default built-in tools available (including AskUserQuestion).
  // This was introduced in SDK 0.1.57. Omitting this preserves existing behavior (all tools available),
  // but being explicit ensures forward compatibility and clarity.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  sdkOptions.disallowedTools = settings.disallowedTools || [];

  // "Default" in the picker means the CLI's own default, and that is the model
  // the user configured for it when there is one. Passing the alias itself
  // would override that model with the account's default.
  const selectedModel = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;
  sdkOptions.model = selectedModel === CLAUDE_PREDEFINED_MODELS.DEFAULT && options.configuredModel
    ? options.configuredModel
    : selectedModel;

  // The effort levels are the picked option's: a configured model is not in the catalog.
  applyClaudeEffort(sdkOptions, resolveClaudeEffort(
    selectedModel,
    effort,
    options.effortModels || CLAUDE_PREDEFINED_MODELS,
  ));

  sdkOptions.systemPrompt = {
    type: 'preset',
    preset: 'claude_code'
  };

  sdkOptions.settingSources = ['project', 'user', 'local'];

  // A user-configured settings file (the claude --settings equivalent) applies
  // to the whole run — unless an inline settings object is already present.
  // The only writer of an inline object today is applyClaudeEffort's ultracode
  // branch, which must keep working for effort = ultracode even when a file is
  // configured, so a file never overwrites it.
  if (typeof settingsFile === 'string' && settingsFile.trim() && !sdkOptions.settings) {
    sdkOptions.settings = settingsFile.trim();
  }

  // The SDK resumes with the provider-native session id, never the app id.
  // `resumeFromScratch` is set when the very first prompt of a conversation was
  // edited: there is nothing before it to resume through, so the turn has to
  // start the conversation over instead.
  if (providerSessionId && !resumeFromScratch) {
    sdkOptions.resume = providerSessionId;

    // Editing an already-sent message re-runs the conversation truncated just
    // before it. `resumeSessionAt` is inclusive of the uuid it names, so the
    // caller resolves the last row to KEEP and passes that — never the edited
    // turn itself, which would leave the original prompt in context.
    if (resumeAnchorId) {
      sdkOptions.resumeSessionAt = resumeAnchorId;
    }
  }

  // Emit token-level `stream_event` frames so the WebUI renders Claude replies
  // incrementally instead of waiting for the whole assistant message. This is
  // the default provider's default path, so CLAUDE_PARTIAL_MESSAGES=0 is kept
  // as an operator escape hatch (see
  // docs/research/claude-partial-streaming-plan.md §2.5).
  sdkOptions.includePartialMessages = process.env.CLAUDE_PARTIAL_MESSAGES !== '0';

  return sdkOptions;
}

/** Process-wide pool of warm Claude query connections, keyed by app session id. */
const claudeQueryPool = new ClaudeQueryPool<LiveClaudeConnection>();

/**
 * Clears the timers a turn may have outstanding. Called on every exit path so
 * a finished turn can never wake up and touch the connection again.
 */
function clearTurnTimers(turn: ClaudeTurn): void {
  if (turn.steerFollowUpTimer) {
    clearTimeout(turn.steerFollowUpTimer);
    turn.steerFollowUpTimer = null;
  }
  if (turn.idleReleaseTimer) {
    clearTimeout(turn.idleReleaseTimer);
    turn.idleReleaseTimer = null;
  }
}

/** Ends the run promise once, dropping anything still buffered for the turn. */
function settleTurnRun(turn: ClaudeTurn): void {
  if (turn.settled) {
    return;
  }
  turn.settled = true;
  clearTurnTimers(turn);
  turn.deltaBatcher.dispose();
  turn.resolveRun();
}

/** Closes the connection's stdin and records that no further native writes work. */
function releaseConnectionInput(connection: LiveClaudeConnection): void {
  if (connection.inputReleased) {
    return;
  }
  connection.inputReleased = true;
  if (connection.entry) {
    connection.entry.inputReleased = true;
  }
  connection.stream.release();
}

/** Removes every activeSessions key that points at this connection. */
function removeActiveEntriesFor(connection: LiveClaudeConnection): void {
  for (const [key, entry] of activeSessions) {
    if (entry.connection === connection) {
      if (entry.sideQuestionTimer) {
        clearTimeout(entry.sideQuestionTimer);
        entry.sideQuestionTimer = null;
      }
      activeSessions.delete(key);
    }
  }
  connection.entry = null;
}

/** The app/provider key a connection's active entry is registered under. */
function connectionSessionKey(connection: LiveClaudeConnection): string | null {
  return connection.appSessionId || connection.providerSessionId || null;
}

/**
 * Makes sure an activeSessions entry exists for the connection and marks it
 * active for the turn that just attached. When a reused connection already has
 * an idle entry, the entry's pending side-question state is carried forward.
 */
function activateConnectionForTurn(connection: LiveClaudeConnection, turn: ClaudeTurn): void {
  const key = connectionSessionKey(connection);
  if (!key) {
    return;
  }
  let entry = activeSessions.get(key);
  if (!entry || entry.connection !== connection) {
    if (entry) {
      // A different connection under the same key is being superseded.
      if (entry.sideQuestionTimer) {
        clearTimeout(entry.sideQuestionTimer);
        entry.sideQuestionTimer = null;
      }
      activeSessions.delete(key);
      entry = undefined;
    }
    entry = {
      connection,
      instance: connection.query,
      startTime: Date.now(),
      status: 'active',
      writer: turn.writer,
      inputReleased: connection.inputReleased,
      pendingNativeSideQuestions: 0,
      steerInput: turn.steerIntoTurn,
      sideQuestionTimer: null,
    };
  }
  const continuingActiveEntry = entry.connection === connection && entry.status === 'active';
  if (entry.sideQuestionTimer) {
    clearTimeout(entry.sideQuestionTimer);
    entry.sideQuestionTimer = null;
  }
  entry.connection = connection;
  entry.instance = connection.query;
  entry.startTime = continuingActiveEntry && entry.startTime > 0 ? entry.startTime : Date.now();
  entry.status = 'active';
  entry.writer = turn.writer;
  entry.inputReleased = connection.inputReleased;
  entry.steerInput = turn.steerIntoTurn;
  activeSessions.set(key, entry);
  connection.entry = entry;
  connection.lastSessionSummary = turn.sessionSummary;
  connection.lastUserId = (turn.writer as AnyRecord)?.userId ?? connection.lastUserId ?? null;
  sessionHistoryCache.invalidate(key);
}

/**
 * Wiper for a superseded live connection: the old run must not emit anything
 * more, and its process is closed by the pool as part of the same acquire.
 */
function supersedeLiveConnection(connection: LiveClaudeConnection): void {
  const oldTurn = connection.turn;
  connection.state = 'closing';
  if (oldTurn) {
    oldTurn.superseded = true;
    if (connection.turn === oldTurn) {
      connection.turn = null;
    }
    settleTurnRun(oldTurn);
  }
}

/**
 * Closes a connection and drops it from the active maps. Stopping outstanding
 * background tasks happens before stdin is released: the CLI waits for them
 * on wind-down, and the SDK drops control requests written after stdin ends.
 */
async function discardConnection(connection: LiveClaudeConnection): Promise<void> {
  if (connection.disposed) {
    return;
  }
  connection.disposed = true;
  connection.state = 'closing';
  const key = connectionSessionKey(connection);
  if (connection.appSessionId) {
    claudeQueryPool.remove(connection.appSessionId, connection);
  }
  if (key) {
    for (const task of backgroundWork.outstanding(key)) {
      try {
        Promise.resolve((connection.query as AnyRecord)?.stopTask?.(task.taskId)).catch(() => {});
      } catch {
        // Same as a rejected stop.
      }
    }
    backgroundWork.clear(key);
    sessionHistoryCache.invalidate(key);
  }
  const turn = connection.turn;
  if (turn) {
    connection.turn = null;
    settleTurnRun(turn);
  }
  releaseConnectionInput(connection);
  removeActiveEntriesFor(connection);
  try {
    await Promise.resolve((connection.query as unknown as { close?: () => unknown }).close?.()).catch(() => {});
  } catch {
    // Best-effort teardown of an SDK query.
  }
}

/** Releases the process an earlier run still holds for one session. */
function releaseHeldSession(sessionId: string): void {
  const existing = getSession(sessionId);
  if (existing?.connection) {
    closeReplacedConnection(existing.connection);
    return;
  }
  const pooled = claudeQueryPool.peek(sessionId);
  if (pooled) {
    closeReplacedConnection(pooled.value);
  }
}

/** Closes a held/busy connection before a new turn takes its session over. */
function closeReplacedConnection(connection: LiveClaudeConnection): void {
  supersedeLiveConnection(connection);
  // When the connection came from the pool without a turn (a stale idle
  // entry), there is nothing to stop; the acquire path closes it.
  const pooled = connection.appSessionId ? claudeQueryPool.peek(connection.appSessionId) : null;
  if (pooled?.value === connection) {
    claudeQueryPool.remove(connection.appSessionId!, connection);
    void discardConnection(connection);
  }
}

function removeSession(sessionId: string): void {
  activeSessions.delete(sessionId);
  backgroundWork.clear(sessionId);
  sessionHistoryCache.invalidate(sessionId);
}

function getSession(sessionId: string): ActiveSession | undefined {
  return activeSessions.get(sessionId);
}

/**
 * Transforms SDK messages to WebSocket format expected by frontend
 * @param {Object} sdkMessage - SDK message object
 * @returns {Object} Transformed message ready for WebSocket
 */
function transformMessage(sdkMessage: AnyRecord): AnyRecord {
  // `parent_tool_use_id` lives only on the SDK wrapper, never on the nested
  // stream event. Read it before unwrapping so subagent filtering (which
  // depends on this field) keeps working afterwards.
  const parentToolUseId = sdkMessage?.parent_tool_use_id || null;

  // Partial assistant messages arrive as `{ type: 'stream_event', event }`,
  // but the adapter matches on the raw event's own `type` (content_block_*,
  // message_stop, …). Unwrap the envelope here so it never reaches the shared
  // normalizeMessageRows, keeping the history path untouched.
  if (sdkMessage?.type === 'stream_event' && sdkMessage.event && typeof sdkMessage.event === 'object') {
    const unwrapped: AnyRecord = { ...sdkMessage.event };
    if (parentToolUseId) {
      unwrapped.parentToolUseId = parentToolUseId;
    }
    return unwrapped;
  }

  // Extract parent_tool_use_id for subagent tool grouping
  if (parentToolUseId) {
    return {
      ...sdkMessage,
      parentToolUseId
    };
  }
  return sdkMessage;
}

/**
 * Prevents the SDK's full assistant block snapshots from duplicating content
 * already published through partial-message deltas. Tool blocks are retained.
 * State resets at the next main-thread assistant message boundary.
 *
 * @returns {(sdkMessage: Object) => Object} Stateful SDK message filter
 */
function createClaudeAssistantStreamFilter() {
  let streamedText = false;
  let streamedThinking = false;

  return (sdkMessage: AnyRecord) => {
    // Subagent partial frames are filtered separately and must not alter the
    // main thread's current streaming window.
    if (sdkMessage?.parent_tool_use_id) {
      return sdkMessage;
    }

    if (sdkMessage?.type === 'stream_event') {
      const event = sdkMessage.event;
      if (event?.type === 'message_start') {
        streamedText = false;
        streamedThinking = false;
      } else if (event?.type === 'content_block_delta') {
        if (event.delta?.type === 'text_delta' && event.delta.text) {
          streamedText = true;
        } else if (event.delta?.type === 'thinking_delta' && event.delta.thinking) {
          streamedThinking = true;
        }
      }
      return sdkMessage;
    }

    if (sdkMessage?.type !== 'assistant' || !Array.isArray(sdkMessage.message?.content)) {
      return sdkMessage;
    }

    return {
      ...sdkMessage,
      message: {
        ...sdkMessage.message,
        content: omitStreamedAssistantBlocks(sdkMessage.message.content, {
          text: streamedText,
          thinking: streamedThinking,
        }),
      },
    };
  };
}

/**
 * True for the user bubble the SDK echoes for a subagent's own prompt.
 *
 * Subagent traffic carries `parent_tool_use_id`, so this echo lands in the main
 * thread and stacks a second copy of the prompt right below the Agent tool card
 * that already displays it. It also disappears on reload, because the transcript
 * keeps that turn in the subagent's sidechain rather than the session file.
 * @param {Object} message - Normalized message about to be sent to the client
 * @returns {boolean}
 */
export function isSubagentPromptEcho(message: AnyRecord | null | undefined) {
  return Boolean(message?.parentToolUseId) && message?.role === 'user' && message?.kind === 'text';
}

/**
 * True for the compaction summary the SDK streams right after a compaction.
 *
 * The transcript flags this row `isCompactSummary`, but the live stream yields
 * it as a plain synthetic user message. Without the flag the client renders a
 * large user bubble until the page is reloaded from history. Used by the
 * runtime loop below and pinned by the providers module's tests.
 * @param {Object} sdkMessage - SDK stream message
 * @returns {boolean}
 */
export function isLiveCompactSummary(sdkMessage: AnyRecord | null | undefined) {
  const content = sdkMessage?.message?.content;
  return sdkMessage?.type === 'user'
    && sdkMessage.isSynthetic === true
    && !sdkMessage.parent_tool_use_id
    && typeof content === 'string'
    && content.startsWith('This session is being continued from a previous conversation');
}

/**
 * True for a subagent's partial stream frames.
 *
 * They must not reach the main thread: a `stream_delta` would concatenate into
 * the main reply's placeholder, and a `stream_end` would finalize that
 * placeholder mid-flight. Full `tool_use` / `tool_result` frames are
 * deliberately exempt — subagent grouping depends on them, and they are the
 * only subagent traffic forwarded today.
 *
 * Thinking deltas need no separate case: they ride the same `stream_delta`
 * kind (distinguished by `streamChannel`), so this predicate already drops a
 * subagent's reasoning before it can leak into the main thread's thinking row.
 * @param {Object} message - Normalized message about to be sent to the client
 * @returns {boolean}
 */
export function isSubagentPartialEvent(message: AnyRecord | null | undefined): boolean {
  return Boolean(message?.parentToolUseId)
    && (message?.kind === 'stream_delta' || message?.kind === 'stream_end');
}

function readNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The window a budget is measured against: the one the SDK reported for the
 * session's model when known, else the server-wide CONTEXT_WINDOW setting.
 * @param {number|null|undefined} reportedContextWindow - SDK-reported window
 * @returns {number} Context window in tokens
 */
function resolveContextWindow(reportedContextWindow?: number | null): number {
  if (typeof reportedContextWindow === 'number' && Number.isFinite(reportedContextWindow) && reportedContextWindow > 0) {
    return reportedContextWindow;
  }
  return parseInt(process.env.CONTEXT_WINDOW ?? '', 10) || 160000;
}

/**
 * Reads the context window the SDK measured for the model that served a turn.
 *
 * `result.modelUsage` has one entry per model the turn billed, subagents'
 * included, so the entry has to be the main thread's model. Its key is the id
 * the CLI requested, which for a 1M variant carries a `[1m]` suffix that the
 * assistant rows' `message.model` lacks (`claude-sonnet-5-5[1m]` vs
 * `claude-sonnet-5-5`); newer CLIs also state the bare id as `canonicalModel`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {string|null} mainModel - `message.model` of the turn's main-thread assistant rows
 * @returns {number|null} The reported window, or null when there is none
 */
function readReportedContextWindow(sdkMessage: AnyRecord, mainModel: string | null): number | null {
  const modelUsage = sdkMessage?.type === 'result' ? sdkMessage.modelUsage : null;
  if (!modelUsage || typeof modelUsage !== 'object') {
    return null;
  }

  const reported = Object.entries(modelUsage as Record<string, AnyRecord>).filter(
    ([, modelData]) => modelData && typeof modelData === 'object' && readNumber(modelData.contextWindow) > 0
  );
  const exactMatch = reported.find(([modelKey]) => modelKey === mainModel);
  const variantMatch = reported.find(([modelKey, modelData]) => (
    Boolean(mainModel)
    && (modelData.canonicalModel === mainModel || modelKey.replace(/\[[^\]]*\]$/, '') === mainModel)
  ));
  // A turn that billed a single model was served by it, whatever it is called.
  const entry = exactMatch ?? variantMatch ?? (reported.length === 1 ? reported[0] : null);
  return entry ? readNumber(entry[1].contextWindow) : null;
}

/**
 * Builds a context-window budget from an Anthropic-shaped usage payload.
 *
 * `input_tokens + cache_read + cache_creation` is one request's whole prompt,
 * which is exactly what the context window holds at that moment. A block that
 * accounts for no tokens produces no budget: the SDK stamps synthetic frames
 * (interrupts, API errors, "No response requested") with an all-zero usage, and
 * publishing one hides the composer's counter until the next real reading —
 * these are the same rows `summarizeClaudeTokenUsage` skips when reading a
 * transcript.
 * @param {Object} messageUsage - Anthropic usage payload
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object, or null when the payload is empty
 */
function buildTokenBudget(messageUsage: AnyRecord, reportedContextWindow?: number | null): TokenBudget | null {
  const directInputTokens = readNumber(messageUsage.input_tokens ?? messageUsage.inputTokens);
  const cacheCreationTokens = readNumber(messageUsage.cache_creation_input_tokens ?? messageUsage.cacheCreationInputTokens ?? messageUsage.cacheCreationTokens);
  const cacheReadTokens = readNumber(messageUsage.cache_read_input_tokens ?? messageUsage.cacheReadInputTokens ?? messageUsage.cacheReadTokens);
  const cacheTokens = cacheCreationTokens + cacheReadTokens;
  const inputTokens = directInputTokens + cacheTokens;
  const outputTokens = readNumber(messageUsage.output_tokens ?? messageUsage.outputTokens);
  if (inputTokens === 0 && outputTokens === 0) {
    return null;
  }
  const contextWindow = resolveContextWindow(reportedContextWindow);

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Extracts the session's context-window usage from an SDK stream message.
 *
 * Assistant messages describe the context window: each one reports the
 * prompt its own request carried. A `compact_boundary` does too, with the
 * count the compaction left behind. The turn-ending `result` is deliberately
 * not a source here — see `extractCumulativeTokenBudget`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractTokenBudget(sdkMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  if (!sdkMessage || typeof sdkMessage !== 'object') {
    return null;
  }

  // Subagent traffic (parent_tool_use_id set) reports the subagent's own
  // context window, not this session's — surfacing it makes the counter drop
  // to the subagent's number and bounce back on the next main-thread event.
  const message = sdkMessage as AnyRecord;
  if (message.parent_tool_use_id) {
    return null;
  }

  // A compaction replaces the history with a summary. No assistant message
  // follows it until the next turn, so without this the counter keeps the
  // pre-compaction figure for as long as the session sits idle.
  if (message.type === 'system' && message.subtype === 'compact_boundary' && message.isSidechain !== true) {
    const metadata = (message.compact_metadata ?? message.compactMetadata) as AnyRecord | undefined;
    const postCompactionTokens = readNumber(metadata?.post_tokens ?? metadata?.postTokens);
    return postCompactionTokens > 0
      ? buildTokenBudget({ input_tokens: postCompactionTokens }, reportedContextWindow)
      : null;
  }

  // Only assistant messages carry Anthropic-shaped usage. System
  // task_progress/task_notification events have a top-level `usage` too, but
  // shaped {total_tokens, tool_uses, duration_ms} — reading Anthropic keys
  // off it yields an all-zero budget that flashes "0" in the composer.
  if (message.type !== 'assistant') {
    return null;
  }

  const messageUsage = message.message?.usage;
  if (!messageUsage || typeof messageUsage !== 'object') {
    return null;
  }

  return buildTokenBudget(messageUsage, reportedContextWindow);
}

/**
 * Last-resort budget read from a turn's `result` message.
 *
 * `result.usage` and `result.modelUsage` are the turn's *bill*: every request
 * the turn made, summed, including each subagent's. A turn that made four
 * requests therefore reports roughly four times the context the conversation
 * actually holds, so publishing it made the counter leap at the end of a turn
 * and fall back on the next assistant message — worst with subagents running,
 * whose requests inflate the sum without ever entering this session's context.
 *
 * It is still the only usage an SDK build that reports none per assistant
 * message ever emits, so it stays available for the caller to use when a turn
 * produced no assistant budget at all.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractCumulativeTokenBudget(rawMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  const sdkMessage = rawMessage as AnyRecord | null;
  if (!sdkMessage || typeof sdkMessage !== 'object' || sdkMessage.type !== 'result') {
    return null;
  }

  if (sdkMessage.usage && typeof sdkMessage.usage === 'object') {
    return buildTokenBudget(sdkMessage.usage, reportedContextWindow);
  }

  if (!sdkMessage.modelUsage || typeof sdkMessage.modelUsage !== 'object') {
    return null;
  }

  // Fallback for older SDK messages with only modelUsage
  const modelKey = Object.keys(sdkMessage.modelUsage)[0];
  const modelData = sdkMessage.modelUsage[modelKey];

  if (!modelData || typeof modelData !== 'object') {
    return null;
  }

  const inputTokens = readNumber(modelData.cumulativeInputTokens ?? modelData.inputTokens);
  const outputTokens = readNumber(modelData.cumulativeOutputTokens ?? modelData.outputTokens);
  const totalUsed = inputTokens + outputTokens;
  // Same rule as `buildTokenBudget`: an empty bill is no reading at all.
  if (totalUsed === 0) {
    return null;
  }
  const contextWindow = resolveContextWindow(reportedContextWindow);

  return {
    used: totalUsed,
    total: contextWindow,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

// Tool calls that leave work running past the end of a turn. Bash and Agent only
// count when they are backgrounded; the rest defer or watch work by nature.
// Workflow belongs here rather than in a branch of its own: its input schema has
// no foreground option at all, so every call returns a task id immediately and
// reports back in a later turn.
const DEFERRED_WORK_TOOLS = new Set(['Monitor', 'ScheduleWakeup', 'CronCreate', 'TaskCreate', 'Workflow']);

/**
 * Detects tool calls that keep working after the turn's `result` arrives.
 *
 * Only turns that start background work need their CLI process held open; every
 * other turn can let it exit immediately, as it did before the hold existed.
 *
 * Used by the providers module's tests, which pin the tool matching directly:
 * the alternative is driving a whole SDK run to observe whether stdin was held,
 * and the cost of getting this wrong is silently killed background work.
 *
 * @param {Object} sdkMessage - SDK stream message
 * @returns {boolean} True when the message launches work that outlives the turn
 */
export function startsBackgroundWork(sdkMessage: AnyRecord | null | undefined) {
  const content = sdkMessage?.message?.content;
  if (!Array.isArray(content)) {
    return false;
  }

  return content.some((block: AnyRecord | null) => {
    if (block?.type !== 'tool_use') {
      return false;
    }
    if (block.name === 'Bash') {
      return block.input?.run_in_background === true;
    }
    // A backgrounded subagent outlives the turn exactly like a backgrounded
    // Bash does, so the process has to be held open for it to report back.
    // Agents background by default — `run_in_background` is optional and only
    // an explicit `false` opts out — hence `!== false` rather than `=== true`.
    // A foreground agent must stay out of DEFERRED_WORK_TOOLS: it never pushes
    // a follow-up turn, so it would pin the process for the full ceiling.
    if (block.name === 'Agent') {
      return block.input?.run_in_background !== false;
    }
    return DEFERRED_WORK_TOOLS.has(block.name);
  });
}

// `task_updated` patch statuses after which a task is gone for good. `pending`,
// `running` and `paused` are still outstanding; `killed` is what the CLI
// writes when it stops a task itself (the task notification spells it
// `stopped`).
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'killed']);

/**
 * Tracks the background tasks each live session still has outstanding, folded
 * from the `system` task events the SDK stream already carries.
 *
 * `startsBackgroundWork` above only knows that a turn *launched* something
 * lasting; this knows what is still running and which task ids it answers to,
 * which is what the running-sessions list and a stop request need once the
 * turn's `result` has gone out and nothing else remembers the session is busy.
 *
 * Verified against a real query (SDK 0.3.165): `task_started` carries
 * `task_id`, `tool_use_id`, `task_type` and `description` for every agent,
 * workflow and backgrounded command (a foreground Bash emits nothing);
 * `task_notification` settles a task with any status; `task_updated` carries
 * only `task_id` and a patch, and is terminal when the patch's `status` is.
 * Housekeeping tasks the CLI starts on its own have no `tool_use_id` and are
 * not tracked — nothing in the transcript could show them.
 *
 * Exported so the folding can be driven with the four event shapes directly;
 * the runtime keeps one instance keyed like `activeSessions`.
 *
 */
export function createBackgroundWorkTracker() {
  const sessions = new Map<string, Map<string, BackgroundTaskSummary>>();
  /**
   * Tool-use ids the session's own turns issued. A task started for a call an
   * agent made inside its own transcript — a workflow agent's backgrounded
   * command, say — reaches this stream too, and nothing in the parent
   * transcript could show it; it is kept for stopping but flagged `nested`.
   */
  const ownToolUseIds = new Map<string, Set<string>>();

  const remove = (sessionKey: string, taskId: string) => {
    const tasks = sessions.get(sessionKey);
    if (!tasks) {
      return;
    }
    tasks.delete(taskId);
    if (tasks.size === 0) {
      sessions.delete(sessionKey);
    }
  };

  return {
    apply(sessionKey: string, message: AnyRecord | null | undefined) {
      if (message?.type === 'assistant' && !message.parent_tool_use_id) {
        const content = message.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'tool_use' && typeof block.id === 'string') {
              let ids = ownToolUseIds.get(sessionKey);
              if (!ids) {
                ids = new Set<string>();
                ownToolUseIds.set(sessionKey, ids);
              }
              ids.add(block.id);
            }
          }
        }
        return;
      }
      if (message?.type !== 'system' || typeof message.task_id !== 'string') {
        return;
      }
      switch (message.subtype) {
        case 'task_started': {
          if (typeof message.tool_use_id !== 'string') {
            return;
          }
          const task: BackgroundTaskSummary = {
            taskId: message.task_id,
            toolUseId: message.tool_use_id,
            taskType: message.task_type,
            description: message.description,
            startedAt: Date.now()
          };
          if (typeof message.workflow_name === 'string') {
            task.workflowName = message.workflow_name;
          }
          if (!ownToolUseIds.get(sessionKey)?.has(message.tool_use_id)) {
            task.nested = true;
          }
          let tasks = sessions.get(sessionKey);
          if (!tasks) {
            tasks = new Map<string, BackgroundTaskSummary>();
            sessions.set(sessionKey, tasks);
          }
          tasks.set(task.taskId, task);
          return;
        }
        case 'task_notification':
          remove(sessionKey, message.task_id);
          return;
        case 'task_updated':
          if (TERMINAL_TASK_STATUSES.has(message.patch?.status)) {
            remove(sessionKey, message.task_id);
          }
          return;
        default:
      }
    },

    hasOutstanding(sessionKey: string) {
      return sessions.has(sessionKey);
    },

    has(sessionKey: string, taskId: string) {
      return Boolean(sessions.get(sessionKey)?.has(taskId));
    },

    outstanding(sessionKey: string): BackgroundTaskSummary[] {
      return Array.from(sessions.get(sessionKey)?.values() ?? []);
    },

    clear(sessionKey: string) {
      sessions.delete(sessionKey);
      ownToolUseIds.delete(sessionKey);
    },

    list() {
      return Array.from(sessions, ([sessionId, tasks]) => ({
        sessionId,
        tasks: Array.from(tasks.values())
      }));
    }
  };
}

/**
 * Builds the SDK user messages for one turn.
 *
 * Always returns SDKUserMessage records rather than a bare string: a string
 * prompt makes the SDK flag the query as single-turn and close stdin the moment
 * the turn's `result` arrives, which kills the CLI's background tasks. Plain
 * text turns carry string content; turns with image attachments carry the
 * prompt text plus one base64 `image` block per attachment (read from the
 * global `~/.cloudcli/assets` folder).
 *
 * @param {string} command - User prompt
 * @param {Array} images - Image descriptors ({ path, name?, mimeType? })
 * @param {Array} files - Non-image attachment descriptors
 * @param {string} cwd - Project working directory attachment paths resolve against
 * @returns {Promise<Array<Object>>} SDKUserMessage records for the turn
 */
async function buildPromptMessages(command: string, images: unknown, files: unknown, cwd: string) {
  const promptWithFiles = appendFilesInputTag(command, files);
  const content = normalizeImageDescriptors(images).length === 0
    ? promptWithFiles
    : await buildClaudeUserContent(promptWithFiles, images, cwd);

  return [{
    type: 'user',
    message: {
      role: 'user',
      content
    },
    parent_tool_use_id: null,
    timestamp: new Date().toISOString()
  }];
}

/**
 * Wraps prompt messages in an async iterable that yields them and then parks.
 *
 * The SDK closes the CLI's stdin as soon as its input iterable is exhausted (and
 * immediately on `result` for string prompts). The CLI reads that EOF as the end
 * of the run and kills anything still going in the background, so the iterable
 * has to stay pending until we actually want the process gone.
 *
 * While it is parked, `push` writes one more message to the same stdin. That is
 * how a message sent during a turn reaches the running CLI (steering) instead of
 * waiting for the run to end. A push after `release` is refused, because the
 * CLI is already on its way out and would never read it.
 *
 * @param {Array<Object>} messages - SDKUserMessage records to send
 * @returns {{ stream: AsyncIterable, release: () => void, push: (message: unknown) => boolean }}
 */
function createHeldPromptStream(messages: unknown[]) {
  // Messages pushed while parked, waiting for the CLI to read them.
  const pending: unknown[] = [];
  let released = false;
  // Wakes the parked generator for a push or the release.
  let wake: (() => void) | null = null;

  const release = () => {
    released = true;
    wake?.();
  };

  const push = (message: unknown) => {
    if (released) {
      return false;
    }
    pending.push(message);
    wake?.();
    return true;
  };

  const stream = (async function* () {
    // The turn's own prompt always goes out, as it did before steering existed.
    for (const message of messages) {
      yield message;
    }
    for (;;) {
      while (pending.length > 0 && !released) {
        yield pending.shift();
      }
      // Keeps stdin open — the CLI stays alive until release() is called.
      if (released) {
        return;
      }
      await new Promise<void>((resolve) => { wake = resolve; });
      wake = null;
    }
  })();

  return { stream, release, push };
}

/**
 * Loads MCP server configurations from ~/.claude.json
 * @param {string} cwd - Current working directory for project-specific configs
 * @returns {Object|null} MCP servers object or null if none found
 */
async function loadMcpConfig(cwd: string | undefined): Promise<AnyRecord | null> {
  try {
    const claudeConfigPath = path.join(os.homedir(), '.claude.json');

    // Check if config file exists
    try {
      await fs.access(claudeConfigPath);
    } catch (error) {
      // File doesn't exist, return null
      // No config file
      return null;
    }

    // Read and parse config file
    let claudeConfig;
    try {
      const configContent = await fs.readFile(claudeConfigPath, 'utf8');
      claudeConfig = JSON.parse(configContent);
    } catch (error) {
      console.error('Failed to parse ~/.claude.json:', (error as Error).message);
      return null;
    }

    // Extract MCP servers (merge global and project-specific)
    let mcpServers: AnyRecord = {};

    // Add global MCP servers
    if (claudeConfig.mcpServers && typeof claudeConfig.mcpServers === 'object') {
      mcpServers = { ...claudeConfig.mcpServers };
      // Global MCP servers loaded
    }

    // Add/override with project-specific MCP servers
    if (claudeConfig.claudeProjects && cwd) {
      const projectConfig = claudeConfig.claudeProjects[cwd];
      if (projectConfig && projectConfig.mcpServers && typeof projectConfig.mcpServers === 'object') {
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        // Project MCP servers merged
      }
    }

    // Return null if no servers found
    if (Object.keys(mcpServers).length === 0) {
      return null;
    }
    return mcpServers;
  } catch (error) {
    console.error('Error loading MCP config:', (error as Error).message);
    return null;
  }
}

function turnSessionKey(turn: ClaudeTurn): string | null {
  return turn.appSessionId || turn.connection.providerSessionId || null;
}

function buildClaudeLaunchSignature(input: {
  appSessionId: string | null;
  options: AnyRecord;
  sdkOptions: AnyRecord;
  settingsDigest: string | null;
  forceFresh: boolean;
}): string {
  // `resume`/`resumeSessionAt` only matter to the launch that created the
  // process; a new session's captured id also fills `resume` on later turns,
  // which must still match the process it came from. Edit/rewind launches
  // always get a fresh nonce instead of reusing a process that already moved
  // past the anchor.
  const stable: AnyRecord = { ...input.sdkOptions };
  for (const callbackKey of ['env', 'hooks', 'onElicitation', 'canUseTool', 'resume', 'resumeSessionAt']) {
    delete stable[callbackKey];
  }
  const envRecord = (input.sdkOptions.env ?? {}) as AnyRecord;
  const envDigest = crypto.createHash('sha256')
    .update(JSON.stringify(Object.entries(envRecord).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex');
  return crypto.createHash('sha256').update(JSON.stringify({
    appSessionId: input.appSessionId,
    resumeAnchorId: input.options.resumeAnchorId ?? null,
    resumeFromScratch: Boolean(input.options.resumeFromScratch),
    forceFreshNonce: input.forceFresh ? createRequestId() : null,
    unattended: Boolean(input.options.unattended),
    settingsDigest: input.settingsDigest,
    env: envDigest,
    sdkOptions: stable,
  })).digest('hex');
}

async function digestClaudeSettingsFile(settingsFile: unknown): Promise<string | null> {
  if (typeof settingsFile !== 'string' || !settingsFile.trim()) {
    return null;
  }
  try {
    const raw = await fs.readFile(settingsFile.trim(), 'utf8');
    return crypto.createHash('sha256').update(raw).digest('hex');
  } catch {
    return 'unreadable';
  }
}

function makeTurn(connection: LiveClaudeConnection, input: {
  appSessionId: string | null;
  sessionSummary: string | undefined;
  writer: ClaudeRuntimeWriter;
  options: AnyRecord;
  context: ProviderRuntimeContext;
}): ClaudeTurn {
  let resolveRun: () => void = () => {};
  const runPromise = new Promise<void>((resolve) => { resolveRun = resolve; });
  let turn!: ClaudeTurn;
  const deltaBatcher = createDeltaBatcher((message) => {
    if (message.kind === 'complete' || message.kind === 'error') {
      turn.terminalSent = true;
    }
    const key = turnSessionKey(turn);
    if (
      message.kind === 'stream_delta'
      && (turn.terminalSent || (key && abortedSessionIds.has(key)))
    ) {
      return;
    }
    if (turn.streamStats) {
      turn.streamStats.framesSent += 1;
    }
    turn.writer.send(message);
  });
  turn = {
    connection,
    appSessionId: input.appSessionId,
    sessionSummary: input.sessionSummary,
    writer: input.writer,
    options: input.options,
    context: input.context,
    deltaBatcher,
    terminalSent: false,
    turnCompleteSent: false,
    backgroundWorkPending: false,
    sawTaskEventThisTurn: false,
    heldForBackgroundWork: false,
    assistantBudgetSent: false,
    lastSentTokenBudget: null,
    mainThreadModel: null,
    steeredMessageIds: new Set<string>(),
    pendingSteerIds: new Set<string>(),
    steerFollowUpTimer: null,
    idleReleaseTimer: null,
    steerIntoTurn: async () => false,
    streamStats: process.env.CLAUDE_STREAM_DEBUG === '1'
      ? {
        sdkTypes: {},
        kinds: {},
        textDeltas: 0,
        thinkingDeltas: 0,
        subagentDrops: 0,
        framesSent: 0,
        maxGapMs: 0,
        firstDeltaAt: null,
        lastDeltaAt: null,
      }
      : null,
    superseded: false,
    settled: false,
    assistantStreamFilter: createClaudeAssistantStreamFilter(),
    resolveRun,
    runPromise,
  };
  return turn;
}

function attachSteerInput(turn: ClaudeTurn): void {
  turn.steerIntoTurn = async ({ command: steerCommand, images, files, messageId }) => {
    if (turn.turnCompleteSent) {
      return false;
    }
    const [steerMessage] = await buildPromptMessages(steerCommand, images, files, turn.options.cwd);
    if (turn.turnCompleteSent || !steerMessage) {
      return false;
    }
    turn.pendingSteerIds.add(messageId);
    turn.steeredMessageIds.add(messageId);
    const pushed = turn.connection.stream.push({ ...steerMessage, priority: 'next', uuid: messageId });
    if (!pushed) {
      turn.pendingSteerIds.delete(messageId);
      turn.steeredMessageIds.delete(messageId);
    }
    return pushed;
  };
}

function scheduleBackgroundCeiling(turn: ClaudeTurn): void {
  if (turn.idleReleaseTimer) {
    clearTimeout(turn.idleReleaseTimer);
    turn.idleReleaseTimer = null;
  }
  turn.idleReleaseTimer = setTimeout(() => {
    turn.idleReleaseTimer = null;
    const connection = turn.connection;
    if (connection.turn !== turn || turn.superseded || connection.disposed) {
      return;
    }
    void discardConnection(connection);
  }, BG_WAIT_CEILING_MS);
  turn.idleReleaseTimer.unref?.();
}

function armSideQuestionCeiling(connection: LiveClaudeConnection): void {
  const entry = connection.entry;
  if (!entry || entry.pendingNativeSideQuestions <= 0) {
    return;
  }
  if (entry.sideQuestionTimer) {
    clearTimeout(entry.sideQuestionTimer);
  }
  entry.sideQuestionTimer = setTimeout(() => {
    entry.sideQuestionTimer = null;
    if (connection.disposed || entry.pendingNativeSideQuestions <= 0) {
      return;
    }
    void discardConnection(connection);
  }, BG_WAIT_CEILING_MS);
  entry.sideQuestionTimer.unref?.();
}

function awaitSteerFollowUp(turn: ClaudeTurn): void {
  if (turn.steerFollowUpTimer) {
    clearTimeout(turn.steerFollowUpTimer);
  }
  turn.steerFollowUpTimer = setTimeout(() => {
    turn.steerFollowUpTimer = null;
    console.warn(`[Claude SDK] Steered message(s) never started a follow-up turn for session ${turnSessionKey(turn)}; ending the run.`);
    turn.pendingSteerIds.clear();
    settleTurnResult(turn.connection, turn);
  }, STEER_FOLLOW_UP_GRACE_MS);
  turn.steerFollowUpTimer.unref?.();
}

function finishTurnToIdle(connection: LiveClaudeConnection, turn: ClaudeTurn): void {
  if (connection.turn !== turn) {
    settleTurnRun(turn);
    return;
  }
  clearTurnTimers(turn);
  turn.heldForBackgroundWork = false;
  if (connection.entry) {
    connection.entry.status = 'idle';
    connection.entry.steerInput = null;
    connection.entry.writer = null;
    connection.entry.startTime = 0;
    armSideQuestionCeiling(connection);
  }
  connection.turn = null;
  connection.state = 'idle';
  settleTurnRun(turn);
  if (connection.pooled && connection.appSessionId && !connection.disposed) {
    void claudeQueryPool.park(connection.appSessionId, connection);
  } else {
    void discardConnection(connection);
  }
}

function settleTurnResult(connection: LiveClaudeConnection, turn: ClaudeTurn): void {
  const key = turnSessionKey(turn);
  const abortPending = Boolean(key && abortedSessionIds.has(key));
  if (abortPending) {
    if (key) {
      abortedSessionIds.delete(key);
    }
    if (!turn.turnCompleteSent) {
      turn.turnCompleteSent = true;
      notifyRunStopped({
        userId: (turn.writer as AnyRecord)?.userId ?? null,
        provider: 'claude',
        sessionId: turn.appSessionId || connection.providerSessionId || null,
        sessionName: turn.sessionSummary,
        stopReason: 'aborted',
      });
    }
    turn.terminalSent = true;
    settleTurnRun(turn);
    void discardConnection(connection);
    return;
  }
  const stillOutstanding = Boolean(key && backgroundWork.hasOutstanding(key));
  const sessionIdForMessages = connection.providerSessionId || turn.appSessionId || null;
  if (!turn.turnCompleteSent) {
    turn.turnCompleteSent = true;
    turn.deltaBatcher.send(createCompleteMessage({ provider: 'claude', sessionId: sessionIdForMessages, exitCode: 0 }));
    notifyRunStopped({
      userId: (turn.writer as AnyRecord)?.userId ?? null,
      provider: 'claude',
      sessionId: turn.appSessionId || connection.providerSessionId || null,
      sessionName: turn.sessionSummary,
      stopReason: 'completed',
    });
  } else if (turn.heldForBackgroundWork && !stillOutstanding) {
    notifyBackgroundWorkCompleted({
      userId: (turn.writer as AnyRecord)?.userId ?? null,
      provider: 'claude',
      sessionId: turn.appSessionId || connection.providerSessionId || null,
      sessionName: turn.sessionSummary,
    });
  }
  turn.terminalSent = true;
  const holdForTurn = turn.sawTaskEventThisTurn ? stillOutstanding : (turn.backgroundWorkPending || stillOutstanding);
  turn.backgroundWorkPending = false;
  turn.sawTaskEventThisTurn = false;
  if (holdForTurn) {
    turn.heldForBackgroundWork = true;
    connection.state = 'background';
    scheduleBackgroundCeiling(turn);
  } else {
    turn.heldForBackgroundWork = false;
    finishTurnToIdle(connection, turn);
  }
}

function handleConnectionMessage(connection: LiveClaudeConnection, rawMessage: AnyRecord): void {
  const turn = connection.turn;
  if (!turn || turn.superseded) {
    return;
  }
  const message = rawMessage;
  if (!KNOWN_CLAUDE_SDK_MESSAGE_TYPES.has(String(message.type))) {
    reportUnknownProviderEvent('claude', `type:${typeof message.type === 'string' ? message.type : 'missing'}`);
  }

  if (message.session_id && !connection.providerSessionId) {
    const newProviderSessionId = String(message.session_id);
    connection.providerSessionId = newProviderSessionId;
    activateConnectionForTurn(connection, turn);
    if (turn.writer.setSessionId && typeof turn.writer.setSessionId === 'function') {
      turn.writer.setSessionId(newProviderSessionId);
    }
  }
  if (message.session_id && !connection.sessionCreatedSent) {
    connection.sessionCreatedSent = true;
    turn.deltaBatcher.send(createNormalizedMessage({
      kind: 'session_created',
      newSessionId: connection.providerSessionId,
      sessionId: connection.providerSessionId,
      provider: 'claude',
    }));
  }

  if (turn.heldForBackgroundWork && message.type === 'stream_event' && message.event?.type === 'message_start') {
    turn.terminalSent = false;
  }

  if (turn.streamStats) {
    const sdkType = typeof message.type === 'string' ? message.type : 'unknown';
    turn.streamStats.sdkTypes[sdkType] = (turn.streamStats.sdkTypes[sdkType] || 0) + 1;
    if (sdkType === 'stream_event' && message.event?.type === 'content_block_delta') {
      const deltaType = message.event.delta?.type;
      if (deltaType === 'thinking_delta') {
        turn.streamStats.thinkingDeltas += 1;
      } else if (deltaType === 'text_delta') {
        turn.streamStats.textDeltas += 1;
      }
      const now = Date.now();
      if (turn.streamStats.lastDeltaAt === null) {
        turn.streamStats.firstDeltaAt = now;
      } else {
        turn.streamStats.maxGapMs = Math.max(turn.streamStats.maxGapMs, now - turn.streamStats.lastDeltaAt);
      }
      turn.streamStats.lastDeltaAt = now;
    }
  }

  if (turn.steerFollowUpTimer && message.type === 'system' && message.subtype === 'init') {
    clearTimeout(turn.steerFollowUpTimer);
    turn.steerFollowUpTimer = null;
  }

  if (message.type === 'user' && message.isReplay === true) {
    const echoedId = typeof message.uuid === 'string' ? message.uuid : '';
    turn.pendingSteerIds.delete(echoedId);
    if (turn.steeredMessageIds.has(echoedId)) {
      if (turn.steerFollowUpTimer && turn.pendingSteerIds.size === 0) {
        clearTimeout(turn.steerFollowUpTimer);
        turn.steerFollowUpTimer = null;
      }
      for (const steered of turn.context.normalizeMessage(
        transformMessage(message),
        connection.providerSessionId || turn.appSessionId || null,
      )) {
        delete steered.transcriptAnchorId;
        turn.deltaBatcher.send(steered);
      }
    }
    return;
  }

  const filteredMessage = turn.assistantStreamFilter(message);
  const transformedMessage = transformMessage(
    isLiveCompactSummary(filteredMessage)
      ? { ...filteredMessage, isCompactSummary: true }
      : filteredMessage,
  );
  const sid = connection.providerSessionId || turn.appSessionId || null;
  const normalized = turn.context.normalizeMessage(transformedMessage, sid);
  for (const msg of normalized) {
    if (turn.streamStats) {
      turn.streamStats.kinds[msg.kind] = (turn.streamStats.kinds[msg.kind] || 0) + 1;
    }
    if (transformedMessage.parentToolUseId && !msg.parentToolUseId) {
      msg.parentToolUseId = transformedMessage.parentToolUseId;
    }
    if (isSubagentPromptEcho(msg)) {
      continue;
    }
    if (isSubagentPartialEvent(msg)) {
      if (turn.streamStats) {
        turn.streamStats.subagentDrops += 1;
      }
      continue;
    }
    turn.deltaBatcher.send(msg);
  }

  if (
    message.type === 'assistant'
    && !message.parent_tool_use_id
    && typeof message.message?.model === 'string'
    && message.message.model !== '<synthetic>'
  ) {
    turn.mainThreadModel = message.message.model;
  }

  const turnContextWindow = readReportedContextWindow(message, turn.mainThreadModel);
  const contextWindowChanged = Boolean(turnContextWindow) && turnContextWindow !== connection.reportedContextWindow;
  if (turnContextWindow) {
    connection.reportedContextWindow = turnContextWindow;
    rememberClaudeContextWindow(message.session_id || connection.providerSessionId, turnContextWindow);
    if (contextWindowChanged && turnSessionKey(turn)) {
      sessionHistoryCache.invalidate(turnSessionKey(turn)!);
    }
  }

  let tokenBudgetData = extractTokenBudget(message, connection.reportedContextWindow)
    || (turn.assistantBudgetSent ? null : extractCumulativeTokenBudget(message, connection.reportedContextWindow));
  if (
    !tokenBudgetData
    && turnContextWindow
    && turn.lastSentTokenBudget
    && turn.lastSentTokenBudget.total !== turnContextWindow
  ) {
    tokenBudgetData = { ...turn.lastSentTokenBudget, total: turnContextWindow };
  }
  if (tokenBudgetData) {
    if (
      (message.type === 'assistant' || (message.type === 'system' && message.subtype === 'compact_boundary'))
      && (tokenBudgetData.inputTokens > 0 || tokenBudgetData.outputTokens > 0)
    ) {
      turn.assistantBudgetSent = true;
    }
    turn.lastSentTokenBudget = tokenBudgetData;
    turn.deltaBatcher.send(createNormalizedMessage({
      kind: 'status',
      text: 'token_budget',
      tokenBudget: tokenBudgetData,
      sessionId: connection.providerSessionId || turn.appSessionId || null,
      provider: 'claude',
    }));
  }

  if (startsBackgroundWork(message)) {
    turn.backgroundWorkPending = true;
  }
  if (message.type === 'system' && message.subtype === 'task_started') {
    turn.sawTaskEventThisTurn = true;
  }
  const key = turnSessionKey(turn);
  if (key) {
    backgroundWork.apply(key, message);
  }

  if (
    turn.heldForBackgroundWork
    && message.type === 'system'
    && message.subtype === 'task_notification'
    && message.status === 'stopped'
    && (!key || !backgroundWork.hasOutstanding(key))
  ) {
    turn.heldForBackgroundWork = false;
    finishTurnToIdle(connection, turn);
  }

  if (message.type === 'result') {
    if (turn.streamStats) {
      turn.deltaBatcher.flush();
      const deltaSpanMs = turn.streamStats.firstDeltaAt !== null && turn.streamStats.lastDeltaAt !== null
        ? turn.streamStats.lastDeltaAt - turn.streamStats.firstDeltaAt
        : 0;
      console.log('[claude-stream-debug]', JSON.stringify({
        sessionId: connection.providerSessionId || turn.appSessionId || null,
        textDeltas: turn.streamStats.textDeltas,
        thinkingDeltas: turn.streamStats.thinkingDeltas,
        framesSent: turn.streamStats.framesSent,
        subagentDrops: turn.streamStats.subagentDrops,
        maxGapMs: turn.streamStats.maxGapMs,
        deltaSpanMs,
        kinds: turn.streamStats.kinds,
        sdkTypes: turn.streamStats.sdkTypes,
      }));
    }

    const abortPending = Boolean(key && abortedSessionIds.has(key));
    if (turn.pendingSteerIds.size > 0 && !abortPending) {
      awaitSteerFollowUp(turn);
    } else {
      settleTurnResult(connection, turn);
    }
  } else if (turn.idleReleaseTimer) {
    scheduleBackgroundCeiling(turn);
  }
}

async function failTurn(connection: LiveClaudeConnection, turn: ClaudeTurn, error: unknown): Promise<void> {
  console.error('SDK query error:', error);
  if (turn.superseded) {
    settleTurnRun(turn);
    return;
  }
  const key = turnSessionKey(turn);
  const wasAborted = key ? abortedSessionIds.delete(key) : false;
  if (wasAborted) {
    if (!turn.turnCompleteSent) {
      notifyRunStopped({
        userId: (turn.writer as AnyRecord)?.userId ?? null,
        provider: 'claude',
        sessionId: turn.appSessionId || connection.providerSessionId || null,
        sessionName: turn.sessionSummary,
        stopReason: 'aborted',
      });
    }
    settleTurnRun(turn);
    await discardConnection(connection);
    return;
  }

  let installed = true;
  try {
    installed = await turn.context.isProviderInstalled();
  } catch {
    installed = true;
  }
  const errorContent = !installed
    ? 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code'
    : (error as Error).message;

  turn.deltaBatcher.send(createNormalizedMessage({
    kind: 'error',
    content: errorContent,
    sessionId: connection.providerSessionId || turn.appSessionId || null,
    provider: 'claude',
  }));
  if (!turn.turnCompleteSent) {
    turn.turnCompleteSent = true;
    turn.deltaBatcher.send(createCompleteMessage({
      provider: 'claude',
      sessionId: connection.providerSessionId || turn.appSessionId || null,
      exitCode: 1,
    }));
  }
  notifyRunFailed({
    userId: (turn.writer as AnyRecord)?.userId ?? null,
    provider: 'claude',
    sessionId: turn.appSessionId || connection.providerSessionId || null,
    sessionName: turn.sessionSummary,
    error,
  });
  settleTurnRun(turn);
  await discardConnection(connection);
}

async function handleConnectionStreamEnd(connection: LiveClaudeConnection): Promise<void> {
  if (connection.disposed) {
    return;
  }
  const turn = connection.turn;
  if (turn) {
    if (!turn.superseded) {
      const key = turnSessionKey(turn);
      const wasAborted = key ? abortedSessionIds.delete(key) : false;
      if (!turn.turnCompleteSent) {
        turn.turnCompleteSent = true;
        if (!wasAborted) {
          turn.deltaBatcher.send(createCompleteMessage({
            provider: 'claude',
            sessionId: connection.providerSessionId || turn.appSessionId || null,
            exitCode: 0,
          }));
        }
        notifyRunStopped({
          userId: (turn.writer as AnyRecord)?.userId ?? null,
          provider: 'claude',
          sessionId: turn.appSessionId || connection.providerSessionId || null,
          sessionName: turn.sessionSummary,
          stopReason: wasAborted ? 'aborted' : 'completed',
        });
      }
    }
    settleTurnRun(turn);
    connection.turn = null;
  }
  connection.state = 'closing';
  connection.disposed = true;
  const key = connectionSessionKey(connection);
  if (connection.appSessionId) {
    claudeQueryPool.remove(connection.appSessionId, connection);
  }
  if (key) {
    backgroundWork.clear(key);
    sessionHistoryCache.invalidate(key);
  }
  releaseConnectionInput(connection);
  removeActiveEntriesFor(connection);
}

async function handleConnectionPumpError(connection: LiveClaudeConnection, error: unknown): Promise<void> {
  if (connection.disposed) {
    return;
  }
  const turn = connection.turn;
  if (turn && !turn.superseded) {
    await failTurn(connection, turn, error);
    return;
  }
  if (turn) {
    settleTurnRun(turn);
    connection.turn = null;
  }
  connection.disposed = true;
  connection.state = 'closing';
  const key = connectionSessionKey(connection);
  if (connection.appSessionId) {
    claudeQueryPool.remove(connection.appSessionId, connection);
  }
  if (key) {
    backgroundWork.clear(key);
    sessionHistoryCache.invalidate(key);
  }
  releaseConnectionInput(connection);
  removeActiveEntriesFor(connection);
}

function startConnectionPump(connection: LiveClaudeConnection): void {
  void (async () => {
    try {
      for await (const rawMessage of connection.query as AsyncIterable<AnyRecord>) {
        handleConnectionMessage(connection, rawMessage);
      }
      await handleConnectionStreamEnd(connection);
    } catch (error) {
      await handleConnectionPumpError(connection, error);
    }
  })();
}

/**
 * Executes one Claude turn on the session's live query connection.
 *
 * The SDK query and its held stdin live across turns (see claude-query-pool);
 * this function builds the turn, acquires/reuses the connection, pushes the
 * prompt into its stream, and resolves when this turn (including any steered
 * follow-up or background hold) has finished. A clean turn leaves the
 * connection parked idle for the next turn.
 */
async function queryClaudeSDK(
  command: string,
  options: AnyRecord = {},
  ws: ClaudeRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const { sessionId, sessionSummary } = options;
  const providerSessionId = options.resumeFromScratch
    ? null
    : context.resolveProviderSessionId(sessionId);
  const settingsFile = (typeof context.resolveSettingsFile === 'function')
    ? context.resolveSettingsFile(sessionId)
    : null;
  const appSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId : null;

  let connectionForCallbacks: LiveClaudeConnection | null = null;
  const callbackTurn = () => connectionForCallbacks?.turn ?? null;
  const callbackSessionId = () =>
    callbackTurn()?.appSessionId
    ?? connectionForCallbacks?.appSessionId
    ?? connectionForCallbacks?.providerSessionId
    ?? null;
  const callbackSessionSummary = () =>
    callbackTurn()?.sessionSummary ?? connectionForCallbacks?.lastSessionSummary;
  const callbackSend = (message: AnyRecord) => {
    const turn = callbackTurn();
    if (!turn) {
      return false;
    }
    turn.deltaBatcher.send(message as never);
    return true;
  };
  const callbackEmitNotification = (event: unknown) => {
    const userId = (callbackTurn()?.writer as AnyRecord)?.userId
      ?? connectionForCallbacks?.lastUserId
      ?? (ws as AnyRecord)?.userId
      ?? null;
    notifyUserIfEnabled({ userId, event });
  };

  let createdTurn: ClaudeTurn | null = null;
  try {
    const resolvedModel = await context.resolveResumeModel(sessionId, options.model);
    let effortModels: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS;
    try {
      effortModels = await context.getProviderModels();
    } catch (error) {
      console.warn('[Claude SDK] Unable to load provider models for effort validation:', error);
    }

    const sdkOptions = mapCliOptionsToSDK({
      ...options,
      providerSessionId,
      model: resolvedModel || options.model,
      configuredModel: await readClaudeConfiguredModel(options.cwd, process.env, settingsFile),
      effortModels,
      settingsFile,
    });

    const mcpServers = await loadMcpConfig(options.cwd);
    if (mcpServers) {
      sdkOptions.mcpServers = withAgentMcpParentSessionId(mcpServers, sessionId);
    }

    if (typeof settingsFile === 'string' && settingsFile.trim()) {
      const settingsPath = settingsFile.trim();
      let accessible = true;
      try {
        await fs.access(settingsPath);
      } catch {
        accessible = false;
        console.warn(`[Claude SDK] Configured settings file is not readable, skipping it: ${settingsPath}`);
        if (sdkOptions.settings === settingsPath) {
          delete sdkOptions.settings;
        }
      }

      if (accessible && sdkOptions.settings && typeof sdkOptions.settings === 'object') {
        try {
          const raw = await fs.readFile(settingsPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            sdkOptions.settings = { ...parsed, ...sdkOptions.settings };
          } else {
            console.warn(`[Claude SDK] Configured settings file has no JSON object, keeping inline settings: ${settingsPath}`);
          }
        } catch (mergeError) {
          console.warn(
            `[Claude SDK] Failed to merge settings file with inline settings, skipping it: ${settingsPath}`,
            (mergeError as Error)?.message ?? mergeError,
          );
        }
      }
    }

    sdkOptions.extraArgs = { ...(sdkOptions.extraArgs || {}), 'replay-user-messages': null };

    const promptMessages = await buildPromptMessages(command, options.images, options.files, options.cwd);
    const settingsDigest = await digestClaudeSettingsFile(settingsFile);
    const forceFresh = Boolean(options.resumeAnchorId || options.resumeFromScratch);
    const signature = buildClaudeLaunchSignature({
      appSessionId,
      options,
      sdkOptions,
      settingsDigest,
      forceFresh,
    });

    sdkOptions.hooks = {
      Notification: [{
        matcher: '',
        hooks: [async (input: AnyRecord) => {
          const message = typeof input?.message === 'string' ? input.message : 'Claude requires your attention.';
          const sid = callbackSessionId();
          callbackEmitNotification(notificationEvent({
            provider: 'claude',
            sessionId: sid,
            kind: 'action_required',
            code: 'agent.notification',
            meta: { message, sessionName: callbackSessionSummary() },
            severity: 'warning',
            requiresUserAction: true,
            dedupeKey: `claude:hook:notification:${sid || 'none'}:${message}`
          }));
          return {};
        }]
      }]
    };

    if (!options.unattended) {
      sdkOptions.onElicitation = async (request: ElicitationRequest, elicitationOptions: { signal: AbortSignal }) => {
        const requestId = createRequestId();
        const input = {
          serverName: request.serverName,
          message: request.message,
          mode: request.mode ?? 'form',
          requestedSchema: request.requestedSchema,
          url: request.url,
          elicitationId: request.elicitationId,
          title: request.title,
          displayName: request.displayName,
          description: request.description,
        };
        const serverLabel = request.displayName || request.serverName;
        const sid = callbackSessionId();
        callbackSend(createNormalizedMessage({
          kind: 'permission_request',
          requestId,
          toolName: MCP_ELICITATION_TOOL_NAME,
          input,
          sessionId: sid,
          provider: 'claude',
        }));
        callbackEmitNotification(notificationEvent({
          provider: 'claude',
          sessionId: callbackTurn()?.appSessionId ?? connectionForCallbacks?.appSessionId ?? sid,
          kind: 'action_required',
          code: 'agent.notification',
          meta: { message: `${serverLabel} asks: ${request.message}`, sessionName: callbackSessionSummary() },
          severity: 'warning',
          requiresUserAction: true,
          dedupeKey: `claude:elicitation:${callbackTurn()?.appSessionId ?? connectionForCallbacks?.appSessionId ?? sid ?? 'none'}:${requestId}`
        }));

        const decision = await waitForToolApproval(requestId, {
          timeoutMs: 0,
          signal: elicitationOptions?.signal,
          metadata: {
            _sessionId: sid,
            _toolName: MCP_ELICITATION_TOOL_NAME,
            _input: input,
            _receivedAt: new Date(),
          },
          onCancel: (reason: string) => {
            callbackSend(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: sid, provider: 'claude' }));
          }
        });
        if (decision && !decision.cancelled) {
          callbackSend(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: sid, provider: 'claude' }));
        }
        return toElicitationResult(decision, request.mode);
      };
    }

    sdkOptions.canUseTool = async (toolName: string, input: unknown, context?: { signal?: AbortSignal }) => {
      const requiresInteraction = TOOLS_REQUIRING_INTERACTION.has(toolName);
      const sid = callbackSessionId();

      if (requiresInteraction && options.unattended) {
        return {
          behavior: 'deny',
          message: 'This run is unattended. Nobody is available to answer an interactive prompt; continue without it or finish and report what you still need.',
        };
      }

      if (!requiresInteraction) {
        if (sdkOptions.permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input };
        }

        const isDisallowed = (sdkOptions.disallowedTools || []).some((entry: string) =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isDisallowed) {
          return { behavior: 'deny', message: 'Tool disallowed by settings' };
        }

        const isAllowed = (sdkOptions.allowedTools || []).some((entry: string) =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isAllowed) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      if (options.unattended) {
        return {
          behavior: 'deny',
          message: `This run is unattended and nobody can approve ${toolName}. Do not wait for approval: use built-in tools such as Read, Grep, or Glob when possible, or stop and report that shell access is required.`,
        };
      }

      const requestId = createRequestId();
      callbackSend(createNormalizedMessage({
        kind: 'permission_request',
        requestId,
        toolName,
        input,
        sessionId: sid,
        provider: 'claude',
      }));
      callbackEmitNotification(notificationEvent({
        provider: 'claude',
        sessionId: callbackTurn()?.appSessionId ?? connectionForCallbacks?.appSessionId ?? sid,
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName, sessionName: callbackSessionSummary() },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `claude:permission:${callbackTurn()?.appSessionId ?? connectionForCallbacks?.appSessionId ?? sid ?? 'none'}:${requestId}`
      }));

      const decision = await waitForToolApproval(requestId, {
        timeoutMs: requiresInteraction ? 0 : undefined,
        signal: context?.signal,
        metadata: {
          _sessionId: sid,
          _toolName: toolName,
          _input: input,
          _receivedAt: new Date(),
        },
        onCancel: (reason: string) => {
          callbackSend(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: sid, provider: 'claude' }));
        }
      });
      if (!decision) {
        return { behavior: 'deny', message: 'Permission request timed out' };
      }

      if (decision.cancelled) {
        return { behavior: 'deny', message: 'Permission request cancelled' };
      }

      callbackSend(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: sid, provider: 'claude' }));

      if (decision.allow) {
        if (decision.rememberEntry && typeof decision.rememberEntry === 'string') {
          if (!sdkOptions.allowedTools.includes(decision.rememberEntry)) {
            sdkOptions.allowedTools.push(decision.rememberEntry);
          }
          if (Array.isArray(sdkOptions.disallowedTools)) {
            sdkOptions.disallowedTools = sdkOptions.disallowedTools.filter((entry: string) => entry !== decision.rememberEntry);
          }
        }
        return { behavior: 'allow', updatedInput: decision.updatedInput ?? input };
      }

      return { behavior: 'deny', message: decision.message ?? 'User denied tool use' };
    };

    const createQuery = context.createQuery ?? query;
    if (appSessionId) {
      const existing = claudeQueryPool.peek(appSessionId);
      if (existing?.busy) {
        releaseHeldSession(appSessionId);
      }
    }

    const acquisition = await claudeQueryPool.acquire(appSessionId, signature, () => {
      const heldPrompt = createHeldPromptStream([]);
      const connection = {
        appSessionId,
        pooled: Boolean(appSessionId),
        signature,
        query: null as unknown as ClaudeQuery,
        stream: heldPrompt,
        turn: null,
        state: 'idle' as const,
        providerSessionId,
        sessionCreatedSent: Boolean(providerSessionId),
        inputReleased: false,
        reportedContextWindow: getReportedClaudeContextWindow(providerSessionId) ?? null,
        entry: null,
        lastSessionSummary: sessionSummary,
        lastUserId: (ws as AnyRecord)?.userId ?? null,
        disposed: false,
        canClose: () => !connection.entry || connection.entry.pendingNativeSideQuestions <= 0,
        close: async () => { await discardConnection(connection); },
      } as LiveClaudeConnection;

      connectionForCallbacks = connection;
      let queryInstance: ClaudeQuery;
      try {
        queryInstance = createQuery({
          prompt: heldPrompt.stream as AsyncIterable<SDKUserMessage>,
          options: sdkOptions
        });
      } catch (hookError) {
        console.warn('Failed to initialize Claude query with hooks, retrying without hooks:', (hookError as Error)?.message || hookError);
        delete sdkOptions.hooks;
        heldPrompt.release();
        const retryPrompt = createHeldPromptStream([]);
        connection.stream = retryPrompt;
        try {
          queryInstance = createQuery({
            prompt: retryPrompt.stream as AsyncIterable<SDKUserMessage>,
            options: sdkOptions
          });
        } catch (retryError) {
          retryPrompt.release();
          throw retryError;
        }
      }
      connection.query = queryInstance;
      return connection;
    });

    const connection = acquisition.value;
    connection.pooled = acquisition.pooled;
    connectionForCallbacks = connection;
    if (!acquisition.reused) {
      // A fresh connection starts from the prompt pushed below; a reused
      // connection already has its pump running.
      startConnectionPump(connection);
    }

    const turn = makeTurn(connection, {
      appSessionId,
      sessionSummary,
      writer: ws,
      options,
      context,
    });
    createdTurn = turn;
    connection.turn = turn;
    connection.state = 'turn';
    attachSteerInput(turn);
    activateConnectionForTurn(connection, turn);

    for (const promptMessage of promptMessages) {
      if (!connection.stream.push(promptMessage)) {
        throw new Error('Claude query input stream was released before the prompt could be sent.');
      }
    }

    await turn.runPromise;
  } catch (error) {
    if (createdTurn && createdTurn.connection) {
      await failTurn(createdTurn.connection, createdTurn, error);
      return;
    }
    console.error('SDK query error:', error);
    const installed = await context.isProviderInstalled().catch(() => true);
    const errorContent = !installed
      ? 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code'
      : (error as Error).message;
    ws.send(createNormalizedMessage({
      kind: 'error',
      content: errorContent,
      sessionId: providerSessionId || appSessionId || null,
      provider: 'claude',
    }));
    ws.send(createCompleteMessage({
      provider: 'claude',
      sessionId: providerSessionId || appSessionId || null,
      exitCode: 1,
    }));
    notifyRunFailed({
      userId: (ws as AnyRecord)?.userId ?? null,
      provider: 'claude',
      sessionId: appSessionId || providerSessionId || null,
      sessionName: sessionSummary,
      error,
    });
  }
}

/**
 * Aborts an active SDK session
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session was aborted, false if not found
 */
async function abortClaudeSDKSession(sessionId: string) {
  const session = getSession(sessionId);

  if (!session || session.status !== 'active') {
    console.log(`Session ${sessionId} not found`);
    return false;
  }

  const connection = session.connection;
  try {
    console.log(`Aborting SDK session: ${sessionId}`);

    // Mark before interrupting so the run loop knows not to emit its own
    // terminal complete (the abort handler sends the aborted one).
    abortedSessionIds.add(sessionId);

    // Call interrupt() on the query instance
    await session.instance.interrupt();

    // Release the held stdin stream; without this the CLI stays up for the rest
    // of the post-turn hold even though the user cancelled.
    releaseConnectionInput(connection);

    // Update session status
    session.status = 'aborted';

    // Clean up session and keep the winding-down query out of the pool so a
    // new turn starts fresh instead of writing into an interrupted process.
    if (connection.appSessionId) {
      claudeQueryPool.remove(connection.appSessionId, connection);
    }
    removeActiveEntriesFor(connection);
    removeSession(sessionId);

    return true;
  } catch (error) {
    console.error(`Error aborting session ${sessionId}:`, error);
    // The run keeps going; let it emit its own terminal complete.
    abortedSessionIds.delete(sessionId);
    return false;
  }
}

/**
 * Delivers a user message into a session's running turn ("steering"): Claude
 * reads it at its next tool-call boundary and carries on with it in mind, with
 * nothing stopped. A turn that ends before another tool call reads it in a
 * follow-up turn on the same process, and the run is not reported complete
 * until it has.
 *
 * Resolves false when the session has no live run or its turn has already been
 * reported complete — the message could only start a new turn then, which is
 * the caller's to send.
 * @param {string} sessionId - App session identifier
 * @param {string} command - The message text
 * @param {Object} options - `images`, `files` (verified descriptors) and `messageId`
 * @returns {Promise<boolean>} True once the message is on its way to the CLI
 */
async function steerClaudeSDKSession(sessionId: string, command: string, options: AnyRecord = {}) {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active' || !session.steerInput) {
    return false;
  }
  const messageId = typeof options.messageId === 'string' && options.messageId
    ? options.messageId
    : crypto.randomUUID();
  return session.steerInput({ command, images: options.images, files: options.files, messageId });
}

/**
 * Sessions whose background tasks are still outstanding, with the tasks.
 *
 * A session stays here after its turn's `result` for as long as the process
 * is held open for the work — which is exactly the window in which nothing
 * else (the chat run registry marks the run completed at `result`) knows the
 * session is still busy.
 */
function listClaudeSDKBackgroundWork(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> {
  return backgroundWork.list();
}

/**
 * Stops one outstanding background task through the SDK, which then emits a
 * `task_notification` with status `stopped` — the same event that drops the
 * task from the tracker and settles its card.
 *
 * The CLI acknowledges `stop_task` even when it stops nothing (seen with a
 * Monitor task, CLI 2.1.318), so the stop only counts once the task has left
 * the tracker; otherwise this throws and the user hears the stop failed.
 * @param {string} sessionId - Session identifier
 * @param {string} taskId - The task's `task_id` as reported on `task_started`
 * @param {number} confirmMs - How long to wait for the task to settle
 * @returns {Promise<boolean>} False when no live process is tracking the task
 */
// A repeated ✕ joins the stop under way instead of sending stop_task again.
const pendingTaskStops = new Map<string, Promise<boolean>>();

function stopClaudeSDKTask(sessionId: string, taskId: string, confirmMs = 5000): Promise<boolean> {
  const key = `${sessionId}\u0000${taskId}`;
  const pending = pendingTaskStops.get(key);
  if (pending) return pending;
  const stop = runClaudeSDKTaskStop(sessionId, taskId, confirmMs)
    .finally(() => pendingTaskStops.delete(key));
  pendingTaskStops.set(key, stop);
  return stop;
}

async function runClaudeSDKTaskStop(sessionId: string, taskId: string, confirmMs: number): Promise<boolean> {
  const session = getSession(sessionId);
  const stopTask = session?.instance?.stopTask;
  if (!session || !stopTask || !backgroundWork.has(sessionId, taskId)) {
    return false;
  }
  // Not awaited: the CLI may answer late or never, and the task leaving the
  // tracker is what counts, so one deadline covers both waits.
  let answered = false;
  let failed = false;
  let failure: unknown;
  stopTask.call(session.instance, taskId).then(
    () => { answered = true; },
    (error: unknown) => { answered = true; failed = true; failure = error; },
  );
  const deadline = Date.now() + confirmMs;
  while (backgroundWork.has(sessionId, taskId)) {
    if (failed) {
      throw failure;
    }
    if (Date.now() >= deadline) {
      throw new Error(answered
        ? `Claude Code acknowledged the stop, but background task "${taskId}" is still running.`
        : `Claude Code did not answer the stop of background task "${taskId}".`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/**
 * Checks if an SDK session is currently active
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session is active
 */
function isClaudeSDKSessionActive(sessionId: string) {
  const session = getSession(sessionId);
  return Boolean(session && session.status === 'active');
}

/**
 * When the run behind a session started, or null when no run is up.
 *
 * The history reader uses this to tell a background agent launched by the
 * live process (still able to report back) from one launched by an earlier
 * process that has since exited (never will): a launch row older than the
 * live run cannot belong to it.
 * @param {string} sessionId - Session identifier
 * @returns {number|null} Epoch milliseconds the live run started, or null
 */
function getClaudeSDKSessionStartTime(sessionId: string) {
  const session = getSession(sessionId);
  return session && session.status === 'active' ? session.startTime : null;
}

/**
 * Gets all active SDK session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getActiveClaudeSDKSessions() {
  return Array.from(activeSessions.entries())
    .filter(([, session]) => session.status === 'active')
    .map(([sessionId]) => sessionId);
}

/**
 * Reconnect a session's writer to a new raw WebSocket.
 * Called when client reconnects (e.g. page refresh) while SDK is still running.
 * @param {string} sessionId - The session ID
 * @param {Object} newRawWs - The new raw WebSocket connection
 * @returns {boolean} True if writer was successfully reconnected
 */
function reconnectSessionWriter(sessionId: string, newRawWs: unknown) {
  const session = getSession(sessionId);
  if (!session?.writer?.updateWebSocket) return false;
  session.writer.updateWebSocket(newRawWs);
  console.log(`[RECONNECT] Writer swapped for session ${sessionId}`);
  return true;
}

/**
 * SDK 0.3.311 ships `Query.prototype.askSideQuestion` without it in the SDK's
 * own typings (checked in node_modules/@anthropic-ai/claude-agent-sdk) — hence
 * the local types below rather than an imported one.
 */
type NativeSideQuestionResult = {
  response: string;
  synthetic: boolean;
  refusalFallback?: AnyRecord;
};

type NativeSideQuestionCapableInstance = {
  askSideQuestion: (
    question: string,
    options?: { signal?: AbortSignal },
  ) => Promise<NativeSideQuestionResult | null>;
};

/**
 * Asks a side question on the live query of `request.appSessionId`, when one
 * is up and ships the method, or on a read-only fork otherwise.
 *
 * Measured 2026-10-27 (`claude-measurement`, SDK 0.3.311, five calls each,
 * alternating): median response time, native vs the fork —
 *   mid-turn (process mid-generation):        native 1504 ms, fork 7476 ms
 *   background (held only for background work): native 2141 ms, fork 5016 ms
 * Native wins in both busy states, so the path taken here does not depend on
 * which one the process is in: any live query with the method answers
 * natively. Caveat: the CLI refused a foreground `sleep 240` during
 * measurement, so most "mid-turn" calls likely ran after the turn ended too
 * — the gap there may be narrower than measured, not wider.
 *
 * `liveTasks` for the fork path comes from this runtime's own background
 * work tracker, keyed by the app session id, so the fork's prompt can say
 * which of the session's own tasks are still running.
 */
async function askSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  const session = getSession(request.appSessionId);
  // The SDK does not type this method (see above), so the instance is read
  // through the local type rather than `ClaudeQuery`. Kept alongside the
  // original (`session.instance`, typed `ClaudeQuery`) so the `finally`
  // below can compare identity without comparing through this cast — the
  // cast's structural type and `ClaudeQuery` share no members TS can see,
  // so a `===` between two values of those two types reads as a mistake.
  const instance = session?.instance as NativeSideQuestionCapableInstance | undefined;

  // A warmed idle process still has its stdin open and answers natively; one
  // whose stdin was already released (abort, supersede, discard or the idle
  // ceiling) still has `instance` around, but a write into its input stream
  // is silently dropped rather than answered. The fork path below spawns its
  // own process instead, so it is the only one that can still reach this
  // session's transcript.
  // `session &&` (not just `instance &&`) narrows `session` itself for the
  // rest of this block, since `instance` was read off it through a cast TS
  // cannot trace back.
  if (session && instance && typeof instance.askSideQuestion === 'function' && !session.inputReleased) {
    // Counted on the session entry so the pool will not close this warm
    // process while the question is in flight, and so an unanswered question
    // is bounded by the idle ceiling.
    session.pendingNativeSideQuestions = (session.pendingNativeSideQuestions || 0) + 1;
    if (session.status === 'idle') {
      armSideQuestionCeiling(session.connection);
    }
    try {
      const result = await instance.askSideQuestion(request.question, { signal: request.signal });
      const response = result?.response;
      if (typeof response === 'string' && response.length > 0) {
        sink.delta(response);
        return { status: 'done', answer: response };
      }
      return { status: 'error', error: 'Claude returned no answer.', answer: '' };
    } catch (error) {
      // `request.signal` is what `dismiss` aborts to end this ask at once —
      // a deliberate drop, never retried. A session whose stdin was
      // released while this ask was still outstanding (a new turn
      // superseding this one via `releaseHeldSession`, which lets the old
      // process go directly and does not consult the pending count above)
      // is the CLI cancelling the question for a reason that was not that
      // signal — most of all "Side question cancelled" — so it gets one
      // more try on the read-only fork instead of surfacing the CLI's own
      // error. A plain failure with the session still live is not retried.
      // `session` (not a fresh lookup) so a map entry replaced meanwhile by
      // a new turn's own registration does not hide this very query's
      // release, which `releaseHeldSession` sets on this same object.
      // Cast through `unknown`: the `if` above narrowed `session.inputReleased`
      // to the literal `false`, but that narrowing does not survive the
      // `await` above in reality — `releaseHeldSession` can flip it from
      // other code while this call is in flight — so TS's belief that this
      // comparison can never be true is the stale part, not the check.
      if (!request.signal?.aborted && (session.inputReleased as unknown) === true) {
        return askClaudeSideQuestion(request, sink, {
          createQuery: context.createQuery,
          liveTasks: backgroundWork.outstanding(request.appSessionId),
        });
      }
      return { status: 'error', error: errorMessage(error), answer: '' };
    } finally {
      // Re-fetched: a mid-run re-activation (once the provider session id
      // lands) updates the same entry object, while a turn that superseded
      // this run replaced it with the new run's own entry. Only decrement
      // the entry that still belongs to the instance this question was asked
      // on, so a superseded question cannot disturb its replacement.
      const entry = getSession(request.appSessionId);
      // Compared through `unknown`, not through the `NativeSideQuestionCapableInstance`
      // cast above: `entry.instance` is `ClaudeQuery` and `instance` is that
      // cast's type, and the two share no member TS can see, so a direct
      // `===` between them reads as unintentional even though both sides
      // are (or were) the very same object.
      if (entry && (entry.instance as unknown) === (instance as unknown)) {
        entry.pendingNativeSideQuestions = Math.max(0, (entry.pendingNativeSideQuestions || 0) - 1);
        if (entry.pendingNativeSideQuestions === 0 && entry.sideQuestionTimer) {
          clearTimeout(entry.sideQuestionTimer);
          entry.sideQuestionTimer = null;
        }
      }
    }
  }

  return askClaudeSideQuestion(request, sink, {
    createQuery: context.createQuery,
    liveTasks: backgroundWork.outstanding(request.appSessionId),
  });
}

/**
 * Closes the live Claude query belonging to an app session (context clear,
 * session delete). Stops any in-flight turn and drops the pooled connection.
 */
async function disposeClaudeSession(sessionId: string): Promise<void> {
  const connections = new Set<LiveClaudeConnection>();
  for (const [key, entry] of activeSessions) {
    if (key === sessionId || entry.connection.appSessionId === sessionId) {
      connections.add(entry.connection);
    }
  }
  for (const connection of connections) {
    await discardConnection(connection);
  }
  await claudeQueryPool.disposeSession(sessionId);
}

/**
 * Stops every live/pooled Claude query. Used by the server entrypoint's
 * shutdown hook so a normal server stop leaves no Claude CLI children behind.
 */
async function stopAllClaudeQueries(): Promise<void> {
  const connections = new Set<LiveClaudeConnection>();
  for (const entry of activeSessions.values()) {
    connections.add(entry.connection);
  }
  await claudeQueryPool.stopAll();
  for (const connection of connections) {
    await discardConnection(connection);
  }
}

export const claudeRuntime = {
  run: queryClaudeSDK,
  abort: abortClaudeSDKSession,
  disposeSession: disposeClaudeSession,
  permissions: {
    resolve: resolveToolApproval,
    listPending: getPendingApprovalsForSession,
  },
  listBackgroundWork: listClaudeSDKBackgroundWork,
  stopBackgroundTask: stopClaudeSDKTask,
  askSideQuestion,
  steer: steerClaudeSDKSession,
};

// Export public API
export {
  queryClaudeSDK,
  abortClaudeSDKSession,
  disposeClaudeSession,
  stopAllClaudeQueries,
  steerClaudeSDKSession,
  listClaudeSDKBackgroundWork,
  stopClaudeSDKTask,
  isClaudeSDKSessionActive,
  getClaudeSDKSessionStartTime,
  getActiveClaudeSDKSessions,
  resolveToolApproval,
  getPendingApprovalsForSession,
  reconnectSessionWriter,
  extractTokenBudget,
  extractCumulativeTokenBudget
};

// Stream helpers: exported for focused tests of the realtime event pipeline.
export { createClaudeAssistantStreamFilter, transformMessage };
