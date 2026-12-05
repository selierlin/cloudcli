#!/usr/bin/env node
/**
 * Copies the SQLite database to ~/.cloudcli/backups with a timestamp.
 *
 * Run this before the first start after upgrading to encrypted storage: the
 * encryption migration rewrites credential columns in place, and a backup is
 * the only way back if the wrong key is supplied.
 *
 * Source resolution: DATABASE_PATH, else ~/.cloudcli/auth.db.
 * Destination directory: CLOUDCLI_BACKUP_DIR, else ~/.cloudcli/backups.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

const sourcePath = process.env.DATABASE_PATH || path.join(os.homedir(), '.cloudcli', 'auth.db');

if (!fs.existsSync(sourcePath)) {
  console.error(`Database not found at ${sourcePath}.`);
  console.error('Set DATABASE_PATH if the database lives elsewhere.');
  process.exit(1);
}

const backupDirectory = process.env.CLOUDCLI_BACKUP_DIR
  || path.join(os.homedir(), '.cloudcli', 'backups');
fs.mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });

const timestamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
const destinationPath = path.join(backupDirectory, `auth-${timestamp}.db`);

const db = new Database(sourcePath, { readonly: true });
try {
  await db.backup(destinationPath);
} finally {
  db.close();
}

console.log(`Database backed up to ${destinationPath}`);
console.log('Restore by stopping CloudCLI and copying this file back over the live database.');
