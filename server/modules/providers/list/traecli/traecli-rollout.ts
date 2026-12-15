import fs from 'node:fs';

import type { AnyRecord } from '@/shared/types.js';
import { AppError, readObjectRecord, readOptionalString } from '@/shared/utils.js';

// ---------- TRAE CLI rollout parsing primitives ----------
//
// The history reader, the index summary and the fork adapter all decode the same
// append-only rollout. This file owns the pieces they must agree on: which rows
// are real conversation (and therefore define a turn), how a message payload's
// text is rendered, and which turn a message belongs to.

/**
 * Blocks Codex/TRAE inject as user messages instead of user text. TRAE also
 * prepends a `<system-reminder>` carrying skills and environment rules.
 */
export const INJECTED_USER_MESSAGE_RE = /^\s*<(environment_context|user_instructions|system-reminder)>[\s\S]*<\/\1>\s*$/;

/**
 * TRAE also injects the project instruction files (`AGENTS.md`, and Claude's
 * compatibility file) as a user message headed by this line; the rest of that
 * message mixes the instructions with the environment context, so the header
 * alone identifies it.
 */
export const INSTRUCTIONS_FILE_MESSAGE_RE = /^\s*# (?:AGENTS|CLAUDE)\.md instructions for /;

const USER_INSTRUCTIONS_BLOCK_RE = /<user_instructions>[\s\S]*?<\/user_instructions>\s*/g;
const WORKING_DIRECTORY_PREFIX_RE = /^\[Working directory: [^\]\n]*\]\n+/;

/** Renders one message payload's `content` (string, or a block list) to text. */
export function readContentText(content: unknown): string {
  const direct = readOptionalString(content);
  if (direct !== undefined) {
    return direct;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const raw of content) {
    const block = readObjectRecord(raw);
    // ACP tool updates wrap the text one level deeper as
    // `{ type: 'content', content: { type: 'text', text } }`.
    const nested = readObjectRecord(block?.content);
    const text = readOptionalString(block?.text)
      ?? readOptionalString(block?.content)
      ?? readOptionalString(nested?.text);
    if (text) {
      parts.push(text);
    }
  }
  return parts.join('');
}

/** Removes injected context/instruction blocks from a stored user message. */
export function cleanUserText(text: string): string {
  return text
    .replace(WORKING_DIRECTORY_PREFIX_RE, '')
    .replace(USER_INSTRUCTIONS_BLOCK_RE, '')
    .trim();
}

/** The turn a message payload belongs to, or null when the row does not record one. */
export function readTurnId(payload: AnyRecord): string | null {
  const metadata = readObjectRecord(payload.internal_chat_message_metadata_passthrough);
  return readOptionalString(metadata?.turn_id) ?? null;
}

/**
 * One TRAE turn as far as forking and editing need to know it.
 *
 * A turn is the smallest unit `session/fork` can cut at, so anchors are turn
 * ids rather than message ids: TRAE's own assistant ids are not guaranteed
 * unique in synthetic or compacted rollouts.
 */
export type TraecliTurnPlan = {
  turnId: string;
  /** Native assistant message ids in this turn, first to last. */
  assistantIds: string[];
  /** True when the turn carries a displayed user prompt. */
  hasUserPrompt: boolean;
};

/**
 * The rollout rows the anchor rules need, read in one pass.
 *
 * `turns` is the plan a fork or an edit cuts against. `cutAnchorOrdinal` maps
 * each turn to the rollout row a fork anchors on when it keeps everything
 * before that turn; compaction rows are line positions in the same rollout, so
 * the two are directly comparable. `lastCompactedOrdinal` is the newest
 * `compacted` row, which is the earliest point `session/fork` still accepts.
 */
export type TraecliAnchorWindow = {
  turns: TraecliTurnPlan[];
  cutAnchorOrdinal: Map<string, number>;
  lastCompactedOrdinal: number | null;
};

type TraecliTurnScan = {
  turnId: string;
  assistantRows: Array<{ id: string; ordinal: number }>;
  hasUserPrompt: boolean;
};

