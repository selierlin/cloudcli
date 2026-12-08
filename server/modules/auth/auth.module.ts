import { createRequire } from 'node:module';

import { authDevicesDb, authEventsDb, getConnection, userDb } from '@/modules/database/index.js';
import { IS_PLATFORM } from '@/shared/utils.js';

import { authenticateToken, generateToken } from './auth.middleware.js';
import { createAuthRouter } from './auth.routes.js';
import { createAuthService } from './auth.service.js';

type BcryptAdapter = {
  hash(password: string, saltRounds: number): Promise<string>;
  compare(password: string, passwordHash: string): Promise<boolean>;
};

// bcrypt does not ship TypeScript declarations in this project, so the
// composition root narrows its CommonJS runtime surface before injecting it.
const require = createRequire(import.meta.url);
const bcrypt = require('bcrypt') as BcryptAdapter;
const databaseConnection = getConnection();

// Platform deployments have no login flow, so there is nothing to audit; a
// no-op sink keeps the audit call sites in the service unchanged.
const audit = IS_PLATFORM
  ? { record: () => {} }
  : { record: (event: Parameters<typeof authEventsDb.record>[0]) => authEventsDb.record(event) };

const authService = createAuthService({
  users: {
    hasUsers: () => userDb.hasUsers(),
    createUser: (username, passwordHash) => userDb.createUser(username, passwordHash),
    getUserByUsername: (username) => userDb.getUserByUsername(username),
    updateLastLogin: (userId) => userDb.updateLastLogin(userId),
    bumpCredentialRevision: (userId) => userDb.bumpCredentialRevision(userId),
  },
  devices: {
    upsert: (input) => authDevicesDb.upsert(input),
    list: (userId) => authDevicesDb.list(userId).map((row) => ({
      id: row.id,
      name: row.name,
      platform: row.platform,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      ipLast: row.ip_last,
    })),
    revoke: (userId, deviceId) => authDevicesDb.revoke(userId, deviceId),
    revokeAll: (userId) => authDevicesDb.revokeAll(userId),
  },
  transaction: {
    begin: () => databaseConnection.prepare('BEGIN').run(),
    commit: () => databaseConnection.prepare('COMMIT').run(),
    rollback: () => databaseConnection.prepare('ROLLBACK').run(),
  },
  hashPassword: (password) => bcrypt.hash(password, 12),
  comparePassword: (password, passwordHash) => bcrypt.compare(password, passwordHash),
  generateToken,
  audit,
});

/** Auth router assembled for the server entrypoint. */
export const authRoutes = createAuthRouter(authService, authenticateToken);
