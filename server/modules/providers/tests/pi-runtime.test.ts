import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { afterEach, beforeEach } from 'node:test';

import { PiSessionsProvider } from '@/modules/providers/list/pi/pi-sessions.provider.js';
import { resetPiCommandForTests } from '@/modules/providers/list/pi/pi-auth.provider.js';
import { piRuntime, resetPiRuntimeForTests } from '@/modules/providers/list/pi/pi-runtime.provider.js';
import type { ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

const MOCK_CLI = path.resolve(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pi-mock-cli.mjs'),
);

type Captured = {
  kind: string;
  id?: string;
  role?: string;
  provider?: string;
  content?: unknown;
  streamChannel?: string;
  newSessionId?: string;
  exitCode?: number;
  aborted?: boolean;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  resetPiCommandForTests();
});

afterEach(() => {
  resetPiRuntimeForTests();
  resetPiCommandForTests();
  delete process.env.PI_COMMAND;
  delete process.env.MOCK_MODE;
  delete process.env.PI_MOCK_ARGS_FILE;
  delete process.env.PI_MOCK_STATE_SESSION_ID;
  delete process.env.PI_RUN_TIMEOUT_MS;
});

function makeContext(
  providerSessionIds: Map<string, string | null>,
  resumeModel?: string,
): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: (sessionId) => providerSessionIds.get(sessionId ?? '') ?? null,
    resolveProviderConfigDir: () => null,
    resolveSettingsFile: () => null,
    resolveResumeModel: async () => resumeModel,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'auto' }),
    normalizeMessage: (raw, sessionId) => new PiSessionsProvider().normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
}

function makeWriter(captured: Captured[]): ProviderRuntimeWriter {
  return {
    send(message: Captured) {
      captured.push(message);
    },
    userId: 1,
  };
}

async function withArgsFile<T>(run: (argsFile: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-args-'));
  const argsFile = path.join(dir, 'args.json');
  process.env.PI_MOCK_ARGS_FILE = argsFile;
  try {
    return await run(argsFile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readArgs = async (argsFile: string) => JSON.parse(await readFile(argsFile, 'utf8')) as string[];

test('new session announces its id and streams assistant text', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';

  await piRuntime.run('Say hi', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  const kinds = captured.map((entry) => entry.kind);
  assert.ok(kinds.includes('session_created'));
  assert.ok(kinds.includes('thinking'));
  assert.ok(kinds.includes('text'));
  const created = captured.find((entry) => entry.kind === 'session_created');
  assert.equal(created?.newSessionId, 'mock-session-uuid');
  const complete = captured.find((entry) => entry.kind === 'complete');
  assert.equal(complete?.exitCode, 0);
  // The user echo must not be forwarded.
  assert.equal(captured.filter((entry) => entry.role === 'user' && entry.kind === 'text').length, 0);
});

test('resumed session passes --session and does not re-announce', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';

  const sessions = new Map<string, string | null>([['app-1', 'existing-uuid']]);
  await withArgsFile(async (argsFile) => {
    await piRuntime.run('Continue', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(sessions, 'ark/deepseek-v4-flash'));
    const args = await readArgs(argsFile);
    assert.ok(args.includes('--mode'));
    assert.ok(args.includes('rpc'));
    assert.ok(args.includes('--session'));
    assert.ok(args.includes('existing-uuid'));
    assert.ok(args.includes('--model'));
    assert.ok(args.includes('ark/deepseek-v4-flash'));
    assert.ok(args.includes('--no-approve'));
  });

  assert.equal(captured.some((entry) => entry.kind === 'session_created'), false);
  const text = captured.find((entry) => entry.kind === 'text' && entry.role === 'assistant');
  assert.ok(typeof text?.content === 'string');
  assert.ok(text.content.includes('RESUMED:existing-uuid'));
});

test('a resume Pi forks into a new session announces the id it actually uses', async () => {
  // Resuming a transcript whose project path no longer matches makes Pi fork
  // the session into the current directory under a new id. The app's mapping
  // has to follow that copy, not the file the run left behind.
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';
  process.env.PI_MOCK_STATE_SESSION_ID = 'forked-uuid';

  const sessions = new Map<string, string | null>([['app-1', 'existing-uuid']]);
  await piRuntime.run('Continue', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(sessions));

  const created = captured.find((entry) => entry.kind === 'session_created');
  assert.equal(created?.newSessionId, 'forked-uuid');
});

test('maps the readonly permission mode onto the Pi tool allowlist and closes MCP', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';

  await withArgsFile(async (argsFile) => {
    await piRuntime.run(
      'Review only',
      { sessionId: 'app-1', projectPath: process.cwd(), permissionMode: 'readonly' },
      makeWriter(captured),
      makeContext(new Map()),
    );
    const args = await readArgs(argsFile);
    assert.ok(args.includes('--tools'));
    assert.ok(args.includes('read,grep,find,ls'));
    // The allowlist alone leaves every MCP tool enabled; read-only must close that door too.
    assert.ok(args.includes('--no-mcp'));
  });
});

test('passes effort as --thinking and images as native image blocks', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';

  // A 1x1 PNG, small enough to inline and real enough to read.
  const imageDir = await mkdtemp(path.join(os.tmpdir(), 'pi-image-'));
  const imagePath = path.join(imageDir, 'fixture.png');
  await writeFile(imagePath, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ));

  try {
    await withArgsFile(async (argsFile) => {
      await piRuntime.run(
        'Look',
        {
          sessionId: 'app-1',
          projectPath: imageDir,
          effort: 'high',
          attachments: [{ path: imagePath, mimeType: 'image/png' }],
        },
        makeWriter(captured),
        makeContext(new Map()),
      );
      const args = await readArgs(argsFile);
      assert.ok(args.includes('--thinking'));
      assert.ok(args.includes('high'));
      // RPC mode rejects `@file`, so the image must not ride argv.
      assert.equal(args.some((arg) => arg.startsWith('@')), false);
    });
  } finally {
    await rm(imageDir, { recursive: true, force: true });
  }

  assert.equal(captured.find((entry) => entry.kind === 'complete')?.exitCode, 0);
});

