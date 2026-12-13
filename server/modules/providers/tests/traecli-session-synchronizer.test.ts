import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  TraecliSessionSynchronizer,
} from '@/modules/providers/list/traecli/traecli-session-synchronizer.provider.js';
import { setTraecliHomeDirForTests } from '@/modules/providers/list/traecli/traecli-models.provider.js';

/** Points the global sessions store at a throwaway database for one test. */
async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-provider-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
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

test('deleting a thread tolerates a store without the thread_goals table', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-delete-'));
  const stateDir = path.join(home, 'cli');
  fs.mkdirSync(stateDir, { recursive: true });
  const rolloutPath = path.join(stateDir, 'rollout.jsonl');
  fs.writeFileSync(rolloutPath, '{"type":"session_meta"}\n');
  // TRAE CLI leaves these next to every rollout; the `.artifacts` directory
  // replaces the rollout's `.jsonl` extension instead of appending to it.
  const artifactsPath = rolloutPath.replace(/\.jsonl$/, '.artifacts');
  const lockPath = `${rolloutPath}.lock`;
  fs.mkdirSync(artifactsPath);
  fs.writeFileSync(path.join(artifactsPath, 'note.txt'), 'artifact');
  fs.writeFileSync(lockPath, '');

  const db = new Database(path.join(stateDir, 'state_5.sqlite'));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      name TEXT,
      first_user_message TEXT NOT NULL DEFAULT '',
      model TEXT,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL PRIMARY KEY,
      status TEXT NOT NULL
    );
  `);
  db.prepare(`INSERT INTO threads (id, rollout_path, cwd) VALUES (?, ?, ?)`)
    .run('thread-1', rolloutPath, '/tmp');
  db.prepare(`INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, 'completed')`)
    .run('thread-1', 'child-1');
  db.close();

  setTraecliHomeDirForTests(home);
  try {
    const synchronizer = new TraecliSessionSynchronizer();
    await synchronizer.deleteProviderSession('thread-1');

    const verify = new Database(path.join(stateDir, 'state_5.sqlite'), { readonly: true });
    try {
      assert.equal((verify.prepare('SELECT COUNT(*) AS count FROM threads').get() as { count: number }).count, 0);
      assert.equal((verify.prepare('SELECT COUNT(*) AS count FROM thread_spawn_edges').get() as { count: number }).count, 0);
    } finally {
      verify.close();
    }
    assert.equal(fs.existsSync(rolloutPath), false);
    assert.equal(fs.existsSync(artifactsPath), false);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    setTraecliHomeDirForTests(null);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a slash-command-only thread gets its title from the rollout input', { concurrency: false }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-title-'));
  const stateDir = path.join(home, 'cli');
  fs.mkdirSync(stateDir, { recursive: true });
  const rolloutPath = path.join(stateDir, 'rollout.jsonl');
  // TRAE CLI leaves title and first_user_message empty for a slash command.
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({
      timestamp: '2026-12-13T10:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<skill>\n<command-name>/probe-skill</command-name>\n<path>/tmp/SKILL.md</path>\n# body\n</skill>' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-13T10:00:01.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    }),
  ].join('\n'));

  const db = new Database(path.join(stateDir, 'state_5.sqlite'));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      name TEXT,
      first_user_message TEXT NOT NULL DEFAULT '',
      model TEXT,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      archived INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare(`INSERT INTO threads (id, rollout_path, cwd, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?)`)
    .run('thread-1', rolloutPath, '/tmp', 1_766_000_000_000, 1_766_000_001_000);
  db.close();

  setTraecliHomeDirForTests(home);
  try {
    await withIsolatedDatabase(async () => {
      const processed = await new TraecliSessionSynchronizer().synchronize();

      assert.equal(processed, 1);
      const indexed = sessionsDb.getSessionById('thread-1');
      assert.equal(indexed?.provider, 'traecli');
      assert.equal(indexed?.custom_name, '/probe-skill');
      assert.equal(indexed?.content_updated_at, '2026-12-13T10:00:01.000Z');
    });
  } finally {
    setTraecliHomeDirForTests(null);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
