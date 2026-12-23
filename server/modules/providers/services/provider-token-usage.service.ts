import fsSync, { type Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import type { AnyRecord } from '@/shared/types.js';
import { AppError, getOpenCodeDatabasePath, readJsonRecord, readObjectRecord, readOptionalString } from '@/shared/utils.js';
import { resolvePiTranscriptPath } from '@/modules/providers/list/pi/pi-sessions.provider.js';
import { resolveOmpTranscriptPath } from '@/modules/providers/list/omp/omp-transcript-path.js';
import {
  getOpenclawAgentDbPath,
  getOpenclawAgentIdFromSessionKey,
} from '@/modules/providers/list/openclaw/openclaw-models.provider.js';
import {
  decodeOpenclawTranscriptEvent,
  type OpenclawTranscriptEventRow,
} from '@/modules/providers/list/openclaw/openclaw-sessions.provider.js';
import { getZcodeDatabasePath } from '@/modules/providers/list/zcode/zcode-models.provider.js';
import { readTraecliThread } from '@/modules/providers/list/traecli/traecli-models.provider.js';

type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

type FileTail = {
  content: string;
  /** True when `content` is the whole file, not just its trailing bytes. */
  isComplete: boolean;
};

type ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId: string) => SessionRow | null | undefined;
  getHomeDirectory: () => string;
  getOpenCodeDatabasePath: () => string;
  getZcodeDatabasePath: () => string;
  fileExists: (filePath: string) => boolean;
  readDirectory: (directoryPath: string) => Promise<Dirent[]>;
  readTextFile: (filePath: string) => Promise<string>;
  readTextFileTail: (filePath: string, maxBytes: number) => Promise<FileTail>;
  getClaudeContextWindow: () => string | undefined;
  getReportedClaudeContextWindow: (providerSessionId: string) => number | undefined;
  isProviderSessionSuperseded: (providerSessionId: string, provider: string) => boolean;
  /** Whether the session has earlier parts its context was cleared off. */
  hasClearedContext: (sessionId: string) => boolean;
};

type TokenUsageResult = {
  used: number;
  total?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: {
    input: number;
    output: number;
  };
  unsupported?: boolean;
  message?: string;
};

type OpenCodeTokenRow = {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
};

/**
 * Both JSONL usage readers below only need the newest usage row, which sits at
 * or near the end of the transcript. Reading just this much of the tail keeps
 * a session-open usage lookup O(1) in the transcript's size; the rare tail
 * with no usage row at all falls back to the full read.
 */
const TOKEN_USAGE_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Context-window fallback for WorkBuddy sessions. The engine's usage blocks
 * carry no window field; CodeBuddy's default Claude-family models run 200K, the
 * same fallback the Codex reader uses.
 */
const WORKBUDDY_CONTEXT_WINDOW = 200_000;

/**
 * Context-window fallback for Antigravity sessions: what the CLI reports as
 * `usage_update.size` for every conversation. Kept in step with
 * `DEFAULT_CONTEXT_WINDOW` in `antigravity-runtime.provider.ts`.
 */
const ANTIGRAVITY_CONTEXT_WINDOW = 1_048_576;

const defaultDependencies: ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId),
  getHomeDirectory: () => os.homedir(),
  getOpenCodeDatabasePath,
  getZcodeDatabasePath,
  fileExists: (filePath) => fsSync.existsSync(filePath),
  readDirectory: (directoryPath) => fsp.readdir(directoryPath, { withFileTypes: true }),
  readTextFile: (filePath) => fsp.readFile(filePath, 'utf8'),
  readTextFileTail: async (filePath, maxBytes) => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= maxBytes) {
        return { content: await handle.readFile({ encoding: 'utf8' }), isComplete: true };
      }

      const buffer = Buffer.alloc(maxBytes);
      await handle.read(buffer, 0, maxBytes, size - maxBytes);
      const content = buffer.toString('utf8');
      // The window almost never starts on a row boundary; dropping everything
      // up to the first newline discards the partial row (and any split
      // multi-byte character with it).
      const firstNewline = content.indexOf('\n');
      return {
        content: firstNewline === -1 ? '' : content.slice(firstNewline + 1),
        isComplete: false,
      };
    } finally {
      await handle.close();
    }
  },
  getClaudeContextWindow: () => process.env.CONTEXT_WINDOW,
  getReportedClaudeContextWindow: (providerSessionId) => getReportedClaudeContextWindow(providerSessionId),
  isProviderSessionSuperseded: (providerSessionId, provider) =>
    sessionsDb.isProviderSessionSuperseded(providerSessionId, provider),
  hasClearedContext: (sessionId) => sessionsDb.getClearedContextSegments(sessionId).length > 0,
};

