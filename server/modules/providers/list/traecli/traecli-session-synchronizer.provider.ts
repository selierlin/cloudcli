import fs from 'node:fs';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import {
  findTraecliThreadByRolloutPath,
  getTraeStateDbPath,
  listTraecliChildThreadIds,
  listTraecliThreads,
  readTraecliThread,
  type TraecliThreadRecord,
} from '@/modules/providers/list/traecli/traecli-models.provider.js';
import { readTraecliIndexSummary } from '@/modules/providers/list/traecli/traecli-sessions.provider.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import { normalizeSessionName } from '@/shared/utils.js';

const PROVIDER = 'traecli' as const;
const UNTITLED = 'Untitled Trae Session';

/** Converts a millisecond epoch to the ISO string `sessionsDb` stores. */
function toIso(ms: number | null): string | undefined {
  return typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString() : undefined;
}

/**
 * The best label TRAE CLI has for a thread: explicit name, then title, then
 * first prompt, then the rollout's first real input.
 *
 * A slash-command-only thread leaves `title` and `first_user_message` empty
 * (`/skill` is not a prompt), so the rollout fallback is what keeps it from
 * showing as "Untitled Trae Session".
 */
function readThreadTitle(thread: TraecliThreadRecord, rolloutFirstInput: string | null): string {
  const candidates = [thread.name, thread.title, thread.firstUserMessage, rolloutFirstInput];
  const label = candidates.find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return normalizeSessionName(label, UNTITLED);
}

/**
 * Upserts one thread row into CloudCLI's session index.
 *
 * Spawned sub-agent threads share TRAE CLI's `threads` store with user
 * sessions, so they are skipped here: one per parallel Task call would
 * otherwise fill the sidebar and the cleanup inventory with internal work.
 * Their transcripts stay reachable from the parent thread, and permanent
 * delete removes them with the parent (see `deleteProviderSession`).
 *
 * A thread whose rollout file is missing (it was cleaned up, or the CLI has
 * not flushed it yet) is still counted: the row carries the metadata, and the
 * history reader will report an empty transcript until the file appears.
 */
function indexThread(thread: TraecliThreadRecord, childThreadIds: ReadonlySet<string>): boolean {
  if (childThreadIds.has(thread.id)) {
    return false;
  }
  if (sessionsDb.isProviderSessionSuperseded(thread.id, PROVIDER)) {
    return false;
  }

  // One rollout read supplies both the watermark and the title fallback.
  const summary = readTraecliIndexSummary(thread.rolloutPath);
  sessionsDb.createSession(
    thread.id,
    PROVIDER,
    thread.cwd,
    readThreadTitle(thread, summary.firstUserText),
    toIso(thread.createdAtMs),
    toIso(thread.updatedAtMs),
    thread.rolloutPath,
    'provider_title',
    summary.updatedAt,
  );
  return true;
}

/**
 * Collects a thread id and every spawned descendant, breadth-first.
 *
 * Spawned agents may themselves spawn agents, and each edge names one direct
 * child, so permanent delete must walk the edges instead of assuming a single
 * level. A visited set also keeps a malformed cyclic edge from looping forever.
 */
function collectThreadTree(rootThreadId: string): string[] {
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
function removeThreadFiles(thread: TraecliThreadRecord): void {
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
 * Session indexer for TRAE CLI's `threads` store.
 *
 * Unlike the file-scanned providers, TRAE CLI keeps every thread row in one
 * SQLite database and points at a per-thread rollout JSONL, so the store is
 * the index and the rollout is the transcript. `jsonl_path` is kept (the
 * rollout is per-session) so a permanent delete can unlink it. Spawned
 * sub-agent threads are excluded from the index; only top-level threads are
 * user-visible sessions.
 *
 * Consumed by `sessionSynchronizerService` and the sessions watcher.
 */
export class TraecliSessionSynchronizer implements IProviderSessionSynchronizer {
  /** One-time cleanup of child rows indexed by versions that lacked the filter. */
  private childSessionsReconciled = false;

  /**
   * Reads every thread that changed at or after `since` and upserts it.
   */
  async synchronize(since?: Date): Promise<number> {
    const childThreadIds = listTraecliChildThreadIds();
    if (!this.childSessionsReconciled) {
      this.pruneChildSessions(childThreadIds);
      this.childSessionsReconciled = true;
    }

    let processed = 0;
    for (const thread of listTraecliThreads(since)) {
      // Checked before indexThread so a skipped child's rollout is not read
      // just to build a title that is never used.
      if (childThreadIds.has(thread.id)) {
        continue;
      }
      if (indexThread(thread, childThreadIds)) {
        processed += 1;
      }
    }
    return processed;
  }

  /**
   * Removes app rows for spawned threads that an earlier synchronizer indexed.
   *
   * Those rows are indistinguishable from user sessions to the sidebar and
   * cleanup inventory, so hiding new ones is not enough: the stale rows have
   * to go on the first scan. The TRAE thread itself is untouched until its
   * parent is permanently deleted.
   */
  private pruneChildSessions(childThreadIds: ReadonlySet<string>): void {
    for (const childId of childThreadIds) {
      sessionsDb.deleteSessionByProviderSessionId(childId, PROVIDER);
    }
  }

  /**
   * Handles one watcher event: a rollout file maps to its thread directly, and
   * a store change re-reads the threads touched in the last minute (the watch
   * sees `state_*.sqlite`, not which row changed).
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (/state_\d+\.sqlite(?:-(?:wal|shm))?$/.test(filePath)) {
      await this.synchronize(new Date(Date.now() - 60_000));
      return null;
    }

    const thread = findTraecliThreadByRolloutPath(filePath);
    if (!thread) {
      return null;
    }
    return indexThread(thread, listTraecliChildThreadIds()) ? thread.id : null;
  }

  /** Resolves a thread's rollout path without relying on an indexed row. */
  async resolveTranscriptPath(providerSessionId: string, _projectPath: string): Promise<string | null> {
    const thread = readTraecliThread(providerSessionId);
    if (!thread) {
      return null;
    }
    return fs.existsSync(thread.rolloutPath) ? thread.rolloutPath : null;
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
   */
  async deleteProviderSession(providerSessionId: string): Promise<void> {
    const dbPath = getTraeStateDbPath();
    if (!dbPath) {
      return;
    }

    // Read rollout paths before deleting the rows that point at them.
    const threadIds = collectThreadTree(providerSessionId);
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
      removeThreadFiles(thread);
    }
  }
}
