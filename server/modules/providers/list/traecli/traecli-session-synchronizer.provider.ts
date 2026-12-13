import fs from 'node:fs';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import {
  findTraecliThreadByRolloutPath,
  getTraeStateDbPath,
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
 * A thread whose rollout file is missing (it was cleaned up, or the CLI has
 * not flushed it yet) is still counted: the row carries the metadata, and the
 * history reader will report an empty transcript until the file appears.
 */
function indexThread(thread: TraecliThreadRecord): boolean {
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
 * Session indexer for TRAE CLI's `threads` store.
 *
 * Unlike the file-scanned providers, TRAE CLI keeps every thread row in one
 * SQLite database and points at a per-thread rollout JSONL, so the store is
 * the index and the rollout is the transcript. `jsonl_path` is kept (the
 * rollout is per-session) so a permanent delete can unlink it.
 *
 * Consumed by `sessionSynchronizerService` and the sessions watcher.
 */
export class TraecliSessionSynchronizer implements IProviderSessionSynchronizer {
  /**
   * Reads every thread that changed at or after `since` and upserts it.
   */
  async synchronize(since?: Date): Promise<number> {
    let processed = 0;
    for (const thread of listTraecliThreads(since)) {
      if (indexThread(thread)) {
        processed += 1;
      }
    }
    return processed;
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
    return indexThread(thread) ? thread.id : null;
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
   * Permanently removes a thread from TRAE CLI's shared store.
   *
   * The rows the store's foreign keys do not cascade on are deleted first;
   * the rollout file is unlinked after, and a missing file is not an error.
   * A locked store is reported so the caller can surface the failure instead
   * of leaving a row that the next scan re-indexes.
   */
  async deleteProviderSession(providerSessionId: string): Promise<void> {
    const dbPath = getTraeStateDbPath();
    if (!dbPath) {
      return;
    }

    // Read the rollout path before deleting the row that points at it.
    const thread = readTraecliThread(providerSessionId);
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
        deleteIfPresent('thread_spawn_edges', 'parent_thread_id = ? OR child_thread_id = ?', [providerSessionId, providerSessionId]);
        deleteIfPresent('thread_goals', 'thread_id = ?', [providerSessionId]);
        deleteIfPresent('trae_thread_credit_sessions', 'thread_id = ?', [providerSessionId]);
        db.prepare('DELETE FROM threads WHERE id = ?').run(providerSessionId);
      })();
    } finally {
      db.close();
    }

    if (thread) {
      try {
        fs.unlinkSync(thread.rolloutPath);
      } catch {
        // Already gone, or outside this user's reach; the DB row is the index.
      }
      // TRAE CLI keeps two sidecars next to each rollout: an `.artifacts`
      // directory named by replacing the rollout's `.jsonl` extension, and an
      // empty `.jsonl.lock`. Deleting only the rollout leaves them behind on
      // every permanent delete, so remove them too.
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
  }
}