/**
 * Context windows the Claude SDK reported per provider session id.
 *
 * The SDK states the real window of the model that served a turn only in the
 * turn's `result.modelUsage[model].contextWindow`; the transcript records the
 * model id at most, and an id cannot tell a 200K from a 1M variant, nor what a
 * self-hosted model behind ANTHROPIC_BASE_URL allows. Remembering the reported
 * value lets the history-derived usage show the same window the live counter
 * did. It is process memory on purpose: after a restart the counter falls back
 * to CONTEXT_WINDOW until the session's next turn reports again.
 */
const reportedClaudeContextWindows = new Map<string, number>();

/** One number per session; the cap only bounds a long-lived server's memory. */
const MAX_REPORTED_CLAUDE_CONTEXT_WINDOWS = 1000;

/**
 * Used by the Claude runtime provider to record the window the SDK reported for
 * a session's turn. Non-positive or non-numeric values are ignored so a build
 * that reports no window never overwrites one that did.
 */
export function rememberClaudeContextWindow(providerSessionId: string, contextWindow: number): void {
  if (!providerSessionId || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return;
  }

  // Re-insert so the most recently reported sessions are the last evicted.
  reportedClaudeContextWindows.delete(providerSessionId);
  reportedClaudeContextWindows.set(providerSessionId, contextWindow);
  if (reportedClaudeContextWindows.size > MAX_REPORTED_CLAUDE_CONTEXT_WINDOWS) {
    const oldestSessionId = reportedClaudeContextWindows.keys().next().value;
    if (oldestSessionId !== undefined) {
      reportedClaudeContextWindows.delete(oldestSessionId);
    }
  }
}

/**
 * Used by the Claude runtime provider (a resumed run starts from the window its
 * session last reported), the Claude history reader, and this service's usage
 * lookup. Returns undefined when no run has reported a window for the session.
 */
export function getReportedClaudeContextWindow(providerSessionId: string | null | undefined): number | undefined {
  return providerSessionId ? reportedClaudeContextWindows.get(providerSessionId) : undefined;
}

function readUsageNumber(value: unknown): number {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) ? parsedValue : 0;
}

async function findCodexSessionFile(
  directoryPath: string,
  providerSessionId: string,
  dependencies: ProviderTokenUsageServiceDependencies,
): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await dependencies.readDirectory(directoryPath);
  } catch {
    // Codex session folders are date-partitioned and can disappear while a
    // cleanup is running. An unreadable branch is simply not a match.
    return null;
  }

  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      const nestedMatch = await findCodexSessionFile(entryPath, providerSessionId, dependencies);
      if (nestedMatch) {
        return nestedMatch;
      }
      continue;
    }

    if (entry.name.includes(providerSessionId) && entry.name.endsWith('.jsonl')) {
      return entryPath;
    }
  }

  return null;
}

