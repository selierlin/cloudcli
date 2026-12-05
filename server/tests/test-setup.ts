/**
 * Gives every server test process its own schema-complete SQLite database.
 *
 * Server startup normally calls `initializeDatabase()`; tests import the
 * repositories directly, so without this bootstrap they would open (and
 * mutate) the developer's real `~/.cloudcli/auth.db`, and a database that
 * predates a migration would fail queries on the new columns.
 *
 * `npm test` loads this with `--import`, so it runs once per test file process.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initializeDatabase } from '@/modules/database/init-db.js';

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-test-db-'));
process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');

process.on('exit', () => {
  fs.rmSync(tempDirectory, { recursive: true, force: true });
});

await initializeDatabase();
