import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { afterEach, beforeEach } from 'node:test';

import { codexRuntime, extractCodexTokenBudget } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { codexCapabilityCache } from '@/modules/providers/list/codex/codex-capability-cache.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { AGENT_MCP_ORCHESTRATION_INSTRUCTIONS } from '@/shared/index.js';
import type { NormalizedMessage, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

/**
 * The runtime is exercised against a fake `codex app-server` process: the
 * assertions are about the conversation the runtime builds out of the
 * notification stream, not about the CLI behind it, and the real binary is
 * driven end-to-end elsewhere.
 *
 * `normalizeMessage` is the real one, so each assertion covers the whole chain
 * — notification → mapper → normalizer → wire message.
 */
const MOCK_SERVER = path.resolve(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'codex-app-server-mock.mjs'),
);

type LoggedRequest = { method: string; params: Record<string, unknown> };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Polls `read` until it returns a value, so assertions do not race the process. */
async function waitFor<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the mock app-server');
    }
    await sleep(10);
  }
}

const sessions = new CodexSessionsProvider();

type Harness = {
  messages: NormalizedMessage[];
  requests: () => LoggedRequest[];
  context: ProviderRuntimeContext;
  writer: ProviderRuntimeWriter;
};

let tempDir: string | null = null;

async function createHarness(input: {
  sessionId?: string;
  providerSessionId?: string | null;
  agentMcpConfigured?: boolean;
} = {}): Promise<Harness> {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-runtime-mock-'));
  const logPath = path.join(tempDir, 'requests.jsonl');
  process.env.CODEX_MOCK_LOG = logPath;

  // Isolate from the operator's real `~/.codex/config.toml` and declare the
  // managed Agent MCP entry unless the test is about its absence.
  const codexHome = path.join(tempDir, 'codex-home');
  await mkdir(codexHome, { recursive: true });
  await writeFile(
    path.join(codexHome, 'config.toml'),
    input.agentMcpConfigured === false
      ? ''
      : '[mcp_servers.cloudcli-agent]\ncommand = "node"\nargs = []\n',
    'utf8',
  );
  process.env.CODEX_HOME = codexHome;

  const messages: NormalizedMessage[] = [];
  const writer: ProviderRuntimeWriter = {
    isWebSocketWriter: true,
    send: (message) => messages.push(message as NormalizedMessage),
  };

  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => input.providerSessionId ?? null,
    resolveProviderConfigDir: () => null,
    resolveSettingsFile: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };

  const requests = () => {
    try {
      return readFileSync(logPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LoggedRequest);
    } catch {
      return [];
    }
  };

  return { messages, requests, context, writer };
}

const byKind = (messages: NormalizedMessage[], kind: string) =>
  messages.filter((message) => message.kind === kind);

const textOf = (message: NormalizedMessage | undefined) =>
  typeof message?.content === 'string' ? message.content : '';

const run = (harness: Harness, options: Record<string, unknown> = {}) =>
  codexRuntime.run('hey there', {
    sessionId: 'app-session',
    cwd: process.cwd(),
    ...options,
  }, harness.writer, harness.context);

beforeEach(() => {
  process.env.CODEX_APP_SERVER_COMMAND = MOCK_SERVER;
  process.env.CODEX_MOCK_MODE = 'runtime';
  process.env.CODEX_MOCK_SCRIPT = 'text';
});