/** Newest `token_count` snapshot in the given JSONL text, or null when it has none. */
function findCodexTokenUsage(fileContent: string): TokenUsageResult | null {
  const lines = fileContent.trim().split('\n');

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index]) as AnyRecord;
      const tokenInfo = entry.type === 'event_msg' && entry.payload?.type === 'token_count'
        ? entry.payload.info
        : null;
      if (!tokenInfo) {
        continue;
      }

      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      if (tokenInfo.total_token_usage) {
        inputTokens = readUsageNumber(tokenInfo.total_token_usage.input_tokens);
        outputTokens = readUsageNumber(tokenInfo.total_token_usage.output_tokens);
        totalTokens = readUsageNumber(tokenInfo.total_token_usage.total_tokens)
          || inputTokens + outputTokens;
      }
      return {
        used: totalTokens,
        total: readUsageNumber(tokenInfo.model_context_window) || 200_000,
        inputTokens,
        outputTokens,
        breakdown: { input: inputTokens, output: outputTokens },
      };
    } catch {
      // A provider may be writing the last JSONL line while this read happens.
    }
  }

  return null;
}

function emptyCodexTokenUsage(): TokenUsageResult {
  return {
    used: 0,
    total: 200_000,
    inputTokens: 0,
    outputTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
}

/**
 * Latest context-window usage from a Claude transcript's already-parsed rows.
 *
 * Exported because the session-messages reader hands the same usage back on
 * every history page, the way the Codex and OpenCode readers do. Without that,
 * a Claude session's counter only moved when the session was reselected, and
 * the store's "this provider reports no usage" path overwrote it with zero.
 *
 * Reads the newest assistant turn only: `input_tokens + cache_read +
 * cache_creation` is that one request's whole prompt, i.e. what the context
 * window currently holds. Summing turns would count the same cached prefix
 * once per turn.
 *
 * Right after a compaction no assistant turn describes the shrunken context
 * yet, so the boundary's own post-compaction count is reported until the next
 * reply is recorded.
 *
 * The total is the window the SDK reported for the session when there is one,
 * and the CONTEXT_WINDOW setting otherwise.
 */
export function summarizeClaudeTokenUsage(
  entries: AnyRecord[],
  configuredContextWindow: string | undefined = process.env.CONTEXT_WINDOW,
  reportedContextWindow?: number,
): TokenUsageResult {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    // A subagent's turns report the subagent's context window, not this
    // conversation's; reading one makes the counter drop to the subagent's
    // number and bounce back on the next main-thread turn.
    if (entry?.isSidechain === true) {
      continue;
    }

    // A compaction newer than every assistant turn means the turn found below
    // it is the request that filled the window, which the summary has since
    // replaced. The boundary records what the context holds afterwards.
    if (entry?.type === 'system' && entry.subtype === 'compact_boundary') {
      const metadata = (entry.compactMetadata ?? entry.compact_metadata) as AnyRecord | undefined;
      const postCompactionTokens = readUsageNumber(metadata?.postTokens ?? metadata?.post_tokens);
      if (postCompactionTokens > 0) {
        inputTokens = postCompactionTokens;
        outputTokens = 0;
        cacheReadTokens = 0;
        cacheCreationTokens = 0;
        break;
      }
      continue;
    }

    const usage = entry?.type === 'assistant' ? entry.message?.usage : null;
    if (!usage) {
      continue;
    }

    const directInputTokens = readUsageNumber(usage.input_tokens ?? usage.inputTokens);
    const rowCacheReadTokens = readUsageNumber(
      usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens,
    );
    const rowCacheCreationTokens = readUsageNumber(
      usage.cache_creation_input_tokens
        ?? usage.cacheCreationInputTokens
        ?? usage.cacheCreationTokens,
    );
    const rowInputTokens = directInputTokens + rowCacheReadTokens + rowCacheCreationTokens;
    const rowOutputTokens = readUsageNumber(usage.output_tokens ?? usage.outputTokens);

    // `<synthetic>` rows — interrupts, API errors, "No response requested" —
    // are written with an all-zero usage block rather than none at all. They
    // never carried a prompt, so treating one as the newest turn zeroed a
    // counter that a live event had just set correctly.
    if (rowInputTokens === 0 && rowOutputTokens === 0) {
      continue;
    }

    cacheReadTokens = rowCacheReadTokens;
    cacheCreationTokens = rowCacheCreationTokens;
    inputTokens = rowInputTokens;
    outputTokens = rowOutputTokens;
    break;
  }

  const parsedContextWindow = Number.parseInt(configuredContextWindow ?? '', 10);
  const configuredOrDefaultContextWindow = Number.isFinite(parsedContextWindow) ? parsedContextWindow : 160_000;
  const contextWindow = reportedContextWindow && reportedContextWindow > 0
    ? reportedContextWindow
    : configuredOrDefaultContextWindow;
  const cacheTokens = cacheReadTokens + cacheCreationTokens;

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

function parseClaudeUsageEntries(fileContent: string): AnyRecord[] {
  const entries: AnyRecord[] = [];
  for (const line of fileContent.trim().split('\n')) {
    try {
      entries.push(JSON.parse(line) as AnyRecord);
    } catch {
      // Skip malformed lines without discarding usage from earlier messages.
    }
  }
  return entries;
}

function claudeEntriesHaveUsage(entries: AnyRecord[]): boolean {
  return entries.some((entry) => entry?.type === 'assistant' && entry.message?.usage);
}

/**
 * Summarizes the newest assistant usage from a Pi-lineage transcript. Pi and
 * OMP both report usage as `{ input, output, cacheRead, cacheWrite,
 * totalTokens, cost }` on assistant messages; the newest turn is the current
 * context occupation, matching the Claude summarizer's semantics.
 */
function readPiTokenUsage(entries: AnyRecord[]): TokenUsageResult | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== 'message' || entry.message?.role !== 'assistant') {
      continue;
    }
    const usage = entry.message.usage as AnyRecord | null | undefined;
    if (!usage || typeof usage !== 'object') {
      continue;
    }
    const readNumber = (value: unknown): number => (
      typeof value === 'number' && Number.isFinite(value) ? value : 0
    );
    const input = readNumber(usage.input);
    const output = readNumber(usage.output);
    const cacheRead = readNumber(usage.cacheRead);
    const cacheWrite = readNumber(usage.cacheWrite);
    const totalTokens = readNumber(usage.totalTokens);
    if (input === 0 && output === 0) {
      continue;
    }
    const cacheTokens = cacheRead + cacheWrite;
    return {
      used: input + output,
      total: totalTokens > 0 ? totalTokens : 160_000,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
      cacheTokens,
      breakdown: { input: input + cacheTokens, output },
    };
  }
  return undefined;
}

