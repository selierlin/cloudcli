import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { resolveSessionTitleGenerationCwd } from '@/shared/utils.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => nextHomeDir;
  return () => {
    (os as unknown as { homedir: () => string }).homedir = original;
  };
};

async function withIsolatedEnvironment(
  runTest: (homeDir: string) => void | Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-session-sync-'));
  const databasePath = path.join(tempDirectory, 'auth.db');
  const restoreHomeDir = patchHomeDir(tempDirectory);

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest(tempDirectory);
  } finally {
    closeConnection();
    restoreHomeDir();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

async function writeSessionFile(
  homeDir: string,
  sessionId: string,
  events: unknown[],
): Promise<void> {
  const dir = path.join(homeDir, '.claude', 'projects', sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${sessionId}.jsonl`),
    events.map((event) => JSON.stringify(event)).join('\n'),
  );
}

const makeUserMessage = (sessionId: string, cwd: string, text: string) => ({
  type: 'user',
  sessionId,
  cwd,
  message: { role: 'user', content: text },
});

const makeAssistantMessage = (sessionId: string, cwd: string, text: string) => ({
  type: 'assistant',
  sessionId,
  cwd,
  message: { role: 'assistant', content: text },
});

const makeAiTitle = (sessionId: string, cwd: string, title: string) => ({
  type: 'ai-title',
  sessionId,
  cwd,
  aiTitle: title,
});

const makeCustomTitle = (sessionId: string, cwd: string, title: string) => ({
  type: 'custom-title',
  sessionId,
  cwd,
  customTitle: title,
});

const readCustomName = (sessionId: string): string | null =>
  sessionsDb.getSessionByProviderSessionId(sessionId)?.custom_name ?? null;

const readSession = (sessionId: string) =>
  sessionsDb.getSessionByProviderSessionId(sessionId)
    ?? sessionsDb.getSessionById(sessionId);

test('skips transcripts written by the session title generator', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-title-generation';
    const cwd = resolveSessionTitleGenerationCwd();
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'Write a title for this conversation.'),
      makeAssistantMessage(sessionId, cwd, 'Draft title'),
    ]);

    const processed = await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(processed, 0);
    assert.equal(sessionsDb.getSessionByProviderSessionId(sessionId), null);
  });
});

test('uses the first user prompt when no title metadata exists', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-first-prompt';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'How do I sort an array in JavaScript?'),
      makeAssistantMessage(sessionId, cwd, 'Use Array.prototype.sort().'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(readCustomName(sessionId), 'How do I sort an array in JavaScript?');
  });
});

test('prefers ai-title metadata over the first user prompt', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-ai-title';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'How do I sort an array in JavaScript?'),
      makeAssistantMessage(sessionId, cwd, 'Use Array.prototype.sort().'),
      makeAiTitle(sessionId, cwd, 'Sorting arrays'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(readCustomName(sessionId), 'Sorting arrays');
    assert.equal(readSession(sessionId)?.name_source, 'claude_ai_title');
  });
});

test('prefers ai-title metadata over the history.jsonl display prompt', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-ai-title-vs-history';
    const cwd = path.join(homeDir, 'project');
    await mkdir(path.join(homeDir, '.claude'), { recursive: true });
    await writeFile(
      path.join(homeDir, '.claude', 'history.jsonl'),
      `${JSON.stringify({ sessionId, display: 'Delete operation prompt' })}\n`
    );
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'Delete operation prompt'),
      makeAssistantMessage(sessionId, cwd, 'ok'),
      makeAiTitle(sessionId, cwd, 'Uncommitted changes'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(readCustomName(sessionId), 'Uncommitted changes');
    assert.equal(readSession(sessionId)?.name_source, 'claude_ai_title');
  });
});

test('a manually renamed app session keeps its title and source', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-manual-rename';
    const appSessionId = 'app-manual-rename';
    const cwd = path.join(homeDir, 'project');
    const filePath = path.join(homeDir, '.claude', 'projects', sessionId, `${sessionId}.jsonl`);

    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'Original prompt'),
      makeAssistantMessage(sessionId, cwd, 'ok'),
      makeAiTitle(sessionId, cwd, 'Generated title'),
    ]);
    sessionsDb.createAppSession(appSessionId, 'claude', cwd, 'Original prompt');
    sessionsDb.updateSessionCustomName(appSessionId, 'My manual title', 'manual_rename');
    sessionsDb.assignProviderSessionId(appSessionId, sessionId);

    await new ClaudeSessionSynchronizer().synchronizeFile(filePath);

    assert.equal(readSession(appSessionId)?.custom_name, 'My manual title');
    assert.equal(readSession(appSessionId)?.name_source, 'manual_rename');
  });
});

test('an app-created initial-message title can be upgraded to ai-title', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-initial-upgrade';
    const appSessionId = 'app-initial-upgrade';
    const cwd = path.join(homeDir, 'project');
    const filePath = path.join(homeDir, '.claude', 'projects', sessionId, `${sessionId}.jsonl`);

    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'Original prompt'),
      makeAssistantMessage(sessionId, cwd, 'ok'),
      makeAiTitle(sessionId, cwd, 'Generated title'),
    ]);
    sessionsDb.createAppSession(appSessionId, 'claude', cwd, 'Original prompt');
    sessionsDb.assignProviderSessionId(appSessionId, sessionId);

    await new ClaudeSessionSynchronizer().synchronizeFile(filePath);

    assert.equal(readSession(appSessionId)?.custom_name, 'Generated title');
    assert.equal(readSession(appSessionId)?.name_source, 'claude_ai_title');
  });
});

test('a Claude custom-title is preferred and recorded as provider rename', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-custom-title';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'Original prompt'),
      makeAssistantMessage(sessionId, cwd, 'ok'),
      makeAiTitle(sessionId, cwd, 'Generated title'),
      makeCustomTitle(sessionId, cwd, 'CLI renamed title'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(readCustomName(sessionId), 'CLI renamed title');
    assert.equal(readSession(sessionId)?.name_source, 'claude_custom_title');
  });
});

test('skips a leading slash command and uses the next real prompt', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-slash';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, '/clear'),
      makeAssistantMessage(sessionId, cwd, 'ok'),
      makeUserMessage(sessionId, cwd, 'Explain promises in JS'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(readCustomName(sessionId), 'Explain promises in JS');
  });
});

test('falls back to Untitled when no usable prompt exists', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-untitled';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, '/clear'),
      makeAssistantMessage(sessionId, cwd, 'ok'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(readCustomName(sessionId), 'Untitled Claude Session');
  });
});

test('skips a transcript the session was edited away from', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-superseded';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      makeUserMessage(sessionId, cwd, 'first prompt'),
      makeAssistantMessage(sessionId, cwd, 'reply'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();
    assert.ok(readCustomName(sessionId));

    // Editing the first prompt moves the live session onto a brand-new
    // transcript; the abandoned one is marked superseded. Re-indexing it would
    // add a second sidebar entry for the version the user edited away from.
    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: sessionId,
      provider: 'claude',
      sessionId,
      jsonlPath: null,
    });

    const processed = await new ClaudeSessionSynchronizer().synchronize();
    assert.equal(processed, 0);
    assert.equal(readSession(sessionId)?.custom_name, 'first prompt');
  });
});

const withTimestamp = <T extends object>(event: T, timestamp: string): T & { timestamp: string } =>
  ({ ...event, timestamp });

test('records the newest main-line conversation timestamp as the content fingerprint', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-fingerprint';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      withTimestamp(makeUserMessage(sessionId, cwd, 'hi'), '2026-01-01T10:00:00.000Z'),
      withTimestamp(makeAssistantMessage(sessionId, cwd, 'hello'), '2026-01-01T10:00:05.000Z'),
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(
      sessionsDb.getSessionContentUpdatedAt(sessionId, 'claude'),
      '2026-01-01T10:00:05.000Z',
    );
  });
});

test('a bare touch that leaves the conversation unchanged reports a metadata-only change', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-touch';
    const cwd = path.join(homeDir, 'project');
    const filePath = path.join(homeDir, '.claude', 'projects', sessionId, `${sessionId}.jsonl`);
    const events = () => [
      withTimestamp(makeUserMessage(sessionId, cwd, 'hi'), '2026-01-01T10:00:00.000Z'),
      withTimestamp(makeAssistantMessage(sessionId, cwd, 'hello'), '2026-01-01T10:00:05.000Z'),
    ];

    await writeSessionFile(homeDir, sessionId, events());
    const first = await new ClaudeSessionSynchronizer().synchronizeFileDetailed(filePath);
    assert.equal(first.sessionId, sessionId);
    assert.equal(first.contentChanged, false, 'no baseline means metadata, not content');

    // Rewriting identical bytes bumps the file's mtime but not the conversation.
    await writeSessionFile(homeDir, sessionId, events());
    const second = await new ClaudeSessionSynchronizer().synchronizeFileDetailed(filePath);
    assert.equal(second.contentChanged, false, 'an unchanged conversation is not content');
  });
});

test('appending a main-line turn reports a content change', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-append';
    const cwd = path.join(homeDir, 'project');
    const filePath = path.join(homeDir, '.claude', 'projects', sessionId, `${sessionId}.jsonl`);

    await writeSessionFile(homeDir, sessionId, [
      withTimestamp(makeUserMessage(sessionId, cwd, 'hi'), '2026-01-01T10:00:00.000Z'),
      withTimestamp(makeAssistantMessage(sessionId, cwd, 'hello'), '2026-01-01T10:00:05.000Z'),
    ]);
    await new ClaudeSessionSynchronizer().synchronizeFileDetailed(filePath);

    await writeSessionFile(homeDir, sessionId, [
      withTimestamp(makeUserMessage(sessionId, cwd, 'hi'), '2026-01-01T10:00:00.000Z'),
      withTimestamp(makeAssistantMessage(sessionId, cwd, 'hello'), '2026-01-01T10:00:05.000Z'),
      withTimestamp(makeUserMessage(sessionId, cwd, 'more'), '2026-01-01T10:01:00.000Z'),
      withTimestamp(makeAssistantMessage(sessionId, cwd, 'reply'), '2026-01-01T10:01:02.000Z'),
    ]);
    const second = await new ClaudeSessionSynchronizer().synchronizeFileDetailed(filePath);
    assert.equal(second.contentChanged, true);
  });
});

test('a subagent sidechain turn does not move the content fingerprint', async () => {
  await withIsolatedEnvironment(async (homeDir) => {
    const sessionId = 'sess-sidechain';
    const cwd = path.join(homeDir, 'project');
    await writeSessionFile(homeDir, sessionId, [
      withTimestamp(makeUserMessage(sessionId, cwd, 'hi'), '2026-01-01T10:00:00.000Z'),
      withTimestamp(makeAssistantMessage(sessionId, cwd, 'hello'), '2026-01-01T10:00:05.000Z'),
      { ...withTimestamp(makeAssistantMessage(sessionId, cwd, 'sub'), '2026-01-01T11:00:00.000Z'), isSidechain: true },
    ]);

    await new ClaudeSessionSynchronizer().synchronize();

    assert.equal(
      sessionsDb.getSessionContentUpdatedAt(sessionId, 'claude'),
      '2026-01-01T10:00:05.000Z',
      'a subagent line must not advance the session watermark',
    );
  });
});
