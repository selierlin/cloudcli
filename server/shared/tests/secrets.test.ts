import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  resetSecretsCacheForTests,
} from '../secrets.js';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

test('encrypts with a version prefix and round-trips', () => {
  process.env.CLOUDCLI_MASTER_KEY = KEY_A;
  resetSecretsCacheForTests();

  const encrypted = encryptSecret('hello-secret');

  assert.ok(isEncryptedSecret(encrypted));
  assert.ok(!encrypted.includes('hello-secret'));
  assert.equal(decryptSecret(encrypted), 'hello-secret');
});

test('does not double-encrypt an already encrypted value', () => {
  process.env.CLOUDCLI_MASTER_KEY = KEY_A;
  resetSecretsCacheForTests();

  const encrypted = encryptSecret('value');
  assert.equal(encryptSecret(encrypted), encrypted);
});

test('passes plaintext through for rows written before encryption', () => {
  assert.equal(decryptSecret('plain-value'), 'plain-value');
});

test('round-trips an empty value, which clears a stored setting', () => {
  process.env.CLOUDCLI_MASTER_KEY = KEY_A;
  resetSecretsCacheForTests();

  assert.equal(decryptSecret(encryptSecret('')), '');
});

test('rejects ciphertext under a different key', () => {
  process.env.CLOUDCLI_MASTER_KEY = KEY_A;
  resetSecretsCacheForTests();
  const encrypted = encryptSecret('secret');

  process.env.CLOUDCLI_MASTER_KEY = KEY_B;
  resetSecretsCacheForTests();

  assert.throws(() => decryptSecret(encrypted));
});

test('rejects a malformed ciphertext', () => {
  assert.throws(() => decryptSecret('enc:v1:not-enough-parts'));
});
