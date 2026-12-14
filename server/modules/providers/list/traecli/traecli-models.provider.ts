import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import { resolveTraecliCommand } from '@/modules/providers/list/traecli/traecli-auth.provider.js';
import { applySharedModelDescriptions, resolveChannelLabel } from '@/shared/model-descriptions.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/**
 * The model the picker starts on when the account catalog reports no default.
 * TRAE CLI does not expose its server-side default (`Seed-Code`), and the
 * catalog's first entry (`Kuka-T`) is not a useful one, so the preferred
 * general-purpose Flash model is selected instead when the account has it.
 */
const TRAECLI_PREFERRED_DEFAULT_MODEL = 'DeepSeek-V4.1-Flash';

/**
 * Reasoning levels TRAE CLI's ACP `reasoning_effort` option accepts.
 *
 * The catalog command does not report per-model effort, and ACP advertises the
 * same two values for every session, so every model carries them; a model that
 * cannot reason simply ignores the selection.
 */
const TRAECLI_EFFORT: NonNullable<ProviderModelOption['effort']> = {
  values: [{ value: 'low' }, { value: 'high' }],
};

/**
 * Curated TRAE CLI fallback catalog.
 *
 * The real catalog is the account's server-side model list, read through
 * `traecli models --json` — see {@link loadTraecliModels}. This placeholder
 * keeps the picker usable before login and when that command returns nothing,
 * and it lets the CLI's own configured default decide.
 */
export const TRAECLI_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'default',
      label: 'TRAE default',
      description: 'The model TRAE CLI selects for a new session.',
      effort: TRAECLI_EFFORT,
    },
  ],
  DEFAULT: 'default',
};

let homeDirOverride: string | null = null;

/** Points TRAE CLI's state root at a caller-supplied directory (tests only). */
export function setTraecliHomeDirForTests(dir: string | null): void {
  homeDirOverride = dir;
}

/**
 * TRAE CLI's state root that holds `traecli.toml`, the `skills/` directory and
 * the `cli/` SQLite stores. `TRAE_HOME` overrides it; otherwise `~/.trae`.
 * Consumed by the runtime, auth readers, sessions, synchronizer and watcher so
 * every facet resolves the same root.
 */
export function getTraeHomeDir(): string {
  const envDir = process.env.TRAE_HOME?.trim();
  if (homeDirOverride) {
    return homeDirOverride;
  }
  return envDir ? envDir : path.join(os.homedir(), '.trae');
}

/** Directory holding TRAE CLI's versioned SQLite stores (`<state root>/cli`). */
export function getTraeCliDir(): string {
  return path.join(getTraeHomeDir(), 'cli');
}

/** User skill root (`<state root>/skills`). */
export function getTraeSkillsDir(): string {
  return path.join(getTraeHomeDir(), 'skills');
}

/** The user config document (`<state root>/traecli.toml`), or null when absent. */
export function readTraeConfig(): string | null {
  try {
    return fs.readFileSync(path.join(getTraeHomeDir(), 'traecli.toml'), 'utf8');
  } catch {
    return null;
  }
}

/**
 * The newest `state_<n>.sqlite` store under `<state root>/cli`.
 *
 * TRAE CLI numbers its stores and migrates between them, so the filename is
 * not stable; the highest number wins, with mtime breaking ties.
 */
export function getTraeStateDbPath(): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(getTraeCliDir());
  } catch {
    return null;
  }

  const candidates = entries
    .map((name) => /^state_(\d+)\.sqlite$/.exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ name: match[0], index: Number(match[1]) }))
    .sort((a, b) => b.index - a.index);
  if (candidates.length === 0) {
    return null;
  }
  return path.join(getTraeCliDir(), candidates[0]!.name);
}

/** One row of TRAE CLI's `threads` table. */
export type TraecliThreadRecord = {
  id: string;
  rolloutPath: string;
  cwd: string;
  title: string;
  name: string | null;
  firstUserMessage: string;
  model: string | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  archived: number;
};

type TraecliThreadRow = {
  id: string;
  rollout_path: string | null;
  cwd: string | null;
  title: string | null;
  name: string | null;
  first_user_message: string | null;
  model: string | null;
  created_at_ms: number | null;
  updated_at_ms: number | null;
  archived: number | null;
};

