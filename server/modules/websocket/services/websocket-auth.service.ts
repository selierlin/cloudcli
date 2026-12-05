import type { IncomingHttpHeaders } from 'node:http';

import type { VerifyClientCallbackSync } from 'ws';

import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

const TOKEN_SUBPROTOCOL_PREFIX = 'bearer.';

/**
 * Reads the session token offered as a WebSocket subprotocol.
 *
 * Browsers cannot set an Authorization header on the handshake, and putting
 * the token in the URL leaks it into proxy access logs, so the client offers
 * `bearer.<token>` alongside the fixed `cloudcli` protocol.
 */
function readTokenFromSubprotocol(headers: IncomingHttpHeaders): string | null {
  const header = headers['sec-websocket-protocol'];
  if (typeof header !== 'string') {
    return null;
  }

  for (const protocol of header.split(',')) {
    const value = protocol.trim();
    if (value.startsWith(TOKEN_SUBPROTOCOL_PREFIX)) {
      return value.slice(TOKEN_SUBPROTOCOL_PREFIX.length);
    }
  }

  return null;
}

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
): boolean {
  const request = info.req as AuthenticatedWebSocketRequest;
  const upgradeUrl = new URL(request.url ?? '/', 'http://localhost');
  const loggedUrl = new URL(upgradeUrl);
  if (loggedUrl.searchParams.has('token')) {
    loggedUrl.searchParams.set('token', 'REDACTED');
  }

  console.log('WebSocket connection attempt to:', `${loggedUrl.pathname}${loggedUrl.search}`);

  // Platform mode: use the first DB user and skip token checks.
  if (dependencies.isPlatform) {
    const user = dependencies.authenticateWebSocket(null);
    if (!user) {
      console.log('[WARN] Platform mode: No user found in database');
      return false;
    }

    request.user = user;
    console.log('[OK] Platform mode WebSocket authenticated for user:', user.username);
    return true;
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
    return false;
  }

  request.user = user;
  console.log('[OK] WebSocket authenticated for user:', user.username);
  return true;
}
