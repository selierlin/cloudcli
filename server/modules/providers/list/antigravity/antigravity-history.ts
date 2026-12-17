import { spawn } from 'node:child_process';

import {
  buildAntigravityEnv,
  resolveAntigravityCommand,
} from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { normalizeAntigravityUpdate } from '@/modules/providers/list/antigravity/antigravity-frames.js';
import { AcpClient } from '@/modules/providers/shared/acp/acp.client.js';
import type { NormalizedMessage } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

/**
 * Reads one Antigravity conversation by replaying it.
 *
 * The CLI stores each conversation in a per-conversation SQLite file whose
 * `steps.step_payload` column is protobuf, and a summary database whose
 * full-text index keeps message text but no tool calls. Neither is usable as a
 * transcript, so history comes from the CLI itself: `session/load` replays the
 * conversation as ordinary `session/update` frames, tool calls and their
 * outputs included, and this reader normalizes that replay with the same code
 * the live stream uses.
 *
 * The replay runs on its own short-lived child process. `session/load` on the
 * shared runtime child would attach the conversation to the process that is
 * also driving the user's live turn, and a second attach there makes the two
 * owners race for the same conversation; a private child can be discarded the
 * moment the replay ends, which is why the cost of one spawn per read (about a
 * second on a warm cache) buys a reader with no shared state.
 */

/** How long one replay may take before the read is abandoned. */
const REPLAY_TIMEOUT_MS = 20_000;

/** Context window the CLI reports for every conversation (`usage_update.size`). */
const DEFAULT_CONTEXT_WINDOW = 1_048_576;

/** Reads a non-negative number off an ACP usage field, treating anything else as 0. */
function readUsageNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

type ReplayResult = {
  messages: NormalizedMessage[];
  tokenUsage: { used: number; total: number } | null;
};

/**
 * Accumulated text per segment.
 *
 * A live turn sends a delta per chunk, but the replay sends one frame holding
 * the whole message, and a long answer can also arrive split across several
 * frames sharing one `messageId`. Rebuilding the segment from the id keeps both
 * shapes rendering identically: the row always holds the text so far.
 */
function createSegmentAccumulator(): {
  take(key: string, text: string): string;
} {
  const buffers = new Map<string, string>();
  return {
    take(key, text) {
      const next = (buffers.get(key) ?? '') + text;
      buffers.set(key, next);
      return next;
    },
  };
}

/**
 * Replays one conversation and returns its normalized rows.
 *
 * Returns null when the CLI is missing, the conversation is unknown to it, or
 * the replay fails — the caller then reports an empty transcript, which is what
 * the other providers do for a session whose artifact is not there (yet).
 */
export async function replayAntigravityConversation(
  providerSessionId: string,
  cwd: string,
): Promise<ReplayResult | null> {
  const { command, baseArgs } = resolveAntigravityCommand();
  if (!command) {
    return null;
  }

  const messages: NormalizedMessage[] = [];
  const accumulator = createSegmentAccumulator();
  let tokenUsage: ReplayResult['tokenUsage'] = null;

  const child = spawn(command, [...baseArgs, 'acp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildAntigravityEnv(),
  });

  const client = new AcpClient(child, {
    // Everything this reader needs comes from the raw frames: a replayed
    // `tool_call` carries its own output, and the typed callbacks drop it.
    onRawUpdate: (_sessionId, update) => {
      const kind = update.sessionUpdate;
      if (kind === 'agent_message_chunk') {
        const text = readObjectRecord(update.content)?.text;
        if (typeof text === 'string' && text) {
          const messageId = typeof update.messageId === 'string' ? update.messageId : 'segment';
          messages.push(...normalizeAntigravityUpdate(
            { ...update, content: { type: 'text', text: accumulator.take(messageId, text) } },
            null,
          ));
        }
        return;
      }
      if (kind === 'agent_thought_chunk') {
        const text = readObjectRecord(update.content)?.text;
        if (typeof text === 'string' && text) {
          const messageId = typeof update.messageId === 'string' ? update.messageId : 'segment';
          messages.push(...normalizeAntigravityUpdate(
            { ...update, content: { type: 'text', text: accumulator.take(`thinking:${messageId}`, text) } },
            null,
          ));
        }
        return;
      }
      if (kind === 'usage_update') {
        const used = readUsageNumber(update.used);
        if (used > 0) {
          tokenUsage = { used, total: readUsageNumber(update.size) || DEFAULT_CONTEXT_WINDOW };
        }
        return;
      }
      messages.push(...normalizeAntigravityUpdate(update, null));
    },
    onRequestPermission: (_sessionId, _request, respond) => {
      // A replay never runs a tool, so no permission request should arrive; an
      // unexpected one is declined rather than left hanging.
      respond({ outcome: 'cancelled' });
    },
  }, { logPrefix: 'Antigravity ACP', requestTimeoutMs: REPLAY_TIMEOUT_MS });

  try {
    await withTimeout((async () => {
      await client.initialize();
      await client.loadSession(providerSessionId, cwd);
    })(), REPLAY_TIMEOUT_MS);

    return { messages, tokenUsage };
  } catch (error) {
    console.warn(
      `[Antigravity] Could not replay conversation ${providerSessionId}: `
      + (error instanceof Error ? error.message : String(error)),
    );
    return null;
  } finally {
    client.close();
  }
}

/** Rejects when `promise` has not settled within `timeoutMs`. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`replay timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
