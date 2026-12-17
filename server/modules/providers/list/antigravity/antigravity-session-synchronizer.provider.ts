import fs from 'node:fs';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import {
  getAntigravityConversationsDir,
  getAntigravitySummariesDbPath,
} from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import { normalizeSessionName } from '@/shared/utils.js';

const PROVIDER = 'antigravity' as const;
const UNTITLED = 'Untitled Antigravity Session';

/** One row of `conversation_summaries`, reduced to what the index needs. */
type AntigravityConversationRow = {
  conversationId: string;
  preview: string;
  stepCount: number;
  lastModified: string;
  workspaceUris: string;
  parentConversationId: string;
  nestingDepth: number;
};

/**
 * Reads every conversation the CLI has summarized, newest first.
 *
 * The summary database is the only index the CLI keeps: one row per
 * conversation, written when a step is appended. `title` is empty for every row
 * the CLI has ever written (the AI titler is a separate, optional pass), so the
 * first user input in `preview` is what names a session.
 *
 * A missing or unreadable database reads as "no conversations" rather than an
 * error: the CLI is simply not installed or has never run.
 */
function readConversationRows(since?: Date): AntigravityConversationRow[] {
  const dbPath = getAntigravitySummariesDbPath();
  if (!fs.existsSync(dbPath)) {
    return [];
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    // `datetime()` on both sides, not a bare `>=`. The CLI writes
    // `2026-12-17 03:30:42.269665+00:00` (space separator) while `since` is an
    // ISO string (`2026-12-17T06:50:54.241Z`), and SQLite compares two strings
    // character by character: at position 10 the space (0x20) sorts before the
    // `T` (0x54), so every row from the cursor's own day compared as *older*
    // than the cursor and an incremental scan returned nothing at all.
    const statement = since
      ? db.prepare(`
          SELECT conversation_id AS conversationId,
                 preview,
                 step_count AS stepCount,
                 last_modified_time AS lastModified,
                 workspace_uris AS workspaceUris,
                 parent_conversation_id AS parentConversationId,
                 nesting_depth AS nestingDepth
          FROM conversation_summaries
          WHERE datetime(last_modified_time) >= datetime(?)
          ORDER BY last_modified_time DESC
        `)
      : db.prepare(`
          SELECT conversation_id AS conversationId,
                 preview,
                 step_count AS stepCount,
                 last_modified_time AS lastModified,
                 workspace_uris AS workspaceUris,
                 parent_conversation_id AS parentConversationId,
                 nesting_depth AS nestingDepth
          FROM conversation_summaries
          ORDER BY last_modified_time DESC
        `);

    const rows = (since ? statement.all(since.toISOString()) : statement.all()) as AntigravityConversationRow[];
    return rows.filter((row) => typeof row.conversationId === 'string' && row.conversationId.length > 0);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/**
 * The working directory a conversation was opened in.
 *
 * `workspace_uris` is a JSON array of `file://` URIs. macOS resolves
 * `/tmp` to `/private/tmp`, so the same workspace shows up twice; the first
 * entry is the one the CLI was launched with, which is what the sidebar shows.
 */
function readWorkspacePath(rawUris: string): string {
  try {
    const parsed = JSON.parse(rawUris) as unknown;
    if (!Array.isArray(parsed)) {
      return '';
    }
    for (const entry of parsed) {
      if (typeof entry !== 'string' || !entry.startsWith('file://')) {
        continue;
      }
      const decoded = decodeURIComponent(entry.slice('file://'.length));
      if (decoded) {
        return decoded;
      }
    }
  } catch {
    // A malformed column is not worth failing the whole scan over.
  }
  return '';
}

/**
 * Converts the CLI's timestamp (`2026-12-17 05:37:38.618864+00:00`, UTC with
 * microseconds) into the ISO string `sessionsDb` stores.
 */
function toIso(rawTimestamp: string): string | undefined {
  if (typeof rawTimestamp !== 'string' || !rawTimestamp) {
    return undefined;
  }
  // `+00:00` is not the `Z` form `Date` parses consistently across engines, and
  // the six-digit fraction is more precision than any consumer needs.
  const normalized = rawTimestamp
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d*/, '$1')
    .replace(/\+00:00$/, 'Z');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * Upserts one conversation row into CloudCLI's session index.
 *
 * A conversation the app has cleared or edited away is skipped: it is still on
 * disk, and re-indexing it would put the discarded transcript back in the
 * sidebar.
 */
function indexConversation(row: AntigravityConversationRow): boolean {
  if (sessionsDb.isProviderSessionSuperseded(row.conversationId, PROVIDER)) {
    return false;
  }
  // A nested conversation is a sub-agent's work; it is reachable through its
  // parent and would only clutter the sidebar.
  if (row.nestingDepth > 0 || row.parentConversationId) {
    return false;
  }
  // A conversation with no steps is the store `session/new` opens before any
  // prompt lands: no preview, no title, and a zero timestamp the CLI writes as
  // `0001-01-01`. Indexing those put a run of identical "Untitled Antigravity
  // Session" rows at the bottom of the sidebar, each claiming to be from year
  // 1. The row is picked up on the first scan after its first step, which is
  // when it first has something to show.
  if (!(row.stepCount > 0)) {
    return false;
  }

  const projectPath = readWorkspacePath(row.workspaceUris) || process.cwd();
  const updatedAt = toIso(row.lastModified);
  // The conversation's own store is the artifact this provider reads for
  // history, and keeping its path lets a permanent delete unlink it.
  const conversationFile = `${getAntigravityConversationsDir()}/${row.conversationId}.db`;

  sessionsDb.createSession(
    row.conversationId,
    PROVIDER,
    projectPath,
    normalizeSessionName(row.preview, UNTITLED),
    updatedAt,
    updatedAt,
    fs.existsSync(conversationFile) ? conversationFile : null,
    'provider_title',
    updatedAt,
  );
  return true;
}

/**
 * Session indexer for the Antigravity CLI's conversation store.
 *
 * The CLI keeps no per-session transcript this app can parse: a conversation is
 * a SQLite file of protobuf steps, and the readable index lives in
 * `conversation_summaries.db`. That summary database is therefore the index,
 * and history comes from replaying the conversation over ACP instead (see
 * `antigravity-history.ts`), which is why the row's path points at the store
 * file rather than at something a reader parses.
 *
 * Consumed by `sessionSynchronizerService` and the sessions watcher.
 */
export class AntigravitySessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(since?: Date): Promise<number> {
    let processed = 0;
    for (const row of readConversationRows(since)) {
      if (indexConversation(row)) {
        processed += 1;
      }
    }
    return processed;
  }

  /**
   * Handles one watcher event. The CLI's conversation files and summary
   * database both live in its state directory; a change there re-reads the rows
   * touched in the last minute, since the watch does not say which row moved.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    const conversationId = /([0-9a-f-]{36})\.db(?:-(?:wal|shm))?$/i.exec(filePath)?.[1];
    if (conversationId) {
      const row = readConversationRows().find((candidate) => candidate.conversationId === conversationId);
      return row && indexConversation(row) ? conversationId : null;
    }
    if (filePath.endsWith('conversation_summaries.db') || filePath.endsWith('conversation_summaries.db-wal')) {
      await this.synchronize(new Date(Date.now() - 60_000));
      return null;
    }
    return null;
  }

  /**
   * The conversation's own store, resolved without relying on an indexed row.
   *
   * `jsonl_path` names it already for every row this indexer wrote; this covers
   * the case where the row predates that.
   */
  async resolveTranscriptPath(providerSessionId: string): Promise<string | null> {
    const conversationFile = `${getAntigravityConversationsDir()}/${providerSessionId}.db`;
    return fs.existsSync(conversationFile) ? conversationFile : null;
  }

  /**
   * Removes one conversation from the CLI's own store.
   *
   * The summary database is the index the next scan reads, so the row has to go
   * or a permanent delete would be undone on the next pass. The conversation's
   * own file (plus its WAL sidecars) is removed with it; a missing file is not
   * an error.
   */
  async deleteProviderSession(providerSessionId: string): Promise<void> {
    // Remove the CLI's index rows first, in one transaction: if the store is
    // locked the delete fails before the conversation file is touched, so the
    // next scan cannot resurrect a ghost session whose store is already gone.
    const dbPath = getAntigravitySummariesDbPath();
    if (fs.existsSync(dbPath)) {
      let db: Database.Database | null = null;
      try {
        db = new Database(dbPath);
        db.pragma('busy_timeout = 2000');
        const removeRows = db.transaction(() => {
          db!.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?').run(providerSessionId);
          db!.prepare('DELETE FROM conversation_parents WHERE conversation_id = ?').run(providerSessionId);
          db!.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(providerSessionId);
        });
        removeRows();
      } finally {
        db?.close();
      }
    }

    const conversationFile = `${getAntigravityConversationsDir()}/${providerSessionId}.db`;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(`${conversationFile}${suffix}`);
      } catch {
        // Already gone.
      }
    }
  }
}