/** Parses one rollout's text into the anchor window (see `TraecliAnchorWindow`). */
export function parseTraecliAnchorWindow(content: string): TraecliAnchorWindow {
  const scans: TraecliTurnScan[] = [];
  const byId = new Map<string, TraecliTurnScan>();
  let lastCompactedOrdinal: number | null = null;

  const lines = content.split(/\r?\n/);
  for (let ordinal = 0; ordinal < lines.length; ordinal += 1) {
    const trimmed = lines[ordinal]!.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const entry = readObjectRecord(parsed);
    if (!entry) {
      continue;
    }

    if (entry.type === 'compacted') {
      lastCompactedOrdinal = ordinal;
      continue;
    }
    if (entry.type !== 'response_item') {
      continue;
    }
    const payload = readObjectRecord(entry.payload);
    if (payload?.type !== 'message') {
      continue;
    }
    const role = readOptionalString(payload.role);
    if (role !== 'user' && role !== 'assistant') {
      continue;
    }
    const turnId = readTurnId(payload);
    if (!turnId) {
      continue;
    }

    if (role === 'user') {
      // Only a displayed prompt starts a turn; injected context and empty rows
      // are not boundaries a fork or an edit could address.
      const text = readContentText(payload.content);
      if (!text) {
        continue;
      }
      if (INJECTED_USER_MESSAGE_RE.test(text) || INSTRUCTIONS_FILE_MESSAGE_RE.test(text)) {
        continue;
      }
      if (!cleanUserText(text)) {
        continue;
      }
    }

    let turn = byId.get(turnId);
    if (!turn) {
      turn = { turnId, assistantRows: [], hasUserPrompt: false };
      byId.set(turnId, turn);
      scans.push(turn);
    }
    if (role === 'user') {
      turn.hasUserPrompt = true;
    } else {
      const messageId = readOptionalString(payload.id);
      if (messageId) {
        turn.assistantRows.push({ id: messageId, ordinal });
      }
    }
  }

  // A fork cuts at the first assistant id that is unique across the transcript
  // (see `resolveTraecliForkMessageId`); remember that row's position so the
  // history reader can tell whether the cut survived the newest compaction.
  const counts = new Map<string, number>();
  for (const turn of scans) {
    for (const row of turn.assistantRows) {
      counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
    }
  }
  const cutAnchorOrdinal = new Map<string, number>();
  for (const turn of scans) {
    const cut = turn.assistantRows.find((row) => (counts.get(row.id) ?? 0) === 1);
    if (cut) {
      cutAnchorOrdinal.set(turn.turnId, cut.ordinal);
    }
  }

  return {
    turns: scans.map((turn) => ({
      turnId: turn.turnId,
      assistantIds: turn.assistantRows.map((row) => row.id),
      hasUserPrompt: turn.hasUserPrompt,
    })),
    cutAnchorOrdinal,
    lastCompactedOrdinal,
  };
}

/** Reads one rollout's anchor window; a missing file has no turns and no compaction. */
export function readTraecliAnchorWindow(rolloutPath: string): TraecliAnchorWindow {
  let content: string;
  try {
    content = fs.readFileSync(rolloutPath, 'utf8');
  } catch {
    return { turns: [], cutAnchorOrdinal: new Map(), lastCompactedOrdinal: null };
  }
  return parseTraecliAnchorWindow(content);
}

/**
 * Reads the conversation-bearing turns of a rollout, in order.
 *
 * Rows the history reader drops (injected context, instruction files, empty
 * messages) do not create a turn either: an anchor that pointed at one of them
 * would cut at a boundary the user cannot see.
 *
 * Consumers: `TraecliSessionsProvider.resolveEditAnchor` and
 * `TraecliForkProvider.forkSession`.
 */
export function readTraecliTurnPlan(rolloutPath: string): TraecliTurnPlan[] {
  return readTraecliAnchorWindow(rolloutPath).turns;
}