/** Opens the threads store read-only, or null when TRAE CLI has not written one. */
function openThreadStore(): { db: Database.Database; path: string } | null {
  const dbPath = getTraeStateDbPath();
  if (!dbPath) {
    return null;
  }
  try {
    return { db: new Database(dbPath, { readonly: true, fileMustExist: true }), path: dbPath };
  } catch {
    return null;
  }
}

/** Maps one SQLite row to the adapter's thread record, dropping unusable rows. */
function mapThreadRow(row: TraecliThreadRow): TraecliThreadRecord | null {
  const id = readOptionalString(row.id);
  const rolloutPath = readOptionalString(row.rollout_path);
  const cwd = readOptionalString(row.cwd);
  if (!id || !rolloutPath || !cwd) {
    return null;
  }
  return {
    id,
    rolloutPath,
    cwd,
    title: readOptionalString(row.title) ?? '',
    name: readOptionalString(row.name) ?? null,
    firstUserMessage: readOptionalString(row.first_user_message) ?? '',
    model: readOptionalString(row.model) ?? null,
    createdAtMs: typeof row.created_at_ms === 'number' ? row.created_at_ms : null,
    updatedAtMs: typeof row.updated_at_ms === 'number' ? row.updated_at_ms : null,
    archived: row.archived ?? 0,
  };
}

const THREAD_COLUMNS = `
  id, rollout_path, cwd, title, name, first_user_message, model,
  created_at_ms, updated_at_ms, archived
`;

/** Reads one thread by id, or null when the store has no such row. */
export function readTraecliThread(threadId: string): TraecliThreadRecord | null {
  const store = openThreadStore();
  if (!store) {
    return null;
  }
  try {
    const row = store.db
      .prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE id = ?`)
      .get(threadId) as TraecliThreadRow | undefined;
    return row ? mapThreadRow(row) : null;
  } catch {
    return null;
  } finally {
    store.db.close();
  }
}

/** Reads the thread whose rollout lives at `rolloutPath`, or null when none does. */
export function findTraecliThreadByRolloutPath(rolloutPath: string): TraecliThreadRecord | null {
  const store = openThreadStore();
  if (!store) {
    return null;
  }
  try {
    const row = store.db
      .prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE rollout_path = ?`)
      .get(rolloutPath) as TraecliThreadRow | undefined;
    return row ? mapThreadRow(row) : null;
  } catch {
    return null;
  } finally {
    store.db.close();
  }
}

/**
 * Lists threads that changed at or after `since`, newest first. `since` is
 * compared against `updated_at_ms`; a missing bound means every thread.
 */
export function listTraecliThreads(since?: Date): TraecliThreadRecord[] {
  const store = openThreadStore();
  if (!store) {
    return [];
  }
  try {
    const sinceMs = since ? since.getTime() : null;
    const rows = (sinceMs === null
      ? store.db.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE archived = 0 ORDER BY updated_at_ms DESC`).all()
      : store.db
        .prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE archived = 0 AND updated_at_ms >= ? ORDER BY updated_at_ms DESC`)
        .all(sinceMs)) as TraecliThreadRow[];
    return rows.map(mapThreadRow).filter((record): record is TraecliThreadRecord => record !== null);
  } catch {
    return [];
  } finally {
    store.db.close();
  }
}

/**
 * Child thread ids recorded in TRAE CLI's `thread_spawn_edges` table.
 *
 * A spawned sub-agent thread lives in the same `threads` store as a user
 * session, so the indexer uses this set to keep it out of the sidebar. Passing
 * `parentThreadId` narrows the result to that thread's direct children, which
 * permanent delete walks recursively to remove the whole subtree. Stores that
 * predate spawned threads have no edge table; that reads as "no children".
 *
 * Consumed by `TraecliSessionSynchronizer`.
 */
export function listTraecliChildThreadIds(parentThreadId?: string): Set<string> {
  const store = openThreadStore();
  if (!store) {
    return new Set();
  }
  try {
    const rows = (parentThreadId
      ? store.db
        .prepare('SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?')
        .all(parentThreadId)
      : store.db.prepare('SELECT child_thread_id FROM thread_spawn_edges').all()) as Array<{
        child_thread_id: unknown;
      }>;
    const ids = new Set<string>();
    for (const row of rows) {
      const id = readOptionalString(row.child_thread_id);
      if (id) {
        ids.add(id);
      }
    }
    return ids;
  } catch {
    return new Set();
  } finally {
    store.db.close();
  }
}

