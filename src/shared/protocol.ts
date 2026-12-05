/**
 * Wire-protocol version offered in the WebSocket subprotocol list.
 *
 * Kept in sync with `server/shared/protocol.ts`: the two trees are compiled
 * separately, so the client repeats the constant rather than importing across
 * them. The server answers 426 when the offered version differs from its own.
 */
export const WS_PROTOCOL_VERSION = 1;

export const WS_PROTOCOL_SUBPROTOCOL = `cloudcli.v${WS_PROTOCOL_VERSION}`;
