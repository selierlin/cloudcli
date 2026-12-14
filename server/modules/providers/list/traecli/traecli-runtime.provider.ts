import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

import { retireProviderSession, sessionsDb } from '@/modules/database/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { resolveTraecliCommand } from '@/modules/providers/list/traecli/traecli-auth.provider.js';
import { deleteTraecliThread, readTraecliThread } from '@/modules/providers/list/traecli/traecli-models.provider.js';
import {
  readTraecliTurnPlan,
  resolveTraecliSideQuestionMessageId,
} from '@/modules/providers/list/traecli/traecli-rollout.js';
import {
  AcpClient,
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
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, readObjectRecord, readOptionalString } from '@/shared/utils.js';

// ---------- Process and session lifecycle ----------
//
// TRAE CLI speaks ACP over stdio (`traecli acp serve`) on top of its own
// app-server backend, so one child can serve every session. A session is a
// TRAE thread; `session/new` returns its id, and `session/resume` re-attaches
// one the CLI persisted earlier. The CLI's chunk frames carry no `messageId`,
// so the runtime mints one per segment and accumulates deltas itself.

type AcpServerState = {
  client: AcpClient;
  /** App session id → this process's ACP session id (kept for the connection lifetime). */
  sessionByApp: Map<string, string>;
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

/** Permission modes CloudCLI's provider matrix exposes for TRAE CLI. */
type TraecliPermissionMode = 'default' | 'auto' | 'bypassPermissions' | 'plan';

type ActiveRun = {
  writer: ProviderRuntimeWriter;
  appSessionId: string;
  /** Working directory the thread was opened in; steering reuses it for attachments. */
  cwd: string;
  normalize: (raw: unknown, sessionId: string | null) => NormalizedMessage[];
  permissionMode: TraecliPermissionMode;
  /** True when no tab or API caller can answer a prompt this run raises. */
  unattended: boolean;
  toolCalls: Map<string, AcpToolCallUpdate>;
  runId: string;
  textIndex: number;
  thinkingIndex: number;
  textBuffer: string;
  thinkingBuffer: string;
};

type PendingTraecliPermission = {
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
const pendingPermissions = new Map<string, PendingTraecliPermission>();
/**
 * ACP session id → the sink collecting a side question's answer.
 *
 * Side questions run on a private fork instead of an app session, so their
 * chunks have no `activeRuns` entry to normalize against; this map routes them
 * straight to the asker.
 */
const sideQuestionSinks = new Map<string, (text: string) => void>();

const textSegmentId = (run: ActiveRun): string => `traecli-${run.runId}-text-${run.textIndex}`;
const thinkingSegmentId = (run: ActiveRun): string => `traecli-${run.runId}-thinking-${run.thinkingIndex}`;

/** Starts a fresh assistant/thinking segment (called when a tool call interrupts the reply). */
function sealSegments(run: ActiveRun): void {
  run.textIndex += 1;
  run.thinkingIndex += 1;
  run.textBuffer = '';
  run.thinkingBuffer = '';
}

/** Prefix of TRAE's internal subagent lifecycle rows (started/completed). */
const SUBAGENT_ACTIVITY_PREFIX = 'subagent-activity:';

/**
 * Settles the spawning `Agent` card when TRAE reports the child's end.
 *
 * The child's own rows are not streamed over ACP, so its timeline reaches the
 * client on the next history read; the status is the one thing the panel can
 * still update live.
 */
function settleSubagentFromActivity(
  run: ActiveRun,
  toolCallId: string,
  input: AnyRecord | null | undefined,
): void {
  const activityKind = readOptionalString(input?.activityKind);
  if (activityKind !== 'completed' && activityKind !== 'failed') {
    return;
  }
  const spawnCallId = toolCallId.slice(SUBAGENT_ACTIVITY_PREFIX.length);
  run.writer.send(createNormalizedMessage({
    kind: 'task_status',
    event: 'updated',
    status: activityKind,
    toolId: spawnCallId,
    toolUseId: spawnCallId,
    // Names the child thread, which is what a later history read keys on.
    ...(readOptionalString(input?.agentThreadId) ? { taskId: readOptionalString(input?.agentThreadId)! } : {}),
    sessionId: run.appSessionId,
    provider: 'traecli',
  }));
}

/** Records tool-call metadata so a later ACP permission request can name the tool and show its input. */
function handleAcpToolCall(sessionId: string, toolCall: AcpToolCallUpdate): void {
  const run = activeRuns.get(sessionId);
  if (!run) {
    return;
  }
  if (toolCall.toolCallId.startsWith(SUBAGENT_ACTIVITY_PREFIX)) {
    settleSubagentFromActivity(run, toolCall.toolCallId, readObjectRecord(toolCall.input));
    return;
  }
  run.toolCalls.set(toolCall.toolCallId, toolCall);
  sealSegments(run);
  const input = readObjectRecord(toolCall.input);
  const receiverIds = Array.isArray(input?.receiverThreadIds)
    ? input.receiverThreadIds.filter((value): value is string => typeof value === 'string')
    : [];
  for (const message of run.normalize({
    type: 'tool_call',
    toolCallId: toolCall.toolCallId,
    toolName: toolCall.toolName,
    input: toolCall.input,
  }, run.appSessionId)) {
    // A spawn is the one tool call whose card becomes a subagent container; the
    // child thread id is in the ACP input, and the title names the task.
    if (receiverIds[0] && message.kind === 'tool_use') {
      message.subagent = {
        id: receiverIds[0],
        status: 'running',
        ...(toolCall.toolName.startsWith('Spawn ')
          ? { description: toolCall.toolName.slice('Spawn '.length) }
          : {}),
        ...(readOptionalString(input?.model) ? { model: readOptionalString(input?.model)! } : {}),
      };
    }
    run.writer.send(message);
  }
}

function handleAcpToolCallUpdate(sessionId: string, update: AnyRecord): void {
  const run = activeRuns.get(sessionId);
  if (!run) {
    return;
  }
  const status = typeof update.status === 'string' ? update.status : '';
  if (status === 'in_progress') {
    return;
  }
  const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
  if (!toolCallId) {
    return;
  }
  if (toolCallId.startsWith(SUBAGENT_ACTIVITY_PREFIX)) {
    settleSubagentFromActivity(run, toolCallId, readObjectRecord(update.rawInput));
    return;
  }
  for (const message of run.normalize({
    type: 'tool_call_update',
    toolCallId,
    status,
    isError: status === 'failed' || status === 'error',
    content: update.content,
    output: update.rawOutput,
  }, run.appSessionId)) {
    run.writer.send(message);
  }
}

/** Picks the ACP option matching a CloudCLI allow/deny decision. */
function selectPermissionOption(
  options: AcpPermissionOption[],
  allow: boolean,
): AcpPermissionOption | undefined {
  const expectedKind = allow ? 'allow_once' : 'reject_once';
  const expectedOptionId = allow ? 'allow-once' : 'deny';
  return options.find((option) => option.kind === expectedKind)
    ?? options.find((option) => option.optionId === expectedOptionId);
}

/** Emits the normalized event that retracts a pending prompt from every attached chat client. */
function sendPermissionRetracted(
  pending: PendingTraecliPermission,
  kind: 'permission_resolved' | 'permission_cancelled',
  reason?: string,
): void {
  pending.writer.send(createNormalizedMessage({
    kind,
    requestId: pending.requestId,
    reason,
    sessionId: pending.appSessionId,
    provider: 'traecli',
  }));
}

function cancelPendingPermission(pending: PendingTraecliPermission, reason: string): void {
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

/** Routes a TRAE CLI ACP permission request into the CloudCLI permission gateway. */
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

  if (run.permissionMode === 'auto' || run.permissionMode === 'bypassPermissions') {
    const option = selectPermissionOption(request.options, true);
    respond(option
      ? { outcome: 'selected', optionId: option.optionId }
      : { outcome: 'cancelled' });
    return;
  }

  // `default` and `plan` normally forward the request to the session's tab. An
  // unattended run has no tab to answer it, and waiting would hold the turn
  // until the ACP prompt timeout (an hour), so decline instead of hanging.
  if (run.unattended) {
    respond({ outcome: 'cancelled' });
    return;
  }

  const toolCall = request.toolCallId ? run.toolCalls.get(request.toolCallId) : undefined;
  const pending: PendingTraecliPermission = {
    requestId: randomUUID(),
    appSessionId: run.appSessionId,
    acpSessionId,
    toolName: toolCall?.toolName ?? 'TRAE permission',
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
    provider: 'traecli',
  }));
}