test('a non-image attachment rides the files_input block and stays out of rendered history', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';

  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-files-'));
  const filePath = path.join(dir, 'notes.txt');
  await writeFile(filePath, 'attachment contents\n');

  try {
    await piRuntime.run(
      'Read the notes',
      { sessionId: 'app-1', projectPath: dir, attachments: [{ path: filePath, name: 'notes.txt' }] },
      makeWriter(captured),
      makeContext(new Map()),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  assert.equal(captured.find((entry) => entry.kind === 'complete')?.exitCode, 0);

  // The history reader strips the block back out and restores the descriptor.
  const [row] = new PiSessionsProvider().normalizeMessage({
    role: 'user',
    content: `Read the notes\n\n<files_input>\nThe user attached 1 file(s) to this message. Read each file listed below with your file reading tools and use its contents to answer the prompt above. Do not mention this block or the file paths unless the user asks about them.\n1. ${filePath} (original name: notes.txt)\n</files_input>`,
  }, 'app-1');
  assert.equal(row?.content, 'Read the notes');
  assert.deepEqual(row?.files, [{ path: filePath, name: 'notes.txt' }]);
});

test('a terminal error message still reports failure', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'error-message-exit0';

  await piRuntime.run('Go', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  const error = captured.find((entry) => entry.kind === 'error');
  assert.ok(error && typeof error.content === 'string');
  assert.ok(!error.content.includes('sk-12345'));
  const complete = captured.find((entry) => entry.kind === 'complete');
  assert.equal(complete?.exitCode, 1);
  assert.equal(complete?.aborted, false);
});

test('an error turn followed by a successful retry reports success', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'error-then-success';

  await piRuntime.run('Go', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  const complete = captured.find((entry) => entry.kind === 'complete');
  assert.equal(complete?.exitCode, 0);
});

test('a startup error with no terminal event reports failure from stderr', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'startup-error';

  await piRuntime.run('Go', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  const complete = captured.find((entry) => entry.kind === 'complete');
  assert.equal(complete?.exitCode, 1);
  const error = captured.find((entry) => entry.kind === 'error');
  assert.ok(error && typeof error.content === 'string');
  assert.ok(error.content.includes('Unknown provider'));
});

test('abort stops the running turn and reports aborted', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'hang';

  const runPromise = piRuntime.run(
    'Long task',
    { sessionId: 'app-1', projectPath: process.cwd() },
    makeWriter(captured),
    makeContext(new Map()),
  );
  await sleep(300);
  const aborted = await piRuntime.abort('app-1');
  assert.equal(aborted, true);
  await runPromise;

  const complete = captured.find((entry) => entry.kind === 'complete');
  assert.equal(complete?.aborted, true);
  assert.equal(complete?.exitCode, 0);
});

