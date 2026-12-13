import fs from 'node:fs';

import { readTraecliThread } from '@/modules/providers/list/traecli/traecli-models.provider.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
} from '@/shared/types.js';
import {
  createNormalizedMessage,
  readObjectRecord,
  readOptionalString,
  sliceTailPage,
} from '@/shared/utils.js';

const PROVIDER = 'traecli' as const;

const EMPTY_HISTORY: FetchHistoryResult = {
  messages: [],
  total: 0,
  hasMore: false,
  offset: 0,
  limit: null,
};

//----------------- ROLLOUT PARSING ------------
//
// TRAE CLI's app-server persists each thread as an append-only JSONL rollout,
// using the same response_item/event_msg envelope as the Codex rollouts it was
// built from. Only the conversation-bearing rows are read here: session
// metadata, turn context, compaction markers and lifecycle events are not
// transcript rows.

/**
 * Blocks Codex/TRAE inject as user messages instead of user text. TRAE also
 * prepends a `<system-reminder>` carrying skills and environment rules.
 */
const INJECTED_USER_MESSAGE_RE = /^\s*<(environment_context|user_instructions|system-reminder)>[\s\S]*<\/\1>\s*$/;
/**
 * TRAE also injects the project instruction files (`AGENTS.md`, and Claude's
 * compatibility file) as a user message headed by this line; the rest of that
 * message mixes the instructions with the environment context, so the header
 * alone identifies it.
 */
const INSTRUCTIONS_FILE_MESSAGE_RE = /^\s*# (?:AGENTS|CLAUDE)\.md instructions for /;
const USER_INSTRUCTIONS_BLOCK_RE = /<user_instructions>[\s\S]*?<\/user_instructions>\s*/g;
const WORKING_DIRECTORY_PREFIX_RE = /^\[Working directory: [^\]\n]*\]\n+/;

