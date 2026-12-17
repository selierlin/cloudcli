import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { AntigravitySessionSynchronizer } from '@/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.js';

/** Points the global sessions store at a throwaway database for one test. */
async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-provider-db-'));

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
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

/** Builds a `~/.gemini` stand-in whose summary database holds the given rows. */
function createGeminiHome(
  rows: Array<{
    id: string;
    preview: string;
    workspace?: string;
    parent?: string;
    depth?: number;
    modified?: string;
    steps?: number;
  }>,
): { home: string; conversationsDir: string; summariesPath: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-gemini-'));
  const cliDir = path.join(home, 'antigravity-cli');
  const conversationsDir = path.join(cliDir, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });

  const summariesPath = path.join(cliDir, 'conversation_summaries.db');
  const db = new Database(summariesPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      battle_id TEXT NOT NULL DEFAULT '',
      winning_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_user_input_time DATETIME NOT NULL,
      last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
      app_data_dir TEXT NOT NULL DEFAULT '',
      raw_summary BLOB,
      group_id TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE conversations_fts (
      conversation_id UNINDEXED,
      title,
      workspace
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    );
  `);

  const insert = db.prepare(`
    INSERT INTO conversation_summaries
      (conversation_id, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, last_user_input_time)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    const modified = row.modified ?? '2026-12-17 03:30:42.269665+00:00';
    const workspace = row.workspace ? JSON.stringify([`file://${row.workspace}`]) : '[]';
    // A real conversation always has at least one step; the default keeps
    // every existing fixture a live conversation.
    insert.run(row.id, row.preview, row.steps ?? 3, modified, workspace, row.parent ?? '', row.depth ?? 0, modified);
    fs.writeFileSync(path.join(conversationsDir, `${row.id}.db`), '');
    db.prepare('INSERT INTO conversations_fts (conversation_id, title, workspace) VALUES (?, ?, ?)')
      .run(row.id, row.preview, workspace);
    if (row.parent) {
      db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)')
        .run(row.id, row.parent);
    }
  }
  db.close();

  return { home, conversationsDir, summariesPath };
}

async function withGeminiHome<T>(
  rows: Parameters<typeof createGeminiHome>[0],
  runTest: (paths: ReturnType<typeof createGeminiHome>) => Promise<T>,
): Promise<void> {
  const previousGeminiDir = process.env.GEMINI_DIR;
  const paths = createGeminiHome(rows);
  process.env.GEMINI_DIR = paths.home;
  try {
    await runTest(paths);
  } finally {
    if (previousGeminiDir === undefined) {
      delete process.env.GEMINI_DIR;
    } else {
      process.env.GEMINI_DIR = previousGeminiDir;
    }
    fs.rmSync(paths.home, { recursive: true, force: true });
  }
}

test('synchronizing indexes top-level conversations and skips nested ones', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withGeminiHome(
      [
        { id: 'conv-top', preview: '  refactor   the parser ', workspace: '/tmp/project-a' },
        { id: 'conv-child', preview: 'sub-agent work', workspace: '/tmp/project-a', parent: 'conv-top', depth: 1 },
        { id: 'conv-nested', preview: 'depth only', workspace: '/tmp/project-a', depth: 2 },
      ],
      async ({ conversationsDir }) => {
        const processed = await new AntigravitySessionSynchronizer().synchronize();

        assert.equal(processed, 1);
        const rows = sessionsDb.getAllSessions().filter((row) => row.provider === 'antigravity');
        assert.deepEqual(rows.map((row) => row.provider_session_id), ['conv-top']);
        const [row] = rows;
        assert.equal(row?.project_path, '/tmp/project-a');
        // `preview` is the only name the CLI writes; whitespace is collapsed.
        assert.equal(row?.custom_name, 'refactor the parser');
        assert.equal(row?.name_source, 'provider_title');
        // The store path is what a permanent delete unlinks.
        assert.equal(row?.jsonl_path, path.join(conversationsDir, 'conv-top.db'));
        assert.equal(row?.created_at, '2026-12-17T03:30:42.269Z');
      },
    );
  });
});

test('a conversation without a workspace file URI falls back to the process cwd', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withGeminiHome([{ id: 'conv-no-workspace', preview: 'hello' }], async () => {
      await new AntigravitySessionSynchronizer().synchronize();

      const [row] = sessionsDb.getAllSessions().filter((row) => row.provider === 'antigravity');
      assert.equal(row?.project_path, process.cwd());
      assert.equal(row?.custom_name, 'hello');
    });
  });
});

test('an empty preview still yields a named session', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withGeminiHome([{ id: 'conv-empty', preview: '   ', workspace: '/tmp/project-b' }], async () => {
      await new AntigravitySessionSynchronizer().synchronize();

      const [row] = sessionsDb.getAllSessions().filter((row) => row.provider === 'antigravity');
      assert.equal(row?.custom_name, 'Untitled Antigravity Session');
    });
  });
});

test('an empty conversation the CLI opened before its first prompt is not indexed', { concurrency: false }, async () => {
  // `session/new` persists the store and its summary row before any step lands:
  // no preview, `step_count` 0, and `last_modified_time` written as year 1.
  // Indexing those filled the sidebar with identical untitled rows dated 0001.
  await withIsolatedDatabase(async () => {
    await withGeminiHome(
      [
        { id: 'conv-live', preview: 'real work', workspace: '/tmp/project-f' },
        { id: 'conv-empty', preview: '', workspace: '/tmp/project-f', steps: 0, modified: '0001-01-01 00:00:00+00:00' },
      ],
      async () => {
        const processed = await new AntigravitySessionSynchronizer().synchronize();

        assert.equal(processed, 1);
        assert.deepEqual(
          sessionsDb.getAllSessions().filter((row) => row.provider === 'antigravity').map((row) => row.provider_session_id),
          ['conv-live'],
        );
      },
    );
  });
});

