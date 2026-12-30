import assert from 'node:assert/strict';
import { access, appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { BackgroundTaskSummary } from '@/shared/types.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Tells whether a path exists, without failing the test on a missing one.
 */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

test('provider session id returns the mapped native id', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-id', 'codex', '/tmp/session-id-copy-project');
    sessionsDb.assignProviderSessionId('app-session-id', 'codex-native-session-id');

    assert.equal(sessionsService.getProviderSessionId('app-session-id'), 'codex-native-session-id');
  });
});

test('app session names use at most four whole words from the initial message', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession(
      'codex',
      '/tmp/session-name-project',
      '  extraordinarily\nsecond   third fourth fifth  ',
    );

    assert.equal(result.sessionName, 'extraordinarily second third fourth');
    assert.equal(
      sessionsDb.getSessionById(result.sessionId)?.custom_name,
      'extraordinarily second third fourth',
    );
  });
});

const nameFor = (initialMessage: string) =>
  sessionsService.createAppSession('claude', '/tmp/session-name-project', initialMessage).sessionName;

test('a prompt written without spaces does not become the whole session name', { concurrency: false }, async () => {
  // #1869: Chinese and Japanese have no spaces between words, so "four words"
  // let the whole prompt through, whatever its length.
  await withIsolatedDatabase(() => {
    const chinese = '帮我修复登录页面的错误并添加单元测试，然后把所有改动提交到一个新的分支上，最后再写一份说明';
    const chineseName = nameFor(chinese);
    assert.equal(chineseName, '帮我修复登录页面的错误并添加单元测试，…');
    assert.ok(chinese.startsWith(chineseName.slice(0, -1)));

    assert.equal(nameFor('ログイン画面のバグを修正して、テストも追加してからコミットしてください'), 'ログイン画面のバグを修正して、テストも…');
    // Nineteen wide characters take 38 columns, so nothing is cut and nothing is marked.
    assert.equal(nameFor('帮我修复登录页面的错误并添加单元测试吧'), '帮我修复登录页面的错误并添加单元测试吧');
    // Twenty take exactly the 40 there are, and stay whole; one more does not fit.
    assert.equal(nameFor('错'.repeat(20)), '错'.repeat(20));
    assert.equal(nameFor('错'.repeat(21)), `${'错'.repeat(19)}…`);
    assert.equal(nameFor('x'.repeat(40)), 'x'.repeat(40));
    assert.equal(nameFor('x'.repeat(41)), `${'x'.repeat(39)}…`);

    const stored = sessionsService.createAppSession('claude', '/tmp/session-name-project', '错'.repeat(3000));
    assert.equal(sessionsDb.getSessionById(stored.sessionId)?.custom_name, `${'错'.repeat(19)}…`);
  });
});

test('flags, keycaps and kana beyond the basic plane count as two columns', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    // 39 letters and one of these is 41 columns, one too many for the name.
    assert.equal(nameFor(`${'x'.repeat(39)}🇺🇸`), `${'x'.repeat(39)}…`);
    assert.equal(nameFor(`${'x'.repeat(39)}1️⃣`), `${'x'.repeat(39)}…`);
    assert.equal(nameFor('𛀀'.repeat(21)), `${'𛀀'.repeat(19)}…`);
    // 38 letters and one of them is exactly 40, and fits.
    assert.equal(nameFor(`${'x'.repeat(38)}🇺🇸`), `${'x'.repeat(38)}🇺🇸`);
    // A flag is two code points and is never cut in half.
    assert.equal(nameFor('🇺🇸'.repeat(30)), `${'🇺🇸'.repeat(19)}…`);
    assert.equal(nameFor('👨‍👩‍👧'.repeat(30)), `${'👨‍👩‍👧'.repeat(19)}…`);
  });
});

test('a first message of megabytes without a space is named without reading all of it', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    // Pasted encoded data or a minified file. Every character of it used to be
    // walked several times while the session was created, which took seconds
    // here and held up every other request. Now it takes a few milliseconds;
    // the limit below is far above that and far below what it took before.
    const word = 'a'.repeat(4 * 1024 * 1024);
    const startedAt = performance.now();

    assert.equal(nameFor(`${word} and three more`), `${'a'.repeat(39)}…`);
    assert.equal(nameFor(`fix ${word}`), 'fix');
    assert.ok(performance.now() - startedAt < 1_000, 'naming must not depend on the length of the message');

    // A word of very long characters: what was measured may end inside one.
    const stacked = `e${'\u0301'.repeat(150)}`;
    const stackedName = nameFor(stacked.repeat(30));
    assert.ok(stackedName.endsWith('…'));
    // 13 of them are whole in the 2,000 code units that are measured; the 14th is cut and left off.
    assert.equal(stackedName.slice(0, -1), stacked.repeat(13));
  });
});