afterEach(async () => {
  // The pool keeps a clean session's app-server warm for its next turn; this
  // suite changes the mock's script between cases, so drop it before the
  // temp log/home it was started with disappears.
  await codexRuntime.disposeSession('app-session');
  delete process.env.CODEX_APP_SERVER_COMMAND;
  delete process.env.CODEX_MOCK_MODE;
  delete process.env.CODEX_MOCK_SCRIPT;
  delete process.env.CODEX_MOCK_LOG;
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_MOCK_FAIL_ONCE;
  delete process.env.CODEX_MOCK_USER_AGENT;
  delete process.env.CODEX_MOCK_SUPPORTS_BACKGROUND_TERMINALS;
  delete process.env.CODEX_MOCK_BACKGROUND_PID_FILE;
  if (process.env.CODEX_MOCK_FAIL_ONCE_FILE) {
    rmSync(process.env.CODEX_MOCK_FAIL_ONCE_FILE, { force: true });
    delete process.env.CODEX_MOCK_FAIL_ONCE_FILE;
  }
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

test('Codex reads the app-server token usage shape into the budget row', () => {
  assert.deepEqual(extractCodexTokenBudget({
    total: {
      totalTokens: 220,
      inputTokens: 120,
      cachedInputTokens: 30,
      cacheWriteInputTokens: 10,
      outputTokens: 40,
      reasoningOutputTokens: 60,
    },
    modelContextWindow: 128000,
  }), {
    used: 220,
    total: 128000,
    inputTokens: 120,
    outputTokens: 40,
    reasoningTokens: 60,
    breakdown: { input: 120, output: 40, reasoning: 60 },
  });

  // A window without a context size falls back to the historical default.
  assert.equal(extractCodexTokenBudget({ total: { totalTokens: 5 } })?.total, 200000);
  assert.equal(extractCodexTokenBudget(null), null);
});

test('a streamed reply becomes deltas, one stream_end and no duplicate final row', async () => {
  const harness = await createHarness();
  await run(harness);

  const created = byKind(harness.messages, 'session_created')[0];
  assert.equal((created as { newSessionId?: string }).newSessionId, 'mock-thread-1');

  const deltas = byKind(harness.messages, 'stream_delta');
  assert.equal(deltas.length, 1, 'consecutive deltas are coalesced into one frame');
  assert.equal(textOf(deltas[0]), 'Hello, world');
  assert.equal(deltas[0].streamChannel, 'text');
  assert.equal((deltas[0] as { sourceItemId?: string }).sourceItemId, 'item-1');

  assert.equal(byKind(harness.messages, 'stream_end').length, 1);
  // The completed message is not re-sent as a row: its text is already the
  // streamed row, and re-sending it would render the reply twice.
  assert.equal(byKind(harness.messages, 'text').filter((m) => m.role === 'assistant').length, 0);

  const budget = byKind(harness.messages, 'status')[0];
  assert.equal((budget as { text?: string }).text, 'token_budget');
  assert.equal((budget as { tokenBudget?: { used?: number } }).tokenBudget?.used, 220);

  const complete = byKind(harness.messages, 'complete')[0];
  assert.equal((complete as { exitCode?: number }).exitCode, 0);
});

test('the echoed user turn and a streamed reasoning trace are not rendered as rows', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'reasoning';
  const harness = await createHarness();
  await run(harness);

  // The protocol echoes the turn's own input as a `userMessage` item; the client
  // already has the message the user typed, so it must not become a tool card.
  assert.deepEqual(byKind(harness.messages, 'tool_use'), []);

  // Reasoning streams on the thinking channel and its completed row (which
  // carries the same summary) is suppressed, so the trace is not shown twice.
  const thinking = byKind(harness.messages, 'stream_delta').filter((m) => m.streamChannel === 'thinking');
  assert.equal(thinking.map(textOf).join(''), 'part one\npart two');
  assert.equal(byKind(harness.messages, 'thinking').length, 0);

  // The reply still streams, and its completed row stays suppressed.
  const text = byKind(harness.messages, 'stream_delta').filter((m) => m.streamChannel === 'text');
  assert.equal(text.map(textOf).join(''), 'ok');
  assert.equal(byKind(harness.messages, 'text').length, 0);
  assert.equal(byKind(harness.messages, 'stream_end').length, 1);
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 0);
});

