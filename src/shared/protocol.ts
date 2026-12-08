/**
 * Wire-protocol version offered in the WebSocket subprotocol list.
 *
 * Kept in sync with `server/shared/protocol.ts`: the two trees are compiled
 * separately, so the client repeats the constant rather than importing across
 * them. The server answers 426 when the offered version differs from its own.
 */
export const WS_PROTOCOL_VERSION = 1;

export const WS_PROTOCOL_SUBPROTOCOL = `cloudcli.v${WS_PROTOCOL_VERSION}`;

/** Close code the server uses when this device's session was revoked; the client clears its token instead of reconnecting. */
export const WS_CLOSE_DEVICE_REVOKED = 4001;
