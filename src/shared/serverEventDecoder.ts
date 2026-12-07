/**
 * The single client ingress for chat websocket frames.
 *
 * A frame whose `kind` is outside the wire contract is dropped before it can
 * reach any handler: previously such a frame flowed into `appendRealtime` and
 * could leave an empty row behind. The drop is counted and logged once per
 * kind, so a server/client mismatch is visible instead of silently shrinking
 * the transcript.
 *
 * Frames with no `kind` at all are legacy `type`-based messages that share the
 * same socket (`taskmaster-project-updated`); they were never part of the kind
 * contract and pass through untouched.
 */

import { isDecodableServerEventKind } from '@shared/contracts/server-events';
import type { ServerEvent } from '@shared/contracts/server-events';

const counts = new Map<string, number>();
const warned = new Set<string>();

function recordUnknownKind(kind: string): void {
  counts.set(kind, (counts.get(kind) ?? 0) + 1);
  if (warned.has(kind)) {
    return;
  }
  warned.add(kind);
  console.warn(`[realtime] Dropping server event with unknown kind "${kind}".`);
}

/**
 * Parses one already-decoded frame. Returns null for anything the handlers
 * must not see: unknown `kind`, a non-string `kind`, or a non-object payload.
 */
export function decodeServerEvent(payload: unknown): ServerEvent | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const frame = payload as ServerEvent;
  if (frame.kind === undefined) {
    return frame;
  }
  if (typeof frame.kind === 'string' && isDecodableServerEventKind(frame.kind)) {
    return frame;
  }

  recordUnknownKind(typeof frame.kind === 'string' ? frame.kind : String(frame.kind));
  return null;
}

/** Snapshot of dropped frames by kind, most frequent first. */
export function getUnknownServerEventCounts(): Array<{ kind: string; count: number }> {
  return [...counts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((left, right) => right.count - left.count || left.kind.localeCompare(right.kind));
}

/** Test-only: process-lifetime counters must not leak between cases. */
export function resetServerEventDecoderForTests(): void {
  counts.clear();
  warned.clear();
}