test('prose either side of a tool comes out as two sealed segments, and the command output accumulates', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'tool';
  const harness = await createHarness();
  await run(harness);

  const deltas = byKind(harness.messages, 'stream_delta');
  assert.deepEqual(deltas.map(textOf), ['First', 'Second']);
  assert.equal(byKind(harness.messages, 'stream_end').length, 2, 'one seal per assistant message');

  const bash = byKind(harness.messages, 'tool_use').find((message) => message.toolName === 'Bash');
  assert.deepEqual(bash?.toolInput, { command: 'ls' });

  // Every output frame carries the whole command output so far: the client
  // replaces the row, so a bare delta would erase what it already shows.
  const results = byKind(harness.messages, 'tool_result').filter((message) => message.toolId === 'cmd-1');
  assert.deepEqual(results.map(textOf), ['a\n', 'a\nb\n', 'a\nb\n']);
  assert.equal((results.at(-1) as { isError?: boolean }).isError, false);
});

test('a plan update renders as one TodoWrite row', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'plan';
  const harness = await createHarness();
  await run(harness);

  const todo = byKind(harness.messages, 'tool_use').find((message) => message.toolName === 'TodoWrite');
  assert.deepEqual(todo?.toolInput, {
    todos: [
      { content: 'gather', status: 'completed' },
      { content: 'analyse', status: 'pending' },
      { content: 'report', status: 'pending' },
    ],
  });
});

test('a failed turn surfaces one error row and a complete with a non-zero exit', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'fail';
  const harness = await createHarness();
  await run(harness);

  const errors = byKind(harness.messages, 'error');
  assert.equal(errors.length, 1);
  assert.equal(textOf(errors[0]), 'model exploded');
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 1);
});

test('an error that only mentions "aborted", with no user abort, is a failure, not a cancellation', async () => {
  // The word alone must not turn a failed turn into a stopped one: only the
  // session's own aborted state does (see the abort test below).
  process.env.CODEX_MOCK_SCRIPT = 'fail-aborted';
  const harness = await createHarness();
  await run(harness);

  const errors = byKind(harness.messages, 'error');
  assert.equal(errors.length, 1);
  assert.equal(textOf(errors[0]), 'stream aborted by the upstream proxy');
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 1);
});

test('a retryable error is not rendered as a terminal row', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'retry';
  const harness = await createHarness();
  await run(harness);

  assert.equal(byKind(harness.messages, 'error').length, 0);
  assert.equal(textOf(byKind(harness.messages, 'stream_delta')[0]), 'recovered');
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 0);
});

test('a child that dies mid-turn is reported as a failure', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'exit';
  const harness = await createHarness();
  await run(harness);

  const errors = byKind(harness.messages, 'error');
  assert.equal(errors.length, 1);
  assert.match(textOf(errors[0]), /exited/);
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 1);
});

test('a resumed thread excludes its history', async () => {
  const harness = await createHarness({ providerSessionId: 'native-thread' });
  await run(harness);

  const resume = harness.requests().find((request) => request.method === 'thread/resume');
  assert.equal(resume?.params.threadId, 'native-thread');
  assert.equal(resume?.params.excludeTurns, true);
  // A resumed thread is not a new session, so nothing announces one.
  assert.equal(byKind(harness.messages, 'session_created').length, 0);
});

test('a new thread carries the Agent MCP orchestration developer instructions', async () => {
  const harness = await createHarness();
  await run(harness);

  const start = harness.requests().find((request) => request.method === 'thread/start');
  assert.equal(start?.params.developerInstructions, AGENT_MCP_ORCHESTRATION_INSTRUCTIONS);
});

test('a new thread skips Agent MCP instructions when the managed entry is not configured', async () => {
  const harness = await createHarness({ agentMcpConfigured: false });
  await run(harness);

  const start = harness.requests().find((request) => request.method === 'thread/start');
  assert.equal(start?.params.developerInstructions, undefined);
});

test('a resumed thread does not resend developer instructions', async () => {
  const harness = await createHarness({ providerSessionId: 'native-thread' });
  await run(harness);

  const resume = harness.requests().find((request) => request.method === 'thread/resume');
  assert.equal(resume?.params.developerInstructions, undefined);
});

