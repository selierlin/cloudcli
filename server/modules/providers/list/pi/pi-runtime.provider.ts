import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { reportUnknownProviderEvent } from '@/modules/providers/services/unknown-provider-events.service.js';
import {
  appendFilesInputTag,
  isAllowedImageSourcePath,
  normalizeAttachmentDescriptors,
  resolveImageAbsolutePath,
  resolveImageMediaType,
} from '@/shared/image-attachments.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  createCompleteMessage,
  createDeltaBatcher,
  createNormalizedMessage,
  omitStreamedAssistantBlocks,
} from '@/shared/utils.js';

import { getPiCommand } from './pi-auth.provider.js';
import { getPiAgentDir } from './pi-models.provider.js';
import { PiRpcConnection, type PiRpcExitInfo } from './pi-rpc-connection.js';
import {
  PiRpcConnectionPool,
  type PiPooledConnection,
  type PiRpcLease,
} from './pi-rpc-pool.js';
import { redactPiDiagnosticText } from './pi-sessions.provider.js';

const DEFAULT_PI_RUN_TIMEOUT_MS = 60 * 60 * 1000;
/** How long one protocol request (`prompt`, `steer`, `abort`, `get_state`) may take. */
const PI_RPC_REQUEST_TIMEOUT_MS = 30_000;
/** Pi's read-only allowlist, shared by the launch arguments and the capability notes. */
const PI_READ_TOOLS = 'read,grep,find,ls';