/**
 * Collects a thread id and every spawned descendant, breadth-first.
 *
 * Spawned agents may themselves spawn agents, and each edge names one direct
 * child, so permanent delete must walk the edges instead of assuming a single
 * level. A visited set also keeps a malformed cyclic edge from looping forever.
 */
function collectTraecliThreadTree(rootThreadId: string): string[] {
  const threadIds = [rootThreadId];
  const seen = new Set(threadIds);
  for (let index = 0; index < threadIds.length; index += 1) {
    for (const childId of listTraecliChildThreadIds(threadIds[index]!)) {
      if (!seen.has(childId)) {
        seen.add(childId);
        threadIds.push(childId);
      }
    }
  }
  return threadIds;
}

/**
 * Removes a thread's rollout and the two sidecars TRAE CLI keeps next to it.
 *
 * The `.artifacts` directory replaces the rollout's `.jsonl` extension rather
 * than appending to it, and `.jsonl.lock` is an empty file. Missing paths are
 * not an error: the DB row, not the file, is the index.
 */
function removeTraecliThreadFiles(thread: TraecliThreadRecord): void {
  try {
    fs.unlinkSync(thread.rolloutPath);
  } catch {
    // Already gone, or outside this user's reach; the DB row is the index.
  }
  const artifactsPath = thread.rolloutPath.replace(/\.jsonl$/, '.artifacts');
  for (const sidecar of [artifactsPath, `${thread.rolloutPath}.lock`]) {
    try {
      // Retries cover the CLI still flushing into `artifacts` while the
      // session it belongs to is being torn down.
      fs.rmSync(sidecar, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Sidecars are optional and may already be gone; the row is the index.
    }
  }
}

/**
 * Permanently removes a thread and every spawned descendant from TRAE CLI's
 * shared store.
 *
 * A sub-agent thread is never indexed as its own session, so the parent is
 * the only way a user can ever reach it. Deleting the parent therefore walks
 * `thread_spawn_edges` and removes the whole subtree; otherwise those rows
 * and rollouts would stay on disk forever with nothing left pointing at
 * them. The rows the store's foreign keys do not cascade on are deleted
 * first, the rollout files are unlinked after, and a missing file is not an
 * error. A locked store is reported so the caller can surface the failure
 * instead of leaving a row that the next scan re-indexes.
 *
 * Consumers: `TraecliSessionSynchronizer.deleteProviderSession` and the
 * side-question runtime's cleanup of its private fork.
 */
export function deleteTraecliThread(providerSessionId: string): void {
  const dbPath = getTraeStateDbPath();
  if (!dbPath) {
    return;
  }

  // Read rollout paths before deleting the rows that point at them.
  const threadIds = collectTraecliThreadTree(providerSessionId);
  const threads = threadIds
    .map((threadId) => readTraecliThread(threadId))
    .filter((thread): thread is TraecliThreadRecord => thread !== null);
  const placeholders = threadIds.map(() => '?').join(',');
  const db = new Database(dbPath);
  try {
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.transaction(() => {
      // Side tables come and go between TRAE CLI releases (`thread_goals`
      // exists in some store versions but not the one this build shipped),
      // so delete only the ones this database actually has. Rows that do
      // cascade (attachments, dynamic tools) are left to the FK.
      const deleteIfPresent = (table: string, clause: string, params: unknown[]): void => {
        const exists = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table);
        if (exists) {
          db.prepare(`DELETE FROM ${table} WHERE ${clause}`).run(...params);
        }
      };
      deleteIfPresent(
        'thread_spawn_edges',
        `parent_thread_id IN (${placeholders}) OR child_thread_id IN (${placeholders})`,
        [...threadIds, ...threadIds],
      );
      deleteIfPresent('thread_goals', `thread_id IN (${placeholders})`, threadIds);
      deleteIfPresent('trae_thread_credit_sessions', `thread_id IN (${placeholders})`, threadIds);
      db.prepare(`DELETE FROM threads WHERE id IN (${placeholders})`).run(...threadIds);
    })();
  } finally {
    db.close();
  }

  for (const thread of threads) {
    removeTraecliThreadFiles(thread);
  }
}