test('a pasted link or path is cut instead of becoming a name of any length', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const link = `https://example.com/${'a'.repeat(500)}`;

    assert.equal(nameFor(link), `${link.slice(0, 39)}…`);
    // An emoji made of several code points stays whole at the cut.
    assert.equal(nameFor(`${'x'.repeat(37)}👨‍👩‍👧‍👦👨‍👩‍👧‍👦`), `${'x'.repeat(37)}👨‍👩‍👧‍👦…`);
  });
});

test('words that do not fit the width are left off whole, never cut', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    assert.equal(nameFor('fix the login bug on the settings page'), 'fix the login bug');
    assert.equal(nameFor('Refactor authentication middleware implementation now'), 'Refactor authentication middleware');
    // Korean separates words with spaces; its letters are wide.
    assert.equal(nameFor('로그인 화면의 버그를 수정해 주세요'), '로그인 화면의 버그를 수정해');
    assert.equal(nameFor('这个函数为什么会报错？ 请帮我看一下 然后修复它 并且补上测试'), '这个函数为什么会报错？ 请帮我看一下');
  });
});

test('app sessions without message text receive a stable fallback name', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession('claude', '/tmp/attachment-only-project', '  \n ');

    assert.equal(result.sessionName, 'Untitled Session');
    assert.equal(sessionsDb.getSessionById(result.sessionId)?.custom_name, 'Untitled Session');
  });
});

test('provider session id is unavailable until the provider assigns one', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('pending-app-session', 'claude', '/tmp/session-id-copy-project');

    assert.throws(
      () => sessionsService.getProviderSessionId('pending-app-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE' && typedError.statusCode === 409;
      },
    );
  });
});

test('provider session id reports a missing app session', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    assert.throws(
      () => sessionsService.getProviderSessionId('missing-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'SESSION_NOT_FOUND' && typedError.statusCode === 404;
      },
    );
  });
});

test('session transcript path uses the indexed jsonl path', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const transcriptPath = '/tmp/transcripts/indexed-session.jsonl';
    sessionsDb.createSession(
      'indexed-session',
      'claude',
      '/tmp/transcript-path-project',
      'Indexed session',
      undefined,
      undefined,
      transcriptPath,
    );

    assert.equal(await sessionsService.getSessionTranscriptPath('indexed-session'), transcriptPath);
  });
});

test('session transcript path falls back to the provider synchronizer', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('resolved-session', 'claude', '/tmp/transcript-path-project');
    sessionsDb.assignProviderSessionId('resolved-session', 'claude-native-session');

    const realResolveProvider = providerRegistry.resolveProvider;
    providerRegistry.resolveProvider = (() => ({
      sessionSynchronizer: {
        resolveTranscriptPath: async (providerSessionId: string, projectPath: string) => {
          assert.equal(providerSessionId, 'claude-native-session');
          assert.equal(projectPath, '/tmp/transcript-path-project');
          return '/tmp/transcripts/resolved-session.jsonl';
        },
      },
    })) as unknown as typeof providerRegistry.resolveProvider;

    try {
      assert.equal(
        await sessionsService.getSessionTranscriptPath('resolved-session'),
        '/tmp/transcripts/resolved-session.jsonl',
      );
    } finally {
      providerRegistry.resolveProvider = realResolveProvider;
    }
  });
});

test('session transcript path is null when the session has no transcript and reports missing sessions', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('unwritten-session', 'opencode', '/tmp/transcript-path-project');

    assert.equal(await sessionsService.getSessionTranscriptPath('unwritten-session'), null);
    await assert.rejects(
      () => sessionsService.getSessionTranscriptPath('missing-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'SESSION_NOT_FOUND' && typedError.statusCode === 404;
      },
    );
  });
});