function resolvePiRunTimeoutMs(): number {
  const configured = Number(process.env.PI_RUN_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_PI_RUN_TIMEOUT_MS;
}

/** One turn: the run the websocket gateway started, on a process shared across turns. */
type PiTurn = {
  connection: PiLiveConnection;
  lease: PiRpcLease;
  appSessionId: string;
  writer: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  deltaBatcher: ReturnType<typeof createDeltaBatcher>;
  /** True once this turn must publish nothing further (abort). */
  streamHalted: boolean;
  /** Which channels the current assistant message already streamed. */
  streamedText: boolean;
  streamedThinking: boolean;
  completeSent: boolean;
  aborted: boolean;
  /**
   * Set when the runtime itself gave up on the turn (a timeout) and asked Pi to
   * stop. Pi's own `agent_settled` then reports `aborted: true`, which must not
   * be read as a user abort: the turn still failed.
   */
  failure: string | null;
  /** The turn's outcome once Pi has said anything about it. */
  pendingFinish: { exitCode: number; error?: string } | null;
  /**
   * Text of the messages steered into this turn, keyed by that text, valued by
   * the app message ids still waiting for Pi's echo. Pi echoes a steered message
   * as an ordinary user message when the model reads it, which is what settles
   * the composer's card as delivered.
   */
  steeredTexts: Map<string, string[]>;
  timeout: ReturnType<typeof setTimeout> | null;
  resolveRun: () => void;
};

/** A pooled process plus the turn currently writing to it. */
type PiLiveConnection = PiPooledConnection & {
  turn: PiTurn | null;
  /**
   * The session id the app already knows for this conversation: the one it
   * asked to resume, or the one this process announced. Anything else Pi
   * reports has to be announced once, so the app's mapping follows Pi.
   */
  announcedSessionId: string | null;
};

/** The process-wide pool; replaced by the test reset, which has to start clean. */
let piRpcPool = new PiRpcConnectionPool();
const activeTurns = new Map<string, PiTurn>();

/**
 * Provider registry runtime adapter driving the Pi CLI in RPC mode
 * (`pi --mode rpc`).
 *
 * The process is a per-session conversation, not a per-turn command: the first
 * turn spawns it, later turns write another `prompt` into the same stdin, and it
 * is parked for 8 hours between turns (see `pi-rpc-pool.ts`). That removes the
 * CLI startup, model/auth resolution, MCP discovery and skill loading from every
 * follow-up turn, and is what makes steering possible — Pi queues a `steer`
 * message into the running turn and the model reads it at its next tool
 * boundary.
 *
 * Turn lifecycle: `prompt` is answered with the turn's disposition, the agent's
 * events stream on stdout, and `agent_settled` is the reliable end of the turn
 * (it carries `aborted`, so an abort needs no separate terminal path). A turn
 * that ends cleanly parks the process; an abort, a failure, a timeout or a dead
 * child closes it instead.
 *
 * Session identity: `get_state` reports Pi's own session id, announced as
 * `session_created` on the first turn. Later turns stay on the same process; a
 * process that had to be replaced resumes the transcript with `--session <id>`.
 *
 * Attachments: RPC mode rejects `@file` arguments, so images ride the prompt's
 * native `images` field and other files the shared `<files_input>` block, which
 * the Pi history reader strips back out.
 */
export const piRuntime: IProviderRuntime = {
  async run(command, options, writer, context): Promise<unknown> {
    const appSessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
    if (!appSessionId) {
      writer.send(createCompleteMessage({ provider: 'pi', sessionId: null, exitCode: 1 }));
      return;
    }

    let resolvedModel: string | undefined;
    let workingDir: string;
    let providerSessionId: string | null;
    let mcpDigest: string;
    try {
      resolvedModel = await context.resolveResumeModel(appSessionId, options.model);
      workingDir = typeof options.cwd === 'string' && options.cwd
        ? options.cwd
        : typeof options.projectPath === 'string' && options.projectPath
          ? options.projectPath
          : process.cwd();
      providerSessionId = context.resolveProviderSessionId(appSessionId);
      mcpDigest = await readPiMcpConfigDigest(workingDir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writer.send(createNormalizedMessage({
        kind: 'error',
        provider: 'pi',
        sessionId: appSessionId,
        content: message,
      }));
      writer.send(createCompleteMessage({ provider: 'pi', sessionId: appSessionId, exitCode: 1 }));
      return;
    }

    return new Promise<void>((resolveRun) => {
      if (activeTurns.has(appSessionId)) {
        writer.send(createNormalizedMessage({
          kind: 'error',
          provider: 'pi',
          sessionId: appSessionId,
          content: 'This Pi session already has a running task.',
        }));
        writer.send(createCompleteMessage({ provider: 'pi', sessionId: appSessionId, exitCode: 1 }));
        resolveRun();
        return;
      }

      const launch: PiLaunch = {
        resolvedModel,
        effort: options.effort,
        permissionMode: options.permissionMode,
        workingDir,
        mcpDigest,
      };
      const signature = buildLaunchSignature(launch);

      void startTurn({
        appSessionId,
        providerSessionId,
        launch,
        signature,
        command,
        options,
        writer,
        context,
        resolveRun,
      });
    });
  },

  async abort(sessionId: string): Promise<boolean> {
    const turn = activeTurns.get(sessionId);
    if (!turn || turn.completeSent) {
      return false;
    }
    turn.aborted = true;
    // Nothing buffered may land after the terminal event the gateway sends on
    // this run's behalf.
    turn.streamHalted = true;
    turn.deltaBatcher.dispose();
    try {
      await turn.connection.rpc.request({ type: 'abort' }, PI_RPC_REQUEST_TIMEOUT_MS);
    } catch {
      // The process is gone or unresponsive; its exit path settles the turn.
    }
    return true;
  },

  async steer(sessionId: string, command: string, options: AnyRecord = {}): Promise<boolean> {
    const turn = activeTurns.get(sessionId);
    if (!turn || turn.completeSent || turn.streamHalted) {
      return false;
    }
    let payload: PiPromptPayload;
    try {
      payload = await buildPromptPayload(command, options, turn.connection.cwd);
    } catch {
      return false;
    }
    const messageId = typeof options.messageId === 'string' ? options.messageId : '';
    if (messageId) {
      const waiting = turn.steeredTexts.get(payload.message) ?? [];
      waiting.push(messageId);
      turn.steeredTexts.set(payload.message, waiting);
    }
    try {
      const response = await turn.connection.rpc.request(
        withImages({ type: 'steer', message: payload.message }, payload.images),
        PI_RPC_REQUEST_TIMEOUT_MS,
      );
      if (response.success === false) {
        forgetSteer(turn, payload.message, messageId);
        return false;
      }
      return true;
    } catch {
      forgetSteer(turn, payload.message, messageId);
      return false;
    }
  },

  async disposeSession(sessionId: string): Promise<void> {
    activeTurns.delete(sessionId);
    await piRpcPool.disposeSession(sessionId);
  },
};

/**
 * Stops every warm/held Pi RPC process. Used by the server entrypoint's shutdown
 * hook, through the providers barrel, so a normal server stop does not leave
 * pooled children behind.
 */
export async function stopAllPiRpcConnections(): Promise<void> {
  activeTurns.clear();
  await piRpcPool.stopAll();
}

/** Drops process tracking and replaces the pool (used by tests). */
export function resetPiRuntimeForTests(): void {
  for (const turn of activeTurns.values()) {
    if (turn.timeout) {
      clearTimeout(turn.timeout);
    }
    void turn.connection.close().catch(() => undefined);
  }
  activeTurns.clear();
  void piRpcPool.stopAll().catch(() => undefined);
  // A stopped pool refuses further pooling; a test's next turn needs a live one.
  piRpcPool = new PiRpcConnectionPool();
}

/** The launch configuration one RPC process is spawned with. */
type PiLaunch = {
  resolvedModel?: string;
  effort: unknown;
  permissionMode: unknown;
  workingDir: string;
  /** Digest of the MCP files Pi reads at process start; a change rebuilds the pooled process. */
  mcpDigest: string;
};

/**
 * Digest of the MCP config files Pi reads when a process starts: the user's
 * `<agentDir>/mcp.json` and the project's `.pi/mcp.json` (when present).
 * Pi loads MCP servers once per process, so the digest goes into the launch
 * signature: an edit changes it, `acquire` replaces the process on the next
 * turn, and the replacement resumes the session with `--session` and the new
 * servers instead of keeping the old tool list.
 */
async function readPiMcpConfigDigest(workingDir: string): Promise<string> {
  const files = [
    path.join(getPiAgentDir(), 'mcp.json'),
    path.join(workingDir, '.pi', 'mcp.json'),
  ];
  const contents = await Promise.all(files.map(async (file) => {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch {
      return '';
    }
  }));
  return crypto.createHash('sha256').update(JSON.stringify(contents)).digest('hex');
}

/** What one turn sends: the prompt text plus native image blocks. */
type PiPromptPayload = {
  message: string;
  images: Array<{ type: 'image'; data: string; mimeType: string }>;
};

/**
 * The launch configuration a pooled process must match to be reused.
 *
 * The resume target is deliberately absent: a live process *is* this app
 * session's conversation, and a genuine rewind disposes it instead (see
 * `startTurn`).
 */
function buildLaunchSignature(launch: PiLaunch): string {
  return JSON.stringify([
    launch.resolvedModel ?? null,
    typeof launch.effort === 'string' && launch.effort !== 'default' ? launch.effort : null,
    launch.permissionMode === 'readonly' ? 'readonly' : 'default',
    launch.workingDir,
    launch.mcpDigest,
  ]);
}

/** Launch arguments for one RPC process. */
function buildLaunchArgs(launch: PiLaunch): string[] {
  const args: string[] = ['--mode', 'rpc'];
  if (launch.resolvedModel) {
    args.push('--model', launch.resolvedModel);
  }
  if (typeof launch.effort === 'string' && launch.effort !== 'default') {
    args.push('--thinking', launch.effort);
  }
  // Pi's only native safety lever is the built-in tool allowlist: the read-only
  // mode pins it to the read-only tools (mirroring Pi's own documented example)
  // and `--no-mcp` closes the MCP door the allowlist would otherwise leave open.
  if (launch.permissionMode === 'readonly') {
    args.push('--tools', PI_READ_TOOLS, '--no-mcp');
  }
  // Never block on a project trust prompt; project-local files load only when
  // Pi already trusts the project from an interactive session.
  args.push('--no-approve');
  return args;
}

/** Claims a process for one turn, then drives it. */
async function startTurn(input: {
  appSessionId: string;
  providerSessionId: string | null;
  launch: PiLaunch;
  signature: string;
  command: string;
  options: AnyRecord;
  writer: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  resolveRun: () => void;
}): Promise<void> {
  const { appSessionId, writer, resolveRun } = input;

  // A process left on another transcript (an edit rewound the session onto a
  // copy) must not be reused: it would keep appending to the file the app just
  // retired.
  const existing = piRpcPool.peek(appSessionId);
  if (existing && input.providerSessionId && existing.providerSessionId
    && existing.providerSessionId !== input.providerSessionId) {
    await piRpcPool.disposeSession(appSessionId);
  }

  let lease: PiRpcLease;
  try {
    lease = await piRpcPool.acquire(appSessionId, input.signature, () => createConnection({
      appSessionId,
      launch: input.launch,
      providerSessionId: input.providerSessionId,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writer.send(createNormalizedMessage({
      kind: 'error',
      provider: 'pi',
      sessionId: appSessionId,
      content: redactPiDiagnosticText(message),
    }));
    writer.send(createCompleteMessage({ provider: 'pi', sessionId: appSessionId, exitCode: 1 }));
    resolveRun();
    return;
  }

  const connection = lease.connection as PiLiveConnection;
  const turn = createTurn({
    connection,
    lease,
    appSessionId,
    writer,
    context: input.context,
    resolveRun,
  });
  connection.turn = turn;
  activeTurns.set(appSessionId, turn);

  // Announce the id Pi actually reports whenever it is not the one the app
  // already knows. That covers a brand-new conversation, and also a resume
  // whose project path no longer matches the transcript's: Pi then forks the
  // session into the current directory under a new id, and the app has to map
  // the session onto that copy rather than the file it just left behind.
  if (connection.providerSessionId && connection.providerSessionId !== connection.announcedSessionId) {
    connection.announcedSessionId = connection.providerSessionId;
    turn.deltaBatcher.send(createNormalizedMessage({
      kind: 'session_created',
      newSessionId: connection.providerSessionId,
      sessionId: appSessionId,
      provider: 'pi',
    }));
  }

  let payload: PiPromptPayload;
  try {
    payload = await buildPromptPayload(input.command, input.options, input.launch.workingDir);
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    turn.deltaBatcher.send(createNormalizedMessage({
      kind: 'error',
      provider: 'pi',
      sessionId: appSessionId,
      content: failure,
    }));
    await finishTurn(turn, { exitCode: 1, error: failure });
    return;
  }

  const timeoutMs = resolvePiRunTimeoutMs();
  turn.timeout = setTimeout(() => {
    turn.timeout = null;
    console.error('[Pi] rpc run timed out', { sessionId: appSessionId, timeoutMs });
    void abortAfterFailure(turn, `Pi run timed out after ${timeoutMs}ms`);
  }, timeoutMs);
  turn.timeout.unref?.();

  try {
    const response = await connection.rpc.request(
      withImages({ type: 'prompt', message: payload.message }, payload.images),
      PI_RPC_REQUEST_TIMEOUT_MS,
    );
    if (response.success === false) {
      const failure = typeof response.error === 'string' && response.error.trim()
        ? redactPiDiagnosticText(response.error)
        : 'Pi rejected the prompt';
      await finishTurn(turn, { exitCode: 1, error: failure });
      return;
    }
    // `handled`: an extension consumed the prompt and no run started, so no
    // `agent_settled` will ever end this turn.
    const data = response.data as AnyRecord | undefined;
    if (data?.disposition === 'handled') {
      await finishTurn(turn, { exitCode: 0 });
    }
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    await finishTurn(turn, { exitCode: 1, error: redactPiDiagnosticText(failure) });
  }
}

/**
 * Spawns one RPC process and reads its state, so the caller knows Pi's session
 * id before the first prompt goes out.
 */
async function createConnection(input: {
  appSessionId: string;
  launch: PiLaunch;
  providerSessionId: string | null;
}): Promise<PiLiveConnection> {
  const args = buildLaunchArgs(input.launch);
  if (input.providerSessionId) {
    args.push('--session', input.providerSessionId);
  }

  // The transport starts listening as soon as it is constructed, so its
  // callbacks read the connection through this holder rather than a variable
  // that is still being assigned.
  const holder: { current: PiLiveConnection | null } = { current: null };
  const rpc = new PiRpcConnection({
    command: getPiCommand(),
    args,
    cwd: input.launch.workingDir,
    onEvent: (event) => {
      const live = holder.current;
      if (live) {
        handleEvent(live, event);
      }
    },
    onExit: (info) => {
      const live = holder.current;
      if (live) {
        handleExit(live, info);
      }
    },
    onStderr: (text) => {
      console.error('[Pi] rpc stderr', {
        sessionId: input.appSessionId,
        message: redactPiDiagnosticText(text),
      });
    },
  });

  const connection: PiLiveConnection = {
    signature: buildLaunchSignature(input.launch),
    rpc,
    cwd: input.launch.workingDir,
    providerSessionId: input.providerSessionId,
    turn: null,
    announcedSessionId: input.providerSessionId,
    close: () => rpc.close(),
  };
  holder.current = connection;

  try {
    const state = await rpc.request({ type: 'get_state' }, PI_RPC_REQUEST_TIMEOUT_MS);
    if (state.success === false) {
      throw new Error(typeof state.error === 'string' ? state.error : 'Pi did not report its session state');
    }
    const data = state.data as AnyRecord | undefined;
    if (typeof data?.sessionId === 'string' && data.sessionId) {
      connection.providerSessionId = data.sessionId;
    }
  } catch (error) {
    await rpc.close();
    throw error;
  }
  return connection;
}

function createTurn(input: {
  connection: PiLiveConnection;
  lease: PiRpcLease;
  appSessionId: string;
  writer: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  resolveRun: () => void;
}): PiTurn {
  let turn!: PiTurn;
  const deltaBatcher = createDeltaBatcher((message) => {
    if (message.kind === 'stream_delta' && turn.streamHalted) {
      return;
    }
    input.writer.send(message);
  });
  turn = {
    connection: input.connection,
    lease: input.lease,
    appSessionId: input.appSessionId,
    writer: input.writer,
    context: input.context,
    deltaBatcher,
    streamHalted: false,
    streamedText: false,
    streamedThinking: false,
    completeSent: false,
    aborted: false,
    failure: null,
    pendingFinish: null,
    steeredTexts: new Map(),
    timeout: null,
    resolveRun: input.resolveRun,
  };
  return turn;
}

/**
 * The attachments one turn carries, from either options shape.
 *
 * `run` receives the gateway's merged `attachments`, while `steer` gets the
 * split `images`/`files` pair — reading only `attachments` silently dropped
 * every attachment a steered message carried.
 */
function readPromptAttachments(options: AnyRecord): ReturnType<typeof normalizeAttachmentDescriptors> {
  if (Array.isArray(options.attachments) && options.attachments.length > 0) {
    return normalizeAttachmentDescriptors(options.attachments);
  }
  return [
    ...normalizeAttachmentDescriptors(options.images),
    ...normalizeAttachmentDescriptors(options.files),
  ];
}

/** Attaches Pi's native image blocks when the turn carries any. */
function withImages(command: AnyRecord, images: PiPromptPayload['images']): AnyRecord {
  return images.length > 0 ? { ...command, images } : command;
}

/**
 * The prompt text and native image blocks one turn sends.
 *
 * RPC mode rejects `@file` arguments, so images go through the prompt's own
 * `images` field and everything else through the shared `<files_input>` block:
 * the agent reads those paths with its normal file tools.
 */
async function buildPromptPayload(
  command: string,
  options: AnyRecord,
  workingDir: string,
): Promise<PiPromptPayload> {
  const images: PiPromptPayload['images'] = [];
  const files: Array<{ path: string; name?: string }> = [];

  for (const descriptor of readPromptAttachments(options)) {
    const resolvedPath = resolveImageAbsolutePath(workingDir, descriptor.path);
    const mediaType = resolveImageMediaType(descriptor);
    if (!mediaType || !mediaType.startsWith('image/')) {
      files.push({ path: resolvedPath, ...(descriptor.name ? { name: descriptor.name } : {}) });
      continue;
    }
    if (!isAllowedImageSourcePath(resolvedPath, workingDir)) {
      continue;
    }
    try {
      const bytes = await fsp.readFile(await fsp.realpath(resolvedPath));
      images.push({ type: 'image', mimeType: mediaType, data: bytes.toString('base64') });
    } catch (error) {
      console.warn('[Pi] Failed to read image attachment', {
        path: descriptor.path,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // The shared builder also sanitises the original name (parentheses and line
  // breaks would otherwise break the numbered-entry parse on the way back in).
  return { message: appendFilesInputTag(command, files), images };
}

function forgetSteer(turn: PiTurn, text: string, messageId: string): void {
  if (!messageId) {
    return;
  }
  const waiting = turn.steeredTexts.get(text);
  if (!waiting) {
    return;
  }
  const remaining = waiting.filter((id) => id !== messageId);
  if (remaining.length > 0) {
    turn.steeredTexts.set(text, remaining);
  } else {
    turn.steeredTexts.delete(text);
  }
}

/**
 * Fails a turn that is still running: asks Pi to stop, then settles it as an
 * error. Used by the run timeout, where the process may be mid-answer.
 *
 * The failure is recorded on the turn before the abort goes out, because Pi's
 * `agent_settled` reports `aborted: true` for it and that must not be mistaken
 * for a user stop.
 */
async function abortAfterFailure(turn: PiTurn, failure: string): Promise<void> {
  if (turn.completeSent || turn.failure) {
    return;
  }
  turn.failure = failure;
  try {
    await turn.connection.rpc.request({ type: 'abort' }, PI_RPC_REQUEST_TIMEOUT_MS);
  } catch {
    // Nothing left to abort; the turn still settles below.
  }
  if (turn.completeSent) {
    return;
  }
  turn.deltaBatcher.send(createNormalizedMessage({
    kind: 'error',
    provider: 'pi',
    sessionId: turn.appSessionId,
    content: failure,
  }));
  await finishTurn(turn, { exitCode: 1, error: failure });
}

/**
 * Settles the turn: emits its terminal `complete`, returns the process to the
 * pool (or stops it), and resolves the run the gateway awaits.
 *
 * A clean turn parks the process so the next turn reuses it; anything else — an
 * abort, a failure, a dead child — closes it, because the conversation it holds
 * is either mid-turn or unreadable.
 */
async function finishTurn(turn: PiTurn, outcome: { exitCode: number; error?: string }): Promise<void> {
  if (turn.completeSent) {
    return;
  }
  turn.completeSent = true;
  if (turn.timeout) {
    clearTimeout(turn.timeout);
    turn.timeout = null;
  }
  if (turn.connection.turn === turn) {
    turn.connection.turn = null;
  }
  if (activeTurns.get(turn.appSessionId) === turn) {
    activeTurns.delete(turn.appSessionId);
  }

  // A runtime-side failure (the run timed out and asked Pi to stop) reports
  // itself as aborted; the turn still failed, so it keeps its own outcome.
  const aborted = turn.aborted && !turn.failure;
  turn.deltaBatcher.send(createCompleteMessage({
    provider: 'pi',
    sessionId: turn.appSessionId,
    actualSessionId: turn.connection.providerSessionId ?? undefined,
    exitCode: aborted ? 0 : outcome.exitCode,
    aborted,
  }));

  const userId = turn.writer.userId ?? null;
  if (aborted) {
    notifyRunStopped({ userId, provider: 'pi', sessionId: turn.appSessionId, stopReason: 'aborted' });
  } else if (outcome.exitCode === 0) {
    notifyRunStopped({ userId, provider: 'pi', sessionId: turn.appSessionId, stopReason: 'completed' });
  } else {
    notifyRunFailed({
      userId,
      provider: 'pi',
      sessionId: turn.appSessionId,
      error: outcome.error ?? 'Pi run failed',
    });
  }

  // Parking happens before the run resolves: the gateway's next turn may start
  // the moment it does, and it has to find this process idle rather than busy.
  await turn.lease.release({ keepAlive: !aborted && outcome.exitCode === 0 }).catch(() => undefined);
  turn.resolveRun();
}

/** Routes one agent event to the turn writing to this process. */
function handleEvent(connection: PiLiveConnection, event: AnyRecord): void {
  // Extension UI traffic can arrive outside any turn (a notification, a status
  // line). Dialogs are not shown yet, so a question is cancelled rather than
  // left blocking the turn.
  if (event.type === 'extension_ui_request') {
    answerExtensionRequest(connection, event);
    return;
  }

  const turn = connection.turn;
  if (!turn || turn.completeSent) {
    return;
  }

  // A new message opens a fresh streaming window; clear the channels the
  // previous assistant message recorded so its `message_end` copy is not
  // falsely suppressed (or a fresh one missed).
  if (event.type === 'message_start') {
    turn.streamedText = false;
    turn.streamedThinking = false;
    return;
  }

  // Token-level deltas for the in-flight assistant message. Forwarding each one
  // lets the WebUI render the reasoning trace and the reply as they arrive;
  // tracking the channel marks the block as streamed so the terminal
  // `message_end` does not repeat it.
  if (event.type === 'message_update') {
    for (const normalized of turn.context.normalizeMessage(event, turn.appSessionId)) {
      if (normalized.kind === 'stream_delta') {
        if (normalized.streamChannel === 'thinking') {
          turn.streamedThinking = true;
        } else {
          turn.streamedText = true;
        }
      }
      turn.deltaBatcher.send(normalized);
    }
    return;
  }

  if (event.type === 'message_end') {
    const message = event.message as AnyRecord | null;
    const role = message?.role;

    // Pi echoes the turn's own prompt back as a user message; the composer
    // already shows it. A steered message is different: it is echoed only when
    // the model actually read it, which is what settles its card.
    if (role === 'user') {
      settleSteerEcho(turn, message);
      return;
    }

    if (role === 'assistant' && message?.stopReason === 'error') {
      const errorText = typeof message?.errorMessage === 'string' && message.errorMessage.trim()
        ? redactPiDiagnosticText(message.errorMessage)
        : 'Pi run failed';
      turn.pendingFinish = { exitCode: 1, error: errorText };
    } else if (role === 'assistant') {
      // A later successful assistant turn clears an earlier error (Pi retries
      // some failed turns).
      turn.pendingFinish = { exitCode: 0 };
    }

    // Close the streamed rows before emitting anything else, then send only the
    // blocks that were not streamed (tool calls/results) so the reply and
    // reasoning are not rendered a second time.
    if (role === 'assistant' && (turn.streamedText || turn.streamedThinking)) {
      turn.deltaBatcher.send(createNormalizedMessage({
        kind: 'stream_end',
        sessionId: turn.appSessionId,
        provider: 'pi',
      }));
      const terminalEvent: AnyRecord = {
        ...event,
        message: {
          ...message,
          content: omitStreamedAssistantBlocks(message?.content, {
            text: turn.streamedText,
            thinking: turn.streamedThinking,
          }),
        },
      };
      for (const normalized of turn.context.normalizeMessage(terminalEvent, turn.appSessionId)) {
        turn.deltaBatcher.send(normalized);
      }
      return;
    }

    for (const normalized of turn.context.normalizeMessage(event, turn.appSessionId)) {
      turn.deltaBatcher.send(normalized);
    }
    return;
  }

  // `agent_settled` is the turn's reliable end, and it says whether the turn was
  // aborted — so a stop needs no separate terminal path.
  if (event.type === 'agent_settled') {
    // A failure this runtime asked for (the run timed out) also settles as
    // aborted; its recorded failure keeps the turn a failure.
    if (event.aborted === true && !turn.failure) {
      turn.aborted = true;
    }
    const outcome = turn.failure
      ? { exitCode: 1, error: turn.failure }
      : turn.aborted
        ? { exitCode: 0 }
        : turn.pendingFinish ?? { exitCode: 0 };
    void finishTurn(turn, outcome);
    return;
  }

  if (event.type === 'agent_end') {
    // A turn that ended without an assistant message (a tool-only turn, say)
    // still succeeded; only an error turn keeps the failure outcome.
    if (!turn.pendingFinish) {
      turn.pendingFinish = { exitCode: 0 };
    }
    return;
  }

  if (
    event.type === 'tool_execution_start'
    || event.type === 'tool_execution_update'
    || event.type === 'tool_execution_end'
    || event.type === 'turn_start'
    || event.type === 'turn_end'
    || event.type === 'agent_start'
    || event.type === 'queue_update'
    || event.type === 'compaction_start'
    || event.type === 'compaction_end'
    || event.type === 'entry_appended'
    || event.type === 'session_info_changed'
    || event.type === 'thinking_level_changed'
    || event.type === 'auto_retry_start'
    || event.type === 'auto_retry_end'
    || event.type === 'summarization_retry_scheduled'
    || event.type === 'summarization_retry_attempt_start'
    || event.type === 'summarization_retry_finished'
    || event.type === 'bash_execution_update'
  ) {
    return;
  }

  reportUnknownProviderEvent('pi', `type:${typeof event.type === 'string' ? event.type : 'missing'}`);
}

/**
 * Forwards a steered message's echo under the id the composer tracks it by, so
 * the card settles as delivered. An echo that matches nothing steered is the
 * turn's own prompt and stays off the stream, exactly as in the one-shot mode.
 */
function settleSteerEcho(turn: PiTurn, message: AnyRecord | null): void {
  const text = readUserText(message);
  const waiting = text ? turn.steeredTexts.get(text) : undefined;
  const messageId = waiting?.shift();
  if (text && waiting && waiting.length === 0) {
    turn.steeredTexts.delete(text);
  }
  if (!messageId || !text) {
    return;
  }
  turn.deltaBatcher.send(createNormalizedMessage({
    kind: 'text',
    role: 'user',
    content: text,
    id: messageId,
    sessionId: turn.appSessionId,
    provider: 'pi',
  }));
}

/** The text of a Pi user message, whether it is a string or content blocks. */
function readUserText(message: AnyRecord | null): string {
  const content = message?.content;
  if (typeof content === 'string') {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((block) => (block && typeof block === 'object' && typeof (block as AnyRecord).text === 'string'
      ? (block as AnyRecord).text as string
      : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Answers one extension UI request. Dialogs are not shown yet, so a question is
 * cancelled rather than left to block the turn; notifications, status lines and
 * widgets need no answer at all.
 */
function answerExtensionRequest(connection: PiLiveConnection, event: AnyRecord): void {
  const id = typeof event.id === 'string' ? event.id : '';
  const method = typeof event.method === 'string' ? event.method : '';
  if (!id) {
    return;
  }
  if (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor') {
    connection.rpc.send({ type: 'extension_ui_response', id, cancelled: true });
    return;
  }
  if (
    method === 'notify'
    || method === 'setStatus'
    || method === 'setWidget'
    || method === 'setTitle'
    || method === 'set_editor_text'
  ) {
    return;
  }
  reportUnknownProviderEvent('pi', `extension_ui:${method || 'missing'}`);
}

/** Routes one process exit to the turn it was running; a stale pool entry just drops. */
function handleExit(connection: PiLiveConnection, info: PiRpcExitInfo): void {
  const turn = connection.turn;
  if (!turn || turn.completeSent) {
    return;
  }
  const stderrText = info.stderrTail.trim();
  const failure = turn.aborted
    ? 'Pi run aborted'
    : stderrText
      ? redactPiDiagnosticText(stderrText)
      : `Pi exited with code ${info.code ?? 'unknown'}`;
  if (!turn.aborted) {
    turn.deltaBatcher.send(createNormalizedMessage({
      kind: 'error',
      provider: 'pi',
      sessionId: turn.appSessionId,
      content: failure,
    }));
  }
  void finishTurn(turn, { exitCode: 1, error: failure });
}
