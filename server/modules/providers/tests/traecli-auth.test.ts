import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import {
  TraecliProviderAuth,
  resetTraecliCommandForTests,
} from '@/modules/providers/list/traecli/traecli-auth.provider.js';

const CLI_ENV_KEYS = ['TRAECLI_COMMAND'];

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  resetTraecliCommandForTests();
  for (const key of CLI_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  resetTraecliCommandForTests();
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

async function withStubCli(script: string, runTest: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-auth-test-'));
  const stub = path.join(dir, 'traecli');
  fs.writeFileSync(stub, script, { mode: 0o755 });
  process.env.TRAECLI_COMMAND = stub;
  try {
    await runTest();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const STUB_SCRIPT = (versionDelay: string, loginDelay: string, loginScript: string) => [
  '#!/bin/sh',
  'if [ "$1" = "--version" ]; then',
  `  sleep ${versionDelay}`,
  '  echo "1.2.3"',
  '  exit 0',
  'fi',
  'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
  `  sleep ${loginDelay}`,
  loginScript,
  'fi',
  'exit 1',
  '',
].join('\n');

test('getStatus reports authenticated and parses the email when login status succeeds', async () => {
  await withStubCli(
    STUB_SCRIPT('0', '0', '  echo "Logged in as dev@example.com"\n  exit 0'),
    async () => {
      const status = await new TraecliProviderAuth().getStatus();

      assert.equal(status.installed, true);
      assert.equal(status.installedVersion, '1.2.3');
      assert.equal(status.authenticated, true);
      assert.equal(status.authVerified, true);
      assert.equal(status.email, 'dev@example.com');
    },
  );
});

test('getStatus reports unauthenticated when login status says Not logged in', async () => {
  await withStubCli(
    STUB_SCRIPT('0', '0', '  echo "Not logged in"\n  exit 1'),
    async () => {
      const status = await new TraecliProviderAuth().getStatus();

      assert.equal(status.installed, true);
      assert.equal(status.authenticated, false);
      assert.equal(status.authVerified, true);
      assert.ok(status.error?.includes('not logged in'));
    },
  );
});

test('getStatus does not block the event loop while traecli probes run', async () => {
  await withStubCli(
    STUB_SCRIPT('0.3', '0.3', '  echo "dev@example.com"\n  exit 0'),
    async () => {
      const events: string[] = [];
      const timer = setTimeout(() => events.push('timer'), 10);
      const status = await new TraecliProviderAuth().getStatus();
      events.push('status');
      clearTimeout(timer);

      assert.equal(status.authenticated, true);
      assert.deepEqual(events, ['timer', 'status']);
    },
  );
});
