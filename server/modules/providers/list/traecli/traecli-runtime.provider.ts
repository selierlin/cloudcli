import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { resolveTraecliCommand } from '@/modules/providers/list/traecli/traecli-auth.provider.js';
import {
  AcpClient,
  type AcpPermissionOption,
  type AcpPermissionRequest,
  type AcpPermissionResponder,
  type AcpToolCallUpdate,
} from '@/modules/providers/shared/acp/acp.client.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeWriter } from '@/shared/types.js';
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

type ActiveRun = {
  writer: ProviderRuntimeWriter;
  appSessionId: string;
  normalize: (raw: unknown, sessionId: string | null) => NormalizedMessage[];
  permissionMode: 'default' | 'auto';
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

const textSegmentId = (run: ActiveRun): string => `traecli-${run.runId}-text-${run.textIndex}`;
const thinkingSegmentId = (run: ActiveRun): string => `traecli-${run.runId}-thinking-${run.thinkingIndex}`;

/** Starts a fresh assistant/thinking segment (called when a tool call interrupts the reply). */
function sealSegments(run: ActiveRun): void {
  run.textIndex += 1;
  run.thinkingIndex += 1;
  run.textBuffer = '';
  run.thinkingBuffer = '';
}

/** Records tool-call metadata so a later ACP permission request can name the tool and show its input. */
function handleAcpToolCall(sessionId: string, toolCall: AcpToolCallUpdate): void {
  const run = activeRuns.get(sessionId);
  if (!run) {
    return;
  }
  run.toolCalls.set(toolCall.toolCallId, toolCall);
  sealSegments(run);
  for (const message of run.normalize({
    type: 'tool_call',
    toolCallId: toolCall.toolCallId,
    toolName: toolCall.toolName,
    input: toolCall.input,
  }, run.appSessionId)) {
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

  if (run.permissionMode === 'auto') {
    const option = selectPermissionOption(request.options, true);
    respond(option
      ? { outcome: 'selected', optionId: option.optionId }
      : { outcome: 'cancelled' });
    return;
  }

  const toolCall = request.toolCallId ? run.toolCalls.get(request.toolCallId) : undefined;
  const pending: PendingTraecliPermission = {
    requestId: randomUUID(),
    appSessionId: run.appSessionId,
    acpSessionId,
    toolName: toolCall?.toolName ?? 'TRAE CLI permission',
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
 * Maps the model (and optional effort) picked in CloudCLI onto the ACP
 * session's advertised config options.
 *
 * TRAE CLI exposes its model list as an ACP `model` config option; the values
 * are the CLI's own ids, which is what the provider catalog reports. A model
 * the session does not advertise is left alone rather than rejected, so a
 * stale saved selection cannot block the turn.
 */
async function applyTraecliConfig(
  client: AcpClient,
  acpSessionId: string,
  model: string | null,
  effort: string | null,
): Promise<void> {
  const options = client.getSessionConfigOptions(acpSessionId);
  if (!Array.isArray(options) || options.length === 0) {
    return;
  }

  const setOption = async (candidateIds: string[], value: string | null): Promise<void> => {
    if (!value) {
      return;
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
        return;
      }
      try {
        await client.setConfigOption(acpSessionId, id, value);
      } catch {
        // A harness that rejects the option keeps its own default; the turn
        // proceeds instead of failing on a cosmetic selection.
      }
      return;
    }
  };

  await setOption(['model', 'model_id', 'modelSelector'], model);
  await setOption(['effort', 'reasoning_effort', 'thinking'], effort);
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

    let server: AcpServerState | null = null;
    let acpSessionId: string | null = null;
    try {
      server = await ensureAcpServer();
      const existing = server.sessionByApp.get(appSessionId);
      if (existing) {
        acpSessionId = existing;
      } else {
        const cwd = typeof options.cwd === 'string' && options.cwd
          ? options.cwd
          : typeof options.projectPath === 'string' && options.projectPath
            ? options.projectPath
            : process.cwd();
        const storedId = context.resolveProviderSessionId(appSessionId);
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
      // Applied on every turn, so changing the model mid-conversation reaches
      // the same ACP session a reused mapping would otherwise leave untouched.
      await applyTraecliConfig(server.client, acpSessionId, model, effort);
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

    // A single ACP session can drive only one turn at a time; reject a second
    // run instead of silently replacing the in-flight run's stream writer.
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

    activeRuns.set(acpSessionId, {
      writer,
      appSessionId,
      normalize: (raw, sessionId) => context.normalizeMessage(raw, sessionId),
      permissionMode: options.permissionMode === 'auto' ? 'auto' : 'default',
      toolCalls: new Map(),
      runId: randomUUID().replace(/-/g, '').slice(0, 12),
      textIndex: 0,
      thinkingIndex: 0,
      textBuffer: '',
      thinkingBuffer: '',
    });

    try {
      const { stopReason } = await server.client.prompt(acpSessionId, command);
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
    const acpSessionId = server?.sessionByApp.get(sessionId);
    if (!server || !acpSessionId) {
      return;
    }
    server.sessionByApp.delete(sessionId);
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
};

/** Drops the ACP server process and all live session mappings (used by tests). */
export function resetTraecliRuntimeForTests(): void {
  if (acpServer) {
    acpServer.client.close();
    acpServer = null;
  }
  acpServerPromise = null;
  activeRuns.clear();
  cancelAllPendingPermissions('test reset');
}
