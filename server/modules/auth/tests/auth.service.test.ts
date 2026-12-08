import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '@/shared/utils.js';

import { createAuthService, type AuthAuditEvent } from '../auth.service.js';

type AuthDependencies = Parameters<typeof createAuthService>[0];

function createDependencies(overrides: Partial<AuthDependencies> = {}): AuthDependencies {
  return {
    users: {
      hasUsers: () => false,
      createUser: (username, passwordHash) => ({ id: 1, username, password_hash: passwordHash }),
      getUserByUsername: () => undefined,
      updateLastLogin: () => undefined,
      bumpCredentialRevision: () => undefined,
    },
    devices: {
      upsert: (input) => ({ id: input.id }),
      list: () => [],
      revoke: () => true,
      revokeAll: () => 0,
    },
    transaction: {
      begin: () => undefined,
      commit: () => undefined,
      rollback: () => undefined,
    },
    hashPassword: async () => 'hashed-password',
    comparePassword: async () => false,
    generateToken: () => 'signed-token',
    audit: { record: () => undefined },
    ...overrides,
  };
}

test('register hashes credentials and commits through injected dependencies', async () => {
  const operations: string[] = [];
  const service = createAuthService(createDependencies({
    transaction: {
      begin: () => operations.push('begin'),
      commit: () => operations.push('commit'),
      rollback: () => operations.push('rollback'),
    },
    hashPassword: async (password) => {
      operations.push(`hash:${password}`);
      return 'hash';
    },
    users: {
      hasUsers: () => false,
      createUser: (username, passwordHash) => {
        operations.push(`create:${username}:${passwordHash}`);
        return { id: 1, username, password_hash: passwordHash };
      },
      getUserByUsername: () => undefined,
      updateLastLogin: (userId) => operations.push(`login:${userId}`),
      bumpCredentialRevision: () => undefined,
    },
  }));

  const result = await service.register('alice', 'secret12');

  assert.equal(result.token, 'signed-token');
  assert.deepEqual(operations, ['begin', 'hash:secret12', 'create:alice:hash', 'commit', 'login:1']);
});

test('login rejects an invalid password without issuing a token', async () => {
  let tokenIssued = false;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => ({ id: 1, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
      bumpCredentialRevision: () => undefined,
    },
    comparePassword: async () => false,
    generateToken: () => {
      tokenIssued = true;
      return 'token';
    },
  }));

  await assert.rejects(
    service.login('alice', 'wrong-password'),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID_CREDENTIALS',
  );
  assert.equal(tokenIssued, false);
});

test('refreshSession issues a replacement token for the authenticated user', () => {
  let tokenUser: { id: number | bigint; username: string } | undefined;
  const service = createAuthService(createDependencies({
    generateToken: (user) => {
      tokenUser = user;
      return 'replacement-token';
    },
  }));

  const result = service.refreshSession({ id: 7, username: 'alice' });

  assert.deepEqual(result, { token: 'replacement-token' });
  assert.deepEqual(tokenUser, { id: 7, username: 'alice' });
});

test('login records a login_failure before rejecting and omits the user id', async () => {
  const events: AuthAuditEvent[] = [];
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => ({ id: 1, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
      bumpCredentialRevision: () => undefined,
    },
    comparePassword: async () => false,
    audit: { record: (event) => events.push(event) },
  }));

  await assert.rejects(
    service.login('alice', 'wrong-password', { ip: '203.0.113.9', userAgent: 'test-agent' }),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID_CREDENTIALS',
  );

  // Recorded despite the throw, and without a userId even though the username exists.
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: 'login_failure',
    username: 'alice',
    ip: '203.0.113.9',
    userAgent: 'test-agent',
  });
});

test('logout revokes only the device it was called for', () => {
  const revoked: Array<[number, string]> = [];
  const service = createAuthService(createDependencies({
    devices: {
      upsert: (input) => ({ id: input.id }),
      list: () => [],
      revoke: (userId, deviceId) => {
        revoked.push([userId, deviceId]);
        return true;
      },
      revokeAll: () => 0,
    },
  }));

  const result = service.logout({ id: 7, username: 'alice' }, 'device-1');

  assert.deepEqual(result, { success: true, message: 'Logged out successfully' });
  assert.deepEqual(revoked, [[7, 'device-1']]);
});

test('logout without an authenticated user does not revoke anything', () => {
  let revoked = false;
  const service = createAuthService(createDependencies({
    devices: {
      upsert: (input) => ({ id: input.id }),
      list: () => [],
      revoke: () => { revoked = true; return true; },
      revokeAll: () => 0,
    },
  }));

  service.logout(null, 'device-1');

  assert.equal(revoked, false);
});

test('login binds the session to the device it signed in from', async () => {
  const bound: Array<{ id: string; userId: number; name: string }> = [];
  let tokenDevice: string | undefined;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => ({ id: 7, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
      bumpCredentialRevision: () => undefined,
    },
    comparePassword: async () => true,
    devices: {
      upsert: (input) => {
        bound.push({ id: input.id, userId: input.userId, name: input.name });
        return { id: input.id };
      },
      list: () => [],
      revoke: () => true,
      revokeAll: () => 0,
    },
    generateToken: (_user, deviceId) => {
      tokenDevice = deviceId;
      return 'token';
    },
  }));

  const result = await service.login('alice', 'secret12', {}, {
    id: 'device-abc',
    name: 'Chrome on macOS',
    platform: 'web',
  });

  assert.equal(result.deviceId, 'device-abc');
  assert.equal(tokenDevice, 'device-abc');
  assert.deepEqual(bound, [{ id: 'device-abc', userId: 7, name: 'Chrome on macOS' }]);
});

test('logoutAll bumps the revision and revokes every device', () => {
  let bumped = false;
  let revokedAllFor: number | null = null;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => undefined,
      updateLastLogin: () => undefined,
      bumpCredentialRevision: () => { bumped = true; },
    },
    devices: {
      upsert: (input) => ({ id: input.id }),
      list: () => [],
      revoke: () => true,
      revokeAll: (userId) => { revokedAllFor = userId; return 2; },
    },
  }));

  service.logoutAll({ id: 7, username: 'alice' });

  assert.equal(bumped, true);
  assert.equal(revokedAllFor, 7);
});

test('revoking an unknown device reports not found', () => {
  const service = createAuthService(createDependencies({
    devices: {
      upsert: (input) => ({ id: input.id }),
      list: () => [],
      revoke: () => false,
      revokeAll: () => 0,
    },
  }));

  assert.throws(
    () => service.revokeDevice({ id: 7, username: 'alice' }, 'missing-device'),
    (error: unknown) => error instanceof AppError && error.code === 'DEVICE_NOT_FOUND',
  );
});

test('a throwing audit sink never changes the auth outcome', async () => {
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => false,
      createUser: (username, passwordHash) => ({ id: 1, username, password_hash: passwordHash }),
      getUserByUsername: () => ({ id: 1, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
      bumpCredentialRevision: () => undefined,
    },
    comparePassword: async () => false,
    audit: { record: () => { throw new Error('audit sink down'); } },
  }));

  // A failed login still surfaces the 401, not the audit error.
  await assert.rejects(
    service.login('alice', 'wrong-password'),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID_CREDENTIALS',
  );

  // A successful register still resolves even though its audit write throws.
  const result = await service.register('bob', 'secret12');
  assert.equal(result.success, true);
  assert.equal(result.token, 'signed-token');
});
