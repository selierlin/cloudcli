/**
 * Wire-protocol version shared by the WebSocket handshake and
 * `GET /api/environment`.
 *
 * Bump only when an existing client would misread a frame or a route; purely
 * additive frames or fields do not need a bump. Clients offer the version as a
 * `cloudcli.v<N>` subprotocol and the server answers 426 on a mismatch rather
 * than serving half-working features.
 */
export const WS_PROTOCOL_VERSION = 1;

/** Close code a server uses when the device's session was revoked; the client clears its token instead of reconnecting. */
export const WS_CLOSE_DEVICE_REVOKED = 4001;

/** Prefix of the versioned subprotocol token; the full token is `cloudcli.v1`. */
export const WS_PROTOCOL_SUBPROTOCOL_PREFIX = 'cloudcli.v';

/**
 * Capabilities a client may gate UI on. These describe what this server
 * implements over the wire — provider-specific abilities are reported
 * separately by `/api/providers/capabilities`.
 */
export const SERVER_CAPABILITIES = [
  'chat.steer',
  'chat.replay',
  'chat.snapshot-required',
  'chat.permission-response',
  'shell',
  'plugin-ws',
  'desktop-notifications',
  'browser-use',
] as const;

export type ServerCapability = (typeof SERVER_CAPABILITIES)[number];

/**
 * Body of `GET /api/environment`: which server this is, which wire protocol it
 * speaks, and what it can do. `version` is the version of the running code,
 * not the one currently on disk.
 */
export function createEnvironmentDescriptor(version: string | null) {
  return {
    name: 'cloudcli',
    version,
    protocolVersion: WS_PROTOCOL_VERSION,
    capabilities: [...SERVER_CAPABILITIES],
    serverTime: new Date().toISOString(),
  };
}
