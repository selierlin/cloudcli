// @ts-nocheck -- JWT request augmentation is narrowed by Auth route contracts.
import jwt from 'jsonwebtoken';

import { IS_PLATFORM, secretsMatch } from '@/shared/utils.js';

import { userDb, appConfigDb, authDevicesDb } from '../database/index.js';

import { isTokenRevisionCurrent } from './credential-revision.js';

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

// Optional API key middleware
const validateApiKey = (req, res, next) => {
  // Skip API key validation if not configured
  if (!process.env.API_KEY) {
    return next();
  }
  
  if (!secretsMatch(req.headers['x-api-key'], process.env.API_KEY)) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  next();
};

// JWT authentication middleware
const authenticateToken = async (req, res, next) => {
  // Platform mode:  use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (!user) {
        return res.status(500).json({ error: 'Platform mode: No user found in database' });
      }
      req.user = user;
      return next();
    } catch (error) {
      console.error('Platform mode error:', error);
      return res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
    }
  }

  // Normal OSS JWT validation
  const authHeader = req.headers['authorization'];
  let token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  // Also check query param for SSE endpoints (EventSource can't set headers)
  if (!token && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Access denied. No token provided.',
      code: 'AUTH_TOKEN_INVALID',
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    // Verify user still exists and is active
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'Invalid token. User not found.',
        code: 'AUTH_TOKEN_INVALID',
      });
    }

    // Revocation: logout (and any future credential change) bumps the user's
    // revision, which invalidates every token issued before that point.
    if (!isTokenRevisionCurrent(decoded.rev, user.credential_revision)) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'Session has been revoked. Please log in again.',
        code: 'AUTH_TOKEN_REVOKED',
      });
    }

    // Device binding: a token is only valid while the device it was issued for
    // is still active. Tokens minted before device binding existed carry no id
    // and cannot be revoked individually, so they are sent back to the login
    // screen instead of being honored indefinitely.
    const deviceId = typeof decoded.did === 'string' ? decoded.did : null;
    if (!deviceId) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'This session is not bound to a device. Please sign in again.',
        code: 'AUTH_DEVICE_REQUIRED',
      });
    }

    const device = authDevicesDb.getActive(user.id, deviceId);
    if (!device) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'This device has been signed out.',
        code: 'AUTH_DEVICE_REVOKED',
      });
    }

    // Auto-refresh: if token is past halfway through its lifetime, issue a new one
    if (decoded.exp && decoded.iat) {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decoded.exp - decoded.iat) / 2;
      if (now > decoded.iat + halfLife) {
        const newToken = generateToken(user, deviceId);
        res.setHeader('X-Refreshed-Token', newToken);
      }
    }

    req.user = user;
    req.deviceId = deviceId;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.setHeader('X-Auth-Error', 'session-expired');
      return res.status(401).json({
        error: 'Session expired. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Invalid token',
      code: 'AUTH_TOKEN_INVALID',
    });
  }
};

// Generate JWT token
const generateToken = (user, deviceId) => {
  const claims = {
    userId: user.id,
    username: user.username,
    rev: Number(user.credential_revision ?? 1)
  };
  // Platform mode has no device rows; leaving `did` out keeps that token
  // outside the device checks while every OSS token carries one.
  if (deviceId) {
    claims.did = deviceId;
  }
  return jwt.sign(claims, JWT_SECRET, { expiresIn: '7d' });
};

// WebSocket authentication function
const authenticateWebSocket = (token) => {
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (user) {
        return { id: user.id, userId: user.id, username: user.username };
      }
      return null;
    } catch (error) {
      console.error('Platform mode WebSocket error:', error);
      return null;
    }
  }

  // Normal OSS JWT validation
  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Verify user actually exists in database (matches REST authenticateToken behavior)
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      return null;
    }
    if (!isTokenRevisionCurrent(decoded.rev, user.credential_revision)) {
      return null;
    }
    const deviceId = typeof decoded.did === 'string' ? decoded.did : null;
    if (!deviceId || !authDevicesDb.getActive(user.id, deviceId)) {
      return null;
    }
    return { userId: user.id, username: user.username, deviceId };
  } catch (error) {
    if (!(error instanceof jwt.TokenExpiredError)) {
      console.warn(
        'WebSocket token verification failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
};

export {
  validateApiKey,
  authenticateToken,
  generateToken,
  authenticateWebSocket,
  JWT_SECRET
};
