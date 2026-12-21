import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  apiKeysDb,
  closeConnection,
  credentialsDb,
  initializeDatabase,
  userDb,
} from '@/modules/database/index.js';

// Repository writes encrypt credentials, so the test needs a master key.
process.env.CLOUDCLI_MASTER_KEY ??= '00'.repeat(32);

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function withDatabase(runTest: (userId: number) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'credentials-timestamps-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await writeFile(databasePath, '');
  await initializeDatabase();

  try {
    const user = userDb.createUser('credentials-tester', 'hash');
    await runTest(Number(user.id));
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('API key created/last-used timestamps leave the repository as ISO UTC instants', async () => {
  await withDatabase(async (userId) => {
    const created = apiKeysDb.createApiKey(userId, 'CI');

    const beforeUse = apiKeysDb.getApiKeys(userId)[0];
    assert.match(beforeUse.created_at, ISO_INSTANT);
    assert.equal(beforeUse.last_used, null);

    assert.ok(apiKeysDb.validateApiKey(created.apiKey));
    const afterUse = apiKeysDb.getApiKeys(userId)[0];
    assert.match(afterUse.last_used ?? '', ISO_INSTANT);
  });
});

test('stored credential creation timestamps leave the repository as ISO UTC instants', async () => {
  await withDatabase((userId) => {
    credentialsDb.createCredential(userId, 'GitHub', 'github_token', 'ghp_test', null);

    const [credential] = credentialsDb.getCredentials(userId, 'github_token');
    assert.match(credential.created_at, ISO_INSTANT);
  });
});