function emptyPiTokenUsage(): TokenUsageResult {
  return {
    used: 0,
    total: 160_000,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
}

/**
 * Summarizes the newest assistant usage from a WorkBuddy transcript.
 *
 * The engine persists an OpenAI-compatible usage block on the `message` field
 * of assistant `message` events (and, mid-turn, of `function_call` events): the
 * latest request's whole prompt, which is what the context window currently
 * holds — matching the Claude summarizer's semantics. `input_tokens` already
 * includes `cache_read_input_tokens`.
 */
export function summarizeWorkbuddyTokenUsage(entries: AnyRecord[]): TokenUsageResult | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const usage = entries[index]?.message?.usage as AnyRecord | null | undefined;
    if (!usage || typeof usage !== 'object') {
      continue;
    }
    const inputTokens = readUsageNumber(usage.input_tokens);
    const outputTokens = readUsageNumber(usage.output_tokens);
    if (inputTokens === 0 && outputTokens === 0) {
      continue;
    }
    const cacheReadTokens = readUsageNumber(usage.cache_read_input_tokens);
    const totalTokens = readUsageNumber(usage.total_tokens);
    return {
      used: totalTokens || inputTokens + outputTokens,
      total: WORKBUDDY_CONTEXT_WINDOW,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens: 0,
      cacheTokens: cacheReadTokens,
      breakdown: { input: inputTokens, output: outputTokens },
    };
  }
  return undefined;
}