test('an image turn sends the protocol input shape', async () => {
  const harness = await createHarness();
  const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
  await run(harness, { images: [{ path: imagePath, mimeType: 'image/png' }] });

  const turnStart = harness.requests().find((request) => request.method === 'turn/start');
  const input = turnStart?.params.input as Array<Record<string, unknown>> | undefined;
  assert.ok(Array.isArray(input));
  assert.equal(input[0].type, 'text');
  // Required by the protocol; the SDK shape has no such field.
  assert.deepEqual(input[0].text_elements, []);
  assert.equal(input.at(-1)?.type, 'localImage');
  assert.equal(input.at(-1)?.path, imagePath);
});

test('an image-only turn still carries an instruction', async () => {
  const harness = await createHarness();
  const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
  await run(harness, { images: [{ path: imagePath, mimeType: 'image/png' }] });

  // An empty prompt with attachments exercises the image-only fallback branch.
  // A fresh app-server picks up this harness's own mock log.
  await codexRuntime.disposeSession('app-session');
  const emptyPrompt = await createHarness();
  await codexRuntime.run('', {
    sessionId: 'app-session',
    cwd: process.cwd(),
    images: [{ path: imagePath, mimeType: 'image/png' }],
  }, emptyPrompt.writer, emptyPrompt.context);

  const turnStart = emptyPrompt.requests().find((request) => request.method === 'turn/start');
  const input = turnStart?.params.input as Array<Record<string, unknown>> | undefined;
  assert.equal(input?.[0].text, 'Please analyze the attached image(s).');
});

test('abort interrupts the turn and leaves the terminal complete to the abort handler', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'hang';
  const harness = await createHarness();
  const pending = run(harness);

  // Wait until the turn is live before aborting.
  await waitFor(() => byKind(harness.messages, 'stream_delta')[0]);

  assert.equal(await codexRuntime.abort('app-session'), true);
  await pending;

  assert.ok(harness.requests().some((request) => request.method === 'turn/interrupt'));
  assert.equal(byKind(harness.messages, 'complete').length, 0, 'the abort handler owns the terminal complete');
  assert.equal(await codexRuntime.abort('never-seen'), false);
});

test('a transient thread/start failure is replayed on a fresh app-server', async () => {
  const failOnceFile = path.join(os.tmpdir(), `codex-fail-once-${process.pid}-${Date.now()}`);
  process.env.CODEX_MOCK_FAIL_ONCE = JSON.stringify({
    method: 'thread/start',
    error: { code: -32001, message: 'Server overloaded; retry later.' },
  });
  process.env.CODEX_MOCK_FAIL_ONCE_FILE = failOnceFile;
  const harness = await createHarness();
  await run(harness);

  assert.equal(harness.requests().filter((request) => request.method === 'thread/start').length, 2);
  assert.equal(byKind(harness.messages, 'error').length, 0);
  assert.equal(textOf(byKind(harness.messages, 'stream_delta')[0]), 'Hello, world');
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 0);
});

test('a final thread/start failure is not replayed and surfaces as an error', async () => {
  const failOnceFile = path.join(os.tmpdir(), `codex-fail-once-${process.pid}-${Date.now()}`);
  process.env.CODEX_MOCK_FAIL_ONCE = JSON.stringify({
    method: 'thread/start',
    error: { code: -32600, message: 'invalid params' },
  });
  process.env.CODEX_MOCK_FAIL_ONCE_FILE = failOnceFile;
  const harness = await createHarness();
  await run(harness);

  assert.equal(harness.requests().filter((request) => request.method === 'thread/start').length, 1);
  assert.equal(byKind(harness.messages, 'error').length, 1);
  assert.equal(textOf(byKind(harness.messages, 'error')[0]), 'invalid params');
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 1);
});


