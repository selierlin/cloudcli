import type { IncomingHttpHeaders } from 'node:http';

import type { VerifyClientCallbackSync } from 'ws';

import { WS_PROTOCOL_SUBPROTOCOL_PREFIX, WS_PROTOCOL_VERSION } from '@/shared/protocol.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

const TOKEN_SUBPROTOCOL_PREFIX = 'bearer.';

/**
 * Reads the session token offered as a WebSocket subprotocol.
 *
 * Browsers cannot set an Authorization header on the handshake, and putting
 * the token in the URL leaks it into proxy access logs, so the client offers
 * `bearer.<token>` alongside the fixed `cloudcli` protocol.
 */
function readSubprotocols(headers: IncomingHttpHeaders): string[] {
  const header = headers['sec-websocket-protocol'];
  if (typeof header !== 'string') {
    return [];
  }

  return header.split(',').map((protocol) => protocol.trim()).filter(Boolean);
}

function readTokenFromSubprotocol(headers: IncomingHttpHeaders): string | null {
  for (const value of readSubprotocols(headers)) {
    if (value.startsWith(TOKEN_SUBPROTOCOL_PREFIX)) {
      return value.slice(TOKEN_SUBPROTOCOL_PREFIX.length);
    }
  }

  return null;
}

/**
 * Reads the `cloudcli.v<N>` entry, or null when the client predates versioned
 * handshakes. A legacy client is still accepted: an absent version cannot be
 * "mismatched", and rejecting it would lock out every existing install for a
 * purely additive change.
 */
function readProtocolVersionFromSubprotocol(headers: IncomingHttpHeaders): number | null {
  for (const value of readSubprotocols(headers)) {
    if (value.startsWith(WS_PROTOCOL_SUBPROTOCOL_PREFIX)) {
      const version = Number(value.slice(WS_PROTOCOL_SUBPROTOCOL_PREFIX.length));
      return Number.isInteger(version) ? version : null;
    }
  }

  return null;
}

export type WebSocketVerifyResult =
  | { ok: true }
  | { ok: false; status: number; message: string };

type WebSocketAuthDependencies = {
  isPlatform: boolean;
  authenticateWebSocket: (token: string | null) => {
    id?: string | number;
    userId?: string | number;
    username?: string;
    [key: string]: unknown;
  } | null;
};

/**
 * Authenticates websocket upgrade requests before the `connection` handler runs.
 */
export function verifyWebSocketClient(
  info: Parameters<VerifyClientCallbackSync<AuthenticatedWebSocketRequest>>[0],
  dependencies: WebSocketAuthDependencies
): WebSocketVerifyResult {
  const request = info.req as AuthenticatedWebSocketRequest;
  const upgradeUrl = new URL(request.url ?? '/', 'http://localhost');
  const loggedUrl = new URL(upgradeUrl);
  if (loggedUrl.searchParams.has('token')) {
    loggedUrl.searchParams.set('token', 'REDACTED');
  }

  console.log('WebSocket connection attempt to:', `${loggedUrl.pathname}${loggedUrl.search}`);

  // A client that names a protocol version must be speaking this one. 426 tells
  // it (and whoever reads the logs) that the server is not the half-compatible
  // peer it would otherwise appear to be.
  const offeredVersion = readProtocolVersionFromSubprotocol(request.headers);
  if (offeredVersion !== null && offeredVersion !== WS_PROTOCOL_VERSION) {
    console.log('[WARN] WebSocket protocol version mismatch:', offeredVersion, '!=', WS_PROTOCOL_VERSION);
    return {
      ok: false,
      status: 426,
      message: `CloudCLI protocol v${offeredVersion} is not supported; this server speaks v${WS_PROTOCOL_VERSION}.`,
    };
  }

  // Platform mode: use the first DB user and skip token checks.
  if (dependencies.isPlatform) {
    const user = dependencies.authenticateWebSocket(null);
    if (!user) {
      console.log('[WARN] Platform mode: No user found in database');
      return { ok: false, status: 401, message: 'Unauthorized' };
    }

    request.user = user;
    console.log('[OK] Platform mode WebSocket authenticated for user:', user.username);
    return { ok: true };
  }

  // OSS mode: browser clients send the JWT as a subprotocol entry; native
  // clients may still use the Authorization header.
  const token =
    readTokenFromSubprotocol(request.headers) ??
    request.headers.authorization?.split(' ')[1] ??
    null;

  const user = dependencies.authenticateWebSocket(token);
  if (!user) {
    console.log('[WARN] WebSocket authentication failed');
    return { ok: false, status: 401, message: 'Unauthorized' };
  }

  request.user = user;
  console.log('[OK] WebSocket authenticated for user:', user.username);
  return { ok: true };
}
