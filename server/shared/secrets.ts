import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Application-level encryption for secrets stored in SQLite.
 *
 * The master key is a 32-byte value, read once per process from
 * `CLOUDCLI_MASTER_KEY` (hex) or a file (default `~/.cloudcli/master.key`,
 * overridable with `CLOUDCLI_MASTER_KEY_FILE`). Values written through
 * `encryptSecret` are AES-256-GCM ciphertexts tagged with a version prefix;
 * `decryptSecret` also passes plaintext through so rows written before
 * encryption was introduced keep working during the one-time migration.
 */

const CIPHERTEXT_PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

let cachedKey: Buffer | null = null;

function masterKeyPath(): string {
  return process.env.CLOUDCLI_MASTER_KEY_FILE
    || path.join(os.homedir(), '.cloudcli', 'master.key');
}

function parseKey(raw: string, source: string): Buffer {
  const trimmed = raw.trim();
  if (!KEY_PATTERN.test(trimmed)) {
    throw new Error(`Master key at ${source} must be 64 hex characters (32 bytes).`);
  }
  return Buffer.from(trimmed, 'hex');
}

function getMasterKey(): Buffer {
  if (cachedKey) {
    return cachedKey;
  }

  const inline = process.env.CLOUDCLI_MASTER_KEY;
  if (inline) {
    cachedKey = parseKey(inline, 'CLOUDCLI_MASTER_KEY');
    return cachedKey;
  }

  const keyPath = masterKeyPath();
  if (!fs.existsSync(keyPath)) {
    throw new Error(
      `Master key file not found at ${keyPath}. ` +
        'Create it with 64 hex characters before starting, or restore a pre-encryption database backup.'
    );
  }

  cachedKey = parseKey(fs.readFileSync(keyPath, 'utf8'), keyPath);
  return cachedKey;
}

export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(CIPHERTEXT_PREFIX);
}

export function encryptSecret(plainText: string): string {
  if (isEncryptedSecret(plainText)) {
    return plainText;
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, getMasterKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${CIPHERTEXT_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptSecret(stored: string): string {
  if (!isEncryptedSecret(stored)) {
    return stored;
  }

  const [ivPart, tagPart, dataPart] = stored.slice(CIPHERTEXT_PREFIX.length).split(':');
  // An empty plaintext encrypts to an empty (but present) data part, so only
  // the IV and tag are required to be non-empty.
  if (!ivPart || !tagPart || dataPart === undefined) {
    throw new Error('Encrypted secret is malformed.');
  }

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    getMasterKey(),
    Buffer.from(ivPart, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tagPart, 'base64'));

  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** Test-only: clears the cached key so a test can swap `CLOUDCLI_MASTER_KEY`. */
export function resetSecretsCacheForTests(): void {
  cachedKey = null;
}