test('a clean turn keeps its app-server warm for the next turn of the same session', async () => {
  const harness = await createHarness();
  await run(harness);
  await run(harness);

  const requests = harness.requests();
  assert.equal(requests.filter((request) => request.method === 'initialize').length, 1);
  assert.equal(requests.filter((request) => request.method === 'turn/start').length, 2);
  const replies = byKind(harness.messages, 'stream_delta')
    .filter((message) => message.streamChannel === 'text')
    .map(textOf);
  assert.deepEqual(replies, ['Hello, world', 'Hello, world']);
});

test('a final message longer than the streamed text sends only its suffix', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'delta-suffix';
  const harness = await createHarness();
  await run(harness);

  const deltas = byKind(harness.messages, 'stream_delta').filter((message) => message.streamChannel === 'text');
  assert.equal(deltas.map(textOf).join(''), 'Hello, world');
  // The completed message is not re-sent as a whole text row.
  assert.equal(byKind(harness.messages, 'text').filter((message) => message.role === 'assistant').length, 0);
  assert.equal(byKind(harness.messages, 'stream_end').length, 1);
});

test('a final message beyond the bounded streamed prefix still sends its missing tail', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'delta-truncated-suffix';
  const harness = await createHarness();
  await run(harness);

  const text = byKind(harness.messages, 'stream_delta')
    .filter((message) => message.streamChannel === 'text')
    .map(textOf)
    .join('');
  assert.equal(text.length, 65550 + 'THE-END'.length);
  assert.equal(text.endsWith('THE-END'), true);
  assert.equal(byKind(harness.messages, 'text').filter((message) => message.role === 'assistant').length, 0);
  assert.equal(byKind(harness.messages, 'stream_end').length, 1);
});

test('a final message that disagrees with the streamed text is sent as its own row', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'delta-divergent';
  const harness = await createHarness();
  await run(harness);

  assert.equal(byKind(harness.messages, 'stream_delta').filter((message) => message.streamChannel === 'text').map(textOf).join(''), 'Hello');
  const assistantRows = byKind(harness.messages, 'text').filter((message) => message.role === 'assistant');
  assert.equal(assistantRows.length, 1);
  assert.equal(textOf(assistantRows[0]), 'Different answer');
});

test('a completed turn holds its connection while a background agent runs, and stop interrupts the child', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'background-agent';
  const harness = await createHarness();
  const pending = run(harness);

  const started = await waitFor(() => byKind(harness.messages, 'task_status').find((message) => message.event === 'started'));
  assert.equal((started as { taskId?: string }).taskId, 'codex-agent:mock-child-1');
  assert.equal((started as { toolUseId?: string }).toolUseId, 'collab-1');
  assert.equal((started as { taskType?: string }).taskType, 'local_agent');
  assert.equal((started as { description?: string }).description, 'Investigate the failing test');
  await waitFor(() => byKind(harness.messages, 'complete')[0]);
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 0);

  const live = codexRuntime.listBackgroundWork().find((entry) => entry.sessionId === 'app-session');
  assert.equal(live?.tasks[0].taskId, 'codex-agent:mock-child-1');

  assert.equal(await codexRuntime.stopBackgroundTask('app-session', 'codex-agent:mock-child-1'), true);
  await pending;

  const interrupt = harness.requests().find((request) => request.method === 'turn/interrupt');
  assert.equal(interrupt?.params.threadId, 'mock-child-1');
  const notifications = byKind(harness.messages, 'task_status')
    .filter((message) => (message as { taskId?: string }).taskId === 'codex-agent:mock-child-1');
  assert.deepEqual(notifications.map((message) => (message as { status?: string }).status), ['running', 'stopped']);
  assert.deepEqual(codexRuntime.listBackgroundWork(), []);
});

test('a background agent that finishes on its own releases the held run', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'background-agent-auto';
  const harness = await createHarness();
  await run(harness);

  const statuses = byKind(harness.messages, 'task_status')
    .filter((message) => (message as { taskId?: string }).taskId === 'codex-agent:mock-child-1')
    .map((message) => (message as { status?: string }).status);
  assert.deepEqual(statuses, ['running', 'completed']);
  assert.equal((byKind(harness.messages, 'complete')[0] as { exitCode?: number }).exitCode, 0);
  assert.deepEqual(codexRuntime.listBackgroundWork(), []);
});

