#!/usr/bin/env node
/**
 * Mints a bearer token for the local CloudCLI user and writes it to a
 * 0600 file, so an agent-driven browser session can be signed in without a
 * password ever passing through a transcript.
 *
 * The browser MCP runs headless and only knows form/click/key tools, so it
 * cannot type a password the way a human would, and a stored browser profile
 * stops working once the 7-day token expires. `browser_create_session` reads
 * this file by path and seeds `localStorage['auth-token']` before the first
 * navigation — the token string itself never has to be printed.
 *
 * Usage:
 *   node scripts/mint-auth-token.mjs                  # write the default file
 *   node scripts/mint-auth-token.mjs --out <path>     # write elsewhere
 *   node scripts/mint-auth-token.mjs --stdout         # print it (pipes, manual tests)
 */

import crypto from 'node:crypto';
import { readFile, mkdir, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken');

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const applicationRoot = path.resolve(scriptDirectory, '..');
const DEFAULT_TOKEN_PATH = path.join(os.homedir(), '.cloudcli', 'browser-use', 'auth-token');
// Same lifetime the server signs with (server/modules/auth/auth.middleware.ts).
const TOKEN_TTL = '7d';
/**
 * The device these tokens belong to. Tokens are bound to a row in
 * `auth_devices` (the server rejects a token whose device is missing or
 * revoked), so a fixed id gives the browser-use profile one revocable entry in
 * the device list instead of a new one on every mint.
 */
const DEVICE_ID = 'browser-use-agent';
const DEVICE_NAME = 'Agent browser';

function readOption(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

async function readDatabasePathFromEnvFile() {
  try {
    const contents = await readFile(path.join(applicationRoot, '.env'), 'utf8');
    const line = contents.split('\n').find((candidate) => candidate.trim().startsWith('DATABASE_PATH='));
    return line ? line.slice(line.indexOf('=') + 1).trim() : null;
  } catch {
    return null;
  }
}

async function resolveDatabasePath() {
  if (process.env.DATABASE_PATH) {
    return process.env.DATABASE_PATH;
  }
  const configuredPath = await readDatabasePathFromEnvFile();
  return configuredPath || path.join(os.homedir(), '.cloudcli', 'auth.db');
}

function maskToken(token) {
  return `${token.slice(0, 12)}…${token.slice(-6)}`;
}

// Mirrors server/shared/secrets.ts: stored secrets are AES-256-GCM ciphertexts
// prefixed with `enc:v1:`; plaintext rows from before the migration pass through.
const CIPHERTEXT_PREFIX = 'enc:v1:';
const MASTER_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

function parseMasterKey(raw, source) {
  const trimmed = raw.trim();
  if (!MASTER_KEY_PATTERN.test(trimmed)) {
    throw new Error(`Master key at ${source} must be 64 hex characters (32 bytes).`);
  }
  return Buffer.from(trimmed, 'hex');
}

async function readMasterKey() {
  const inline = process.env.CLOUDCLI_MASTER_KEY;
  if (inline) {
    return parseMasterKey(inline, 'CLOUDCLI_MASTER_KEY');
  }
  const keyPath = process.env.CLOUDCLI_MASTER_KEY_FILE
    || path.join(os.homedir(), '.cloudcli', 'master.key');
  let raw;
  try {
    raw = await readFile(keyPath, 'utf8');
  } catch {
    throw new Error(
      `Master key file not found at ${keyPath}. Create it with 64 hex characters, or set CLOUDCLI_MASTER_KEY.`,
    );
  }
  return parseMasterKey(raw, keyPath);
}

async function decryptSecret(stored) {
  if (!stored.startsWith(CIPHERTEXT_PREFIX)) {
    return stored;
  }
  const [ivB64, tagB64, ciphertextB64] = stored.slice(CIPHERTEXT_PREFIX.length).split(':');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    await readMasterKey(),
    Buffer.from(ivB64, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

async function main() {
  const databasePath = await resolveDatabasePath();
  // Writable: the minted token needs its device row to exist and be active.
  const database = new Database(databasePath, { fileMustExist: true });
  let storedSecret;
  let user;
  try {
    storedSecret = database.prepare('SELECT value FROM app_config WHERE key = ?').get('jwt_secret')?.value;
    user = database
      .prepare('SELECT id, username, credential_revision FROM users WHERE is_active = 1 LIMIT 1')
      .get();
    if (user) {
      const hasDeviceTable = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_devices'")
        .get();
      if (!hasDeviceTable) {
        throw new Error(
          `No auth_devices table in ${databasePath}. Start CloudCLI once so it migrates the schema.`,
        );
      }
      // Same upsert as the server's device registry: a re-mint re-activates the
      // row (revoking it in the UI then blocks the next mint until this runs).
      database.prepare(`
        INSERT INTO auth_devices (id, user_id, name, platform)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          last_seen_at = CURRENT_TIMESTAMP,
          revoked_at = NULL
        WHERE auth_devices.user_id = excluded.user_id
      `).run(DEVICE_ID, user.id, DEVICE_NAME, 'browser-use');
    }
  } finally {
    database.close();
  }

  if (!user) {
    throw new Error(`No active user in ${databasePath}. Complete the setup screen first.`);
  }

  // The server prefers JWT_SECRET over the stored value and verifies against the
  // decrypted secret; mirror both so a minted token passes the same checks.
  let secret = process.env.JWT_SECRET;
  if (!secret) {
    if (!storedSecret) {
      throw new Error(`No jwt_secret in ${databasePath}. Start CloudCLI once so it creates one.`);
    }
    secret = await decryptSecret(storedSecret);
  }

  const token = jwt.sign(
    {
      userId: user.id,
      username: user.username,
      rev: Number(user.credential_revision ?? 1),
      did: DEVICE_ID,
    },
    secret,
    { expiresIn: TOKEN_TTL },
  );
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  if (process.argv.includes('--stdout')) {
    console.log(token);
    return;
  }

  const outputPath = path.resolve(readOption('--out') || DEFAULT_TOKEN_PATH);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, token, { mode: 0o600 });
  // writeFile only applies `mode` when it creates the file; keep old copies private too.
  await chmod(outputPath, 0o600);

  console.log(`user:    ${user.username} (id ${user.id})`);
  console.log(`expires: ${expiresAt}`);
  console.log(`token:   ${maskToken(token)}`);
  console.log(`written: ${outputPath}`);
  console.log('Start a browser session with authTokenFile pointing at that path.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
