import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  buildAntigravityEnv,
  resolveAntigravityCommand,
} from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { normalizeAntigravityUpdate } from '@/modules/providers/list/antigravity/antigravity-frames.js';
import {
  AcpClient,
  AcpRequestError,
  type AcpPermissionOption,
  type AcpPermissionRequest,
  type AcpPermissionResponder,
  type AcpToolCallUpdate,
} from '@/modules/providers/shared/acp/acp.client.js';
import { buildAcpPromptBlocks } from '@/modules/providers/shared/acp/acp-prompt.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  NormalizedMessage,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

// ---------- Process and session lifecycle ----------
//
// The CLI speaks ACP over stdio (`agy acp`) and one child serves every session.
// Unlike TRAE CLI it labels its chunk frames with a `messageId`, so the runtime
// accumulates per id exactly the way the history replay does — the two paths
// then normalize to identical rows.
//
// MCP servers are NOT passed on `session/new`: the CLI reads
// `~/.gemini/config/mcp_config.json` itself when a session starts (verified
// against 1.5.32 — an empty `mcpServers` still sees the servers in that file).

type AntigravityPermissionMode = 'default' | 'auto' | 'acceptEdits' | 'plan';

type AcpServerState = {
  client: AcpClient;
  /** App session id → ACP session id (kept for the connection lifetime). */
  sessionByApp: Map<string, string>;
  /**
   * ACP session ids this child has created or resumed. The server rejects
   * `session/resume` for an id it is already serving, so a mapping restored
   * from the database may be resumed at most once per child.
   */
  liveAcpIds: Set<string>;
  /** In-flight `session/resume` per ACP session id, shared by concurrent runs. */
  resuming: Map<string, Promise<void>>;
};

/** Upper bound on live app→ACP session mappings so a long-lived server cannot grow without limit. */
const MAX_SESSION_MAPPINGS = 256;

function trimSessionMappings(sessionByApp: Map<string, string>): void {
  while (sessionByApp.size > MAX_SESSION_MAPPINGS) {
    const oldest = sessionByApp.keys().next().value;
    if (typeof oldest !== 'string') {
      break;
    }
    sessionByApp.delete(oldest);
  }
}

type ActiveRun = {
  writer: ProviderRuntimeWriter;
  appSessionId: string;
  normalize: (raw: unknown, sessionId: string | null) => NormalizedMessage[];
  permissionMode: AntigravityPermissionMode;
  /** True when no tab or API caller can answer a prompt this run raises. */
  unattended: boolean;
  toolCalls: Map<string, AcpToolCallUpdate>;
  /**
   * Accumulated chunk text per `kind:messageId`. Live frames carry deltas and a
   * replay carries whole messages; accumulating by id makes both "the segment
   * so far". Text and reasoning of one message use different keys so they never
   * fold into each other.
   */
  chunkBuffers: Map<string, string>;
};

type PendingAntigravityPermission = {
  requestId: string;
  appSessionId: string;
  acpSessionId: string;
  toolName: string;
  input?: unknown;
  context?: unknown;
  receivedAt: Date;
  options: AcpPermissionOption[];
  writer: ProviderRuntimeWriter;
  respond: AcpPermissionResponder;
};

let acpServer: AcpServerState | null = null;
/** In-flight ACP spawn+initialize, so concurrent first runs share one child process. */
let acpServerPromise: Promise<AcpServerState> | null = null;
/** ACP session id → in-flight run, for routing updates and permission requests to the right writer. */
const activeRuns = new Map<string, ActiveRun>();
/** CloudCLI request id → an ACP permission request awaiting a user decision. */
const pendingPermissions = new Map<string, PendingAntigravityPermission>();

/** Context window the CLI reports for every conversation (`usage_update.size`). */
const DEFAULT_CONTEXT_WINDOW = 1_048_576;