test('a background command falls back to its processId when terminate is unsupported and caches that refusal', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'background-command';
  process.env.CODEX_MOCK_USER_AGENT = 'codex-mock-bg/1.0';
  const harness = await createHarness();
  const pidFile = path.join(tempDir!, 'background.pid');
  process.env.CODEX_MOCK_BACKGROUND_PID_FILE = pidFile;
  const pending = run(harness);

  const started = await waitFor(() => byKind(harness.messages, 'task_status').find((message) => message.event === 'started'));
  assert.equal((started as { taskId?: string }).taskId, 'codex-primary-command:cmd-bg-1');
  assert.equal((started as { taskType?: string }).taskType, 'local_bash');
  const pid = await waitFor(() => {
    try {
      const value = Number(readFileSync(pidFile, 'utf8'));
      return Number.isInteger(value) && value > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  });
  await waitFor(() => byKind(harness.messages, 'complete')[0]);

  assert.equal(await codexRuntime.stopBackgroundTask('app-session', 'codex-primary-command:cmd-bg-1'), true);
  await pending;

  const terminateCalls = harness.requests().filter((request) => request.method === 'thread/backgroundTerminals/terminate');
  assert.equal(terminateCalls.length, 1);
  assert.equal(terminateCalls[0].params.processId, String(pid));
  const method = 'thread/backgroundTerminals/terminate';
  assert.equal(codexCapabilityCache.shouldProbe('codex-mock-bg/1.0', method), false);
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return undefined;
    } catch {
      return true;
    }
  }, 3_000);
  const notifications = byKind(harness.messages, 'task_status')
    .filter((message) => (message as { taskId?: string }).taskId === 'codex-primary-command:cmd-bg-1')
    .map((message) => (message as { status?: string }).status);
  assert.deepEqual(notifications, ['running', 'stopped']);
});

test('a new turn supersedes and stops the previous held background work', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'background-agent';
  const harness = await createHarness();
  const first = run(harness);
  await waitFor(() => byKind(harness.messages, 'complete')[0]);
  await waitFor(() => (codexRuntime.listBackgroundWork().some((entry) => entry.sessionId === 'app-session') ? true : undefined));

  const second = run(harness);
  await first;

  const stopped = harness.messages.find((message) =>
    message.kind === 'task_status'
    && (message as { taskId?: string }).taskId === 'codex-agent:mock-child-1'
    && (message as { status?: string }).status === 'stopped');
  assert.ok(stopped, 'the superseded run reports its background task stopped');
  // The replacement turn started on a fresh process and holds its own child.
  await waitFor(() => (harness.messages.filter((message) =>
    message.kind === 'task_status'
    && (message as { event?: string }).event === 'started'
    && (message as { taskId?: string }).taskId === 'codex-agent:mock-child-1').length >= 2 ? true : undefined));

  assert.equal(await codexRuntime.abort('app-session'), true);
  await second;
  await waitFor(() => (codexRuntime.listBackgroundWork().length === 0 ? true : undefined));
});

test('disposeSession stops a held background run and settles its task', async () => {
  process.env.CODEX_MOCK_SCRIPT = 'background-agent';
  const harness = await createHarness();
  const pending = run(harness);
  await waitFor(() => byKind(harness.messages, 'complete')[0]);
  await waitFor(() => (codexRuntime.listBackgroundWork().some((entry) => entry.sessionId === 'app-session') ? true : undefined));

  await codexRuntime.disposeSession('app-session');
  await pending;

  const stopped = harness.messages.find((message) =>
    message.kind === 'task_status'
    && (message as { taskId?: string }).taskId === 'codex-agent:mock-child-1'
    && (message as { status?: string }).status === 'stopped');
  assert.ok(stopped);
  assert.deepEqual(codexRuntime.listBackgroundWork(), []);
});
