import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { TraecliForkProvider } from '@/modules/providers/list/traecli/traecli-fork.provider.js';
import { readTraecliThread } from '@/modules/providers/list/traecli/traecli-models.provider.js';
import {
  cleanUserText,
  INJECTED_USER_MESSAGE_RE,
  INSTRUCTIONS_FILE_MESSAGE_RE,
  parseTraecliAnchorWindow,
  readContentText,
  readTraecliTurnPlan,
  resolveTraecliEditBoundary,
  readTurnId,
  type TraecliAnchorWindow,
} from '@/modules/providers/list/traecli/traecli-rollout.js';
import { traecliRuntime } from '@/modules/providers/list/traecli/traecli-runtime.provider.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  SubagentActivity,
  SubagentInfo,
} from '@/shared/types.js';
import {
  AppError,
  createNormalizedMessage,
  readObjectRecord,
  readOptionalString,
  sliceTailPage,
  truncateSubagentActivity,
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
// transcript rows. The injected-context filters live in `traecli-rollout.ts`
// because the fork adapter must agree with this reader on what a turn is.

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

const TRAE_ROLLOUT_BLOB_RE = /^traex-rollout-blob:v1:sha256:([0-9a-f]+)(?::\d+)?$/;

/**
 * Resolves a `traex-rollout-blob:` reference to its inline data URL.
 *
 * TRAE stores attachment bytes next to the rollout under
 * `<rollout>.artifacts/rollout-blobs/sha256/<first2>/<hash>`; the file content
 * is itself a `data:image/...` string. A missing or non-image blob is skipped
 * because `ChatImage` has no remote-URL carrier.
 */
function readTraeRolloutBlob(rolloutPath: string, imageUrl: string): string | undefined {
  const match = TRAE_ROLLOUT_BLOB_RE.exec(imageUrl);
  if (!match) {
    return undefined;
  }
  const hash = match[1];
  const blobPath = path.join(
    `${rolloutPath.replace(/\.jsonl$/i, '')}.artifacts`,
    'rollout-blobs',
    'sha256',
    hash.slice(0, 2),
    hash,
  );
  try {
    const value = fs.readFileSync(blobPath, 'utf8').trim();
    return value.startsWith('data:image/') ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the image attachments of a TRAE message. Inline `data:` URLs and
 * resolved rollout blobs become `ChatImage.data`; `local_image.path` keeps the
 * file attachment. Remote URLs are skipped because the contract cannot carry
 * them.
 */
function readTraeMessageImages(
  content: unknown,
  rolloutPath: string,
): Array<{ data?: string; path?: string }> {
  if (!Array.isArray(content)) {
    return [];
  }
  const images: Array<{ data?: string; path?: string }> = [];
  for (const raw of content) {
    const block = readObjectRecord(raw);
    if (!block) {
      continue;
    }
    if (block.type === 'local_image') {
      const imagePath = readOptionalString(block.path);
      if (imagePath) {
        images.push({ path: imagePath });
      }
      continue;
    }
    if (block.type !== 'input_image' && block.type !== 'image') {
      continue;
    }
    const value = readOptionalString(block.image_url);
    if (!value) {
      continue;
    }
    if (value.startsWith('data:image/')) {
      images.push({ data: value });
      continue;
    }
    const blob = readTraeRolloutBlob(rolloutPath, value);
    if (blob) {
      images.push({ data: blob });
    }
  }
  return images;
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

/** Upper bound on how much of a subagent's timeline reaches the client. */
const MAX_TRANSMITTED_SUBAGENT_ACTIVITIES = 200;

/** One `Agent` call whose child thread may hold a timeline to attach. */
type TraecliSubagentRecord = {
  callId: string;
  threadId: string | null;
  description?: string;
  type?: string;
  name?: string;
  model?: string;
  completed: boolean;
  message?: NormalizedMessage;
};

/** Flattens a child thread's rows into the activity list a subagent panel renders. */
function toSubagentActivities(messages: NormalizedMessage[]): SubagentActivity[] {
  const activities: SubagentActivity[] = [];
  const toolsByCallId = new Map<string, SubagentActivity>();
  for (const message of messages) {
    if ((message.kind === 'text' && message.role === 'assistant') || message.kind === 'thinking') {
      if (!message.content) {
        continue;
      }
      activities.push({
        kind: message.kind === 'thinking' ? 'thinking' : 'text',
        content: message.content,
        ...(message.timestamp ? { timestamp: message.timestamp } : {}),
      });
      continue;
    }
    if (message.kind === 'tool_use' && message.toolId) {
      const entry: SubagentActivity = {
        kind: 'tool',
        toolId: message.toolId,
        toolName: message.toolName,
        ...(message.toolInput !== undefined ? { toolInput: message.toolInput } : {}),
        ...(message.timestamp ? { timestamp: message.timestamp } : {}),
      };
      toolsByCallId.set(message.toolId, entry);
      activities.push(entry);
      continue;
    }
    if (message.kind === 'tool_result' && message.toolId) {
      const entry = toolsByCallId.get(message.toolId);
      if (entry) {
        entry.toolResult = {
          ...(message.content !== undefined ? { content: message.content } : {}),
          ...(message.isError ? { isError: true } : {}),
        };
      }
    }
  }
  return activities;
}

/** Reads a spawned agent's own rollout (TRAE stores one thread per agent). */
function readTraecliSubagentActivities(threadId: string): SubagentActivity[] {
  const thread = readTraecliThread(threadId);
  if (!thread) {
    return [];
  }
  return toSubagentActivities(readRollout(thread.rolloutPath, threadId).messages);
}

/**
 * Hangs each spawned agent's timeline and lifecycle off the `Agent` row that
 * started it, the shape every provider's subagent panel consumes.
 */
function attachTraecliSubagents(records: Map<string, TraecliSubagentRecord>): void {
  for (const record of records.values()) {
    if (!record.message) {
      continue;
    }
    const activities = record.threadId ? readTraecliSubagentActivities(record.threadId) : [];
    const subagent: SubagentInfo = {
      id: record.threadId ?? record.callId,
      status: record.completed ? 'completed' : 'running',
      ...(record.description ? { description: record.description } : {}),
      ...(record.type ? { type: record.type } : {}),
      ...(record.name ? { name: record.name } : {}),
      ...(record.model ? { model: record.model } : {}),
      ...(activities.length > 0 ? { activityCount: activities.length } : {}),
    };
    record.message.subagent = subagent;
    if (activities.length > 0) {
      record.message.subagentTools = activities
        .slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES)
        .map(truncateSubagentActivity);
    }
  }
}

/** Converts one rollout row into normalized rows, or nothing when it is not a transcript row. */
function normalizeRolloutEntry(
  entry: AnyRecord,
  index: number,
  sessionId: string,
  rolloutPath: string,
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
      const images = role === 'user' ? readTraeMessageImages(payload.content, rolloutPath) : [];
      let content = readContentText(payload.content);
      if (!content && images.length === 0) {
        return [];
      }
      if (role === 'user') {
        if (content && (INJECTED_USER_MESSAGE_RE.test(content) || INSTRUCTIONS_FILE_MESSAGE_RE.test(content))) {
          return [];
        }
        content = content ? cleanUserText(content) : '';
        if (!content && images.length === 0) {
          return [];
        }
      }
      // The turn is TRAE's smallest forkable unit, so every text row carries the
      // same `forkAnchorId`. Only a user's own prompt is editable: injected
      // context never reaches this branch, so the text kind alone is enough.
      const turnId = readTurnId(payload);
      return [createNormalizedMessage({
        id: `${baseId}-${role}`,
        kind: 'text',
        role,
        content,
        ...(images.length > 0 ? { images } : {}),
        sessionId,
        provider: PROVIDER,
        ...(timestamp ? { timestamp } : {}),
        ...(turnId ? { forkAnchorId: turnId } : {}),
        ...(turnId && role === 'user' ? { transcriptAnchorId: turnId } : {}),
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

/**
 * Drops fork anchors TRAE cannot materialise right now.
 *
 * A fork copies everything before its anchor's turn, so keeping turn N needs
 * the first assistant item of turn N+1. That cut is missing in two cases: turn
 * N+1 has not produced an assistant message yet (a turn that was just started,
 * or a tool-only turn still running), or the cut row predates the newest
 * context compaction. TRAE answers either with `-32602 Invalid params`, so the
 * anchor is withdrawn and the UI hides the action instead of offering a branch
 * point that cannot work. Withdrawing it also makes the default aside cut move
 * to the newest turn that is actually forkable.
 *
 * Edit anchors are different: editing turn N cuts at turn N's own assistant
 * rows, so only compaction can invalidate them. The first prompt keeps its edit
 * anchor because it starts the thread over, and a fork of the last turn is the
 * whole-conversation copy.
 */
function withdrawUnforkableAnchors(
  messages: NormalizedMessage[],
  window: TraecliAnchorWindow,
): void {
  const { turns, cutAnchorOrdinal, lastCompactedOrdinal } = window;
  const indexByTurn = new Map(turns.map((turn, index) => [turn.turnId, index]));
  const cutSurvived = (turnId: string): boolean => {
    const ordinal = cutAnchorOrdinal.get(turnId);
    if (ordinal === undefined) {
      return false;
    }
    return lastCompactedOrdinal === null || ordinal > lastCompactedOrdinal;
  };

  for (const message of messages) {
    if (message.transcriptAnchorId && lastCompactedOrdinal !== null) {
      const index = indexByTurn.get(message.transcriptAnchorId);
      // Editing turn N forks at turn N's own assistant rows.
      if (index !== undefined && index > 0 && !cutSurvived(message.transcriptAnchorId)) {
        delete message.transcriptAnchorId;
      }
    }
    if (message.forkAnchorId) {
      const index = indexByTurn.get(message.forkAnchorId);
      if (index === undefined) {
        continue;
      }
      const next = turns[index + 1];
      // No next turn is the whole-conversation copy, which still works;
      // otherwise the fork cuts at the next turn's first assistant.
      if (next && !cutSurvived(next.turnId)) {
        delete message.forkAnchorId;
      }
    }
  }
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
  // Spawn events name the child thread after the `Agent` call row; the maps
  // join the two, and the child rollout supplies the timeline.
  const subagentsByCallId = new Map<string, TraecliSubagentRecord>();
  const subagentsByThreadId = new Map<string, TraecliSubagentRecord>();
  const readSubagentRecord = (callId: string): TraecliSubagentRecord => {
    const existing = subagentsByCallId.get(callId);
    if (existing) {
      return existing;
    }
    const created: TraecliSubagentRecord = { callId, threadId: null, completed: false };
    subagentsByCallId.set(callId, created);
    return created;
  };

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
      const item = readObjectRecord(payload?.item);
      if (item?.type === 'CollabAgentToolCall' && item.tool === 'spawn_agent') {
        const callId = readOptionalString(item.id);
        const receiverIds = Array.isArray(item.receiver_thread_ids)
          ? item.receiver_thread_ids.filter((value): value is string => typeof value === 'string')
          : [];
        const threadId = receiverIds[0];
        if (callId && threadId) {
          const record = readSubagentRecord(callId);
          record.threadId = threadId;
          record.model = readOptionalString(item.model) ?? record.model;
          const receiver = Array.isArray(item.receiver_agents)
            ? readObjectRecord(item.receiver_agents[0])
            : undefined;
          record.name = readOptionalString(receiver?.agent_nickname) ?? record.name;
          subagentsByThreadId.set(threadId, record);
        }
      } else if (item?.type === 'SubAgentActivity') {
        const threadId = readOptionalString(item.agent_thread_id);
        const record = threadId ? subagentsByThreadId.get(threadId) : undefined;
        if (record) {
          record.completed = record.completed || item.kind === 'completed';
          record.name = record.name ?? readOptionalString(item.agent_path)?.split('/').filter(Boolean).pop();
        }
      } else if (item?.type === 'TaskNotification') {
        const notification = readObjectRecord(item.task_notification);
        const completion = readObjectRecord(notification?.completion);
        const threadId = readOptionalString(completion?.childThreadId);
        const record = threadId ? subagentsByThreadId.get(threadId) : undefined;
        if (record && completion?.status === 'completed') {
          record.completed = true;
        }
      }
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
      for (const message of normalizeRolloutEntry(entry, index, sessionId, rolloutPath)) {
        message.content = buildSkillDisplayText(skill.command, skill.args, '');
        messages.push(message);
      }
      return;
    }

    const normalized = normalizeRolloutEntry(entry, index, sessionId, rolloutPath);
    messages.push(...normalized);

    // TRAE records a spawn as an `Agent` function call whose arguments carry
    // the description and preset; the child thread id arrives in the paired
    // `CollabAgentToolCall` event.
    const payload = readObjectRecord(entry.payload);
    if (payload?.type === 'function_call' && payload.name === 'Agent') {
      const callId = readOptionalString(payload.call_id) ?? readOptionalString(payload.id);
      if (callId) {
        const args = readObjectRecord(parseToolInput(payload.arguments));
        const record = readSubagentRecord(callId);
        record.message = normalized.find(
          (message) => message.kind === 'tool_use' && message.toolId === callId,
        ) ?? record.message;
        record.description = readOptionalString(args?.description) ?? record.description;
        record.type = readOptionalString(args?.subagent_type) ?? record.type;
      }
    }
  });

  withdrawUnforkableAnchors(messages, parseTraecliAnchorWindow(content));
  attachTraecliSubagents(subagentsByCallId);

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
  private readonly fork = new TraecliForkProvider();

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

  /**
   * Resolves where an edited prompt must resume from.
   *
   * The anchor is a turn id (`transcriptAnchorId`), because TRAE can only cut
   * between turns. The answer is the previous turn's id, which the rewind then
   * forks through; the first prompt answers `null` and starts over.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const missing = { found: false, resumeThroughId: null };
    const row = sessionsDb.getSessionById(sessionId);
    const providerSessionId = row?.provider_session_id?.trim();
    if (!row || !providerSessionId) {
      return missing;
    }

    const rolloutPath = readTraecliThread(providerSessionId)?.rolloutPath ?? row.jsonl_path;
    if (!rolloutPath) {
      return missing;
    }
    return resolveTraecliEditBoundary(readTraecliTurnPlan(rolloutPath), anchorId);
  }

  /**
   * Rewinds a TRAE session so `keepThroughId` is the last turn it holds.
   *
   * The CLI has no truncation: an edit materialises a fork of the kept prefix
   * and moves the row onto it, exactly like the fork action. `null` has no
   * prefix at all, so the row is detached and the next run starts a fresh
   * thread. The pre-edit thread is recorded as superseded so neither the
   * indexer nor the history reader offers it back.
   */
  async rewindSession(sessionId: string, keepThroughId: string | null): Promise<void> {
    const row = sessionsDb.getSessionById(sessionId);
    const providerSessionId = row?.provider_session_id?.trim();
    if (!row || !providerSessionId) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'EDIT_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }
    const sourceJsonlPath = row.jsonl_path ?? null;

    if (keepThroughId === null) {
      sessionsDb.supersedeAndDetachSession(sessionId, {
        providerSessionId,
        provider: PROVIDER,
        jsonlPath: sourceJsonlPath,
      });
      await releaseTraecliSession(providerSessionId);
      return;
    }

    const forked = await this.fork.forkSession({
      providerSessionId,
      jsonlPath: sourceJsonlPath,
      projectPath: row.project_path ?? '',
      upToAnchorId: keepThroughId,
    });
    sessionsDb.repointSessionToProviderSession(sessionId, {
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath ?? '',
      supersededProviderSessionId: providerSessionId,
      supersededJsonlPath: sourceJsonlPath,
    });
    await releaseTraecliSession(providerSessionId);
  }
}

/**
 * Best-effort release of one TRAE thread whose transcript was just edited away.
 *
 * The ACP child keeps the thread open for the life of the process; leaving it
 * live would let the CLI keep appending to a conversation the row no longer
 * points at. A close the child rejects is not a reason to fail the edit the
 * user already committed to.
 */
async function releaseTraecliSession(providerSessionId: string): Promise<void> {
  try {
    await traecliRuntime.disposeSession?.(providerSessionId);
  } catch (error) {
    console.warn(
      `[TRAE CLI] Could not release the edited-away session ${providerSessionId}: `
      + (error instanceof Error ? error.message : String(error)),
    );
  }
}