/** Reads a non-negative number off an ACP usage field, treating anything else as 0. */
function readUsageNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Folds one chunk into its message's accumulated text and returns the snapshot.
 *
 * `messageId` is what the CLI labels a message with (`step-N`). Frames without
 * one fall back to the text as-is, which only a malformed frame hits.
 */
function accumulateChunk(
  run: ActiveRun,
  kind: 'text' | 'thinking',
  messageId: string | undefined,
  text: string,
): string {
  if (!messageId) {
    return text;
  }
  const key = `${kind}:${messageId}`;
  const accumulated = `${run.chunkBuffers.get(key) ?? ''}${text}`;
  run.chunkBuffers.set(key, accumulated);
  return accumulated;
}

/**
 * Routes one `session/update` frame into the run's stream.
 *
 * Everything the transcript shows goes through the shared normalizer; the two
 * frames it cannot render are handled here — a text/thinking delta (rewritten
 * into its accumulated snapshot) and a usage tick (sent as a token-budget
 * status, which is what the composer's context counter reads).
 */
function handleRawUpdate(acpSessionId: string, update: AnyRecord): void {
  const run = activeRuns.get(acpSessionId);
  if (!run) {
    return;
  }

  const kind = update.sessionUpdate;
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    const text = readOptionalString(readObjectRecord(update.content)?.text);
    if (!text) {
      return;
    }
    const messageId = readOptionalString(update.messageId) ?? undefined;
    const segment = kind === 'agent_message_chunk' ? 'text' : 'thinking';
    const accumulated = accumulateChunk(run, segment, messageId, text);
    for (const message of run.normalize(
      { ...update, content: { type: 'text', text: accumulated } },
      run.appSessionId,
    )) {
      run.writer.send(message);
    }
    return;
  }

  if (kind === 'usage_update') {
    const used = readUsageNumber(update.used);
    if (used > 0) {
      run.writer.send(createNormalizedMessage({
        kind: 'status',
        text: 'token_budget',
        tokenBudget: {
          used,
          total: readUsageNumber(update.size) || DEFAULT_CONTEXT_WINDOW,
        },
        sessionId: run.appSessionId,
        provider: 'antigravity',
      }));
    }
    return;
  }

  if (kind === 'tool_call') {
    // Recorded so a later permission request can name the tool and show input.
    const toolCallId = readOptionalString(update.toolCallId);
    if (toolCallId) {
      run.toolCalls.set(toolCallId, {
        toolCallId,
        toolName: readOptionalString(update.name) ?? readOptionalString(update.title) ?? 'tool',
        input: update.rawInput ?? update.args,
      });
    }
  }

  for (const message of run.normalize(update, run.appSessionId)) {
    run.writer.send(message);
  }
}

/** Picks the ACP option matching a CloudCLI allow/deny decision (`allow` / `deny`). */
function selectPermissionOption(
  options: AcpPermissionOption[],
  allow: boolean,
): AcpPermissionOption | undefined {
  const expectedKind = allow ? 'allow_once' : 'reject_once';
  const expectedOptionId = allow ? 'allow' : 'deny';
  return options.find((option) => option.kind === expectedKind)
    ?? options.find((option) => option.optionId === expectedOptionId);
}

/** Emits the normalized event that retracts a pending prompt from every attached chat client. */
function sendPermissionRetracted(
  pending: PendingAntigravityPermission,
  kind: 'permission_resolved' | 'permission_cancelled',
  reason?: string,
): void {
  pending.writer.send(createNormalizedMessage({
    kind,
    requestId: pending.requestId,
    reason,
    sessionId: pending.appSessionId,
    provider: 'antigravity',
  }));
}

function cancelPendingPermission(pending: PendingAntigravityPermission, reason: string): void {
  if (!pendingPermissions.has(pending.requestId)) {
    return;
  }
  pendingPermissions.delete(pending.requestId);
  sendPermissionRetracted(pending, 'permission_cancelled', reason);
  pending.respond({ outcome: 'cancelled' });
}

