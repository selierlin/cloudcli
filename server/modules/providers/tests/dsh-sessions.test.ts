import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { DshSessionSynchronizer } from '@/modules/providers/list/dsh/dsh-session-synchronizer.provider.js';
import { encodeSessionSegment, projectKey } from '@/modules/providers/list/dsh/dsh-session-path.js';
import { DshSessionsProvider } from '@/modules/providers/list/dsh/dsh-sessions.provider.js';

const ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

async function withIsolatedEnvironment(
  runTest: (env: { sessionsRoot: string; cwd: string }) => void | Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousSessionsRoot = process.env.DSH_SESSIONS_ROOT;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'dsh-sessions-test-'));
  const databasePath = path.join(tempDirectory, 'auth.db');
  const sessionsRoot = path.join(tempDirectory, 'sessions');
  const cwd = path.join(tempDirectory, 'workspace', 'my-project');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  process.env.DSH_SESSIONS_ROOT = sessionsRoot;
  await initializeDatabase();
  await mkdir(cwd, { recursive: true });

  try {
    await runTest({ sessionsRoot, cwd });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    if (previousSessionsRoot === undefined) {
      delete process.env.DSH_SESSIONS_ROOT;
    } else {
      process.env.DSH_SESSIONS_ROOT = previousSessionsRoot;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Writes one session log. A `.zstd` file name stores the lines as concatenated
 * Zstandard frames (header frame + one frame per line); any other suffix stores
 * them as plaintext, mirroring the harness's per-root encoding configuration.
 */
async function writeSessionLog(
  sessionsRoot: string,
  cwd: string,
  acpSessionId: string,
  events: unknown[],
  options: {
    logFileName?: string;
    headerVersion?: number;
    header?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const { logFileName = 'session.jsonl.zstd', headerVersion = 0 } = options;
  const header = {
    type: 'session',
    version: headerVersion,
    id: acpSessionId,
    createdAt: Date.now(),
    cwd,
    delegationDepth: 0,
    ...options.header,
  };
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))];
  const payload = logFileName.endsWith('.zstd')
    ? Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`))))
    : Buffer.from(lines.map((line) => `${line}\n`).join(''));

  const logDir = path.join(sessionsRoot, projectKey(cwd), encodeSessionSegment(acpSessionId));
  await mkdir(logDir, { recursive: true });
  await writeFile(path.join(logDir, logFileName), payload);
}

const userMessage = (text: string, seq: number, time: number) => ({
  type: 'user/message',
  seq,
  time,
  data: {
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
    role: 'user',
    id: `user-${seq}`,
  },
});

const assistantMessage = (text: string, seq: number, time: number) => ({
  type: 'assistant/message',
  seq,
  time,
  data: {
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      id: `assistant-${seq}`,
    },
  },
});

test('normalizeMessage pins the message chunk to its ACP messageId', () => {
  const provider = new DshSessionsProvider();
  const [message] = provider.normalizeMessage(
    { type: 'agent_message_chunk', content: '第一块', messageId: 'msg-7' },
    'app-1',
  );

  assert.equal(message.kind, 'text');
  assert.equal(message.role, 'assistant');
  assert.equal(message.id, 'msg-7', 'blocks of one message must upsert into one row');
  assert.equal(message.provider, 'dsh');

  const [fallback] = provider.normalizeMessage(
    { type: 'agent_message_chunk', content: '无 id' },
    'app-1',
  );
  assert.ok(fallback.id && fallback.id !== 'msg-7', 'absent messageId keeps the generated id');
});

test('normalizeMessage maps thought chunks to thinking rows keyed apart from the reply', () => {
  const provider = new DshSessionsProvider();
  const [thought] = provider.normalizeMessage(
    { type: 'agent_thought_chunk', content: '推理中', messageId: 'msg-7' },
    'app-1',
  );

  assert.equal(thought.kind, 'thinking');
  assert.equal(thought.id, 'msg-7#thinking', 'thinking must not collide with the reply row');
  assert.equal(thought.role, undefined);

  const [reply] = provider.normalizeMessage(
    { type: 'agent_message_chunk', content: '正文', messageId: 'msg-7' },
    'app-1',
  );
  assert.notEqual(reply.id, thought.id, 'same message, disjoint upsert keys');
});

test('fetchHistory surfaces reasoning blocks as thinking rows ahead of the reply', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    await writeSessionLog(sessionsRoot, cwd, 'acp-reasoning', [
      userMessage('问题', 1, 1),
      {
        type: 'assistant/message',
        seq: 2,
        time: 2,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: '先想一想' },
              { type: 'text', text: '答案' },
            ],
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-pro' },
            id: 'assistant-2',
          },
        },
      },
    ]);
    await sessionsDb.createAppSession('app-reasoning', 'dsh', cwd, 'Reasoning session');
    sessionsDb.assignProviderSessionId('app-reasoning', 'acp-reasoning');

    const provider = new DshSessionsProvider();
    const history = await provider.fetchHistory('app-reasoning');
    const kinds = history.messages.map((message) => [message.kind, message.content]);
    assert.deepEqual(kinds.filter(([kind]) => kind === 'thinking'), [['thinking', '先想一想']]);
    const reply = history.messages.find((message) => message.kind === 'text' && message.role === 'assistant');
    assert.equal(reply?.content, '答案');
    // Only the prose row carries the footer model; the reasoning row from the
    // same message stays empty.
    assert.equal(history.messages.find((message) => message.kind === 'thinking')?.model, undefined);
    assert.equal(reply?.model, 'deepseek-v4-pro');
    assert.ok(
      history.messages.findIndex((message) => message.kind === 'thinking')
        < history.messages.findIndex((message) => message.kind === 'text' && message.role === 'assistant'),
      'the trace must precede the reply, matching the live order',
    );
  });
});

test('fetchHistory surfaces a tool call and its result as paired rows', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    await writeSessionLog(sessionsRoot, cwd, 'acp-tools', [
      userMessage('把水印去掉', 1, 1),
      assistantMessage('我来处理', 2, 2),
      {
        type: 'tool/call',
        seq: 3,
        time: 3,
        data: {
          turn: 1,
          step: 1,
          callId: 'call_abc',
          name: 'bash',
          arguments: '{"command":"ls -la","description":"list files"}',
        },
      },
      {
        type: 'tool/result',
        seq: 4,
        time: 4,
        data: {
          turn: 1,
          step: 1,
          // Mirrors the harness shape: `message` is a tool-role row whose
          // blocks hold the output, and `meta` carries provider extras.
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call_abc' },
            toolCallId: 'call_abc',
            content: [{ type: 'text', text: 'total 0' }],
            isError: false,
            id: 'result-4',
          },
          meta: {},
        },
      },
    ]);
    await sessionsDb.createAppSession('app-tools', 'dsh', cwd, 'Tool session');
    sessionsDb.assignProviderSessionId('app-tools', 'acp-tools');

    const provider = new DshSessionsProvider();
    const history = await provider.fetchHistory('app-tools');
    const toolUse = history.messages.find((message) => message.kind === 'tool_use');
    const toolResult = history.messages.find((message) => message.kind === 'tool_result');

    // A turn that only runs tools used to decode to nothing, which made the
    // transcript look like the agent never started.
    assert.equal(toolUse?.toolName, 'bash');
    assert.equal(toolUse?.toolId, 'call_abc');
    assert.deepEqual(toolUse?.toolInput, { command: 'ls -la', description: 'list files' });
    assert.equal(toolUse?.id, 'tool_use_call_abc', 'the row id must survive a reload');
    assert.equal(toolResult?.toolId, 'call_abc', 'the result pairs with its call');
    assert.equal(toolResult?.content, 'total 0');
    assert.equal(toolResult?.isError, false);
    assert.ok(
      history.messages.indexOf(toolUse!) < history.messages.indexOf(toolResult!),
      'the call must precede its result',
    );
    // The prose rows are untouched by the added branches.
    assert.equal(history.messages.filter((message) => message.kind === 'text').length, 2);
  });
});

test('fetchHistory keeps unparsable tool arguments and forwards the error flag', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    await writeSessionLog(sessionsRoot, cwd, 'acp-tool-error', [
      {
        type: 'tool/call',
        seq: 1,
        time: 1,
        data: { turn: 1, step: 1, callId: 'call_bad', name: 'bash', arguments: 'not json' },
      },
      {
        type: 'tool/result',
        seq: 2,
        time: 2,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            toolCallId: 'call_bad',
            content: [{ type: 'text', text: 'command failed' }],
            isError: true,
          },
        },
      },
    ]);
    await sessionsDb.createAppSession('app-tool-error', 'dsh', cwd, 'Tool error session');
    sessionsDb.assignProviderSessionId('app-tool-error', 'acp-tool-error');

    const provider = new DshSessionsProvider();
    const history = await provider.fetchHistory('app-tool-error');
    const toolUse = history.messages.find((message) => message.kind === 'tool_use');
    const toolResult = history.messages.find((message) => message.kind === 'tool_result');

    assert.equal(toolUse?.toolInput, 'not json', 'raw arguments survive so the UI can show them');
    assert.equal(toolResult?.isError, true);
  });
});

test('projectKey mirrors the DSH JSONL directory encoding', () => {
  assert.equal(
    projectKey('/Users/selier/Projects/open_projects/cloudcli'),
    '--Users-selier-Projects-open_projects-cloudcli--',
  );
  assert.equal(projectKey('C:\\Users\\me\\proj'), '--C-Users-me-proj--');
  assert.equal(encodeSessionSegment('a-b_c.d'), 'a-b_c.d');
  assert.equal(encodeSessionSegment('~x'), '~007Ex');
});

test('fetchHistory decodes the DSH JSONL session log via the provider session id', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'abcd-1234-session';
    const appSessionId = 'app-session-1';
    const time = Date.now();
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('hello there', 1, time),
      assistantMessage('Hi! How can I help?', 2, time + 100),
    ]);

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Test session');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.equal(result.total, 2);
    assert.equal(result.messages[0]?.role, 'user');
    assert.equal(result.messages[0]?.content, 'hello there');
    // The user row is not a model answer, so the footer model stays empty.
    assert.equal(result.messages[0]?.model, undefined);
    assert.equal(result.messages[1]?.role, 'assistant');
    assert.equal(result.messages[1]?.content, 'Hi! How can I help?');
    assert.equal(result.messages[1]?.provider, 'dsh');
    // The assistant row names the model DSH recorded as the reply's source.
    assert.equal(result.messages[1]?.model, 'deepseek-v4-pro');
  });
});

test('fetchHistory decodes a generation-named (v3) session log', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'abcd-1234-v3';
    const appSessionId = 'app-session-v3';
    const time = Date.now();
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('hello from v3', 1, time),
      assistantMessage('v3 reply', 2, time + 100),
    ], { logFileName: 'session.v3.jsonl.zstd', headerVersion: 3 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'V3 session');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.equal(result.total, 2);
    assert.equal(result.messages[0]?.content, 'hello from v3');
    assert.equal(result.messages[1]?.content, 'v3 reply');
  });
});

test('fetchHistory prefers the newest log generation when generations coexist', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'abcd-1234-mixed';
    const appSessionId = 'app-session-mixed';
    const time = Date.now();
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('stale v0 content', 1, time),
    ]);
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('current v3 content', 1, time),
      assistantMessage('current v3 reply', 2, time + 100),
    ], { logFileName: 'session.v3.jsonl.zstd', headerVersion: 3 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Mixed');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.deepEqual(
      result.messages.map((message) => message.content),
      ['current v3 content', 'current v3 reply'],
    );
  });
});

test('fetchHistory decodes an uncompressed (compression: none) session log', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'abcd-1234-plain';
    const appSessionId = 'app-session-plain';
    const time = Date.now();
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('hello from a plaintext root', 1, time),
      assistantMessage('plaintext reply', 2, time + 100),
    ], { logFileName: 'session.v3.jsonl', headerVersion: 3 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Plaintext session');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.equal(result.total, 2);
    assert.equal(result.messages[0]?.content, 'hello from a plaintext root');
    assert.equal(result.messages[1]?.content, 'plaintext reply');
  });
});

test('fetchHistory falls back to the newest log when the provider session id is unknown', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'legacy-session-id';
    const appSessionId = 'app-session-legacy';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('from legacy session', 1, Date.now()),
      assistantMessage('Legacy reply', 2, Date.now() + 100),
    ]);

    // provider_session_id stays null to simulate a session created before the
    // runtime announced its ACP id.
    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Legacy');

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.equal(result.total, 2);
    assert.equal(result.messages[0]?.content, 'from legacy session');
    assert.equal(result.messages[1]?.content, 'Legacy reply');
  });
});

test('fetchHistory pages the tail when limit/offset are supplied', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-paged';
    const appSessionId = 'app-session-paged';
    const time = Date.now();
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('first prompt', 1, time),
      assistantMessage('first reply', 2, time + 100),
      userMessage('second prompt', 3, time + 200),
      assistantMessage('second reply', 4, time + 300),
    ]);

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Paged');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const provider = new DshSessionsProvider();

    // offset 0 returns the newest page and reports older messages remain.
    const firstPage = await provider.fetchHistory(appSessionId, { limit: 2, offset: 0 });
    assert.equal(firstPage.total, 4);
    assert.equal(firstPage.hasMore, true);
    assert.equal(firstPage.limit, 2);
    assert.equal(firstPage.offset, 0);
    assert.deepEqual(
      firstPage.messages.map((m) => m.content),
      ['second prompt', 'second reply'],
    );

    // Walking the offset back reaches the remaining older messages.
    const secondPage = await provider.fetchHistory(appSessionId, { limit: 2, offset: 2 });
    assert.equal(secondPage.total, 4);
    assert.equal(secondPage.hasMore, false);
    assert.deepEqual(
      secondPage.messages.map((m) => m.content),
      ['first prompt', 'first reply'],
    );

    // A null limit returns everything regardless of the requested offset.
    const fullHistory = await provider.fetchHistory(appSessionId);
    assert.equal(fullHistory.hasMore, false);
    assert.equal(fullHistory.messages.length, 4);
  });
});

test('fetchHistory returns empty history when no session log exists', async () => {
  await withIsolatedEnvironment(async ({ cwd }) => {
    const appSessionId = 'app-session-empty';
    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Empty');

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.equal(result.total, 0);
    assert.deepEqual(result.messages, []);
  });
});

test('synchronizer isolates a failing session directory from the rest of the scan', async (t) => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    await writeSessionLog(sessionsRoot, cwd, 'good-session-1', [
      userMessage('Good prompt', 1, Date.now()),
    ]);
    await writeSessionLog(sessionsRoot, cwd, 'bad-session-1', [
      userMessage('Bad prompt', 1, Date.now()),
    ]);
    projectsDb.createProjectPath(cwd);

    // Simulate a broken session whose upsert blows up mid-scan. Without the
    // per-session try/catch this rejection would abort the whole DSH sync and
    // stall the scan_state cursor.
    const originalLookup = sessionsDb.getSessionByProviderSessionId;
    t.mock.method(sessionsDb, 'getSessionByProviderSessionId', (sessionId: string) => {
      if (sessionId === 'bad-session-1') {
        throw new Error('boom');
      }
      return originalLookup(sessionId);
    });

    const synchronizer = new DshSessionSynchronizer();
    const processed = await synchronizer.synchronize();

    // The scan must survive the bad session and still index the good one.
    assert.equal(processed, 1);
    assert.ok(sessionsDb.getSessionById('good-session-1'));
    assert.equal(sessionsDb.getSessionById('bad-session-1'), null);
  });
});

test('synchronizer hides spawned subagent sessions and prunes stale rows', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const parentId = 'dsh-parent-1';
    const childId = 'dsh-child-1';
    await writeSessionLog(sessionsRoot, cwd, parentId, [
      userMessage('Parent prompt', 1, Date.now()),
    ]);
    await writeSessionLog(sessionsRoot, cwd, childId, [
      userMessage('Subagent prompt', 1, Date.now()),
    ], {
      header: { parentSession: parentId, origin: 'subagent', delegationDepth: 1 },
    });
    projectsDb.createProjectPath(cwd);

    // Simulate a synchronizer without the header check having indexed the child.
    sessionsDb.createSession(childId, 'dsh', cwd, 'Stale child session');

    const processed = await new DshSessionSynchronizer().synchronize();

    assert.equal(processed, 1);
    assert.ok(sessionsDb.getSessionById(parentId));
    assert.equal(sessionsDb.getSessionById(childId), null);
  });
});

test('synchronizeFile refuses a spawned subagent log', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const parentId = 'dsh-file-parent-1';
    const childId = 'dsh-file-child-1';
    await writeSessionLog(sessionsRoot, cwd, parentId, [userMessage('Parent', 1, Date.now())]);
    await writeSessionLog(sessionsRoot, cwd, childId, [userMessage('Child', 1, Date.now())], {
      header: { parentSession: parentId, origin: 'subagent', delegationDepth: 1 },
    });
    projectsDb.createProjectPath(cwd);

    const logPath = path.join(
      sessionsRoot,
      projectKey(cwd),
      encodeSessionSegment(childId),
      'session.jsonl.zstd',
    );
    const sessionId = await new DshSessionSynchronizer().synchronizeFile(logPath);

    assert.equal(sessionId, null);
    assert.equal(sessionsDb.getSessionById(childId), null);
  });
});

test('deleting a session removes delegated child directories', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const parentId = 'dsh-delete-parent';
    const childId = 'dsh-delete-child';
    const grandchildId = 'dsh-delete-grandchild';
    const unrelatedId = 'dsh-delete-unrelated';
    await writeSessionLog(sessionsRoot, cwd, parentId, [userMessage('Parent', 1, Date.now())]);
    await writeSessionLog(sessionsRoot, cwd, childId, [userMessage('Child', 1, Date.now())], {
      header: { parentSession: parentId, origin: 'subagent', delegationDepth: 1 },
    });
    await writeSessionLog(sessionsRoot, cwd, grandchildId, [userMessage('Grandchild', 1, Date.now())], {
      header: { parentSession: childId, origin: 'subagent', delegationDepth: 2 },
    });
    await writeSessionLog(sessionsRoot, cwd, unrelatedId, [userMessage('Unrelated', 1, Date.now())]);
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    await synchronizer.synchronize();
    // A row indexed before the header check must not survive the parent delete.
    sessionsDb.createSession(childId, 'dsh', cwd, 'Stale child session');

    const sessionDir = (id: string) =>
      path.join(sessionsRoot, projectKey(cwd), encodeSessionSegment(id));
    // The generic permanent-delete path unlinks the transcript before calling
    // the provider hook; the session directory and lock are still there.
    await rm(path.join(sessionDir(parentId), 'session.jsonl.zstd'));

    await synchronizer.deleteProviderSession(parentId);

    for (const id of [parentId, childId, grandchildId]) {
      assert.equal(existsSync(sessionDir(id)), false, `${id} directory should be removed`);
    }
    assert.equal(existsSync(sessionDir(unrelatedId)), true, 'unrelated sessions stay on disk');
    assert.equal(sessionsDb.getSessionById(childId), null);
    assert.ok(sessionsDb.getSessionById(unrelatedId));
  });
});

test('synchronizer indexes session logs for registered projects', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-index-1';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('Build a CLI tool', 1, Date.now()),
      assistantMessage('Done', 2, Date.now() + 100),
    ]);
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    const processed = await synchronizer.synchronize();
    assert.equal(processed, 1);

    const indexed = sessionsDb.getSessionById(acpSessionId);
    assert.equal(indexed?.provider, 'dsh');
    assert.equal(indexed?.project_path, cwd);
    assert.equal(indexed?.custom_name, 'Build a CLI tool');
    assert.ok(indexed?.jsonl_path?.endsWith('session.jsonl.zstd'));
  });
});

test('synchronizer stamps the content timestamp from real messages, skipping injected context', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-content-ts-1';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('Hello', 1, 1_789_000_000_000),
      assistantMessage('Hi', 2, 1_789_000_001_000),
      // Injected context also arrives as a `user/message`, with a non-user
      // source and a later time; it must not become the session's watermark.
      {
        type: 'user/message',
        seq: 3,
        time: 1_789_000_009_000,
        data: { content: [{ type: 'text', text: 'workspace instructions' }], source: { kind: 'runtime' } },
      },
    ]);
    projectsDb.createProjectPath(cwd);

    const processed = await new DshSessionSynchronizer().synchronize();
    assert.equal(processed, 1);
    assert.equal(
      sessionsDb.getSessionById(acpSessionId)?.content_updated_at,
      new Date(1_789_000_001_000).toISOString(),
    );
  });
});

test('synchronizer indexes a generation-named (v3) session log', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-v3-index';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('V3 index prompt', 1, Date.now()),
    ], { logFileName: 'session.v3.jsonl.zstd', headerVersion: 3 });
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    const processed = await synchronizer.synchronize();

    assert.equal(processed, 1);
    const indexed = sessionsDb.getSessionById(acpSessionId);
    assert.equal(indexed?.provider, 'dsh');
    assert.equal(indexed?.custom_name, 'V3 index prompt');
    assert.ok(indexed?.jsonl_path?.endsWith('session.v3.jsonl.zstd'));
  });
});

test('synchronizer discovers an uncompressed (compression: none) session log', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-plain-index';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('Plaintext index prompt', 1, Date.now()),
    ], { logFileName: 'session.v3.jsonl', headerVersion: 3 });
    projectsDb.createProjectPath(cwd);

    const logPath = path.join(
      sessionsRoot,
      projectKey(cwd),
      encodeSessionSegment(acpSessionId),
      'session.v3.jsonl',
    );
    const synchronizer = new DshSessionSynchronizer();

    assert.equal(await synchronizer.synchronize(), 1);
    const indexed = sessionsDb.getSessionById(acpSessionId);
    assert.equal(indexed?.custom_name, 'Plaintext index prompt');
    assert.equal(indexed?.jsonl_path, logPath);
    assert.equal(await synchronizer.synchronizeFile(logPath), acpSessionId);
    assert.equal(await synchronizer.resolveTranscriptPath(acpSessionId, cwd), logPath);
  });
});

test('synchronizeFile and resolveTranscriptPath accept a generation-named (v3) log path', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-v3-file';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('V3 file trigger', 1, Date.now()),
    ], { logFileName: 'session.v3.jsonl.zstd', headerVersion: 3 });
    projectsDb.createProjectPath(cwd);

    const logPath = path.join(
      sessionsRoot,
      projectKey(cwd),
      encodeSessionSegment(acpSessionId),
      'session.v3.jsonl.zstd',
    );
    const synchronizer = new DshSessionSynchronizer();

    assert.equal(await synchronizer.synchronizeFile(logPath), acpSessionId);
    assert.equal(sessionsDb.getSessionById(acpSessionId)?.project_path, cwd);
    assert.equal(await synchronizer.resolveTranscriptPath(acpSessionId, cwd), logPath);
  });
});

test('synchronizer claims an app-created row and names it from the first prompt', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-app-1';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('Another prompt', 1, Date.now()),
      assistantMessage('Reply', 2, Date.now() + 100),
    ]);
    // A session created in the app is provisional until its log shows up: DSH
    // has no engine-generated title, so the first real prompt becomes the name
    // and the row is claimed through `provider_session_id` rather than cloned.
    sessionsDb.createAppSession('app-dsh-1', 'dsh', cwd, 'CloudCLI title');
    sessionsDb.assignProviderSessionId('app-dsh-1', acpSessionId);

    const synchronizer = new DshSessionSynchronizer();
    const processed = await synchronizer.synchronize();
    assert.equal(processed, 1);
    assert.equal(sessionsDb.getAllSessions().length, 1);
    assert.equal(sessionsDb.getSessionById('app-dsh-1')?.custom_name, 'Another prompt');
    assert.equal(sessionsDb.getSessionById('app-dsh-1')?.name_source, 'provider_title');
    assert.equal(sessionsDb.getSessionById('app-dsh-1')?.provider_session_id, acpSessionId);
  });
});

test('synchronizer does not resurrect archived sessions on a full re-scan', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-archived';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('Keep this hidden', 1, Date.now()),
    ]);
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    await synchronizer.synchronize();
    sessionsDb.updateSessionIsArchived(acpSessionId, true);

    const processed = await synchronizer.synchronize();
    assert.equal(processed, 0);
    assert.equal(sessionsDb.getSessionById(acpSessionId)?.isArchived, 1);
    assert.deepEqual(sessionsDb.getAllSessions().map((s) => s.session_id), []);
  });
});

test('synchronizer keeps a real title when a later re-scan cannot derive a name', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-name';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('Real session title', 1, Date.now()),
    ]);
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    await synchronizer.synchronize();
    assert.equal(sessionsDb.getSessionById(acpSessionId)?.custom_name, 'Real session title');

    // Rewrite the log so no real user prompt remains; a re-scan must not
    // downgrade the stored title to the placeholder.
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      assistantMessage('Only assistant content', 2, Date.now() + 100),
    ]);
    await synchronizer.synchronize();

    assert.equal(sessionsDb.getSessionById(acpSessionId)?.custom_name, 'Real session title');
  });
});

test('synchronizeFile indexes one session log by path', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-file-1';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      userMessage('File trigger', 1, Date.now()),
    ]);
    projectsDb.createProjectPath(cwd);

    const logPath = path.join(
      sessionsRoot,
      projectKey(cwd),
      encodeSessionSegment(acpSessionId),
      'session.jsonl.zstd',
    );
    const synchronizer = new DshSessionSynchronizer();
    const sessionId = await synchronizer.synchronizeFile(logPath);

    assert.equal(sessionId, acpSessionId);
    assert.equal(sessionsDb.getSessionById(acpSessionId)?.project_path, cwd);
  });
});

test('resolveTranscriptPath resolves an existing session log path', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-resolve-1';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [userMessage('Hi', 1, Date.now())]);
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    const resolved = await synchronizer.resolveTranscriptPath(acpSessionId, cwd);

    assert.equal(
      resolved,
      path.join(sessionsRoot, projectKey(cwd), encodeSessionSegment(acpSessionId), 'session.jsonl.zstd'),
    );
  });
});

test('synchronizer never indexes a fork scratch directory caught mid-write', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    // The fork writer publishes with `mkdir .tmp-<uuid>` + write + rename. A
    // scan that lands inside that window sees a complete, valid session log
    // under a name that is gone moments later.
    const scratchId = '.tmp-06e29536-6988-4e28-ba59-6907f132a99b';
    await writeSessionLog(sessionsRoot, cwd, scratchId, [userMessage('Scratch', 1, Date.now())], {
      logFileName: 'session.v4.jsonl.zstd',
      headerVersion: 4,
    });
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    assert.equal(await synchronizer.synchronize(), 0);
    assert.equal(sessionsDb.getSessionById(scratchId), null);

    // The watcher reaches the same file path directly, so it has to refuse it
    // too — otherwise a single poll would bypass the scan's decision.
    const logPath = path.join(
      sessionsRoot,
      projectKey(cwd),
      encodeSessionSegment(scratchId),
      'session.v4.jsonl.zstd',
    );
    assert.equal(await synchronizer.synchronizeFile(logPath), null);
    assert.equal(sessionsDb.getSessionById(scratchId), null);
  });
});

test('synchronizer does not recreate a session from a leftover directory after the row and file are gone', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-ghost';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [userMessage('Gone', 1, Date.now())]);
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    await synchronizer.synchronize();
    assert.ok(sessionsDb.getSessionById(acpSessionId));

    // Simulate a permanent delete: the DB row and the transcript file are both
    // removed, but the session directory itself is left behind on disk.
    sessionsDb.deleteSessionById(acpSessionId);
    await rm(path.join(
      sessionsRoot,
      projectKey(cwd),
      encodeSessionSegment(acpSessionId),
      'session.jsonl.zstd',
    ));

    await synchronizer.synchronize();
    assert.equal(sessionsDb.getSessionById(acpSessionId), null);
  });
});

test('resolveTranscriptPath returns null when no session log exists', async () => {
  await withIsolatedEnvironment(async ({ cwd }) => {
    projectsDb.createProjectPath(cwd);

    const synchronizer = new DshSessionSynchronizer();
    assert.equal(await synchronizer.resolveTranscriptPath('dsh-missing-1', cwd), null);
  });
});

test('fetchHistory skips injected-context user messages', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-injected';
    const appSessionId = 'app-session-injected';
    const time = Date.now();
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      {
        type: 'user/message',
        seq: 1,
        time,
        data: {
          content: [{ type: 'text', text: '<system-reminder>\nThe following workspace instructions...' }],
          source: { kind: 'agent-instructions', form: 'instructions' },
          role: 'user',
          id: 'inject-1',
        },
      },
      userMessage('你好', 2, time + 10),
      {
        type: 'user/message',
        seq: 3,
        time: time + 20,
        data: {
          content: [{ type: 'text', text: 'Current runtime context snapshot...' }],
          source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' },
          role: 'user',
          id: 'inject-2',
        },
      },
      assistantMessage('你好！有什么可以帮你？', 4, time + 30),
    ]);

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Injected');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.equal(result.total, 2);
    assert.equal(result.messages[0]?.role, 'user');
    assert.equal(result.messages[0]?.content, '你好');
    assert.equal(result.messages[1]?.role, 'assistant');
    assert.equal(result.messages[1]?.content, '你好！有什么可以帮你？');
  });
});

test('fetchHistory skips V4-migrated injected-context sources', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'dsh-session-injected-v4';
    const appSessionId = 'app-session-injected-v4';
    const time = Date.now();
    // V3 wrapped these producers as `{ kind: 'plugin', plugin: 'X' }`; the
    // V3→V4 migration flattens the producer name into `kind` itself. The real
    // prompt is still the only row whose kind is exactly `user`.
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      {
        type: 'user/message',
        seq: 1,
        time,
        data: {
          content: [{ type: 'text', text: '<system-reminder>\nworkspace instructions' }],
          source: { kind: 'agent-instructions', form: 'instructions' },
          role: 'user',
          id: 'inject-v4-1',
        },
      },
      {
        type: 'user/message',
        seq: 2,
        time: time + 10,
        data: {
          content: [{ type: 'text', text: 'Current runtime context snapshot...' }],
          source: { kind: 'runtime-context' },
          role: 'user',
          id: 'inject-v4-2',
        },
      },
      userMessage('你好', 3, time + 20),
      {
        type: 'user/message',
        seq: 4,
        time: time + 30,
        data: {
          content: [{ type: 'text', text: 'Available skills...' }],
          source: { kind: 'skill-catalog' },
          role: 'user',
          id: 'inject-v4-3',
        },
      },
      assistantMessage('你好！有什么可以帮你？', 5, time + 40),
    ], { logFileName: 'session.v4.jsonl.zstd', headerVersion: 4 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Injected V4');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const provider = new DshSessionsProvider();
    const result = await provider.fetchHistory(appSessionId);

    assert.equal(result.total, 2);
    assert.equal(result.messages[0]?.role, 'user');
    assert.equal(result.messages[0]?.content, '你好');
    assert.equal(result.messages[1]?.role, 'assistant');
  });
});

/** One closed turn: a prompt, its reply, and the boundary that ends it. */
const turn = (turnNumber: number, prompt: string, reply: string, startSeq: number) => {
  const time = 1_800_000_000_000 + startSeq * 10;
  return [
    { type: 'turn/start', seq: startSeq, time, data: { turn: turnNumber } },
    userMessage(prompt, startSeq + 1, time + 1),
    assistantMessage(reply, startSeq + 2, time + 2),
    { type: 'turn/end', seq: startSeq + 3, time: time + 3, data: { turn: turnNumber, reason: { kind: 'completed' } } },
  ];
};

test('fetchHistory anchors every row to the turn/end that closes its turn', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'acp-anchors';
    const appSessionId = 'app-anchors';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      ...turn(1, '第一问', '第一答', 0),
      ...turn(2, '第二问', '第二答', 4),
    ], { logFileName: 'session.v4.jsonl.zstd', headerVersion: 4 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Anchors');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const history = await new DshSessionsProvider().fetchHistory(appSessionId);
    assert.equal(history.messages.length, 4);

    // Every row of the first turn forks to its boundary, so a fork from the
    // reply and a fork from the prompt copy the same prefix.
    assert.equal(history.messages[0].forkAnchorId, '3');
    assert.equal(history.messages[0].transcriptAnchorId, '1', 'edit addresses the prompt itself');
    assert.equal(history.messages[1].forkAnchorId, '3');
    assert.equal(history.messages[1].transcriptAnchorId, undefined, 'a reply is not editable');

    assert.equal(history.messages[2].forkAnchorId, '7');
    assert.equal(history.messages[3].forkAnchorId, '7');
  });
});

test('fetchHistory leaves surfaceOp-replaced rows without an entry point', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'acp-replaced';
    const appSessionId = 'app-replaced';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      ...turn(1, '被压缩掉的问题', '被压缩掉的回答', 0),
      ...turn(2, '压缩之后的问题', '压缩之后的回答', 4),
      {
        type: 'compaction/summary',
        seq: 8,
        time: 1_800_000_000_100,
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
        data: { summary: '前面的对话被压缩了' },
      },
    ], { logFileName: 'session.v4.jsonl.zstd', headerVersion: 4 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Replaced');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const history = await new DshSessionsProvider().fetchHistory(appSessionId);
    assert.equal(history.messages[0].content, '被压缩掉的问题');
    assert.equal(history.messages[0].forkAnchorId, undefined, 'a replaced row is not part of the live conversation');
    assert.equal(history.messages[0].transcriptAnchorId, undefined);
    assert.equal(history.messages[1].forkAnchorId, undefined);
    // The second turn is untouched and keeps its own boundary.
    assert.equal(history.messages[2].forkAnchorId, '7');
    assert.equal(history.messages[3].forkAnchorId, '7');
  });
});

test('fetchHistory falls back to the previous closed turn while the last turn is open', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'acp-open-turn';
    const appSessionId = 'app-open-turn';
    const openTurnSeq = 8;
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      ...turn(1, '已经答完的问题', '已经答完的回答', 0),
      { type: 'turn/start', seq: openTurnSeq, time: 1_800_000_000_100, data: { turn: 2 } },
      userMessage('还在跑的问题', openTurnSeq + 1, 1_800_000_000_101),
    ], { logFileName: 'session.v4.jsonl.zstd', headerVersion: 4 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'Open turn');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const history = await new DshSessionsProvider().fetchHistory(appSessionId);
    const running = history.messages.at(-1);
    assert.equal(running?.content, '还在跑的问题');
    assert.equal(running?.forkAnchorId, '3', 'copying a half turn would hand the child an unanswered prompt');
  });
});

test('fetchHistory leaves every row without an anchor when no turn has closed', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    const acpSessionId = 'acp-first-turn';
    const appSessionId = 'app-first-turn';
    await writeSessionLog(sessionsRoot, cwd, acpSessionId, [
      { type: 'turn/start', seq: 0, time: 1_800_000_000_000, data: { turn: 1 } },
      userMessage('第一个问题', 1, 1_800_000_000_001),
    ], { logFileName: 'session.v4.jsonl.zstd', headerVersion: 4 });

    sessionsDb.createAppSession(appSessionId, 'dsh', cwd, 'First turn');
    sessionsDb.assignProviderSessionId(appSessionId, acpSessionId);

    const history = await new DshSessionsProvider().fetchHistory(appSessionId);
    assert.equal(history.messages[0].forkAnchorId, undefined);
    assert.equal(history.messages[0].transcriptAnchorId, undefined);
  });
});

test('fetchHistory attaches user images and keeps image-only turns', async () => {
  await withIsolatedEnvironment(async ({ sessionsRoot, cwd }) => {
    await writeSessionLog(sessionsRoot, cwd, 'acp-images', [
      {
        type: 'user/message',
        seq: 1,
        time: 1,
        data: {
          content: [
            { type: 'text', text: '看图' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          ],
          source: { kind: 'user' },
          role: 'user',
          id: 'user-1',
        },
      },
      {
        type: 'user/message',
        seq: 2,
        time: 2,
        data: {
          content: [{ type: 'image', data: 'BBBB' }],
          source: { kind: 'user' },
          role: 'user',
          id: 'user-2',
        },
      },
    ]);
    await sessionsDb.createAppSession('app-images', 'dsh', cwd, 'Images session');
    sessionsDb.assignProviderSessionId('app-images', 'acp-images');

    const history = await new DshSessionsProvider().fetchHistory('app-images');
    const users = history.messages.filter((message) => message.kind === 'text' && message.role === 'user');

    assert.equal(users.length, 2);
    assert.equal(users[0]!.content, '看图');
    assert.deepEqual(users[0]!.images, [{ data: 'data:image/png;base64,AAAA' }]);
    assert.equal(users[1]!.content, '');
    assert.deepEqual(users[1]!.images, [{ data: 'data:image/png;base64,BBBB' }]);
  });
});