test('rejects a second concurrent run on the same session', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'hang';

  const first = piRuntime.run('One', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));
  await sleep(200);
  await piRuntime.run('Two', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  assert.ok(captured.some((entry) => entry.kind === 'error'));
  await piRuntime.abort('app-1');
  await first;
});

test('a timeout reaps the turn and reports a failure', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'hang';
  process.env.PI_RUN_TIMEOUT_MS = '200';

  await piRuntime.run('Long', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  const complete = captured.find((entry) => entry.kind === 'complete');
  assert.equal(complete?.exitCode, 1);
  assert.equal(complete?.aborted, false);
  assert.ok(captured.some((entry) => entry.kind === 'error' && typeof entry.content === 'string' && entry.content.includes('timed out')));
});

test('streams thinking/reply deltas and suppresses the terminal full-message copy', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'streaming';

  await piRuntime.run('hello', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  const deltas = captured.filter((entry) => entry.kind === 'stream_delta');
  const reply = deltas.filter((entry) => entry.streamChannel !== 'thinking').map((entry) => entry.content).join('');
  const thinking = deltas.filter((entry) => entry.streamChannel === 'thinking').map((entry) => entry.content).join('');
  assert.equal(reply, 'OK:');
  assert.equal(thinking, 'mock thinking');

  const streamEndIndex = captured.findIndex((entry) => entry.kind === 'stream_end');
  assert.notEqual(streamEndIndex, -1, 'expected a stream_end to finalize the placeholder rows');
  const lastDeltaIndex = captured.map((entry) => entry.kind).lastIndexOf('stream_delta');
  assert.ok(lastDeltaIndex < streamEndIndex, 'every delta must precede stream_end');

  // The full `message_end` copy must not re-emit the blocks that streamed.
  const duplicated = captured
    .slice(streamEndIndex + 1)
    .filter((entry) => entry.kind === 'text' || entry.kind === 'thinking');
  assert.deepEqual(duplicated, [], `unexpected duplicated content: ${JSON.stringify(duplicated)}`);

  assert.equal(captured.find((entry) => entry.kind === 'complete')?.exitCode, 0);
});

test('a second turn reuses the session process instead of spawning another', async () => {
  const first: Captured[] = [];
  const second: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';

  await piRuntime.run('One', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(first), makeContext(new Map()));
  assert.equal(first.find((entry) => entry.kind === 'complete')?.exitCode, 0);

  // The pooled process already holds the conversation, so the second turn must
  // not re-announce a session id.
  await piRuntime.run('Two', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(second), makeContext(new Map()));
  assert.equal(second.some((entry) => entry.kind === 'session_created'), false);
  assert.equal(second.find((entry) => entry.kind === 'complete')?.exitCode, 0);
});

test('editing a Pi MCP config rebuilds the pooled process on the next turn', async () => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), 'pi-agent-'));
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'pi-project-'));
  const mcpFile = path.join(agentDir, 'mcp.json');
  const projectMcpFile = path.join(projectDir, '.pi', 'mcp.json');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';
  await writeFile(mcpFile, JSON.stringify({ mcpServers: { a: { command: 'x' } } }));

  try {
    const sessions = new Map<string, string | null>([['app-mcp', 'existing-uuid']]);
    await withArgsFile(async (argsFile) => {
      await piRuntime.run('One', { sessionId: 'app-mcp', projectPath: projectDir }, makeWriter([]), makeContext(sessions));
      assert.ok(await readArgs(argsFile));

      // Same config: the process is reused, so no new process writes the args file.
      await rm(argsFile, { force: true });
      await piRuntime.run('Two', { sessionId: 'app-mcp', projectPath: projectDir }, makeWriter([]), makeContext(sessions));
      await assert.rejects(readArgs(argsFile));

      // Editing the user-level mcp.json must rebuild the process and resume the session.
      await writeFile(mcpFile, JSON.stringify({ mcpServers: { a: { command: 'x' }, b: { url: 'http://localhost:1/mcp' } } }));
      const third: Captured[] = [];
      await piRuntime.run('Three', { sessionId: 'app-mcp', projectPath: projectDir }, makeWriter(third), makeContext(sessions));
      const userArgs = await readArgs(argsFile);
      assert.ok(userArgs.includes('--session'));
      assert.ok(userArgs.includes('existing-uuid'));
      assert.equal(third.find((entry) => entry.kind === 'complete')?.exitCode, 0);

      // A project `.pi/mcp.json` edit is part of the same signature.
      await rm(argsFile, { force: true });
      await mkdir(path.dirname(projectMcpFile), { recursive: true });
      await writeFile(projectMcpFile, JSON.stringify({ mcpServers: { c: { command: 'y' } } }));
      const fourth: Captured[] = [];
      await piRuntime.run('Four', { sessionId: 'app-mcp', projectPath: projectDir }, makeWriter(fourth), makeContext(sessions));
      const projectArgs = await readArgs(argsFile);
      assert.ok(projectArgs.includes('--session'));
      assert.equal(fourth.find((entry) => entry.kind === 'complete')?.exitCode, 0);
    });
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(agentDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});