function cancelPendingPermissionsForAcpSession(acpSessionId: string, reason: string): void {
  for (const pending of [...pendingPermissions.values()]) {
    if (pending.acpSessionId === acpSessionId) {
      cancelPendingPermission(pending, reason);
    }
  }
}

function cancelAllPendingPermissions(reason: string): void {
  for (const pending of [...pendingPermissions.values()]) {
    cancelPendingPermission(pending, reason);
  }
}

/** Routes an Antigravity ACP permission request into the CloudCLI permission gateway. */
function handleAcpPermissionRequest(
  acpSessionId: string,
  request: AcpPermissionRequest,
  respond: AcpPermissionResponder,
): void {
  const run = activeRuns.get(acpSessionId);
  if (!run) {
    respond({ outcome: 'cancelled' });
    return;
  }

  if (run.permissionMode === 'auto') {
    const option = selectPermissionOption(request.options, true);
    respond(option
      ? { outcome: 'selected', optionId: option.optionId }
      : { outcome: 'cancelled' });
    return;
  }

  // A run with no attached tab would hold the turn until the ACP prompt
  // timeout, so decline instead of hanging.
  if (run.unattended) {
    respond({ outcome: 'cancelled' });
    return;
  }

  const toolCall = request.toolCallId ? run.toolCalls.get(request.toolCallId) : undefined;
  const pending: PendingAntigravityPermission = {
    requestId: randomUUID(),
    appSessionId: run.appSessionId,
    acpSessionId,
    toolName: toolCall?.toolName ?? 'Antigravity permission',
    input: toolCall?.input,
    context: {
      options: request.options,
      toolCallId: request.toolCallId,
    },
    receivedAt: new Date(),
    options: request.options,
    writer: run.writer,
    respond,
  };
  pendingPermissions.set(pending.requestId, pending);
  run.writer.send(createNormalizedMessage({
    kind: 'permission_request',
    requestId: pending.requestId,
    toolName: pending.toolName,
    input: pending.input,
    context: pending.context,
    sessionId: pending.appSessionId,
    provider: 'antigravity',
  }));
}

/** Answers a pending Antigravity permission request from `chat.permission-response`. */
function resolveAntigravityPermission(
  requestId: string,
  decision: { allow: boolean },
): void {
  const pending = pendingPermissions.get(requestId);
  if (!pending) {
    return;
  }
  const option = selectPermissionOption(pending.options, decision.allow);
  if (!option) {
    cancelPendingPermission(pending, 'Unsupported Antigravity permission option');
    return;
  }

  pendingPermissions.delete(requestId);
  sendPermissionRetracted(pending, 'permission_resolved');
  pending.respond({ outcome: 'selected', optionId: option.optionId });
}

/** Returns pending Antigravity prompts in the shape `chat.subscribe` sends to the frontend. */
function listPendingAntigravityPermissions(appSessionId: string): unknown[] {
  return [...pendingPermissions.values()]
    .filter((pending) => pending.appSessionId === appSessionId)
    .map((pending) => ({
      requestId: pending.requestId,
      toolName: pending.toolName,
      input: pending.input,
      context: pending.context,
      sessionId: pending.appSessionId,
      provider: 'antigravity',
      receivedAt: pending.receivedAt,
    }));
}

let shutdownHooksRegistered = false;

/**
 * Registers a process-exit hook that force-kills the ACP child. Without it a
 * server restart would leave the ACP process orphaned (reparented, still
 * running). Registered once; the hook is synchronous because Node `exit`
 * handlers must not be async.
 */
function registerProcessShutdownHook(): void {
  if (shutdownHooksRegistered) {
    return;
  }
  shutdownHooksRegistered = true;
  process.on('exit', () => {
    if (acpServer) {
      try {
        acpServer.client.killSync();
      } catch {
        // Best-effort cleanup during exit.
      }
      acpServer = null;
    }
  });
}

