import express from 'express';
import type { RequestHandler } from 'express';

import { notifyDeviceRevoked } from '@/shared/device-revocation.js';
import { AppError } from '@/shared/utils.js';

import type { AuthDeviceInput, createAuthService } from './auth.service.js';
import { createLoginRateLimiter } from './login-rate-limit.js';

type AuthenticatedRequest = express.Request & { user?: unknown; deviceId?: string };

/** Extracts the transport context the audit trail records for an auth attempt. */
function requestContext(req: express.Request): { ip?: string; userAgent?: string } {
  const userAgent = req.headers['user-agent'];
  return { ip: req.ip, userAgent: typeof userAgent === 'string' ? userAgent : undefined };
}

function readHeader(req: express.Request, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads the client's device identity. The client keeps the id in local
 * storage; a request that cannot offer one is still accepted and the service
 * mints an id, which the response returns for the client to keep.
 */
function readDevice(req: express.Request): AuthDeviceInput {
  return {
    // These names are a wire contract with src/shared/api.ts; a mismatch is
    // silent (the service just mints a fresh id), so keep them in step.
    id: readHeader(req, 'x-device-id'),
    name: readHeader(req, 'x-device-name'),
    platform: readHeader(req, 'x-device-platform') ?? null,
    userAgent: readHeader(req, 'user-agent') ?? null,
    ip: req.ip ?? null,
  };
}

/**
 * Creates the Auth transport adapter. Handlers only parse request data and
 * delegate authentication behavior to the injected application service.
 */
export function createAuthRouter(
  service: ReturnType<typeof createAuthService>,
  authenticateToken: RequestHandler,
): express.Router {
  const router = express.Router();
  const loginRateLimiter = createLoginRateLimiter();

  function loginRateLimitKey(req: express.Request): string {
    return req.ip || req.socket.remoteAddress || 'unknown';
  }

  router.get('/status', (_req, res, next) => {
    try {
      res.json(service.getStatus());
    } catch (error) {
      next(error);
    }
  });

  router.post('/register', async (req, res, next) => {
    try {
      const body = req.body as { username?: unknown; password?: unknown };
      res.json(await service.register(body.username, body.password, requestContext(req), readDevice(req)));
    } catch (error) {
      next(error);
    }
  });

  router.post('/login', async (req, res, next) => {
    const key = loginRateLimitKey(req);
    if (loginRateLimiter.isBlocked(key)) {
      res.setHeader('Retry-After', String(loginRateLimiter.retryAfterSeconds(key)));
      res.status(429).json({
        error: 'Too many failed login attempts. Try again later.',
        code: 'AUTH_RATE_LIMITED',
      });
      return;
    }

    try {
      const body = req.body as { username?: unknown; password?: unknown };
      const result = await service.login(body.username, body.password, requestContext(req), readDevice(req));
      loginRateLimiter.reset(key);
      res.json(result);
    } catch (error) {
      if (error instanceof AppError && error.code === 'AUTH_INVALID_CREDENTIALS') {
        loginRateLimiter.recordFailure(key);
      }
      next(error);
    }
  });

  router.get('/user', authenticateToken, (req, res) => {
    res.json(service.getCurrentUser((req as AuthenticatedRequest).user));
  });

  router.post('/refresh', authenticateToken, (req, res) => {
    res.json(service.refreshSession(
      (req as AuthenticatedRequest).user,
      (req as AuthenticatedRequest).deviceId,
    ));
  });

  router.post('/logout', authenticateToken, (req, res) => {
    // Logging out is not a reason to extend the session: the authenticateToken
    // middleware may have set a fresh X-Refreshed-Token, and leaving it would
    // let the frontend write a live token back after the user cleared it.
    res.removeHeader('X-Refreshed-Token');
    const authenticated = req as AuthenticatedRequest;
    const result = service.logout(authenticated.user, authenticated.deviceId, requestContext(req));
    if (authenticated.deviceId) {
      notifyDeviceRevoked(authenticated.deviceId);
    }
    res.json(result);
  });

  // Ends every session of the account, for a lost device the user cannot reach
  // any more. The revision bump invalidates all tokens at once.
  router.post('/logout-all', authenticateToken, (req, res) => {
    res.removeHeader('X-Refreshed-Token');
    const authenticated = req as AuthenticatedRequest;
    const devices = service.listDevices(authenticated.user);
    const result = service.logoutAll(authenticated.user, requestContext(req));
    for (const device of devices) {
      notifyDeviceRevoked(device.id);
    }
    res.json(result);
  });

  router.get('/devices', authenticateToken, (req, res) => {
    const authenticated = req as AuthenticatedRequest;
    res.json({
      devices: service.listDevices(authenticated.user).map((device) => ({
        ...device,
        current: device.id === authenticated.deviceId,
      })),
    });
  });

  router.post('/devices/:deviceId/revoke', authenticateToken, (req, res) => {
    res.removeHeader('X-Refreshed-Token');
    const authenticated = req as AuthenticatedRequest;
    const result = service.revokeDevice(authenticated.user, req.params.deviceId);
    notifyDeviceRevoked(result.deviceId);
    res.json(result);
  });

  return router;
}