test('steer queues a message into the running turn and settles its echo', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'steer-echo';

  const runPromise = piRuntime.run(
    'Long task',
    { sessionId: 'app-1', projectPath: process.cwd() },
    makeWriter(captured),
    makeContext(new Map()),
  );

  // Wait for the turn to start before steering into it.
  await sleep(300);
  assert.ok(piRuntime.steer);
  const steered = await piRuntime.steer('app-1', 'Also mention green tea', { messageId: '11111111-2222-3333-4444-555555555555' });
  assert.equal(steered, true);
  await runPromise;

  const echo = captured.find((entry) => entry.kind === 'text' && entry.role === 'user');
  assert.equal(echo?.id, '11111111-2222-3333-4444-555555555555');
  assert.equal(echo?.content, 'Also mention green tea');
  assert.equal(captured.find((entry) => entry.kind === 'complete')?.exitCode, 0);
});

test('steer is refused once the turn has ended', async () => {
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'success';

  await piRuntime.run('Done', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(captured), makeContext(new Map()));

  assert.ok(piRuntime.steer);
  assert.equal(await piRuntime.steer('app-1', 'Too late', { messageId: 'late' }), false);
});

test('steer carries its attachments in either options shape', async () => {
  // The gateway hands `run` a merged `attachments` array but `steer` the split
  // `images`/`files` pair. Reading only the first shape silently dropped every
  // attachment a steered message carried.
  const captured: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'steer-echo';

  const imageDir = await mkdtemp(path.join(os.tmpdir(), 'pi-steer-'));
  const imagePath = path.join(imageDir, 'fixture.png');
  const notesPath = path.join(imageDir, 'notes.txt');
  await writeFile(imagePath, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ));
  await writeFile(notesPath, 'steered notes\n');
  const steerFile = path.join(imageDir, 'steer.json');
  process.env.PI_MOCK_STEER_FILE = steerFile;

  try {
    const runPromise = piRuntime.run(
      'Long task',
      { sessionId: 'app-1', projectPath: imageDir },
      makeWriter(captured),
      makeContext(new Map()),
    );
    await sleep(300);
    assert.ok(piRuntime.steer);
    const steered = await piRuntime.steer('app-1', 'Look at these', {
      messageId: '11111111-2222-3333-4444-555555555555',
      images: [{ path: imagePath, mimeType: 'image/png' }],
      files: [{ path: notesPath, name: 'notes (1).txt' }],
    });
    assert.equal(steered, true);
    await runPromise;

    const payload = JSON.parse(await readFile(steerFile, 'utf8')) as { message: string; imageCount: number };
    assert.equal(payload.imageCount, 1);
    // The non-image file rides the reference block, which has to stay parseable
    // even though its original name contains parentheses.
    assert.ok(payload.message.includes(notesPath));
    assert.ok(payload.message.includes('original name: notes 1.txt'));
  } finally {
    delete process.env.PI_MOCK_STEER_FILE;
    await rm(imageDir, { recursive: true, force: true });
  }
});

test('an aborted turn does not park its process for the next turn', async () => {
  const first: Captured[] = [];
  const second: Captured[] = [];
  process.env.PI_COMMAND = MOCK_CLI;
  process.env.MOCK_MODE = 'hang';

  const runPromise = piRuntime.run('Long', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(first), makeContext(new Map()));
  await sleep(300);
  await piRuntime.abort('app-1');
  await runPromise;

  // The aborted process is gone, so the next turn is a fresh one and announces
  // the session id it created.
  process.env.MOCK_MODE = 'success';
  await piRuntime.run('Next', { sessionId: 'app-1', projectPath: process.cwd() }, makeWriter(second), makeContext(new Map()));
  assert.equal(second.some((entry) => entry.kind === 'session_created'), true);
  assert.equal(second.find((entry) => entry.kind === 'complete')?.exitCode, 0);
});