/** Counts assistant message ids across every turn, for duplicate detection. */
function countAssistantIds(turns: TraecliTurnPlan[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const turn of turns) {
    for (const id of turn.assistantIds) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Resolves where an edit of one user prompt must resume from.
 *
 * TRAE cannot rewind into the middle of a thread: the only cut is "before the
 * turn containing this assistant message". Editing prompt N therefore keeps
 * turns 1..N-1, which is the previous turn's id. The first prompt has no
 * prefix, so it returns `null` and the session starts over.
 *
 * `found` is false when the anchor is not an editable prompt or when the cut
 * cannot be materialised (the target turn has no reply to anchor on, or the
 * previous turn never closed).
 *
 * Consumers: `TraecliSessionsProvider.resolveEditAnchor`.
 */
export function resolveTraecliEditBoundary(
  turns: TraecliTurnPlan[],
  turnId: string,
): { found: boolean; resumeThroughId: string | null } {
  const missing = { found: false, resumeThroughId: null };
  const index = turns.findIndex((turn) => turn.turnId === turnId);
  if (index < 0) {
    return missing;
  }

  const target = turns[index]!;
  // Only a displayed prompt is editable, and the cut needs a message in that
  // same turn to anchor TRAE's "before this turn" fork.
  if (!target.hasUserPrompt || target.assistantIds.length === 0) {
    return missing;
  }
  if (index === 0) {
    return { found: true, resumeThroughId: null };
  }

  const previous = turns[index - 1]!;
  if (previous.assistantIds.length === 0) {
    return missing;
  }
  return { found: true, resumeThroughId: previous.turnId };
}

/**
 * Maps "keep through this turn" onto TRAE's `session/fork` anchor.
 *
 * TRAE's only anchor is "cut before the turn containing this assistant
 * message", so keeping turns 1..T needs the first assistant of turn T+1.
 * Keeping every turn is expressed by omitting the anchor. A turn that has not
 * produced a reply yet cannot be cut around, so it is refused rather than
 * copied with an unanswered prompt.
 *
 * Consumers: `TraecliForkProvider.forkSession`.
 */
export function resolveTraecliForkMessageId(
  turns: TraecliTurnPlan[],
  throughTurnId: string | null,
): string | undefined {
  if (turns.length === 0) {
    throw new AppError('This TRAE session has no turn to fork yet.', {
      code: 'FORK_SOURCE_NOT_READY',
      statusCode: 409,
    });
  }

  if (!throughTurnId) {
    const last = turns[turns.length - 1]!;
    if (last.assistantIds.length === 0) {
      throw new AppError('This TRAE session is still running; fork it after the current turn ends.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }
    return undefined;
  }

  const index = turns.findIndex((turn) => turn.turnId === throughTurnId);
  if (index < 0) {
    throw new AppError('That message cannot be forked from.', {
      code: 'FORK_ANCHOR_INVALID',
      statusCode: 409,
    });
  }

  if (index === turns.length - 1) {
    // Keeping every turn is the whole-conversation copy, which needs no anchor.
    if (turns[index]!.assistantIds.length === 0) {
      throw new AppError('This TRAE session is still running; fork it after the current turn ends.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }
    return undefined;
  }

  const next = turns[index + 1]!;
  if (next.assistantIds.length === 0) {
    throw new AppError('The next turn is still running; fork it after that turn ends.', {
      code: 'FORK_SOURCE_NOT_READY',
      statusCode: 409,
    });
  }

  // TRAE ids are unique in real rollouts, but a compacted or synthetic
  // transcript can repeat one; picking the first collision would cut at a
  // turn the user did not choose.
  const counts = countAssistantIds(turns);
  const anchor = next.assistantIds.find((id) => (counts.get(id) ?? 0) === 1);
  if (!anchor) {
    throw new AppError('That message cannot be forked from because its id is not unique in this transcript.', {
      code: 'FORK_ANCHOR_INVALID',
      statusCode: 409,
    });
  }
  return anchor;
}

/**
 * Resolves the fork anchor for a side question on a conversation that may
 * still be running.
 *
 * A side question must never see a prompt the source has not answered yet, or
 * the model answers that prompt instead of the question. The copy therefore
 * stops at the newest turn that already has a reply; a trailing in-flight turn
 * is excluded when it has produced at least one assistant message to anchor the
 * cut on. With no completed turn, there is nothing to ask against.
 *
 * Consumers: the TRAE CLI runtime's `askSideQuestion`.
 */
export function resolveTraecliSideQuestionMessageId(
  turns: TraecliTurnPlan[],
): string | undefined {
  let lastCompleteIndex = -1;
  for (let index = 0; index < turns.length; index += 1) {
    if (turns[index]!.assistantIds.length > 0) {
      lastCompleteIndex = index;
    }
  }
  if (lastCompleteIndex < 0) {
    throw new AppError('This TRAE session has no completed turn to ask a side question from yet.', {
      code: 'SIDE_QUESTION_NOT_READY',
      statusCode: 409,
    });
  }
  return resolveTraecliForkMessageId(turns, turns[lastCompleteIndex]!.turnId);
}
