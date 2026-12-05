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

test('logout bumps the credential revision so previously issued tokens die', () => {
  const bumped: number[] = [];
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => undefined,
      updateLastLogin: () => undefined,
      bumpCredentialRevision: (userId) => bumped.push(userId),
    },
  }));

  const result = service.logout({ id: 7, username: 'alice' });

  assert.deepEqual(result, { success: true, message: 'Logged out successfully' });
  assert.deepEqual(bumped, [7]);
});

test('logout without an authenticated user does not touch the revision', () => {
  let bumped = false;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => undefined,
      updateLastLogin: () => undefined,
      bumpCredentialRevision: () => { bumped = true; },
    },
  }));

  service.logout(null);

  assert.equal(bumped, false);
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
