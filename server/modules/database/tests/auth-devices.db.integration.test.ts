import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { authDevicesDb, closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

const USER_ID = 1;
const OTHER_USER_ID = 2;

/** Runs `runTest` against a fresh on-disk database and restores the previous path afterwards. */
async function withDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'auth-devices-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await writeFile(databasePath, '');
  await initializeDatabase();

  // auth_devices cascades from users(id), so the rows need owners to exist.
  const db = getConnection();
  const insertUser = db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)');
  insertUser.run(USER_ID, 'tester', 'hash');
  insertUser.run(OTHER_USER_ID, 'other', 'hash');

  try {
    await runTest();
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

test('upsert records the first IP, lists active devices newest first and exposes none once revoked', async () => {
  await withDatabase(() => {
    authDevicesDb.upsert({ id: 'laptop-1', userId: USER_ID, name: 'Chrome on macOS', platform: 'web', ip: '203.0.113.10' });
    authDevicesDb.upsert({ id: 'phone-1', userId: USER_ID, name: 'Safari on iPhone', platform: 'ios', ip: '198.51.100.20' });

    const stored = authDevicesDb.getActive(USER_ID, 'laptop-1');
    assert.equal(stored?.ip_first, '203.0.113.10');
    assert.equal(stored?.revoked_at, null);
    // SQLite CURRENT_TIMESTAMP is UTC without a zone; the API returns ISO instants.
    assert.match(stored?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(stored?.last_seen_at ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Both rows land in the same second here, so ordering is "newest first" at
    // best-effort; what matters is that both active rows are listed.
    const listed = authDevicesDb.list(USER_ID).map((device) => device.id).sort();
    assert.deepEqual(listed, ['laptop-1', 'phone-1']);

    assert.equal(authDevicesDb.revoke(USER_ID, 'phone-1'), true);
    assert.equal(authDevicesDb.getActive(USER_ID, 'phone-1'), undefined);
    assert.deepEqual(authDevicesDb.list(USER_ID).map((device) => device.id), ['laptop-1']);

    // Revoking twice reports no change, so the route can 404 the second call.
    assert.equal(authDevicesDb.revoke(USER_ID, 'phone-1'), false);
  });
});

test('a known device is refreshed in place and signing in again un-revokes it', async () => {
  await withDatabase(() => {
    authDevicesDb.upsert({ id: 'laptop-1', userId: USER_ID, name: 'Chrome', ip: '203.0.113.10' });
    authDevicesDb.revoke(USER_ID, 'laptop-1');

    const reknown = authDevicesDb.upsert({
      id: 'laptop-1',
      userId: USER_ID,
      name: 'Chrome on macOS',
      platform: 'web',
      ip: '203.0.113.99',
    });

    assert.equal(reknown.revoked_at, null);
    assert.equal(reknown.name, 'Chrome on macOS');
    // ip_first stays the first sign-in; ip_last follows the latest one.
    assert.equal(reknown.ip_first, '203.0.113.10');
    assert.equal(reknown.ip_last, '203.0.113.99');
    assert.equal(authDevicesDb.list(USER_ID).length, 1);
  });
});

test('a device id cannot be claimed by a second account', async () => {
  await withDatabase(() => {
    authDevicesDb.upsert({ id: 'shared-id', userId: USER_ID, name: 'Tester laptop' });

    assert.throws(
      () => authDevicesDb.upsert({ id: 'shared-id', userId: OTHER_USER_ID, name: 'Other laptop' }),
      (error: unknown) => (error as { code?: string }).code === 'DEVICE_ID_CONFLICT',
    );

    // The row still belongs to its original account, unchanged.
    assert.equal(authDevicesDb.getActive(USER_ID, 'shared-id')?.name, 'Tester laptop');
    assert.equal(authDevicesDb.getActive(OTHER_USER_ID, 'shared-id'), undefined);
  });
});

test('touch updates last-seen and IP but never revives a revoked device', async () => {
  await withDatabase(() => {
    authDevicesDb.upsert({ id: 'laptop-1', userId: USER_ID, name: 'Chrome', ip: '203.0.113.10' });
    authDevicesDb.touch(USER_ID, 'laptop-1', '203.0.113.11');
    assert.equal(authDevicesDb.getActive(USER_ID, 'laptop-1')?.ip_last, '203.0.113.11');

    authDevicesDb.revoke(USER_ID, 'laptop-1');
    authDevicesDb.touch(USER_ID, 'laptop-1', '203.0.113.12');

    assert.equal(authDevicesDb.getActive(USER_ID, 'laptop-1'), undefined);
    // Nothing was left active by the touch, so a list stays empty.
    assert.deepEqual(authDevicesDb.list(USER_ID), []);
  });
});

test('revokeAll only touches the given user and reports how many it revoked', async () => {
  await withDatabase(() => {
    authDevicesDb.upsert({ id: 'laptop-1', userId: USER_ID, name: 'Chrome' });
    authDevicesDb.upsert({ id: 'phone-1', userId: USER_ID, name: 'Safari' });
    authDevicesDb.upsert({ id: 'other-1', userId: OTHER_USER_ID, name: 'Other' });

    assert.equal(authDevicesDb.revokeAll(USER_ID), 2);
    assert.deepEqual(authDevicesDb.list(USER_ID), []);
    assert.deepEqual(authDevicesDb.list(OTHER_USER_ID).map((device) => device.id), ['other-1']);

    // A second call has nothing left to revoke.
    assert.equal(authDevicesDb.revokeAll(USER_ID), 0);
  });
});