/** Lazily spawns the Antigravity ACP server and negotiates the protocol. */
async function ensureAcpServer(): Promise<AcpServerState> {
  if (acpServer && acpServer.client.isClosed) {
    acpServer = null;
  }
  if (acpServer) {
    return acpServer;
  }
  if (acpServerPromise) {
    return acpServerPromise;
  }

  registerProcessShutdownHook();

  const { command, baseArgs } = resolveAntigravityCommand();
  if (!command) {
    throw new Error('Antigravity CLI not found (set ANTIGRAVITY_COMMAND or install `agy`).');
  }

  // The gateway is injected here because the daemon never inherits the user's
  // shell: without `GEMINI_API_KEY` the CLI refuses `session/new` with
  // "Authentication required" rather than falling back to a Google sign-in.
  const child = spawn(command, [...baseArgs, 'acp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildAntigravityEnv(),
  });

  const client = new AcpClient(child, {
    onRawUpdate: handleRawUpdate,
    onRequestPermission: handleAcpPermissionRequest,
    onClose: () => {
      cancelAllPendingPermissions('Antigravity ACP server closed');
      if (acpServer?.client === client) {
        acpServer = null;
      }
    },
  }, { logPrefix: 'Antigravity ACP' });

  acpServerPromise = (async () => {
    try {
      await client.initialize();
    } catch (error) {
      client.close();
      throw error;
    }
    const state: AcpServerState = {
      client,
      sessionByApp: new Map(),
      liveAcpIds: new Set(),
      resuming: new Map(),
    };
    acpServer = state;
    return state;
  })();

  try {
    return await acpServerPromise;
  } finally {
    acpServerPromise = null;
  }
}

/**
 * Maps a CloudCLI permission mode onto the ACP `mode` config value.
 *
 * The CLI advertises exactly three modes: `default` (ask before edits and
 * commands), `accept-edits` (approve workspace edits silently) and `plan`.
 * `auto` has no mode of its own — it keeps `default` and the runtime answers
 * the requests instead (see {@link handleAcpPermissionRequest}).
 */
function resolveAntigravityAcpMode(permissionMode: AntigravityPermissionMode): string {
  if (permissionMode === 'plan') {
    return 'plan';
  }
  return permissionMode === 'acceptEdits' ? 'accept-edits' : 'default';
}

/**
 * Applies the mode, model and reasoning level picked in CloudCLI to one ACP
 * session.
 *
 * Called on every turn — including a reused mapping — because `session/resume`
 * returns the conversation with the CLI's own defaults, so a resumed session
 * would otherwise run whatever model was last saved rather than the one the
 * picker shows.
 *
 * A value the session does not advertise is skipped with a warning rather than
 * failing the turn, except `plan`: a silently unapplied plan mode would let the
 * turn modify files under a read-only promise.
 */
async function applyAntigravityConfig(
  client: AcpClient,
  acpSessionId: string,
  permissionMode: AntigravityPermissionMode,
  model: string | null,
  effort: string | null,
): Promise<void> {
  const options = client.getSessionConfigOptions(acpSessionId);
  if (!Array.isArray(options) || options.length === 0) {
    return;
  }

  type SetOptionResult = 'set' | 'absent' | 'unsupported' | 'failed';
  const setOption = async (
    configId: string,
    value: string | null,
  ): Promise<SetOptionResult> => {
    if (!value) {
      return 'absent';
    }
    const option = options
      .map((raw) => readObjectRecord(raw))
      .find((candidate) => readOptionalString(candidate?.id) === configId);
    if (!option) {
      return 'absent';
    }
    const choices = Array.isArray(option.options) ? option.options : [];
    const values = choices
      .map((choice) => readOptionalString(readObjectRecord(choice)?.value))
      .filter((choice): choice is string => choice !== null);
    if (values.length > 0 && !values.includes(value)) {
      return 'unsupported';
    }
    try {
      await client.setConfigOption(acpSessionId, configId, value);
      return 'set';
    } catch {
      return 'failed';
    }
  };

  const appliedMode = await setOption('mode', resolveAntigravityAcpMode(permissionMode));
  if (appliedMode === 'unsupported' || appliedMode === 'failed') {
    if (permissionMode === 'plan') {
      throw new Error(`Antigravity did not accept plan mode for this session (${appliedMode}).`);
    }
    console.warn(
      `[Antigravity] Permission mode "${permissionMode}" was not applied (${appliedMode}); `
      + 'the session keeps its previous mode.',
    );
  }

  // The `model` option takes one of the eight base ids. A custom model's label
  // is not an ACP value, so it is skipped instead of failing the turn; the CLI
  // still routes that family through whatever magpie maps it to.
  const appliedModel = await setOption('model', model);
  if (appliedModel === 'unsupported') {
    console.warn(
      `[Antigravity] Model "${model}" is not an ACP model id; the session keeps its previous model.`,
    );
  }

  await setOption('thought_level', effort);
}

