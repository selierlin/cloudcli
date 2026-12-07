/**
 * The server-to-client realtime contract.
 *
 * Every chat frame carries a `kind`; the complete set is enumerated here once
 * so the server cannot invent a kind the client silently ignores, and the
 * client cannot drop a kind the server still sends. A few legacy frames on the
 * same socket are keyed by `type` instead (`taskmaster-project-updated`); they
 * pass through because they never claimed a `kind`.
 */

import { MESSAGE_KINDS, type MessageKind } from './messages.js';

/** Event kinds added by the chat gateway on top of the provider message kinds. */
export const GATEWAY_EVENT_KINDS = [
  'chat_subscribed',
  'chat_steer_accepted',
  'session_upserted',
  'session_deleted',
  'loading_progress',
  'protocol_error',
  'side_question',
  'scheduled_messages_changed',
] as const;

export type GatewayEventKind = (typeof GATEWAY_EVENT_KINDS)[number];

/** Complete set of kinds a server-to-client chat frame may carry. */
export type ServerEventKind = MessageKind | GatewayEventKind;

/**
 * Kinds the client injects into its own dispatch loop. `websocket_reconnected`
 * is synthesized by the socket provider on a successful reconnect, so the
 * decoder has to accept it even though the server never sends it.
 */
export const CLIENT_INJECTED_EVENT_KINDS = ['websocket_reconnected'] as const;

export type ClientInjectedEventKind = (typeof CLIENT_INJECTED_EVENT_KINDS)[number];

/** Anything the client may legitimately dispatch after decoding. */
export type DecodableServerEventKind = ServerEventKind | ClientInjectedEventKind;

/**
 * Runtime mirror of {@link ServerEventKind}, derived from the same lists the
 * union is built from — a kind cannot be typed without being accepted, or
 * accepted without being typed.
 */
export const SERVER_EVENT_KINDS = [...MESSAGE_KINDS, ...GATEWAY_EVENT_KINDS] as const;

const DECODABLE_SERVER_EVENT_KINDS: ReadonlySet<string> = new Set([
  ...SERVER_EVENT_KINDS,
  ...CLIENT_INJECTED_EVENT_KINDS,
]);

export function isDecodableServerEventKind(value: unknown): value is DecodableServerEventKind {
  return typeof value === 'string' && DECODABLE_SERVER_EVENT_KINDS.has(value);
}

/**
 * One frame on the chat socket.
 *
 * `kind` is required by the protocol, but it stays optional here because
 * unrelated legacy frames share the socket and because a malformed frame must
 * be decodable (and rejectable) rather than trusted into the type.
 */
export type ServerEvent = {
  kind?: string;
  type?: string;
  sessionId?: string | null;
  seq?: number;
  timestamp?: number | string;
  [key: string]: unknown;
};

const warnedKinds = new Set<string>();

/**
 * The single server egress for chat frames.
 *
 * A kind outside the contract is still sent — the server must not drop an
 * event on the floor — but it is logged once so the mismatch surfaces during
 * development instead of being discovered from a blank transcript.
 */
export function encodeServerEvent(event: ServerEvent): string {
  if (typeof event.kind === 'string' && !DECODABLE_SERVER_EVENT_KINDS.has(event.kind) && !warnedKinds.has(event.kind)) {
    warnedKinds.add(event.kind);
    console.warn(`[contracts] Server event kind "${event.kind}" is not in the wire contract.`);
  }
  return JSON.stringify(event);
}
