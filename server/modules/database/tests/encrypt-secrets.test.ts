import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { decryptSecret, resetSecretsCacheForTests } from '@/shared/secrets.js';

import { encryptExistingSecrets } from '../encrypt-secrets.js';

const KEY = 'ab'.repeat(32);

async function withDatabase(run: (db: Database.Database) => void): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'encrypt-secrets-'));
  const db = new Database(path.join(directory, 'auth.db'));

  try {
    db.exec(`
      CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE api_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        api_key TEXT UNIQUE NOT NULL,
        api_key_hash TEXT,
        key_prefix TEXT
      );
      CREATE TABLE notification_channel_endpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        channel TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        endpoint_id_hash TEXT,
        label TEXT,
        metadata_json TEXT,
        enabled BOOLEAN DEFAULT 1
      );
    `);
    run(db);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('encrypts stored secrets and fills the API key lookup columns', async () => {
  process.env.CLOUDCLI_MASTER_KEY = KEY;
  resetSecretsCacheForTests();

  await withDatabase((db) => {
    db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?)').run('jwt_secret', 'plain-jwt');
    db.prepare('INSERT INTO api_keys (api_key) VALUES (?)').run('ck_plain_key');

    encryptExistingSecrets(db);

    const config = db.prepare("SELECT value FROM app_config WHERE key = 'jwt_secret'").get() as {
      value: string;
    };
    assert.match(config.value, /^enc:v1:/);
    assert.equal(decryptSecret(config.value), 'plain-jwt');

    const apiKey = db.prepare('SELECT api_key, api_key_hash, key_prefix FROM api_keys').get() as {
      api_key: string;
      api_key_hash: string;
      key_prefix: string;
    };
    assert.match(apiKey.api_key, /^enc:v1:/);
    assert.equal(decryptSecret(apiKey.api_key), 'ck_plain_key');
    assert.equal(apiKey.key_prefix, 'ck_plain_k');
    assert.match(apiKey.api_key_hash, /^[0-9a-f]{64}$/);
  });
});

test('encrypts endpoint identifiers and metadata and fills the lookup hash', async () => {
  process.env.CLOUDCLI_MASTER_KEY = KEY;
  resetSecretsCacheForTests();

  const metadata = '{"url":"https://hooks.example.com/x","secret":"s3cret"}';

  await withDatabase((db) => {
    db.prepare(
      'INSERT INTO notification_channel_endpoints (user_id, channel, endpoint_id, metadata_json) VALUES (?, ?, ?, ?)'
    ).run(1, 'bark', 'device-key-1', metadata);

    encryptExistingSecrets(db);

    const row = db.prepare(
      'SELECT endpoint_id, endpoint_id_hash, metadata_json FROM notification_channel_endpoints'
    ).get() as { endpoint_id: string; endpoint_id_hash: string; metadata_json: string };

    assert.match(row.endpoint_id, /^enc:v1:/);
    assert.equal(decryptSecret(row.endpoint_id), 'device-key-1');
    assert.equal(row.endpoint_id_hash, crypto.createHash('sha256').update('device-key-1').digest('hex'));
    assert.match(row.metadata_json, /^enc:v1:/);
    assert.equal(decryptSecret(row.metadata_json), metadata);

    // A second start must leave the already-encrypted identifier untouched
    // (a fresh IV every boot would keep rewriting rows).
    encryptExistingSecrets(db);
    const again = db.prepare(
      'SELECT endpoint_id, endpoint_id_hash FROM notification_channel_endpoints'
    ).get() as { endpoint_id: string; endpoint_id_hash: string };
    assert.equal(again.endpoint_id, row.endpoint_id);
    assert.equal(again.endpoint_id_hash, row.endpoint_id_hash);
  });
});

test('is idempotent across repeated starts', async () => {
  process.env.CLOUDCLI_MASTER_KEY = KEY;
  resetSecretsCacheForTests();

  await withDatabase((db) => {
    db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?)').run('jwt_secret', 'plain-jwt');

    encryptExistingSecrets(db);
    const first = db.prepare("SELECT value FROM app_config WHERE key = 'jwt_secret'").get() as {
      value: string;
    };

    encryptExistingSecrets(db);
    const second = db.prepare("SELECT value FROM app_config WHERE key = 'jwt_secret'").get() as {
      value: string;
    };

    assert.equal(second.value, first.value);
  });
});