test('recent sessions map project metadata and preserve database pagination', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession(
      'older-session',
      'claude',
      '/tmp/recent-project',
      'Older conversation',
      '2026-08-01T08:00:00.000Z',
      '2026-08-01T09:00:00.000Z',
    );
    sessionsDb.createSession(
      'newer-session',
      'codex',
      '/tmp/recent-project',
      'Newer conversation',
      '2026-08-01T10:00:00.000Z',
      '2026-08-01T11:00:00.000Z',
    );
    projectsDb.updateCustomProjectName('/tmp/recent-project', 'Recent Project');

    const project = projectsDb.getProjectPath('/tmp/recent-project');
    const page = sessionsService.listRecentSessions(1, 0);

    assert.deepEqual(page, {
      conversations: [{
        sessionId: 'newer-session',
        provider: 'codex',
        projectId: project?.project_id ?? null,
        projectDisplayName: 'Recent Project',
        sessionTitle: 'Newer conversation',
        lastActivity: '2026-08-01T11:00:00.000Z',
        isPinned: false,
        parentSessionId: null,
        parentTitle: null,
        parentProjectId: null,
        parentProvider: null,
      }],
      total: 2,
      hasMore: true,
    });
  });
});

test('recent sessions resolve the parent title, including an archived parent', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('parent-active', 'claude', '/tmp/title-project', 'Active parent', '2026-08-02T08:00:00.000Z', '2026-08-02T08:00:00.000Z');
    sessionsDb.createSession('child-of-active', 'claude', '/tmp/title-project', 'Child of active', '2026-08-02T09:00:00.000Z', '2026-08-02T09:00:00.000Z');
    sessionsDb.createSession('parent-archived', 'claude', '/tmp/title-project', 'Archived parent', '2026-08-02T10:00:00.000Z', '2026-08-02T10:00:00.000Z');
    sessionsDb.createSession('child-of-archived', 'claude', '/tmp/title-project', 'Child of archived', '2026-08-02T11:00:00.000Z', '2026-08-02T11:00:00.000Z');
    sessionsDb.createSession('child-of-gone', 'claude', '/tmp/title-project', 'Child of gone', '2026-08-02T12:00:00.000Z', '2026-08-02T12:00:00.000Z');
    sessionsDb.createSession('parent-cross', 'codex', '/tmp/cross-parent-project', 'Cross parent', '2026-08-02T12:30:00.000Z', '2026-08-02T12:30:00.000Z');
    sessionsDb.createSession('child-of-cross', 'claude', '/tmp/cross-child-project', 'Child of cross', '2026-08-02T13:00:00.000Z', '2026-08-02T13:00:00.000Z');

    sessionsDb.updateSessionParent('child-of-active', 'parent-active');
    sessionsDb.updateSessionParent('child-of-archived', 'parent-archived');
    // Deletes are not broadcast, so a child can keep pointing at a parent that
    // is gone — the one case the title cannot resolve.
    sessionsDb.updateSessionParent('child-of-gone', 'ghost-parent');
    sessionsDb.updateSessionParent('child-of-cross', 'parent-cross');
    sessionsDb.updateSessionIsArchived('parent-archived', true);

    const byId = new Map(
      sessionsService.listRecentSessions(40, 0).conversations.map((row) => [row.sessionId, row]),
    );

    assert.equal(byId.get('child-of-active')?.parentTitle, 'Active parent');
    assert.equal(byId.has('parent-archived'), false, 'an archived parent leaves the active feed');
    assert.equal(byId.get('child-of-archived')?.parentTitle, 'Archived parent');
    assert.equal(byId.get('child-of-gone')?.parentSessionId, 'ghost-parent');
    assert.equal(byId.get('child-of-gone')?.parentTitle, null);
    assert.equal(byId.get('parent-active')?.parentSessionId, null);
    assert.equal(byId.get('parent-active')?.parentTitle, null);

    const crossParentProject = projectsDb.getProjectPath('/tmp/cross-parent-project');
    assert.equal(byId.get('child-of-cross')?.parentTitle, 'Cross parent');
    assert.equal(byId.get('child-of-cross')?.parentProjectId, crossParentProject?.project_id ?? null);
    assert.equal(byId.get('child-of-cross')?.parentProvider, 'codex');
    assert.equal(byId.get('child-of-cross')?.projectId, projectsDb.getProjectPath('/tmp/cross-child-project')?.project_id ?? null);
  });
});