/** Answers a pending TRAE CLI permission request from `chat.permission-response`. */
function resolveTraecliPermission(
  requestId: string,
  decision: { allow: boolean },
): void {
  const pending = pendingPermissions.get(requestId);
  if (!pending) {
    return;
  }
  const option = selectPermissionOption(pending.options, decision.allow);
  if (!option) {
    cancelPendingPermission(pending, 'Unsupported TRAE CLI permission option');
    return;
  }

  pendingPermissions.delete(requestId);
  sendPermissionRetracted(pending, 'permission_resolved');
  pending.respond({ outcome: 'selected', optionId: option.optionId });
}

/** Returns pending TRAE CLI prompts in the shape `chat.subscribe` sends to the frontend. */
function listPendingTraecliPermissions(appSessionId: string): unknown[] {
  return [...pendingPermissions.values()]
    .filter((pending) => pending.appSessionId === appSessionId)
    .map((pending) => ({
      requestId: pending.requestId,
      toolName: pending.toolName,
      input: pending.input,
      context: pending.context,
      sessionId: pending.appSessionId,
      provider: 'traecli',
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

/** Lazily spawns the TRAE CLI ACP server and negotiates the protocol. */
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

  const { command, baseArgs } = resolveTraecliCommand();
  if (!command) {
    throw new Error('TRAE CLI not found (set TRAECLI_COMMAND or install TRAE CLI).');
  }

  const child = spawn(command, [...baseArgs, 'acp', 'serve'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  const client = new AcpClient(child, {
    onMessageChunk: (acpSessionId, text) => {
      const sideQuestionSink = sideQuestionSinks.get(acpSessionId);
      if (sideQuestionSink) {
        if (text) {
          sideQuestionSink(text);
        }
        return;
      }
      const run = activeRuns.get(acpSessionId);
      if (!run || !text) {
        return;
      }
      run.textBuffer += text;
      for (const message of run.normalize(
        { type: 'agent_message_chunk', content: run.textBuffer, messageId: textSegmentId(run) },
        run.appSessionId,
      )) {
        run.writer.send(message);
      }
    },
    onThoughtChunk: (acpSessionId, text) => {
      const run = activeRuns.get(acpSessionId);
      if (!run || !text) {
        return;
      }
      run.thinkingBuffer += text;
      for (const message of run.normalize(
        { type: 'agent_thought_chunk', content: run.thinkingBuffer, messageId: thinkingSegmentId(run) },
        run.appSessionId,
      )) {
        run.writer.send(message);
      }
    },
    onToolCall: handleAcpToolCall,
    onToolCallUpdate: handleAcpToolCallUpdate,
    onRequestPermission: handleAcpPermissionRequest,
    onClose: () => {
      cancelAllPendingPermissions('TRAE CLI ACP server closed');
      if (acpServer?.client === client) {
        acpServer = null;
      }
    },
  }, { logPrefix: 'TRAE CLI ACP' });

  acpServerPromise = (async () => {
    try {
      await client.initialize();
    } catch (error) {
      client.close();
      throw error;
    }
    const state: AcpServerState = { client, sessionByApp: new Map() };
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
 * Materialises one TRAE thread fork through the shared ACP child.
 *
 * `messageId`, when set, names an assistant message whose turn the copy
 * excludes (ACP's only fork anchor); omitting it copies the whole
 * conversation. The caller reads the persisted thread first and then calls
 * `release()`, because a session left open here could not be resumed later by
 * the same child.
 *
 * Consumed by `TraecliForkProvider`.
 */
export async function forkTraecliSession(input: {
  providerSessionId: string;
  cwd: string;
  messageId?: string;
}): Promise<{ sessionId: string; release: () => Promise<void> }> {
  const server = await ensureAcpServer();
  const sessionId = await server.client.forkSession({
    sessionId: input.providerSessionId,
    cwd: input.cwd,
    mcpServers: [],
    ...(input.messageId ? { messageId: input.messageId } : {}),
  });
  return {
    sessionId,
    release: async () => {
      try {
        await server.client.closeSession(sessionId);
      } catch (error) {
        // The fork already persisted the thread; a close that fails only leaves
        // an extra handle on the child, which is not a reason to discard the
        // copy.
        console.warn(
          `[TRAE CLI] Could not release the forked session ${sessionId}: `
          + (error instanceof Error ? error.message : String(error)),
        );
      }
    },
  };
}

/**
 * Maps a CloudCLI permission mode onto the ACP `mode` config value.
 *
 * TRAE CLI advertises `default` (Workspace Edit), `auto`, `plan` and
 * `bypass_permissions`, but its ACP server does not apply the advertised
 * default to the thread unless the client sets it explicitly. Without this
 * call the thread keeps the headless read-only policy, so commands cannot
 * create temp sockets or cache files even though the UI says "Workspace Edit".
 *
 * `auto` keeps CloudCLI's "answer permission requests automatically" meaning,
 * so it stays on the workspace-write default instead of switching to TRAE's own
 * auto reviewer. `plan` maps to TRAE's read-only plan mode. `bypassPermissions`
 * is the one mode that removes the sandbox.
 */
function resolveTraecliAcpMode(permissionMode: TraecliPermissionMode): string {
  if (permissionMode === 'bypassPermissions') {
    return 'bypass_permissions';
  }

  return permissionMode === 'plan' ? 'plan' : 'default';
}

/**
 * Applies the permission mode, model and optional effort picked in CloudCLI to
 * the ACP session's advertised config options.
 *
 * The mode comes first because it decides the sandbox policy for the turn. TRAE
 * CLI exposes its model list as an ACP `model` config option; the values are
 * the CLI's own ids, which is what the provider catalog reports. A model the
 * session does not advertise is left alone rather than rejected, so a stale
 * saved selection cannot block the turn.
 */
async function applyTraecliConfig(
  client: AcpClient,
  acpSessionId: string,
  permissionMode: TraecliPermissionMode,
  model: string | null,
  effort: string | null,
): Promise<void> {
  const options = client.getSessionConfigOptions(acpSessionId);
  if (!Array.isArray(options) || options.length === 0) {
    return;
  }

  // `absent` means the harness advertises no such option; `unsupported` means
  // it advertises the option but not the value we need; `failed` means the set
  // request was rejected. Only the permission mode acts on the last two: a
  // sandbox that silently keeps the previous turn's policy is not a cosmetic
  // miss the way an unapplied model selection is.
  type SetOptionResult = 'set' | 'absent' | 'unsupported' | 'failed';
  const setOption = async (
    candidateIds: string[],
    value: string | null,
  ): Promise<SetOptionResult> => {
    if (!value) {
      return 'absent';
    }
    for (const raw of options) {
      const option = readObjectRecord(raw);
      const id = readOptionalString(option?.id);
      if (!id || !candidateIds.includes(id)) {
        continue;
      }
      const choices = Array.isArray(option?.options) ? option.options : [];
      const values = choices
        .map((choice) => readOptionalString(readObjectRecord(choice)?.value))
        .filter((choice): choice is string => choice !== null);
      if (values.length > 0 && !values.includes(value)) {
        return 'unsupported';
      }
      try {
        await client.setConfigOption(acpSessionId, id, value);
        return 'set';
      } catch {
        return 'failed';
      }
    }
    return 'absent';
  };

  const appliedMode = await setOption(['mode'], resolveTraecliAcpMode(permissionMode));
  if (appliedMode === 'unsupported' || appliedMode === 'failed') {
    // `plan` is the one mode whose guarantee (no file is modified) is lost if
    // the harness silently keeps an earlier mode, which may be Full Access.
    // Fail the turn rather than run it under the wrong policy.
    if (permissionMode === 'plan') {
      throw new Error(`TRAE CLI did not accept plan mode for this session (${appliedMode}).`);
    }
    console.warn(
      `[TRAE CLI] Permission mode "${permissionMode}" was not applied (${appliedMode}); the session keeps its previous mode.`,
    );
  }
  await setOption(['model', 'model_id', 'modelSelector'], model);
  await setOption(['effort', 'reasoning_effort', 'thinking'], effort);
}

/**
 * Answers one side question on a private fork of the session's thread.
 *
 * TRAE has no native aside channel, so the copy is a real `session/fork`
 * anchored at the newest completed turn: the question sees the conversation but
 * never an unanswered prompt, and the source thread is untouched. The copy is
 * a top-level thread in TRAE's own store, which the sessions watcher would
 * otherwise index as a visible session — it is tombstoned the moment it exists
 * and deleted along with its rollout once the answer settles.
 *
 * The fork is pinned to TRAE's read-only plan mode (a fork otherwise inherits
 * the source thread's policy, which may be Full Access), so a side question
 * cannot modify files. Never throws: every failure is an error outcome.
 *
 * Consumed by `sideQuestionsService` through `providerRuntimeService`.
 */
async function askTraecliSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  _context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId) {
    return {
      status: 'error',
      error: 'This TRAE session has no thread to ask a side question on yet.',
      answer: '',
    };
  }
  if (request.signal.aborted) {
    return { status: 'error', error: 'aborted', answer: '' };
  }

  let answer = '';
  let server: AcpServerState | null = null;
  let forkSessionId: string | null = null;
  try {
    const thread = readTraecliThread(request.providerSessionId);
    if (!thread) {
      return { status: 'error', error: 'This TRAE session has no transcript yet.', answer: '' };
    }
    const messageId = resolveTraecliSideQuestionMessageId(readTraecliTurnPlan(thread.rolloutPath));

    server = await ensureAcpServer();
    const sessionId = await server.client.forkSession({
      sessionId: request.providerSessionId,
      cwd: thread.cwd || request.projectPath || process.cwd(),
      mcpServers: [],
      ...(messageId ? { messageId } : {}),
    });
    forkSessionId = sessionId;
    // The watcher indexes every top-level thread; the tombstone keeps this
    // private copy out of the sidebar for the life of the copy.
    retireProviderSession(sessionId);
    // A fork inherits the source thread's permission mode, which may be Full
    // Access; an aside must not edit the workspace, so pin the copy to TRAE's
    // read-only plan mode. The model is the one the conversation uses, not the
    // CLI default.
    await applyTraecliConfig(server.client, sessionId, 'plan', request.model, request.effort ?? null);

    const abortListener = (): void => {
      server?.client.cancel(sessionId);
    };
    request.signal.addEventListener('abort', abortListener, { once: true });
    sideQuestionSinks.set(sessionId, (text: string) => {
      answer += text;
      sink.delta(text);
    });
    try {
      const { stopReason } = await server.client.prompt(sessionId, request.question);
      if (request.signal.aborted || stopReason === 'cancelled') {
        return { status: 'error', error: 'aborted', answer };
      }
      if (!answer) {
        return { status: 'error', error: 'TRAE returned no answer.', answer: '' };
      }
      return { status: 'done', answer };
    } finally {
      request.signal.removeEventListener('abort', abortListener);
    }
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
      answer,
    };
  } finally {
    if (forkSessionId) {
      sideQuestionSinks.delete(forkSessionId);
      try {
        await server?.client.closeSession(forkSessionId);
      } catch {
        // The CLI may already have released it.
      }
      // Drop the private copy entirely: its row (if the watcher raced the
      // tombstone) and its transcript must not outlive the answer. The
      // tombstone is refreshed here because a scan that started during a long
      // answer could otherwise outlive the first one and re-insert the row.
      try {
        retireProviderSession(forkSessionId);
        sessionsDb.deleteSessionByProviderSessionId(forkSessionId, 'traecli');
        deleteTraecliThread(forkSessionId);
      } catch (error) {
        console.warn(
          `[TRAE CLI] Could not remove the side-question copy ${forkSessionId}: `
          + (error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
}

/** Provider registry runtime adapter driving the TRAE CLI ACP server. */
export const traecliRuntime: IProviderRuntime = {
  async run(command, options, writer, context) {
    const appSessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
    if (!appSessionId) {
      writer.send(createCompleteMessage({ provider: 'traecli', sessionId: null, exitCode: 1 }));
      return;
    }

    const sessionName = typeof options.sessionSummary === 'string'
      ? options.sessionSummary
      : undefined;
    const userId = writer.userId ?? null;
    const model = typeof options.model === 'string' && options.model ? options.model : null;
    const effort = typeof options.effort === 'string' && options.effort ? options.effort : null;
    const permissionMode: TraecliPermissionMode = options.permissionMode === 'auto'
      || options.permissionMode === 'bypassPermissions'
      || options.permissionMode === 'plan'
      ? options.permissionMode
      : 'default';
    // Callers that cannot answer an interactive prompt (the agent API and
    // scheduled turns) mark the run; an absent flag means a tab is attached.
    const unattended = options.unattended === true;

    let server: AcpServerState | null = null;
    let acpSessionId: string | null = null;
    const cwd = typeof options.cwd === 'string' && options.cwd
      ? options.cwd
      : typeof options.projectPath === 'string' && options.projectPath
        ? options.projectPath
        : process.cwd();
    try {
      server = await ensureAcpServer();
      const storedId = context.resolveProviderSessionId(appSessionId);
      const mapped = server.sessionByApp.get(appSessionId);
      if (mapped && storedId && mapped !== storedId) {
        // The row was repointed (an edit forked it onto a new thread). Drop the
        // stale handle, or this turn would keep talking to the old thread.
        server.sessionByApp.delete(appSessionId);
        cancelPendingPermissionsForAcpSession(mapped, 'session was edited');
        try {
          await server.client.closeSession(mapped);
        } catch {
          // The CLI may already have released it.
        }
      }

      const existing = server.sessionByApp.get(appSessionId);
      if (existing) {
        acpSessionId = existing;
      } else {
        if (storedId) {
          // A resumed conversation keeps its TRAE thread id. If the CLI no
          // longer holds it (deleted on disk), start a fresh thread rather
          // than failing the whole turn.
          try {
            await server.client.resumeSession(storedId, cwd);
            acpSessionId = storedId;
          } catch {
            acpSessionId = null;
          }
        }
        if (!acpSessionId) {
          acpSessionId = await server.client.newSession(cwd);
          // Announce the provider-native thread id so the chat writer maps it
          // to the app session row; history reads resolve the rollout through it.
          writer.send(createNormalizedMessage({
            kind: 'session_created',
            newSessionId: acpSessionId,
            sessionId: appSessionId,
            provider: 'traecli',
          }));
        }
        server.sessionByApp.set(appSessionId, acpSessionId);
        trimSessionMappings(server.sessionByApp);
      }

      // A single ACP session can drive only one turn at a time; reject a second
      // run instead of silently replacing the in-flight run's stream writer.
      // Checked before the config below so a rejected request cannot change the
      // mode/model of the turn that is already running.
      if (activeRuns.has(acpSessionId)) {
        writer.send(createNormalizedMessage({
          kind: 'error',
          content: 'This session already has a running task.',
          sessionId: appSessionId,
          provider: 'traecli',
        }));
        writer.send(createCompleteMessage({
          provider: 'traecli',
          sessionId: appSessionId,
          actualSessionId: acpSessionId,
          exitCode: 1,
        }));
        return;
      }

      // Applied on every turn, so changing the permission mode or model
      // mid-conversation reaches the same ACP session a reused mapping would
      // otherwise leave untouched.
      await applyTraecliConfig(server.client, acpSessionId, permissionMode, model, effort);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writer.send(createNormalizedMessage({
        kind: 'error',
        content: message,
        sessionId: appSessionId,
        provider: 'traecli',
      }));
      writer.send(createCompleteMessage({ provider: 'traecli', sessionId: appSessionId, exitCode: 1 }));
      notifyRunFailed({ userId, provider: 'traecli', sessionId: appSessionId, sessionName, error: message });
      return;
    }
    // The successful branch above always assigns both.
    if (!server || !acpSessionId) {
      return;
    }

    activeRuns.set(acpSessionId, {
      writer,
      appSessionId,
      cwd,
      normalize: (raw, sessionId) => context.normalizeMessage(raw, sessionId),
      permissionMode,
      unattended,
      toolCalls: new Map(),
      runId: randomUUID().replace(/-/g, '').slice(0, 12),
      textIndex: 0,
      thinkingIndex: 0,
      textBuffer: '',
      thinkingBuffer: '',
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
          provider: 'traecli',
          sessionId: appSessionId,
          actualSessionId: acpSessionId,
          exitCode: 0,
          aborted: true,
        }));
        notifyRunStopped({ userId, provider: 'traecli', sessionId: appSessionId, sessionName, stopReason: 'aborted' });
        return;
      }
      if (stopReason === 'end_turn' || stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
        writer.send(createCompleteMessage({
          provider: 'traecli',
          sessionId: appSessionId,
          actualSessionId: acpSessionId,
          exitCode: 0,
        }));
        notifyRunStopped({ userId, provider: 'traecli', sessionId: appSessionId, sessionName, stopReason: 'completed' });
        return;
      }
      writer.send(createCompleteMessage({
        provider: 'traecli',
        sessionId: appSessionId,
        actualSessionId: acpSessionId,
        exitCode: 1,
      }));
      notifyRunFailed({ userId, provider: 'traecli', sessionId: appSessionId, sessionName, error: `TRAE CLI turn ended with ${stopReason}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writer.send(createNormalizedMessage({
        kind: 'error',
        content: message,
        sessionId: appSessionId,
        provider: 'traecli',
      }));
      writer.send(createCompleteMessage({
        provider: 'traecli',
        sessionId: appSessionId,
        actualSessionId: acpSessionId,
        exitCode: 1,
      }));
      notifyRunFailed({ userId, provider: 'traecli', sessionId: appSessionId, sessionName, error: message });
    } finally {
      activeRuns.delete(acpSessionId);
      cancelPendingPermissionsForAcpSession(acpSessionId, 'TRAE CLI run ended');
    }
  },

  /**
   * Delivers a message into a running turn.
   *
   * TRAE's update stream never echoes a steered message, so the runtime emits
   * it once the CLI reports `injected`: every attached tab sees the message
   * where it joined the turn, and the sender's composer card settles instead
   * of being re-queued when the run ends.
   */
  async steer(sessionId: string, command: string, options: AnyRecord): Promise<boolean> {
    const server = acpServer;
    if (!server) {
      return false;
    }
    let acpSessionId: string | null = null;
    let run: ActiveRun | undefined;
    for (const [candidateId, candidate] of activeRuns) {
      if (candidate.appSessionId === sessionId) {
        acpSessionId = candidateId;
        run = candidate;
        break;
      }
    }
    if (!acpSessionId || !run) {
      return false;
    }

    try {
      const attachments = [
        ...(Array.isArray(options.images) ? options.images : []),
        ...(Array.isArray(options.files) ? options.files : []),
      ];
      const prompt = attachments.length > 0
        ? await buildAcpPromptBlocks(command, attachments, run.cwd)
        : command;
      // Reading attachments takes a moment; the turn may have ended meanwhile.
      if (activeRuns.get(acpSessionId) !== run) {
        return false;
      }
      const result = await server.client.steer(acpSessionId, prompt);
      if (readOptionalString(result?.outcome) !== 'injected') {
        return false;
      }
      const messageId = typeof options.messageId === 'string' && options.messageId
        ? options.messageId
        : randomUUID();
      run.writer.send(createNormalizedMessage({
        kind: 'text',
        role: 'user',
        content: command,
        id: messageId,
        sessionId: run.appSessionId,
        provider: 'traecli',
      }));
      return true;
    } catch {
      return false;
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
    return server.client.cancel(acpSessionId);
  },

  async disposeSession(sessionId: string): Promise<void> {
    const server = acpServer;
    if (!server) {
      return;
    }
    // Callers hold either the app id (chat surfaces) or the ACP id (rewind and
    // btw bookkeeping); accept both.
    const acpSessionId = server.sessionByApp.get(sessionId) ?? sessionId;
    server.sessionByApp.delete(sessionId);
    for (const [appSessionId, mapped] of server.sessionByApp) {
      if (mapped === acpSessionId) {
        server.sessionByApp.delete(appSessionId);
      }
    }
    try {
      await server.client.closeSession(acpSessionId);
    } catch {
      // The CLI already released it; deletion must not fail on that.
    }
  },

  permissions: {
    resolve: resolveTraecliPermission,
    listPending: listPendingTraecliPermissions,
  },

  askSideQuestion: askTraecliSideQuestion,
};

/** Drops the ACP server process and all live session mappings (used by tests). */
export function resetTraecliRuntimeForTests(): void {
  if (acpServer) {
    acpServer.client.close();
    acpServer = null;
  }
  acpServerPromise = null;
  activeRuns.clear();
  sideQuestionSinks.clear();
  cancelAllPendingPermissions('test reset');
}
