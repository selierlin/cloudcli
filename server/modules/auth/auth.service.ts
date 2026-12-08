import { randomUUID } from 'node:crypto';

import { AppError } from '@/shared/utils.js';

type AuthUser = {
  id: number | bigint;
  username: string;
};

type AuthLoginUser = AuthUser & { password_hash: string };

/**
 * Transport context captured for the audit trail. Optional because existing
 * two-argument callers (e.g. `service.login('alice', 'wrong')`) must keep working.
 */
export type AuthRequestContext = { ip?: string; userAgent?: string };

/**
 * One signing-in client, as the transport read it from the request.
 *
 * The id is minted by the client and kept in its local storage, so the same
 * browser profile keeps one identity across sign-ins. When a client cannot
 * offer one, the service mints it and returns it for the client to keep.
 */
export type AuthDeviceInput = {
  id?: string;
  name?: string;
  platform?: string | null;
  userAgent?: string | null;
  ip?: string | null;
};

/** A device row as the settings UI lists it. */
export type AuthDeviceInfo = {
  id: string;
  name: string;
  platform: string | null;
  createdAt: string;
  lastSeenAt: string;
  ipLast: string | null;
};

const DEVICE_NAME_MAX_LENGTH = 120;

/** One audit event handed to the injected sink; `userId` is omitted for `login_failure` so a failure never reveals whether the username exists. */
export type AuthAuditEvent = {
  type: 'login_success' | 'login_failure' | 'logout' | 'register';
  userId?: number | null;
  username?: string | null;
  ip?: string | null;
  userAgent?: string | null;
};

type AuthDependencies = {
  users: {
    hasUsers(): boolean;
    createUser(username: string, passwordHash: string): AuthUser;
    getUserByUsername(username: string): AuthLoginUser | undefined;
    updateLastLogin(userId: number): void;
    /** Invalidates every token issued for the user before this call. */
    bumpCredentialRevision(userId: number): void;
  };
  devices: {
    upsert(input: {
      id: string;
      userId: number;
      name: string;
      platform?: string | null;
      userAgent?: string | null;
      ip?: string | null;
    }): { id: string };
    list(userId: number): AuthDeviceInfo[];
    revoke(userId: number, deviceId: string): boolean;
    revokeAll(userId: number): number;
  };
  transaction: {
    begin(): void;
    commit(): void;
    rollback(): void;
  };
  hashPassword(password: string): Promise<string>;
  comparePassword(password: string, passwordHash: string): Promise<boolean>;
  /** Signs a session token bound to one device; platform mode signs without a device. */
  generateToken(user: AuthUser, deviceId?: string): string;
  /** Best-effort audit sink; recording must never change the auth outcome. */
  audit: { record(event: AuthAuditEvent): void };
};

function numericUserId(userId: number | bigint): number {
  return Number(userId);
}

/**
 * Narrows an `unknown` authenticated principal to the `{ id, username }` the
 * token and audit paths need, or null when it is not a valid principal.
 * Shared by `refreshSession` and `logout`.
 */
