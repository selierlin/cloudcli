import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import {
  AntigravityProviderAuth,
  resetAntigravityCommandForTests,
} from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';

const CLI_ENV_KEYS = [
  'ANTIGRAVITY_COMMAND',
  'ANTIGRAVITY_API_KEY',
  'ANTIGRAVITY_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_DIR',
];

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  resetAntigravityCommandForTests();
  for (const key of CLI_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  resetAntigravityCommandForTests();
  for (const key of CLI_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
});

/**
 * Runs the test against a stub `agy` executable and an isolated GEMINI_DIR so
 * real user auth files never influence the result.
 */
async function withStubCli(script: string, runTest: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-auth-test-'));
  const stub = path.join(dir, 'agy');
  fs.writeFileSync(stub, script, { mode: 0o755 });
  process.env.ANTIGRAVITY_COMMAND = stub;
  process.env.GEMINI_DIR = dir;
  try {
    await runTest();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const STUB_SCRIPT = (versionDelay: string, modelsDelay: string, modelsExit: number) => [
  '#!/bin/sh',
  'if [ "$1" = "--version" ]; then',
  `  sleep ${versionDelay}`,
  '  echo "1.6.0"',
  '  exit 0',
  'fi',
  'if [ "$1" = "models" ]; then',
  `  sleep ${modelsDelay}`,
  `  exit ${modelsExit}`,
  'fi',
  'exit 1',
  '',
].join('\n');

test('getStatus reports authenticated when agy models succeeds', async () => {
  await withStubCli(STUB_SCRIPT('0', '0', 0), async () => {
    const status = await new AntigravityProviderAuth().getStatus();

    assert.equal(status.installed, true);
    assert.equal(status.installedVersion, '1.6.0');
    assert.equal(status.authenticated, true);
    assert.equal(status.authVerified, true);
  });
});

test('getStatus reports unauthenticated when agy models fails', async () => {
  await withStubCli(STUB_SCRIPT('0', '0', 1), async () => {
    const status = await new AntigravityProviderAuth().getStatus();

    assert.equal(status.installed, true);
    assert.equal(status.authenticated, false);
    assert.equal(status.authVerified, true);
    assert.ok(status.error);
  });
});

test('getStatus does not block the event loop while agy probes run', async () => {
  await withStubCli(STUB_SCRIPT('0.3', '0.3', 0), async () => {
    const events: string[] = [];
    const timer = setTimeout(() => events.push('timer'), 10);
    const status = await new AntigravityProviderAuth().getStatus();
    events.push('status');
    clearTimeout(timer);

    assert.equal(status.authenticated, true);
    assert.deepEqual(events, ['timer', 'status']);
  });
});
