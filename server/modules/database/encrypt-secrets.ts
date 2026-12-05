import crypto from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { decryptSecret, encryptSecret, isEncryptedSecret } from '@/shared/secrets.js';

/**
 * Encrypts secrets that predate application-level encryption.
 *
 * Runs on every start after schema migrations; values already carrying the
 * ciphertext prefix are skipped, so the pass is idempotent. It runs in one
 * transaction: a failure (missing or wrong master key) rolls everything back
 * and aborts startup rather than leaving a half-encrypted database.
 */

type SecretColumn = {
  table: string;
  idColumn: string;
  valueColumn: string;
};

const SECRET_COLUMNS: SecretColumn[] = [
  { table: 'app_config', idColumn: 'key', valueColumn: 'value' },
  { table: 'user_credentials', idColumn: 'id', valueColumn: 'credential_value' },
  { table: 'vapid_keys', idColumn: 'id', valueColumn: 'private_key' },
  { table: 'shared_transcripts', idColumn: 'share_id', valueColumn: 'token' },
  { table: 'mcp_servers', idColumn: 'id', valueColumn: 'server_config' },
  { table: 'push_subscriptions', idColumn: 'id', valueColumn: 'keys_p256dh' },
  { table: 'push_subscriptions', idColumn: 'id', valueColumn: 'keys_auth' },
  // Webhook URLs, their signing secrets, and Bark server settings live here.
  { table: 'notification_channel_endpoints', idColumn: 'id', valueColumn: 'metadata_json' },
];

type IdValueRow = { id: string | number; value: string | null };

function tableExists(db: Database, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  );
}

function tableColumns(db: Database, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function hashApiKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

/** Same derivation as the repository uses for endpoint identity lookups. */
function hashEndpointId(endpointId: string): string {
  return crypto.createHash('sha256').update(endpointId).digest('hex');
}

/**
 * Fills the lookup columns added so API keys can be validated without storing
 * the key in plaintext. Existing rows are decrypted first (plaintext rows pass
 * through unchanged) because the hash and prefix are derived from the key.
 */
function migrateApiKeys(db: Database): void {
  if (!tableExists(db, 'api_keys')) {
    return;
  }

  const columns = tableColumns(db, 'api_keys');
  if (!columns.has('api_key_hash') || !columns.has('key_prefix')) {
    return;
  }

  const rows = db
    .prepare('SELECT id, api_key, api_key_hash, key_prefix FROM api_keys')
    .all() as Array<{
      id: number;
      api_key: string;
      api_key_hash: string | null;
      key_prefix: string | null;
    }>;

  const update = db.prepare(
    'UPDATE api_keys SET api_key = ?, api_key_hash = ?, key_prefix = ? WHERE id = ?'
  );

  for (const row of rows) {
    const plain = decryptSecret(row.api_key);
    update.run(encryptSecret(plain), row.api_key_hash ?? hashApiKey(plain), row.key_prefix ?? plain.slice(0, 10), row.id);
  }
}

/**
 * Encrypts endpoint identifiers (Bark device keys) and fills their lookup
 * hashes. Already-encrypted rows with a hash are skipped so restarts do not
 * re-encrypt ciphertext under a fresh IV on every boot.
 */
function migrateNotificationChannelEndpoints(db: Database): void {
  if (!tableExists(db, 'notification_channel_endpoints')) {
    return;
  }

  const columns = tableColumns(db, 'notification_channel_endpoints');
  if (!columns.has('endpoint_id_hash')) {
    return;
  }

  const rows = db
    .prepare('SELECT id, endpoint_id, endpoint_id_hash FROM notification_channel_endpoints WHERE endpoint_id IS NOT NULL')
    .all() as Array<{ id: number; endpoint_id: string; endpoint_id_hash: string | null }>;

  const update = db.prepare(
    'UPDATE notification_channel_endpoints SET endpoint_id = ?, endpoint_id_hash = ? WHERE id = ?'
  );

  for (const row of rows) {
    const alreadyEncrypted = isEncryptedSecret(row.endpoint_id);
    if (alreadyEncrypted && row.endpoint_id_hash) {
      continue;
    }
    const plain = decryptSecret(row.endpoint_id);
    update.run(
      alreadyEncrypted ? row.endpoint_id : encryptSecret(plain),
      row.endpoint_id_hash ?? hashEndpointId(plain),
      row.id
    );
  }
}

export function encryptExistingSecrets(db: Database): void {
  let encrypted = 0;

  const run = db.transaction(() => {
    for (const { table, idColumn, valueColumn } of SECRET_COLUMNS) {
      if (!tableExists(db, table)) {
        continue;
      }

      const columns = tableColumns(db, table);
      if (!columns.has(idColumn) || !columns.has(valueColumn)) {
        continue;
      }

      const rows = db
        .prepare(`SELECT ${idColumn} AS id, ${valueColumn} AS value FROM ${table} WHERE ${valueColumn} IS NOT NULL`)
        .all() as IdValueRow[];

      if (rows.length === 0) {
        continue;
      }

      const update = db.prepare(`UPDATE ${table} SET ${valueColumn} = ? WHERE ${idColumn} = ?`);
      for (const row of rows) {
        if (typeof row.value !== 'string' || isEncryptedSecret(row.value)) {
          continue;
        }
        update.run(encryptSecret(row.value), row.id);
        encrypted += 1;
      }
    }

    migrateApiKeys(db);
    migrateNotificationChannelEndpoints(db);
  });

  run();

  if (encrypted > 0) {
    console.log(`Encrypted ${encrypted} stored secret value(s).`);
  }
}