/** One Claude transcript row of user or assistant text, linked by uuid chain. */
function claudeTextRow(
  sessionId: string,
  role: 'user' | 'assistant',
  text: string,
  ordinal: number,
): Record<string, unknown> {
  return {
    type: role,
    uuid: `row-${ordinal}`,
    parentUuid: ordinal === 0 ? null : `row-${ordinal - 1}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ordinal)).toISOString(),
    sessionId,
    message: { role, content: [{ type: 'text', text }] },
  };
}

test('history pages are sliced from the cached full transcript and see appended rows', { concurrency: false }, async () => {
  const transcriptDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-history-'));
  const sessionId = 'claude-history-cache-session';
  const transcriptPath = path.join(transcriptDirectory, `${sessionId}.jsonl`);

  try {
    await withIsolatedDatabase(async () => {
      const rows = [
        claudeTextRow(sessionId, 'user', 'one', 0),
        claudeTextRow(sessionId, 'assistant', 'reply one', 1),
        claudeTextRow(sessionId, 'user', 'two', 2),
        claudeTextRow(sessionId, 'assistant', 'reply two', 3),
      ];
      await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
      sessionsDb.createSession(
        sessionId,
        'claude',
        '/tmp/history-cache-project',
        'History cache conversation',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:10.000Z',
        transcriptPath,
      );

      const page = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(page.total, 4);
      assert.equal(page.hasMore, true);
      assert.deepEqual(page.messages.map((message) => message.content), ['two', 'reply two']);

      // A row appended after the page was cached must appear on the next read.
      await appendFile(
        transcriptPath,
        `${JSON.stringify(claudeTextRow(sessionId, 'user', 'three', 4))}\n`,
        'utf8',
      );
      const refreshed = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(refreshed.total, 5);
      assert.deepEqual(refreshed.messages.map((message) => message.content), ['reply two', 'three']);

      // An older page keeps the tail-offset contract while served from cache.
      const older = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 });
      assert.deepEqual(older.messages.map((message) => message.content), ['reply one', 'two']);
      assert.equal(older.hasMore, true);
    });
  } finally {
    await rm(transcriptDirectory, { recursive: true, force: true });
  }
});

/**
 * Stands in for the provider registry with one provider per id, each with the
 * runtime given — the seam through which a runtime's background work reaches
 * the running-sessions list without an SDK run behind it.
 */
async function withProviders(
  runtimes: Partial<Record<'claude' | 'codex', IProvider['runtime']>>,
  runTest: () => void | Promise<void>,
): Promise<void> {
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () =>
    Object.entries(runtimes).map(([id, runtime]) => ({ id, runtime }) as IProvider);
  try {
    await runTest();
  } finally {
    providerRegistry.listProviders = realListProviders;
    chatRunRegistry.clearAll();
  }
}

/**
 * Runs `runTest` against a Claude CLI process registry containing exactly
 * `records`, so the running-sessions tests never read the developer's real
 * `~/.claude/sessions`.
 */
async function withClaudeCliRegistry(
  records: Array<Record<string, unknown>>,
  runTest: () => void | Promise<void>,
): Promise<void> {
  const homeDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-cli-registry-'));
  await mkdir(path.join(homeDirectory, '.claude', 'sessions'), { recursive: true });
  for (const record of records) {
    await writeFile(
      path.join(homeDirectory, '.claude', 'sessions', `${record.pid}.json`),
      JSON.stringify(record),
      'utf8',
    );
  }

  const realHomedir = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => homeDirectory;
  try {
    await runTest();
  } finally {
    (os as unknown as { homedir: () => string }).homedir = realHomedir;
    await rm(homeDirectory, { recursive: true, force: true });
  }
}

/**
 * Resolves the project id a running entry should report for `sessionId`, using
 * the same path→project lookup the service performs, so the running-sessions
 * expectations stay exact instead of matching "any string".
 */
function resolveProjectId(sessionId: string): string | null {
  const projectPath = sessionsDb.getSessionById(sessionId)?.project_path ?? null;
  return projectPath ? projectsDb.getProjectPath(projectPath)?.project_id ?? null : null;
}

const task = (taskId: string, startedAt: number): BackgroundTaskSummary => ({
  taskId,
  toolUseId: `toolu_${taskId}`,
  taskType: 'local_agent',
  description: `Task ${taskId}`,
  startedAt,
});

test('running sessions list a session whose background work outlived its turn', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('held-session', 'claude', '/tmp/running-project');
    // The turn ran and completed: the registry still holds the finished run.
    const run = chatRunRegistry.startRun({
      appSessionId: 'held-session', provider: 'claude', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);
    run.writer.send({ kind: 'text', content: 'launched', sessionId: 'held-session', provider: 'claude' });
    run.writer.sendComplete({ exitCode: 0 });
    assert.equal(run.status, 'completed');

    const tasks = [task('late', 2_000), task('early', 1_000)];
    await withClaudeCliRegistry([], async () => await withProviders(
      { claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'held-session', tasks }] } },
      async () => {
        assert.deepEqual(await sessionsService.listRunningSessions(), [{
          sessionId: 'held-session',
          provider: 'claude',
          startedAt: 1_000,
          lastSeq: run.lastSeq,
          background: true,
          canInterrupt: false,
          tasks,
          projectId: resolveProjectId('held-session'),
        }]);
        assert.ok(run.lastSeq > 0, 'the finished run still reports its sequence for replay');
      },
    ));
  });
});

test('running sessions carry their tasks on a chat run that is still going', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('busy-session', 'claude', '/tmp/running-project');
    sessionsDb.createAppSession('idle-session', 'codex', '/tmp/running-project');
    const run = chatRunRegistry.startRun({
      appSessionId: 'busy-session', provider: 'claude', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    const tasks = [task('agent', 5_000)];
    await withClaudeCliRegistry([], async () => await withProviders(
      {
        claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'busy-session', tasks }] },
        // A runtime without background work contributes chat runs alone.
        codex: { run: async () => undefined, abort: () => false },
      },
      async () => {
        const sessions = await sessionsService.listRunningSessions();
        assert.equal(sessions.length, 1, 'a session with a running chat run is listed once');
        assert.deepEqual(sessions[0], {
          sessionId: 'busy-session',
          provider: 'claude',
          startedAt: run.startedAt,
          lastSeq: 0,
          tasks,
          projectId: resolveProjectId('busy-session'),
        });
      },
    ));
  });
});

test('running sessions with no background work are the chat runs alone', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('plain-session', 'codex', '/tmp/running-project');
    const run = chatRunRegistry.startRun({
      appSessionId: 'plain-session', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    await withClaudeCliRegistry([], async () => await withProviders(
      { codex: { run: async () => undefined, abort: () => false } },
      async () => {
        assert.deepEqual(await sessionsService.listRunningSessions(), [{
          sessionId: 'plain-session', provider: 'codex', startedAt: run.startedAt, lastSeq: 0,
          projectId: resolveProjectId('plain-session'),
        }]);
      },
    ));
  });
});

test('running sessions report a turn driven by the Claude CLI', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('cli-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('cli-session', 'claude-native-1');

    // `process.pid` is the one pid guaranteed to be alive; omitting procStart
    // keeps the fixture portable, since the start-time cross-check is Linux-only.
    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-1', status: 'busy', entrypoint: 'cli', startedAt: 4_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          assert.deepEqual(await sessionsService.listRunningSessions(), [{
            sessionId: 'cli-session',
            provider: 'claude',
            startedAt: 4_000,
            lastSeq: 0,
            canInterrupt: false,
            statusText: 'Running in the Claude CLI',
            projectId: resolveProjectId('cli-session'),
          }]);
        },
      ),
    );
  });
});

test('running sessions ignore registry files a crash left behind', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('stale-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('stale-session', 'claude-native-stale');

    await withClaudeCliRegistry(
      [
        // The process is gone: signal 0 cannot find this pid.
        { pid: 4_194_302, sessionId: 'claude-native-stale', status: 'busy', startedAt: 1_000 },
        // Alive, but waiting for input rather than producing a response.
        { pid: process.pid, sessionId: 'claude-native-idle', status: 'idle', startedAt: 2_000 },
      ],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          assert.deepEqual(await sessionsService.listRunningSessions(), []);
        },
      ),
    );
  });
});

test('a CLI turn does not duplicate a session already running a chat run', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('both-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('both-session', 'claude-native-both');
    const run = chatRunRegistry.startRun({
      appSessionId: 'both-session', provider: 'claude', providerSessionId: 'claude-native-both', connection: null, userId: null,
    });
    assert.ok(run);

    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-both', status: 'busy', startedAt: 3_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false } },
        async () => {
          const sessions = await sessionsService.listRunningSessions();
          assert.equal(sessions.length, 1, 'the chat run already covers this session');
          assert.equal(sessions[0].canInterrupt, undefined, 'the interruptible chat run entry wins');
        },
      ),
    );
  });
});

test('a CLI turn does not duplicate a session already doing background work', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('background-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('background-session', 'claude-native-background');

    // The turn has ended: no chat run remains, only the task it launched. The
    // CLI process it left behind still reports busy, because the task keeps it
    // alive.
    const tasks = [task('late', 1_000)];
    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-background', status: 'busy', startedAt: 4_000 }],
      async () => await withProviders(
        { claude: { run: async () => undefined, abort: () => false, listBackgroundWork: () => [{ sessionId: 'background-session', tasks }] } },
        async () => {
          const sessions = await sessionsService.listRunningSessions();
          assert.equal(sessions.length, 1, 'the background entry already covers this session');
          assert.deepEqual(sessions[0], {
            sessionId: 'background-session',
            provider: 'claude',
            startedAt: 1_000,
            lastSeq: 0,
            background: true,
            canInterrupt: false,
            tasks,
            projectId: resolveProjectId('background-session'),
          });
        },
      ),
    );
  });
});

test('an unreadable registry never fails the running-sessions poll', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('safe-session', 'claude', '/tmp/running-project');
    sessionsDb.assignProviderSessionId('safe-session', 'claude-native-safe');

    await withClaudeCliRegistry(
      [{ pid: process.pid, sessionId: 'claude-native-safe', status: 'busy', startedAt: 5_000 }],
      async () => {
        // A half-written file sits alongside the good one; it must be skipped
        // rather than abort the whole poll.
        await writeFile(path.join(os.homedir(), '.claude', 'sessions', 'broken.json'), '{"pid":', 'utf8');
        await withProviders(
          { claude: { run: async () => undefined, abort: () => false } },
          async () => {
            const sessions = await sessionsService.listRunningSessions();
            assert.deepEqual(sessions.map((session) => session.sessionId), ['safe-session']);
          },
        );
      },
    );
  });
});

test('running entries carry the owning project and the provider pending approvals', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('waiting-session', 'claude', '/tmp/running-project');
    const run = chatRunRegistry.startRun({
      appSessionId: 'waiting-session', provider: 'claude', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    await withClaudeCliRegistry([], async () => await withProviders(
      {
        claude: {
          run: async () => undefined,
          abort: () => false,
          permissions: {
            resolve: () => undefined,
            listPending: (sessionId: string) => sessionId === 'waiting-session'
              // The second record omits toolName: the summary must still carry a label.
              ? [{ requestId: 'req-1', toolName: 'Bash' }, { requestId: 'req-2' }]
              : [],
          },
        },
      },
      async () => {
        const [entry] = await sessionsService.listRunningSessions();
        assert.equal(entry.projectId, resolveProjectId('waiting-session'));
        assert.deepEqual(entry.pendingPermissions, [
          { requestId: 'req-1', toolName: 'Bash' },
          { requestId: 'req-2', toolName: 'UnknownTool' },
        ]);
      },
    ));
  });
});

test('a provider without pending-approval support omits the field rather than reporting none', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('unsupported-session', 'codex', '/tmp/running-project');
    const run = chatRunRegistry.startRun({
      appSessionId: 'unsupported-session', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    await withClaudeCliRegistry([], async () => await withProviders(
      { codex: { run: async () => undefined, abort: () => false } },
      async () => {
        const [entry] = await sessionsService.listRunningSessions();
        assert.equal('pendingPermissions' in entry, false, 'no listPending support leaves the key absent, not empty');
      },
    ));
  });
});

/**
 * Resolves every provider to a synchronizer whose `deleteProviderSession`
 * records the id it was asked to prune — the seam the delete path uses to
 * clean a provider that keeps all sessions in one shared store.
 */
async function withDeletableProviderStore(
  runTest: (prunedIds: string[]) => void | Promise<void>,
): Promise<void> {
  const prunedIds: string[] = [];
  const realResolveProvider = providerRegistry.resolveProvider;
  providerRegistry.resolveProvider = ((provider: string) =>
    ({
      id: provider,
      sessionSynchronizer: {
        deleteProviderSession: async (providerSessionId: string) => {
          prunedIds.push(providerSessionId);
        },
      },
    })) as unknown as typeof providerRegistry.resolveProvider;
  try {
    await runTest(prunedIds);
  } finally {
    providerRegistry.resolveProvider = realResolveProvider;
  }
}

test('deleting a session that never ran skips the provider store instead of failing', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withDeletableProviderStore(async (prunedIds) => {
      sessionsDb.createAppSession('never-ran', 'opencode', '/tmp/delete-project');

      const result = await sessionsService.deleteOrArchiveSessionById('never-ran', {
        force: true,
        deletedFromDisk: true,
      });

      assert.equal(result.action, 'deleted');
      assert.equal(sessionsDb.getSessionById('never-ran'), null);
      assert.deepEqual(prunedIds, [], 'no provider id means there is no store row to prune');
    });
  });
});

test('deleting a session that ran prunes its provider store by the provider id', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withDeletableProviderStore(async (prunedIds) => {
      sessionsDb.createAppSession('ran-once', 'opencode', '/tmp/delete-project');
      sessionsDb.assignProviderSessionId('ran-once', 'opencode-native-1');

      const result = await sessionsService.deleteOrArchiveSessionById('ran-once', {
        force: true,
        deletedFromDisk: true,
      });

      assert.equal(result.action, 'deleted');
      assert.equal(sessionsDb.getSessionById('ran-once'), null);
      assert.deepEqual(prunedIds, ['opencode-native-1']);
    });
  });
});

test('permanently deleting archived sessions does not abort on a session that never ran', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withDeletableProviderStore(async (prunedIds) => {
      sessionsDb.createAppSession('batch-ran', 'opencode', '/tmp/delete-project');
      sessionsDb.assignProviderSessionId('batch-ran', 'opencode-native-2');
      sessionsDb.createAppSession('batch-never-ran', 'opencode', '/tmp/delete-project');
      sessionsDb.updateSessionIsArchived('batch-ran', true);
      sessionsDb.updateSessionIsArchived('batch-never-ran', true);

      await sessionsService.permanentlyDeleteArchivedSessions(['batch-ran', 'batch-never-ran']);

      assert.equal(sessionsDb.getSessionById('batch-ran'), null);
      assert.equal(sessionsDb.getSessionById('batch-never-ran'), null);
      assert.deepEqual(prunedIds, ['opencode-native-2']);
    });
  });
});

test('permanently deleting a session removes the directory beside its transcript', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'sessions-delete-directory-'));
    try {
      const providerSessionId = 'workbuddy-native-1';
      const transcriptPath = path.join(tempRoot, `${providerSessionId}.jsonl`);
      const siblingDirectory = path.join(tempRoot, providerSessionId);
      await writeFile(transcriptPath, '{"type":"user"}\n');
      await mkdir(path.join(siblingDirectory, 'tool-results'), { recursive: true });
      await writeFile(path.join(siblingDirectory, 'tool-results', 'call-1.txt'), 'tool output');

      sessionsDb.createAppSession('with-directory', 'workbuddy', tempRoot);
      sessionsDb.repointSessionToProviderSession('with-directory', {
        providerSessionId,
        jsonlPath: transcriptPath,
      });

      const result = await sessionsService.deleteOrArchiveSessionById('with-directory', {
        force: true,
        deletedFromDisk: true,
      });

      assert.equal(result.action, 'deleted');
      assert.equal(await pathExists(transcriptPath), false);
      assert.equal(await pathExists(siblingDirectory), false, 'the tool output must not outlive the session');
      assert.equal(sessionsDb.getSessionById('with-directory'), null);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

test('a stranded directory alone still counts as removed from disk', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'sessions-delete-directory-'));
    try {
      const providerSessionId = 'workbuddy-native-2';
      const transcriptPath = path.join(tempRoot, `${providerSessionId}.jsonl`);
      const siblingDirectory = path.join(tempRoot, providerSessionId);
      // The transcript is already gone (an earlier delete removed it, or the
      // runtime never flushed one) while the directory survived.
      await mkdir(siblingDirectory, { recursive: true });

      sessionsDb.createAppSession('stranded-directory', 'workbuddy', tempRoot);
      sessionsDb.repointSessionToProviderSession('stranded-directory', {
        providerSessionId,
        jsonlPath: transcriptPath,
      });

      const result = await sessionsService.deleteOrArchiveSessionById('stranded-directory', {
        force: true,
        deletedFromDisk: true,
      });

      assert.equal(result.deletedFromDisk, true);
      assert.equal(await pathExists(siblingDirectory), false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

test('a transcript that is not a .jsonl leaves its same-named directory alone', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'sessions-delete-directory-'));
    try {
      // dsh writes `session.jsonl.zstd`; dropping the last extension would
      // resolve to `session.jsonl`, a directory that never belongs to it.
      const providerSessionId = 'dsh-native-1';
      const transcriptPath = path.join(tempRoot, `${providerSessionId}.jsonl.zstd`);
      const unrelatedDirectory = path.join(tempRoot, `${providerSessionId}.jsonl`);
      await writeFile(transcriptPath, 'compressed');
      await mkdir(unrelatedDirectory, { recursive: true });
      await writeFile(path.join(unrelatedDirectory, 'keep.txt'), 'keep');

      sessionsDb.createAppSession('compressed-transcript', 'dsh', tempRoot);
      sessionsDb.repointSessionToProviderSession('compressed-transcript', {
        providerSessionId,
        jsonlPath: transcriptPath,
      });

      await sessionsService.deleteOrArchiveSessionById('compressed-transcript', {
        force: true,
        deletedFromDisk: true,
      });

      assert.equal(await pathExists(transcriptPath), false);
      assert.equal(await pathExists(path.join(unrelatedDirectory, 'keep.txt')), true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

test('setSessionParent files a same-project session and clears it again', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('parent-session', 'claude', '/tmp/parent-project');
    sessionsDb.createAppSession('child-session', 'claude', '/tmp/parent-project');
    const updatedAtBefore = sessionsDb.getSessionById('child-session')?.updated_at;

    await sessionsService.setSessionParent('child-session', 'parent-session');
    assert.equal(sessionsDb.getSessionById('child-session')?.parent_session_id, 'parent-session');

    await sessionsService.setSessionParent('child-session', null);
    assert.equal(sessionsDb.getSessionById('child-session')?.parent_session_id, null);

    // Filing is pure organization: the row must not jump the project's recency
    // ordering by having its activity timestamp rewritten.
    assert.equal(sessionsDb.getSessionById('child-session')?.updated_at, updatedAtBefore);
  });
});

test('setSessionParent rejects a session filed under itself', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('alone', 'claude', '/tmp/parent-project');

    await assert.rejects(
      () => sessionsService.setSessionParent('alone', 'alone'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'INVALID_SESSION_PARENT' && typedError.statusCode === 400;
      },
    );
  });
});

test('setSessionParent files a session under a parent in another project', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('session-a', 'claude', '/tmp/project-a');
    sessionsDb.createAppSession('session-b', 'claude', '/tmp/project-b');

    await sessionsService.setSessionParent('session-a', 'session-b');
    assert.equal(sessionsDb.getSessionById('session-a')?.parent_session_id, 'session-b');

    await sessionsService.setSessionParent('session-a', null);
    assert.equal(sessionsDb.getSessionById('session-a')?.parent_session_id, null);
  });
});

test('setSessionParent keeps the tree one level deep in both directions', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('root-session', 'claude', '/tmp/depth-project');
    sessionsDb.createAppSession('mid-session', 'claude', '/tmp/depth-project');
    sessionsDb.createAppSession('leaf-session', 'claude', '/tmp/depth-project');

    await sessionsService.setSessionParent('mid-session', 'root-session');

    // A session that already has a parent cannot host children...
    await assert.rejects(
      () => sessionsService.setSessionParent('leaf-session', 'mid-session'),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_SESSION_PARENT',
    );

    // ...and a session that already owns children cannot be filed under another.
    await assert.rejects(
      () => sessionsService.setSessionParent('root-session', 'leaf-session'),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_SESSION_PARENT',
    );
  });
});

test('setSessionParent reports a missing target and a missing parent', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('known-session', 'claude', '/tmp/missing-project');

    await assert.rejects(
      () => sessionsService.setSessionParent('unknown-session', 'known-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'SESSION_NOT_FOUND' && typedError.statusCode === 404;
      },
    );

    await assert.rejects(
      () => sessionsService.setSessionParent('known-session', 'unknown-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'SESSION_NOT_FOUND' && typedError.statusCode === 404;
      },
    );
  });
});

test('concurrent opposite setSessionParent calls never leave a cycle', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('session-x', 'claude', '/tmp/race-project');
    sessionsDb.createAppSession('session-y', 'claude', '/tmp/race-project');

    const results = await Promise.allSettled([
      sessionsService.setSessionParent('session-x', 'session-y'),
      sessionsService.setSessionParent('session-y', 'session-x'),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled').length;
    const rejected = results.filter((result) => result.status === 'rejected').length;
    assert.equal(fulfilled, 1, 'exactly one move wins');
    assert.equal(rejected, 1, 'the other is rejected by the one-level rule');

    // `x filed under y` and `y filed under x` must never both hold.
    const parentOfX = sessionsDb.getSessionById('session-x')?.parent_session_id;
    const parentOfY = sessionsDb.getSessionById('session-y')?.parent_session_id;
    assert.ok(
      !(parentOfX === 'session-y' && parentOfY === 'session-x'),
      'no two-session cycle may be persisted',
    );
  });
});