/** Renders one message payload's `content` (string, or a block list) to text. */
function readContentText(content: unknown): string {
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

/** Renders a tool output (string, block list or structured object) for the transcript card. */
function renderToolOutput(output: unknown): string {
  const text = readContentText(output);
  if (text) {
    return text;
  }
  if (output === undefined || output === null) {
    return '';
  }
  try {
    return JSON.stringify(output, null, 2);
  } catch {
    return String(output);
  }
}

/** Parses one `function_call.arguments` JSON string into the tool-input object. */
function parseToolInput(raw: unknown): unknown {
  const text = readOptionalString(raw);
  if (text === undefined) {
    return raw;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Removes injected context/instruction blocks from a stored user message. */
function cleanUserText(text: string): string {
  return text
    .replace(WORKING_DIRECTORY_PREFIX_RE, '')
    .replace(USER_INSTRUCTIONS_BLOCK_RE, '')
    .trim();
}

/** Reads one XML-like tag's inner text from a slash-command record, or null. */
function readTaggedText(text: string, tagName: string): string | null {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`).exec(text);
  return match ? match[1]!.trim() : null;
}

type SkillInvocation = { command: string; args: string };

/**
 * Recognises the user row TRAE CLI writes when a slash command expands a skill.
 *
 * The row is `<skill><command-name>/name</command-name><name>…</name>
 * <path>…</path>…the whole SKILL.md…</skill>`. Showing it verbatim would put
 * the skill file in the user's bubble, so the display is reduced to the
 * command the user typed. The arguments are written as a separate user row by
 * the CLI when present; `readRollout` folds that row back in.
 */
function readSkillInvocation(entry: AnyRecord): SkillInvocation | null {
  if (entry.type !== 'response_item') {
    return null;
  }
  const payload = readObjectRecord(entry.payload);
  if (payload?.type !== 'message' || payload.role !== 'user') {
    return null;
  }
  const text = readContentText(payload.content);
  if (!text.trimStart().startsWith('<skill>')) {
    return null;
  }
  const command = readTaggedText(text, 'command-name');
  if (!command) {
    return null;
  }
  return { command, args: readTaggedText(text, 'command-args') ?? '' };
}

/** Whether `text` already starts with the command token the user typed (`/name` or `$name`). */
function startsWithSkillCommand(text: string, command: string): boolean {
  const name = command.replace(/^\//, '');
  if (!name) {
    return false;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*[$/]${escaped}(?:\\s|$)`).test(text);
}

/** Builds the single user-visible line for a slash-command invocation. */
function buildSkillDisplayText(command: string, args: string, previousText: string): string {
  // The CLI usually writes the typed arguments as their own user row, but when
  // that row is the whole typed line (`$name args`), prefixing the command
  // again would show `/name $name args`. Keep the row as the user typed it.
  if (!args && startsWithSkillCommand(previousText, command)) {
    return previousText;
  }
  const suffix = args || previousText;
  return suffix ? `${command} ${suffix}` : command;
}

type RolloutParseResult = {
  messages: NormalizedMessage[];
  tokenUsage?: { used: number; total: number };
};

/** Converts one rollout row into normalized rows, or nothing when it is not a transcript row. */
function normalizeRolloutEntry(
  entry: AnyRecord,
  index: number,
  sessionId: string,
): NormalizedMessage[] {
  const type = readOptionalString(entry.type);
  const timestamp = readOptionalString(entry.timestamp) ?? undefined;

  if (type === 'response_item') {
    const payload = readObjectRecord(entry.payload);
    if (!payload) {
      return [];
    }
    const payloadType = readOptionalString(payload.type);
    const baseId = `traecli-${index}`;

    if (payloadType === 'message') {
      const role = readOptionalString(payload.role);
      if (role !== 'user' && role !== 'assistant') {
        return [];
      }
      let content = readContentText(payload.content);
      if (!content) {
        return [];
      }
      if (role === 'user') {
        if (INJECTED_USER_MESSAGE_RE.test(content) || INSTRUCTIONS_FILE_MESSAGE_RE.test(content)) {
          return [];
        }
        content = cleanUserText(content);
        if (!content) {
          return [];
        }
      }
      return [createNormalizedMessage({
        id: `${baseId}-${role}`,
        kind: 'text',
        role,
        content,
        sessionId,
        provider: PROVIDER,
        ...(timestamp ? { timestamp } : {}),
      })];
    }

    if (payloadType === 'reasoning') {
      const summary = readContentText(payload.summary) || readContentText(payload.content);
      if (!summary) {
        return [];
      }
      return [createNormalizedMessage({
        id: `${baseId}-thinking`,
        kind: 'thinking',
        role: 'assistant',
        content: summary,
        sessionId,
        provider: PROVIDER,
        ...(timestamp ? { timestamp } : {}),
      })];
    }

    if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
      const callId = readOptionalString(payload.call_id) ?? readOptionalString(payload.id) ?? baseId;
      return [createNormalizedMessage({
        id: `${baseId}-tool-${callId}`,
        kind: 'tool_use',
        role: 'assistant',
        toolName: readOptionalString(payload.name) ?? 'tool',
        toolInput: parseToolInput(payload.arguments ?? payload.input),
        toolId: callId,
        sessionId,
        provider: PROVIDER,
        ...(timestamp ? { timestamp } : {}),
      })];
    }

    if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
      const callId = readOptionalString(payload.call_id) ?? readOptionalString(payload.id) ?? baseId;
      return [createNormalizedMessage({
        id: `${baseId}-tool-result-${callId}`,
        kind: 'tool_result',
        role: 'user',
        content: renderToolOutput(payload.output),
        isError: payload.is_error === true,
        toolId: callId,
        sessionId,
        provider: PROVIDER,
        ...(timestamp ? { timestamp } : {}),
      })];
    }

    return [];
  }

  return [];
}

/** Reads one rollout, keeping the newest token-count snapshot when it has one. */
function readRollout(rolloutPath: string, sessionId: string): RolloutParseResult {
  let content: string;
  try {
    content = fs.readFileSync(rolloutPath, 'utf8');
  } catch {
    return { messages: [] };
  }

  const messages: NormalizedMessage[] = [];
  let tokenUsage: { used: number; total: number } | undefined;

  content.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const entry = readObjectRecord(parsed);
    if (!entry) {
      return;
    }

    if (entry.type === 'event_msg') {
      const payload = readObjectRecord(entry.payload);
      if (payload?.type === 'token_count') {
        const info = readObjectRecord(payload.info);
        const usage = readObjectRecord(info?.total_token_usage);
        if (usage) {
          tokenUsage = {
            used: Number(usage.total_tokens ?? 0),
            total: Number(info?.model_context_window ?? 200_000),
          };
        }
      }
      return;
    }

    const skill = readSkillInvocation(entry);
    if (skill) {
      // The CLI writes the typed args as their own user row just before the
      // expansion. Folding them into one line matches what the user typed, and
      // the transcript's intervening developer rows are not rendered, so the
      // previous normalized message is that args row.
      const previous = messages[messages.length - 1];
      if (previous && previous.kind === 'text' && previous.role === 'user') {
        previous.content = buildSkillDisplayText(skill.command, skill.args, previous.content ?? '');
        return;
      }
      for (const message of normalizeRolloutEntry(entry, index, sessionId)) {
        message.content = buildSkillDisplayText(skill.command, skill.args, '');
        messages.push(message);
      }
      return;
    }

    messages.push(...normalizeRolloutEntry(entry, index, sessionId));
  });

  return { messages, ...(tokenUsage ? { tokenUsage } : {}) };
}