test('an incremental scan sees conversations from the cursor day', { concurrency: false }, async () => {
  // The CLI writes `2026-12-17 03:30:42.269665+00:00` while the cursor is an
  // ISO string. SQLite compared those as strings, where the space at index 10
  // sorts before `T`, so every row from the cursor's own day looked older than
  // the cursor and a post-startup scan indexed nothing.
  await withIsolatedDatabase(async () => {
    const modified = '2026-12-17 03:30:42.269665+00:00';
    await withGeminiHome([{ id: 'conv-incremental', preview: 'incremental', workspace: '/tmp/project-g', modified }], async () => {
      const synchronizer = new AntigravitySessionSynchronizer();
      // A cursor a few minutes before the row, on the same calendar day.
      const cursor = new Date(Date.parse('2026-12-17T03:00:00.000Z'));

      assert.equal(await synchronizer.synchronize(cursor), 1);
      assert.equal(
        sessionsDb.getAllSessions().filter((row) => row.provider === 'antigravity').length,
        1,
      );
    });
  });
});

test('an incremental scan still excludes conversations older than the cursor', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withGeminiHome(
      [{ id: 'conv-old', preview: 'old', workspace: '/tmp/project-h', modified: '2026-12-16 03:00:00.000000+00:00' }],
      async () => {
        const cursor = new Date(Date.parse('2026-12-17T00:00:00.000Z'));

        assert.equal(await new AntigravitySessionSynchronizer().synchronize(cursor), 0);
        assert.deepEqual(sessionsDb.getAllSessions().filter((row) => row.provider === 'antigravity'), []);
      },
    );
  });
});

test('a missing summary database reads as no conversations', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const previousGeminiDir = process.env.GEMINI_DIR;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-empty-'));
    process.env.GEMINI_DIR = home;
    try {
      assert.equal(await new AntigravitySessionSynchronizer().synchronize(), 0);
    } finally {
      if (previousGeminiDir === undefined) {
        delete process.env.GEMINI_DIR;
      } else {
        process.env.GEMINI_DIR = previousGeminiDir;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test('synchronizeFile picks the conversation a watcher event names', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withGeminiHome(
      [
        { id: '11111111-1111-4111-8111-111111111111', preview: 'first', workspace: '/tmp/project-c' },
        { id: '22222222-2222-4222-8222-222222222222', preview: 'second', workspace: '/tmp/project-c' },
      ],
      async ({ conversationsDir }) => {
        const synchronizer = new AntigravitySessionSynchronizer();

        assert.equal(
          await synchronizer.synchronizeFile(path.join(conversationsDir, '22222222-2222-4222-8222-222222222222.db-wal')),
          '22222222-2222-4222-8222-222222222222',
        );
        assert.deepEqual(
          sessionsDb.getAllSessions().filter((row) => row.provider === 'antigravity').map((row) => row.provider_session_id),
          ['22222222-2222-4222-8222-222222222222'],
        );
        // A summary-database write rescan resyncs the rows touched recently.
        assert.equal(await synchronizer.synchronizeFile(path.join(conversationsDir, '..', 'conversation_summaries.db')), null);
      },
    );
  });
});

test('deleting a conversation removes its store and its index rows', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    await withGeminiHome([{ id: 'conv-delete', preview: 'bye', workspace: '/tmp/project-d' }], async ({ conversationsDir, summariesPath }) => {
      const synchronizer = new AntigravitySessionSynchronizer();
      await synchronizer.synchronize();
      const storePath = path.join(conversationsDir, 'conv-delete.db');
      fs.writeFileSync(`${storePath}-wal`, '');
      fs.writeFileSync(`${storePath}-shm`, '');

      await synchronizer.deleteProviderSession('conv-delete');

      for (const filePath of [storePath, `${storePath}-wal`, `${storePath}-shm`]) {
        assert.equal(fs.existsSync(filePath), false, `${filePath} should be removed`);
      }

      const db = new Database(summariesPath, { readonly: true });
      try {
        const counts = {
          summaries: (db.prepare('SELECT COUNT(*) AS count FROM conversation_summaries').get() as { count: number }).count,
          fts: (db.prepare('SELECT COUNT(*) AS count FROM conversations_fts').get() as { count: number }).count,
          parents: (db.prepare('SELECT COUNT(*) AS count FROM conversation_parents').get() as { count: number }).count,
        };
        assert.deepEqual(counts, { summaries: 0, fts: 0, parents: 0 });
      } finally {
        db.close();
      }
    });
  });
});

test('resolveTranscriptPath names the conversation store only when it exists', { concurrency: false }, async () => {
  await withGeminiHome([{ id: 'conv-resolve', preview: 'x', workspace: '/tmp/project-e' }], async ({ conversationsDir }) => {
    const synchronizer = new AntigravitySessionSynchronizer();

    assert.equal(await synchronizer.resolveTranscriptPath('conv-resolve'), path.join(conversationsDir, 'conv-resolve.db'));
    assert.equal(await synchronizer.resolveTranscriptPath('conv-missing'), null);
  });
});