function emptyWorkbuddyTokenUsage(): TokenUsageResult {
  return {
    used: 0,
    total: WORKBUDDY_CONTEXT_WINDOW,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
}

function readOpenCodeTokenUsage(databasePath: string, providerSessionId: string): TokenUsageResult {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const columns = database.prepare('PRAGMA table_info(session)').all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((column) => column.name));
    const requiredColumns = [
      'tokens_input',
      'tokens_output',
      'tokens_reasoning',
      'tokens_cache_read',
      'tokens_cache_write',
    ];

    if (!requiredColumns.every((column) => columnNames.has(column))) {
      return {
        used: 0,
        inputTokens: 0,
        outputTokens: 0,
        breakdown: { input: 0, output: 0 },
        unsupported: true,
        message: 'Token usage tracking is not available in this OpenCode database schema',
      };
    }

    const row = database.prepare(`
      SELECT
        tokens_input AS inputTokens,
        tokens_output AS outputTokens,
        tokens_reasoning AS reasoningTokens,
        tokens_cache_read AS cacheReadTokens,
        tokens_cache_write AS cacheWriteTokens
      FROM session
      WHERE id = ?
    `).get(providerSessionId) as OpenCodeTokenRow | undefined;

    if (!row) {
      throw new AppError('OpenCode session was not found.', {
        code: 'OPENCODE_SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const inputTokens = readUsageNumber(row.inputTokens) + readUsageNumber(row.cacheReadTokens);
    const outputTokens = readUsageNumber(row.outputTokens);
    const used = readUsageNumber(row.inputTokens)
      + outputTokens
      + readUsageNumber(row.reasoningTokens)
      + readUsageNumber(row.cacheReadTokens)
      + readUsageNumber(row.cacheWriteTokens);

    return {
      used,
      inputTokens,
      outputTokens,
      breakdown: { input: inputTokens, output: outputTokens },
    };
  } finally {
    database.close();
  }
}

/**
 * Reads ZCode's newest assistant token snapshot from the shared SQLite store.
 *
 * ZCode persists a per-turn prompt snapshot on each assistant `message.data`
 * (`tokens.input` is that turn's whole prompt), so the newest row is the
 * current context occupancy — the same semantics as the Claude/WorkBuddy/Pi
 * readers.
 *
 * ZCode folds the cache buckets into `tokens.input` rather than reporting them
 * beside it: its own `tokens.total` is exactly `input + output`, so a 22.4k
 * prompt with a 22.4k cache read still totals 22.5k. OpenCode shares this store
 * schema but the opposite convention (`input` excludes the cache read), which
 * is why only this reader must not add `cache.read` back on top.
 */
function readZcodeTokenUsage(databasePath: string, providerSessionId: string): TokenUsageResult {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    database.pragma('busy_timeout = 2000');
    const rows = database.prepare(`
      SELECT data AS data
      FROM message
      WHERE session_id = ?
        AND json_extract(data, '$.role') = 'assistant'
      ORDER BY COALESCE(time_created, 0) DESC, COALESCE(sequence, 0) DESC
      LIMIT 20
    `).all(providerSessionId) as Array<{ data: string | null }>;

    for (const row of rows) {
      const tokens = readObjectRecord(readJsonRecord(row?.data)?.tokens);
      if (!tokens) {
        continue;
      }

      const inputTokens = readUsageNumber(tokens.input);
      const outputTokens = readUsageNumber(tokens.output);
      const cache = readObjectRecord(tokens.cache);
      const cacheReadTokens = readUsageNumber(cache?.read);
      const cacheCreationTokens = readUsageNumber(cache?.write);

      // Interrupt/error turns are persisted with an all-zero usage block rather
      // than none at all; treating one as the newest turn would zero a counter
      // a live event had just set. Skip them like the Claude/Pi/WorkBuddy
      // readers do.
      if (
        inputTokens === 0
        && outputTokens === 0
        && cacheReadTokens === 0
        && cacheCreationTokens === 0
      ) {
        continue;
      }

      // `tokens.input` already contains the cache buckets, so folding
      // `cache.read` in again would double a warm-prefix prompt. Prefer ZCode's
      // own `total` when present; it is authoritative about whether reasoning
      // sits inside `output`.
      const reportedTotal = readUsageNumber(tokens.total);
      return {
        used: reportedTotal > 0 ? reportedTotal : inputTokens + outputTokens,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        cacheTokens: cacheReadTokens,
        breakdown: { input: inputTokens, output: outputTokens },
      };
    }

    return emptyZcodeTokenUsage();
  } finally {
    database.close();
  }
}

function emptyZcodeTokenUsage(): TokenUsageResult {
  return {
    used: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
}

/**
 * Reads OpenClaw's newest assistant token snapshot from the agent's SQLite
 * store.
 *
 * OpenClaw records `message.usage` (`{ input, output, cacheRead, cacheWrite,
 * totalTokens }`) on each assistant message, so the newest one on the active
 * branch is the current context occupation — the same semantics as the
 * Pi/OMP/Claude readers. `providerSessionId` is OpenClaw's stable session key;
 * it is mapped back to the live window before reading, because the key survives
 * a reset/rollover that changes the window id.
 */
function readOpenclawTokenUsage(providerSessionId: string): TokenUsageResult {
  const empty = emptyZcodeTokenUsage();
  const agentId = getOpenclawAgentIdFromSessionKey(providerSessionId);
  if (!agentId) {
    return empty;
  }

  const databasePath = getOpenclawAgentDbPath(agentId);
  if (!fsSync.existsSync(databasePath)) {
    return empty;
  }

  let database: Database.Database | null = null;
  try {
    database = new Database(databasePath, { readonly: true, fileMustExist: true });
    database.pragma('busy_timeout = 2000');
    const location = database
      .prepare('SELECT current_session_id AS sid FROM session_nodes WHERE session_key = ?')
      .get(providerSessionId) as { sid: string | null } | undefined;
    const sessionId = readOptionalString(location?.sid);
    if (!sessionId) {
      return empty;
    }

    const rows = database.prepare(`
      SELECT t.event_json AS event_json, t.event_zstd AS event_zstd
      FROM session_transcript_active_events a
      INNER JOIN transcript_events t
        ON t.session_id = a.session_id AND t.seq = a.event_seq
      WHERE a.session_id = ?
      ORDER BY a.active_position DESC
    `).all(sessionId) as OpenclawTranscriptEventRow[];

    for (const row of rows) {
      const entry = decodeOpenclawTranscriptEvent(row);
      if (entry?.type !== 'message') {
        continue;
      }
      const message = readObjectRecord(entry.message);
      if (message?.role !== 'assistant') {
        continue;
      }
      const usage = readObjectRecord(message.usage);
      if (!usage) {
        continue;
      }

      const inputTokens = readUsageNumber(usage.input);
      const outputTokens = readUsageNumber(usage.output);
      const cacheReadTokens = readUsageNumber(usage.cacheRead);
      const cacheCreationTokens = readUsageNumber(usage.cacheWrite);
      const totalTokens = readUsageNumber(usage.totalTokens);

      // Interrupt/error turns persist an all-zero usage block rather than none
      // at all; skip them so a counter a live event just set is not zeroed.
      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) {
        continue;
      }

      const cacheTokens = cacheReadTokens + cacheCreationTokens;
      return {
        used: inputTokens + outputTokens,
        total: totalTokens > 0 ? totalTokens : 160_000,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        cacheTokens,
        breakdown: { input: inputTokens + cacheTokens, output: outputTokens },
      };
    }

    return empty;
  } catch {
    // The store can be mid-migration, locked past the busy timeout, or corrupt;
    // the route contract is to report empty usage, not to fail with a 500.
    return empty;
  } finally {
    database?.close();
  }
}

/**
 * Creates the provider token-usage service used by the provider routes. The
 * provider test suite supplies isolated filesystem and session dependencies so
 * every calculator can be exercised without touching a developer's real data.
 */
export function createProviderTokenUsageService(
  dependencyOverrides: Partial<ProviderTokenUsageServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  return {
    /**
     * Resolves all provider-specific storage details from one app-facing
     * session id, then returns the latest usage snapshot for that provider.
     */
    async getSessionTokenUsage(sessionId: string): Promise<TokenUsageResult> {
      const session = dependencies.getSessionById(sessionId);
      if (!session) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      // The fallback covers rows whose provider id was never recorded, and for
      // a session discovered from disk the app id *is* its provider id. That
      // stops being true the moment an edit rewinds the conversation off a
      // thread: until the replacement run announces its own id, the fallback
      // would resolve the retired transcript and report the discarded
      // conversation's usage against an empty one. A session whose context was
      // just cleared is in the same place: nothing has run on the new context
      // yet, so it has used nothing.
      if (
        !session.provider_session_id
        && (
          dependencies.isProviderSessionSuperseded(sessionId, session.provider)
          || dependencies.hasClearedContext(sessionId)
        )
      ) {
        return {
          used: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
        };
      }

      const providerSessionId = session.provider_session_id || sessionId;

      if (session.provider === 'cursor') {
        return {
          used: 0,
          total: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
          unsupported: true,
          message: 'Token usage tracking not available for Cursor sessions',
        };
      }

      if (session.provider === 'workbuddy') {
        // WorkBuddy session rows are indexed with the transcript path the
        // synchronizer resolved; a brand-new session with no transcript simply
        // has no usage yet.
        const sessionFilePath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : null;
        if (!sessionFilePath) {
          return emptyWorkbuddyTokenUsage();
        }

        const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
        let entries = parseClaudeUsageEntries(tail.content);
        if (!summarizeWorkbuddyTokenUsage(entries) && !tail.isComplete) {
          entries = parseClaudeUsageEntries(await dependencies.readTextFile(sessionFilePath));
        }
        return summarizeWorkbuddyTokenUsage(entries) ?? emptyWorkbuddyTokenUsage();
      }

      if (session.provider === 'pi') {
        const indexedFilePath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : null;
        const sessionFilePath = indexedFilePath
          ?? (session.project_path
            ? await resolvePiTranscriptPath(providerSessionId, session.project_path)
            : null);
        if (!sessionFilePath || !dependencies.fileExists(sessionFilePath)) {
          return emptyPiTokenUsage();
        }

        const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
        let entries = parseClaudeUsageEntries(tail.content);
        if (!readPiTokenUsage(entries) && !tail.isComplete) {
          entries = parseClaudeUsageEntries(await dependencies.readTextFile(sessionFilePath));
        }
        return readPiTokenUsage(entries) ?? emptyPiTokenUsage();
      }

      if (session.provider === 'omp') {
        // OMP transcripts share Pi's assistant `usage` block, so the same
        // reader applies; only the transcript lookup differs.
        const indexedFilePath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : null;
        const sessionFilePath = indexedFilePath
          ?? (session.project_path
            ? await resolveOmpTranscriptPath(providerSessionId, session.project_path)
            : null);
        if (!sessionFilePath || !dependencies.fileExists(sessionFilePath)) {
          return emptyPiTokenUsage();
        }

        const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
        let entries = parseClaudeUsageEntries(tail.content);
        if (!readPiTokenUsage(entries) && !tail.isComplete) {
          entries = parseClaudeUsageEntries(await dependencies.readTextFile(sessionFilePath));
        }
        return readPiTokenUsage(entries) ?? emptyPiTokenUsage();
      }

      if (session.provider === 'opencode') {
        const databasePath = dependencies.getOpenCodeDatabasePath();
        if (!dependencies.fileExists(databasePath)) {
          throw new AppError('OpenCode database was not found.', {
            code: 'OPENCODE_DATABASE_NOT_FOUND',
            statusCode: 404,
          });
        }

        return readOpenCodeTokenUsage(databasePath, providerSessionId);
      }

      if (session.provider === 'zcode') {
        const databasePath = dependencies.getZcodeDatabasePath();
        if (!dependencies.fileExists(databasePath)) {
          throw new AppError('ZCode database was not found.', {
            code: 'ZCODE_DATABASE_NOT_FOUND',
            statusCode: 404,
          });
        }

        return readZcodeTokenUsage(databasePath, providerSessionId);
      }

      if (session.provider === 'openclaw') {
        // OpenClaw's store lives per agent; the session key carries the agent
        // id, so a missing/mis-shaped store simply reports empty usage rather
        // than throwing (sessions can predate an install move).
        return readOpenclawTokenUsage(providerSessionId);
      }

      if (session.provider === 'antigravity') {
        // Its `jsonl_path` names a SQLite store of protobuf steps, not a
        // transcript, so the Claude reader below would tail a binary file for
        // nothing. Live turns report usage through ACP `usage_update` and a
        // history read carries the replayed one, so an empty answer here only
        // means "nothing has been read for this session yet".
        return {
          used: 0,
          total: ANTIGRAVITY_CONTEXT_WINDOW,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
        };
      }

      if (session.provider === 'traecli') {
        // A thread's rollout carries the same `token_count` envelope Codex
        // uses; the indexed path is preferred, with the threads store as the
        // fallback for a session whose first scan has not landed yet.
        const rolloutPath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : readTraecliThread(providerSessionId)?.rolloutPath;
        if (!rolloutPath || !dependencies.fileExists(rolloutPath)) {
          return emptyCodexTokenUsage();
        }

        const tail = await dependencies.readTextFileTail(rolloutPath, TOKEN_USAGE_TAIL_BYTES);
        const tailUsage = findCodexTokenUsage(tail.content);
        if (tailUsage || tail.isComplete) {
          return tailUsage ?? emptyCodexTokenUsage();
        }
        return findCodexTokenUsage(await dependencies.readTextFile(rolloutPath))
          ?? emptyCodexTokenUsage();
      }

      if (session.provider === 'codex') {
        const indexedFilePath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : null;
        const sessionFilePath = indexedFilePath ?? await findCodexSessionFile(
          path.join(dependencies.getHomeDirectory(), '.codex', 'sessions'),
          providerSessionId,
          dependencies,
        );

        if (!sessionFilePath) {
          throw new AppError(`Codex session file for "${sessionId}" was not found.`, {
            code: 'CODEX_SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }

        const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
        const tailUsage = findCodexTokenUsage(tail.content);
        if (tailUsage || tail.isComplete) {
          return tailUsage ?? emptyCodexTokenUsage();
        }

        // A tail this large with no token_count row is pathological, but the
        // whole file is still authoritative when it happens.
        return findCodexTokenUsage(await dependencies.readTextFile(sessionFilePath))
          ?? emptyCodexTokenUsage();
      }

      let sessionFilePath = session.jsonl_path;
      if (!sessionFilePath) {
        if (!session.project_path) {
          throw new AppError(`Session file for "${sessionId}" was not found.`, {
            code: 'SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }

        const encodedProjectPath = session.project_path.replace(/[^a-zA-Z0-9-]/g, '-');
        const projectDirectory = path.join(
          dependencies.getHomeDirectory(),
          '.claude',
          'projects',
          encodedProjectPath,
        );
        sessionFilePath = path.join(projectDirectory, `${providerSessionId}.jsonl`);

        const relativePath = path.relative(path.resolve(projectDirectory), path.resolve(sessionFilePath));
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          throw new AppError('Resolved session path is invalid.', {
            code: 'INVALID_SESSION_PATH',
            statusCode: 400,
          });
        }
      }

      if (!dependencies.fileExists(sessionFilePath)) {
        throw new AppError(`Session file for "${sessionId}" was not found.`, {
          code: 'SESSION_FILE_NOT_FOUND',
          statusCode: 404,
        });
      }

      const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
      let entries = parseClaudeUsageEntries(tail.content);
      if (!claudeEntriesHaveUsage(entries) && !tail.isComplete) {
        entries = parseClaudeUsageEntries(await dependencies.readTextFile(sessionFilePath));
      }
      return summarizeClaudeTokenUsage(
        entries,
        dependencies.getClaudeContextWindow(),
        dependencies.getReportedClaudeContextWindow(providerSessionId),
      );
    },
  };
}

/**
 * Used by the provider routes to serve token usage from only an app session id.
 */
export const providerTokenUsageService = createProviderTokenUsageService();