type TraecliIndexSummary = {
  /** Newest user/assistant row timestamp, used as the unread watermark. */
  updatedAt: string | null;
  /** First real user input, used as a session-title fallback when the store has none. */
  firstUserText: string | null;
};

/**
 * Reads the two index fields a rollout carries without fully normalizing it:
 * the newest conversation timestamp and the first real user input.
 *
 * Slash-command rows contribute their command (and inline args) rather than
 * the expanded skill text. Injected context and instruction files are skipped
 * with the same rules the history reader uses. Consumed by
 * `traecli-session-synchronizer.provider.ts` so a thread index pass reads each
 * rollout once.
 */
export function readTraecliIndexSummary(rolloutPath: string): TraecliIndexSummary {
  let content: string;
  try {
    content = fs.readFileSync(rolloutPath, 'utf8');
  } catch {
    return { updatedAt: null, firstUserText: null };
  }

  let newest: string | null = null;
  let firstUserText: string | null = null;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('"response_item"')) {
      continue;
    }
    try {
      const entry = readObjectRecord(JSON.parse(trimmed));
      if (!entry) {
        continue;
      }
      const payload = readObjectRecord(entry.payload);
      if (payload?.type !== 'message' || (payload.role !== 'user' && payload.role !== 'assistant')) {
        continue;
      }
      const timestamp = readOptionalString(entry?.timestamp);
      if (timestamp && (!newest || timestamp > newest)) {
        newest = timestamp;
      }
      if (payload.role === 'user' && firstUserText === null) {
        const skill = readSkillInvocation(entry);
        if (skill) {
          firstUserText = buildSkillDisplayText(skill.command, skill.args, '');
        } else {
          const raw = readContentText(payload.content);
          if (
            raw
            && !INJECTED_USER_MESSAGE_RE.test(raw)
            && !INSTRUCTIONS_FILE_MESSAGE_RE.test(raw)
          ) {
            const cleaned = cleanUserText(raw);
            if (cleaned) {
              firstUserText = cleaned;
            }
          }
        }
      }
    } catch {
      // Malformed lines are skipped, as in the history reader.
    }
  }
  return { updatedAt: newest, firstUserText };
}

/** Reads the newest conversation timestamp from a rollout, for the unread watermark. */
export function readTraecliContentUpdatedAt(rolloutPath: string): string | null {
  return readTraecliIndexSummary(rolloutPath).updatedAt;
}

/**
 * Provider registry sessions adapter for TRAE CLI rollouts.
 *
 * Live events are the ACP frames the runtime emits; history is read from the
 * thread's rollout JSONL, whose path comes from TRAE CLI's own `threads` store.
 * Consumed by `sessionsService`.
 */
export class TraecliSessionsProvider implements IProviderSessions {
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const event = readObjectRecord(raw);
    if (!event) {
      return [];
    }
    const type = readOptionalString(event.type);

    if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
      const content = readOptionalString(event.content);
      if (!content) {
        return [];
      }
      const messageId = readOptionalString(event.messageId);
      return [createNormalizedMessage({
        kind: type === 'agent_message_chunk' ? 'text' : 'thinking',
        role: 'assistant',
        content,
        sessionId,
        provider: PROVIDER,
        ...(messageId ? { id: messageId } : {}),
      })];
    }

    if (type === 'tool_call') {
      const toolCallId = readOptionalString(event.toolCallId);
      return [createNormalizedMessage({
        kind: 'tool_use',
        role: 'assistant',
        toolName: readOptionalString(event.toolName) ?? 'tool',
        toolInput: event.input,
        toolId: toolCallId,
        id: toolCallId ? `traecli-tool-${toolCallId}` : undefined,
        sessionId,
        provider: PROVIDER,
      })];
    }

    if (type === 'tool_call_update') {
      const toolCallId = readOptionalString(event.toolCallId);
      return [createNormalizedMessage({
        kind: 'tool_result',
        role: 'user',
        content: renderToolOutput(event.content ?? event.output),
        isError: event.isError === true,
        toolId: toolCallId,
        id: toolCallId ? `traecli-tool-result-${toolCallId}` : undefined,
        sessionId,
        provider: PROVIDER,
      })];
    }

    return [];
  }

  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    const thread = readTraecliThread(providerSessionId);
    const rolloutPath = options.transcriptPath ?? thread?.rolloutPath;
    if (!rolloutPath) {
      return EMPTY_HISTORY;
    }

    const result = readRollout(rolloutPath, sessionId);
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const total = result.messages.length;
    const { page, hasMore } = sliceTailPage(result.messages, normalizedLimit, normalizedOffset);

    return {
      messages: page,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      ...(result.tokenUsage ? { tokenUsage: result.tokenUsage } : {}),
    };
  }
}
