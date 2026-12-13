import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  setTraecliHomeDirForTests,
  TraecliProviderModels,
} from '@/modules/providers/list/traecli/traecli-models.provider.js';

/** Points the global sessions store at a throwaway database for one test. */
async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-models-db-'));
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

test('getCurrentActiveModel maps the app session id to its TRAE thread model', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-models-home-'));
  const stateDir = path.join(home, 'cli');
  fs.mkdirSync(stateDir, { recursive: true });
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
  db.prepare(`INSERT INTO threads (id, rollout_path, cwd, model) VALUES (?, ?, ?, ?)`)
    .run('thread-1', path.join(stateDir, 'rollout.jsonl'), '/tmp/project', 'DeepSeek-V4.1-Flash');
  db.close();

  setTraecliHomeDirForTests(home);
  try {
    await withIsolatedDatabase(async () => {
      // The adapter is handed the app-facing session id, not the thread id.
      const appSessionId = sessionsDb.createSession('thread-1', 'traecli', '/tmp/project', 'Trae Thread');

      const activeModel = await new TraecliProviderModels().getCurrentActiveModel(appSessionId);
      assert.deepEqual(activeModel, { model: 'DeepSeek-V4.1-Flash' });
    });
  } finally {
    setTraecliHomeDirForTests(null);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