/**
 * Turns one failed ACP request into a message the chat can show.
 *
 * `session/new` answers an unusable credential with `Authentication required`,
 * which names no cause; the gateway hint is what makes it actionable.
 */
function describeAcpFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof AcpRequestError ? error.details : undefined;
  const combined = details ? `${message} ${details}` : message;
  if (/authentication required/i.test(combined)) {
    return 'Antigravity is not signed in and no gateway credentials are configured '
      + '(set ANTIGRAVITY_API_KEY / ANTIGRAVITY_BASE_URL, or run `agy` once and sign in).';
  }
  return details && details !== message ? `${message} (${details})` : message;
}

/** True when an ACP close failed only because the child was not serving the id. */
function isUnknownAcpSession(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof AcpRequestError ? error.details : undefined;
  return /unknown session|session not found/i.test(`${message} ${details ?? ''}`);
}

/** Provider registry runtime adapter driving the Antigravity ACP server. */
export const antigravityRuntime: IProviderRuntime = {
  async run(command, options, writer, context) {
    const appSessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
    if (!appSessionId) {
      writer.send(createCompleteMessage({ provider: 'antigravity', sessionId: null, exitCode: 1 }));
      return;
    }

    const sessionName = typeof options.sessionSummary === 'string'
      ? options.sessionSummary
      : undefined;
    const userId = writer.userId ?? null;
    const model = typeof options.model === 'string' && options.model ? options.model : null;
    const effort = typeof options.effort === 'string' && options.effort ? options.effort : null;
    const permissionMode: AntigravityPermissionMode = options.permissionMode === 'auto'
      || options.permissionMode === 'acceptEdits'
      || options.permissionMode === 'plan'
      ? options.permissionMode
      : 'default';
    // Callers that cannot answer an interactive prompt (the agent API and
    // scheduled turns) mark the run; an absent flag means a tab is attached.
    const unattended = options.unattended === true;

    const cwd = typeof options.cwd === 'string' && options.cwd
      ? options.cwd
      : typeof options.projectPath === 'string' && options.projectPath
        ? options.projectPath
        : process.cwd();

    let server: AcpServerState | null = null;
    let acpSessionId: string | null = null;
    try {
      const state = await ensureAcpServer();
      server = state;
      // The database is the source of truth: editing a message repoints the row
      // to a derived session id, while the in-memory mapping still names the
      // pre-edit conversation.
      const persisted = context.resolveProviderSessionId(appSessionId);
      if (persisted) {
        state.sessionByApp.set(appSessionId, persisted);
      } else {
        state.sessionByApp.delete(appSessionId);
      }

      if (persisted) {
        // A child that restarted has no in-memory record of a persisted
        // session; resume it once per child before prompting.
        if (!state.liveAcpIds.has(persisted)) {
          let attempt = state.resuming.get(persisted);
          if (!attempt) {
            attempt = state.client.resumeSession(persisted, cwd).then(
              () => {
                state.liveAcpIds.add(persisted);
              },
              (error: unknown) => {
                throw new Error(`Could not resume Antigravity session ${persisted}: ${describeAcpFailure(error)}`);
              },
            ).finally(() => {
              state.resuming.delete(persisted);
            });
            state.resuming.set(persisted, attempt);
          }
          await attempt;
        }
        acpSessionId = persisted;
      } else {
        acpSessionId = await state.client.newSession(cwd);
        state.liveAcpIds.add(acpSessionId);
        state.sessionByApp.set(appSessionId, acpSessionId);
        trimSessionMappings(state.sessionByApp);
        // Announce the provider-native id so the chat writer maps it to the app
        // session row; history reads replay through it.
        writer.send(createNormalizedMessage({
          kind: 'session_created',
          newSessionId: acpSessionId,
          sessionId: appSessionId,
          provider: 'antigravity',
        }));
      }

      // A single ACP session drives one turn at a time; reject a second run
      // before touching its config, or the running turn's mode/model changes
      // under it before the request is refused.
      if (activeRuns.has(acpSessionId)) {
        writer.send(createNormalizedMessage({
          kind: 'error',
          content: 'This session already has a running task.',
          sessionId: appSessionId,
          provider: 'antigravity',
        }));
        writer.send(createCompleteMessage({
          provider: 'antigravity',
          sessionId: appSessionId,
          actualSessionId: acpSessionId,
          exitCode: 1,
        }));
        return;
      }

      // Applied on every turn, so switching the model or mode in CloudCLI also
      // reaches a conversation whose ACP session is being reused.
      await applyAntigravityConfig(server.client, acpSessionId, permissionMode, model, effort);
    } catch (error) {
      const message = describeAcpFailure(error);
      writer.send(createNormalizedMessage({
        kind: 'error',
        content: message,
        sessionId: appSessionId,
        provider: 'antigravity',
      }));
      writer.send(createCompleteMessage({ provider: 'antigravity', sessionId: appSessionId, exitCode: 1 }));
      notifyRunFailed({ userId, provider: 'antigravity', sessionId: appSessionId, sessionName, error: message });
      return;
    }
    // The successful branch above always assigns both.
    if (!server || !acpSessionId) {
      return;
    }

    activeRuns.set(acpSessionId, {
      writer,
      appSessionId,
      normalize: (raw, sessionId) => context.normalizeMessage(raw, sessionId),
      permissionMode,
      unattended,
      toolCalls: new Map(),
      chunkBuffers: new Map(),
    });

    try {
      // Attachments ride ACP content blocks: images as inline bytes, everything
      // else as a `resource_link` the CLI reads with its own file tools.
      const attachments = [
        ...(Array.isArray(options.images) ? options.images : []),
        ...(Array.isArray(options.files) ? options.files : []),
      ];
      const prompt = attachments.length > 0
        ? await buildAcpPromptBlocks(command, attachments, cwd)
        : command;
      const { stopReason } = await server.client.prompt(acpSessionId, prompt);
      if (stopReason === 'cancelled') {
        writer.send(createCompleteMessage({
          provider: 'antigravity',
          sessionId: appSessionId,
          actualSessionId: acpSessionId,
          exitCode: 0,
          aborted: true,
        }));
        notifyRunStopped({ userId, provider: 'antigravity', sessionId: appSessionId, sessionName, stopReason: 'aborted' });
        return;
      }
      // `end_turn` is a normal finish; a resource limit is not a failure.
      if (stopReason === 'end_turn' || stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
        writer.send(createCompleteMessage({
          provider: 'antigravity',
          sessionId: appSessionId,
          actualSessionId: acpSessionId,
          exitCode: 0,
        }));
        notifyRunStopped({ userId, provider: 'antigravity', sessionId: appSessionId, sessionName, stopReason: 'completed' });
        return;
      }
      writer.send(createCompleteMessage({
        provider: 'antigravity',
        sessionId: appSessionId,
        actualSessionId: acpSessionId,
        exitCode: 1,
      }));
      notifyRunFailed({
        userId,
        provider: 'antigravity',
        sessionId: appSessionId,
        sessionName,
        error: `Antigravity turn ended with ${stopReason}`,
      });
    } catch (error) {
      const message = describeAcpFailure(error);
      writer.send(createNormalizedMessage({
        kind: 'error',
        content: message,
        sessionId: appSessionId,
        provider: 'antigravity',
      }));
      writer.send(createCompleteMessage({
        provider: 'antigravity',
        sessionId: appSessionId,
        actualSessionId: acpSessionId,
        exitCode: 1,
      }));
      notifyRunFailed({ userId, provider: 'antigravity', sessionId: appSessionId, sessionName, error: message });
    } finally {
      activeRuns.delete(acpSessionId);
      cancelPendingPermissionsForAcpSession(acpSessionId, 'Antigravity run ended');
    }
  },

  async abort(sessionId: string): Promise<boolean> {
    const server = acpServer;
    if (!server) {
      return false;
    }
    const acpSessionId = server.sessionByApp.get(sessionId);
    if (!acpSessionId) {
      return false;
    }
    cancelPendingPermissionsForAcpSession(acpSessionId, 'aborted');
    // The turn settles through its pending `session/prompt` resolving with
    // stopReason "cancelled"; nothing waits here.
    return server.client.cancel(acpSessionId);
  },

  /**
   * Releases one conversation on the ACP side, so the child stops holding its
   * store open before a deleted or edited-away session is removed.
   */
  async disposeSession(sessionId: string): Promise<void> {
    const server = acpServer;
    if (!server) {
      return;
    }
    // Callers hold either the app id (chat surfaces) or the ACP id (btw's copy
    // bookkeeping); accept both.
    const acpSessionId = server.sessionByApp.get(sessionId) ?? sessionId;
    try {
      await server.client.closeSession(acpSessionId);
    } catch (error) {
      if (!isUnknownAcpSession(error)) {
        throw error;
      }
    } finally {
      server.liveAcpIds.delete(acpSessionId);
      for (const [appSessionId, mapped] of server.sessionByApp) {
        if (mapped === acpSessionId) {
          server.sessionByApp.delete(appSessionId);
        }
      }
    }
  },

  permissions: {
    resolve: resolveAntigravityPermission,
    listPending: listPendingAntigravityPermissions,
  },
};