function narrowAuthUser(user: unknown): AuthUser | null {
  if (
    typeof user !== 'object'
    || user === null
    || !('id' in user)
    || !('username' in user)
    || (typeof user.id !== 'number' && typeof user.id !== 'bigint')
    || typeof user.username !== 'string'
  ) {
    return null;
  }
  return { id: user.id, username: user.username };
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/** Client ids are opaque but must stay header-safe; anything else is replaced. */
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{8,64}$/;

function normalizeDeviceId(candidate: unknown): string {
  return typeof candidate === 'string' && DEVICE_ID_PATTERN.test(candidate.trim())
    ? candidate.trim()
    : randomUUID();
}

function normalizeDeviceName(candidate: unknown): string {
  if (typeof candidate !== 'string') {
    return 'Unknown device';
  }
  const trimmed = candidate.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return trimmed ? trimmed.slice(0, DEVICE_NAME_MAX_LENGTH) : 'Unknown device';
}

/**
 * Creates the Auth application service around explicit persistence, crypto,
 * transaction, and token dependencies.
 */
export function createAuthService(dependencies: AuthDependencies) {
  // Auditing is best-effort: a failing audit sink must never change the auth
  // outcome, so every audit write goes through this guard (hard constraint G4).
  const recordAudit = (event: AuthAuditEvent): void => {
    try {
      dependencies.audit.record(event);
    } catch (err) {
      console.error('Auth audit recording failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /**
   * Records the signing-in client and returns the id its token will carry.
   *
   * The name and platform are display fields; a missing or unusable client id
   * is replaced here so every token in OSS mode is bound to a device row.
   */
  const bindDevice = (
    userId: number,
    device: AuthDeviceInput | undefined,
    context: AuthRequestContext,
  ): string => {
    const platform = typeof device?.platform === 'string'
      ? device.platform.slice(0, 32)
      : null;
    const row = dependencies.devices.upsert({
      id: normalizeDeviceId(device?.id),
      userId,
      name: normalizeDeviceName(device?.name),
      platform,
      userAgent: device?.userAgent ?? context.userAgent ?? null,
      ip: device?.ip ?? context.ip ?? null,
    });
    return row.id;
  };

  return {
    getStatus() {
      return {
        needsSetup: !dependencies.users.hasUsers(),
        isAuthenticated: false,
      };
    },

    async register(
      usernameInput: unknown,
      passwordInput: unknown,
      context: AuthRequestContext = {},
      device?: AuthDeviceInput,
    ) {
      const username = typeof usernameInput === 'string' ? usernameInput : '';
      const password = typeof passwordInput === 'string' ? passwordInput : '';

      if (!username || !password) {
        throw new AppError('Username and password are required', {
          code: 'AUTH_CREDENTIALS_REQUIRED',
          statusCode: 400,
        });
      }
      if (username.length < 3 || password.length < 6) {
        throw new AppError(
          'Username must be at least 3 characters, password at least 6 characters',
          { code: 'AUTH_CREDENTIALS_TOO_SHORT', statusCode: 400 },
        );
      }

      dependencies.transaction.begin();
      try {
        if (dependencies.users.hasUsers()) {
          throw new AppError('User already exists. This is a single-user system.', {
            code: 'AUTH_USER_ALREADY_CONFIGURED',
            statusCode: 403,
          });
        }

        const passwordHash = await dependencies.hashPassword(password);
        const user = dependencies.users.createUser(username, passwordHash);
        const deviceId = bindDevice(numericUserId(user.id), device, context);
        const token = dependencies.generateToken(user, deviceId);
        dependencies.transaction.commit();
        dependencies.users.updateLastLogin(numericUserId(user.id));
        // Recorded after commit: an audit write before the commit would be
        // caught by the rollback path below and silently discarded.
        recordAudit({
          type: 'register',
          userId: numericUserId(user.id),
          username: user.username,
          ip: context.ip ?? null,
          userAgent: context.userAgent ?? null,
        });

        return {
          success: true,
          user: { id: user.id, username: user.username },
          token,
          deviceId,
        };
      } catch (error) {
        dependencies.transaction.rollback();
        if (isUniqueConstraintError(error)) {
          throw new AppError('Username already exists', {
            code: 'AUTH_USERNAME_CONFLICT',
            statusCode: 409,
          });
        }
        throw error;
      }
    },

    async login(
      usernameInput: unknown,
      passwordInput: unknown,
      context: AuthRequestContext = {},
      device?: AuthDeviceInput,
    ) {
      const username = typeof usernameInput === 'string' ? usernameInput : '';
      const password = typeof passwordInput === 'string' ? passwordInput : '';
      if (!username || !password) {
        throw new AppError('Username and password are required', {
          code: 'AUTH_CREDENTIALS_REQUIRED',
          statusCode: 400,
        });
      }

      const user = dependencies.users.getUserByUsername(username);
      const validPassword = user
        ? await dependencies.comparePassword(password, user.password_hash)
        : false;
      if (!user || !validPassword) {
        // Recorded before throwing so the failed attempt is always persisted;
        // no userId — a failure must not disclose whether the username exists.
        recordAudit({
          type: 'login_failure',
          username,
          ip: context.ip ?? null,
          userAgent: context.userAgent ?? null,
        });
        throw new AppError('Invalid username or password', {
          code: 'AUTH_INVALID_CREDENTIALS',
          statusCode: 401,
        });
      }

      dependencies.users.updateLastLogin(numericUserId(user.id));
      const deviceId = bindDevice(numericUserId(user.id), device, context);
      recordAudit({
        type: 'login_success',
        userId: numericUserId(user.id),
        username: user.username,
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
      });
      return {
        success: true,
        user: { id: user.id, username: user.username },
        token: dependencies.generateToken(user, deviceId),
        deviceId,
      };
    },

    getCurrentUser(user: unknown) {
      return { user };
    },

    refreshSession(user: unknown, deviceId?: string) {
      const current = narrowAuthUser(user);
      if (!current) {
        throw new AppError('Authenticated user is required', {
          code: 'AUTH_USER_REQUIRED',
          statusCode: 401,
        });
      }

      return { token: dependencies.generateToken(current, deviceId) };
    },

    logout(user: unknown, deviceId?: string, context: AuthRequestContext = {}) {
      // Signing out ends this device's session only; other devices keep the
      // tokens they were issued and stay connected. Without a device id (only
      // platform mode reaches here) there is nothing device-scoped to revoke.
      const current = narrowAuthUser(user);
      if (current) {
        recordAudit({
          type: 'logout',
          userId: numericUserId(current.id),
          username: current.username,
          ip: context.ip ?? null,
          userAgent: context.userAgent ?? null,
        });
        if (deviceId) {
          dependencies.devices.revoke(numericUserId(current.id), deviceId);
        }
      }
      return { success: true, message: 'Logged out successfully' };
    },

    logoutAll(user: unknown, context: AuthRequestContext = {}) {
      // The revision bump invalidates every already-issued token; revoking the
      // device rows keeps the device list honest and stops a future token for
      // an old device from being minted without a fresh password check.
      const current = narrowAuthUser(user);
      if (current) {
        const userId = numericUserId(current.id);
        recordAudit({
          type: 'logout',
          userId,
          username: current.username,
          ip: context.ip ?? null,
          userAgent: context.userAgent ?? null,
        });
        dependencies.users.bumpCredentialRevision(userId);
        dependencies.devices.revokeAll(userId);
      }
      return { success: true, message: 'Logged out of all devices' };
    },

    listDevices(user: unknown): AuthDeviceInfo[] {
      const current = narrowAuthUser(user);
      return current ? dependencies.devices.list(numericUserId(current.id)) : [];
    },

    revokeDevice(user: unknown, deviceIdInput: unknown): { success: boolean; deviceId: string } {
      const current = narrowAuthUser(user);
      const deviceId = typeof deviceIdInput === 'string' ? deviceIdInput.trim() : '';
      if (!current || !deviceId) {
        throw new AppError('A device id is required', {
          code: 'DEVICE_ID_REQUIRED',
          statusCode: 400,
        });
      }
      const revoked = dependencies.devices.revoke(numericUserId(current.id), deviceId);
      if (!revoked) {
        throw new AppError('Device not found', {
          code: 'DEVICE_NOT_FOUND',
          statusCode: 404,
        });
      }
      return { success: true, deviceId };
    },
  };
}