/** The model `traecli.toml` selects (`model = "..."`), or null. */
function readConfiguredModel(): string | null {
  const config = readTraeConfig();
  if (!config) {
    return null;
  }
  const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(config);
  return match ? match[1]! : null;
}

/** One model entry as `traecli models --json` reports it (field names vary by release). */
function readModelEntry(raw: unknown): { value: string; label: string; description?: string; group?: string; isDefault: boolean } | null {
  const entry = readObjectRecord(raw);
  if (!entry) {
    return null;
  }
  // ACP's `model` config option values are the catalog's `name` field
  // (verified against a live `session/new`), not `config_name`; using the
  // latter would make every selection miss the advertised option.
  const value = readOptionalString(entry.name)
    ?? readOptionalString(entry.slug)
    ?? readOptionalString(entry.id)
    ?? readOptionalString(entry.model)
    ?? readOptionalString(entry.config_name);
  if (!value) {
    return null;
  }
  const label = readOptionalString(entry.display_name)
    ?? readOptionalString(entry.name)
    ?? readOptionalString(entry.label)
    ?? value;
  const description = readOptionalString(entry.description);
  const provider = readOptionalString(entry.model_provider_id) ?? readOptionalString(entry.provider);
  const group = provider ? resolveChannelLabel(provider) : 'TRAE';
  const isDefault = entry.is_default === true || entry.default === true;
  return { value, label, ...(description ? { description } : {}), group, isDefault };
}

/**
 * Reads the account's model catalog with `traecli models --json`. Returns null
 * when the CLI is not installed, not logged in, or reported no model, so the
 * caller falls back to {@link TRAECLI_PREDEFINED_MODELS}.
 */
export function loadTraecliModels(): ProviderModelsDefinition | null {
  const { command, baseArgs } = resolveTraecliCommand();
  if (!command) {
    return null;
  }

  let stdout: string;
  try {
    stdout = execFileSync(command, [...baseArgs, 'models', '--json'], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return null;
  }

  const nested = readObjectRecord(payload)?.models;
  const entries: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(nested)
      ? nested
      : [];
  const options: ProviderModelOption[] = [];
  const seen = new Set<string>();
  let defaultModel: string | null = null;
  for (const raw of entries) {
    const model = readModelEntry(raw);
    if (!model || seen.has(model.value)) {
      continue;
    }
    seen.add(model.value);
    options.push({
      value: model.value,
      label: model.label,
      ...(model.description ? { description: model.description } : {}),
      ...(model.group ? { group: model.group } : {}),
      effort: TRAECLI_EFFORT,
    });
    if (model.isDefault && !defaultModel) {
      defaultModel = model.value;
    }
  }

  if (options.length === 0) {
    return null;
  }

  const configured = readConfiguredModel();
  const preferred = seen.has(TRAECLI_PREFERRED_DEFAULT_MODEL) ? TRAECLI_PREFERRED_DEFAULT_MODEL : null;
  return {
    OPTIONS: options,
    DEFAULT: configured && seen.has(configured)
      ? configured
      : (preferred ?? defaultModel ?? options[0]!.value),
  };
}

/**
 * Provider registry model adapter for TRAE CLI's account catalog.
 *
 * Consumed by `providerModelsService` (`GET /api/providers/traecli/models` and
 * the composer's model picker).
 */
export class TraecliProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const catalog = loadTraecliModels() ?? TRAECLI_PREDEFINED_MODELS;
    return { ...catalog, OPTIONS: applySharedModelDescriptions(catalog.OPTIONS) };
  }

  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.getSupportedModels();
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    // The caller passes the app-facing session id; the thread row is keyed by
    // the provider-native id the app stores alongside it.
    const providerSessionId = sessionId
      ? sessionsDb.getSessionById(sessionId)?.provider_session_id ?? null
      : null;
    // A thread row records the model the CLI itself routed the conversation to;
    // sessions the app has no thread for fall back to the configured default.
    const thread = providerSessionId ? readTraecliThread(providerSessionId) : null;
    if (thread?.model) {
      return { model: thread.model };
    }
    const configured = readConfiguredModel();
    if (configured) {
      return { model: configured };
    }
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