/**
 * Materialises one conversation fork through the shared ACP child.
 *
 * `session/fork` copies the whole conversation and has no anchor that would
 * cut it mid-way (the CLI ignores every anchor spelling), so a fork is always
 * the entire transcript. The caller reads the copy and then `release()`s it:
 * a session left open here could not be resumed later by the same child.
 *
 * Consumed by `AntigravityForkProvider`.
 */
export async function forkAntigravitySession(input: {
  providerSessionId: string;
  cwd: string;
}): Promise<{ sessionId: string; release: () => Promise<void> }> {
  const server = await ensureAcpServer();
  const sessionId = await server.client.forkSession({
    sessionId: input.providerSessionId,
    cwd: input.cwd,
  });
  return {
    sessionId,
    release: async () => {
      try {
        await server.client.closeSession(sessionId);
      } catch (error) {
        // The fork is already persisted; a failed close only leaves an extra
        // handle on the child, which is not a reason to discard the copy.
        console.warn(
          `[Antigravity] Could not release the forked session ${sessionId}: `
          + (error instanceof Error ? error.message : String(error)),
        );
      }
    },
  };
}

/** Drops the ACP server process and all live session mappings (used by tests). */
export function resetAntigravityRuntimeForTests(): void {
  if (acpServer) {
    acpServer.client.close();
    acpServer = null;
  }
  acpServerPromise = null;
  activeRuns.clear();
  cancelAllPendingPermissions('test reset');
}
