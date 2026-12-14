import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { AnyRecord } from '@/shared/types.js';
import {
  normalizeSessionName,
  readFileTimestamps,
  readNewestContentTimestamp,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

import { getDshSessionsRoot } from './dsh-models.provider.js';
import {
  encodeSessionSegment,
  findDshSessionLogPath,
  isDshScratchDirectoryName,
  isDshSessionLogFile,
  projectKey,
} from './dsh-session-path.js';
import { decodeSessionLogBuffer, extractText } from './dsh-sessions.provider.js';

const FALLBACK_SESSION_NAME = 'Untitled DSH Session';

type DshSessionHeader = {
  id: string | null;
  parentSession: string | null;
  origin: string | null;
  delegationDepth: number | null;
};

/** Parses the first line (the session header) of a decoded DSH session log. */
function parseDshSessionHeader(text: string): DshSessionHeader | null {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) {
    return null;
  }
  try {
    const record = readObjectRecord(JSON.parse(firstLine));
    if (record?.type !== 'session') {
      return null;
    }
    return {
      id: readOptionalString(record.id) ?? null,
      parentSession: readOptionalString(record.parentSession) ?? null,
      origin: readOptionalString(record.origin) ?? null,
      delegationDepth: typeof record.delegationDepth === 'number' ? record.delegationDepth : null,
    };
  } catch {
    return null;
  }
}

/** Reads a DSH session log's header, or null when the log is unreadable. */
async function readDshSessionHeader(logPath: string): Promise<DshSessionHeader | null> {
  try {
    return parseDshSessionHeader(decodeSessionLogBuffer(await fsp.readFile(logPath), logPath));
  } catch {
    return null;
  }
}

/**
 * Finds a session directory by its encoded id, even after its log was removed.
 *
 * The generic permanent-delete path unlinks the target transcript before the
 * provider hook runs. DSH's transcript lives inside the session directory, so
 * the directory still has to be removed by name even though its log is gone.
 */
async function findDshSessionDir(sessionsRoot: string, sessionId: string): Promise<string | null> {
  const dirName = encodeSessionSegment(sessionId);
  let projectDirNames: string[];
  try {
    projectDirNames = (await fsp.readdir(sessionsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  for (const projectDirName of projectDirNames) {
    const candidate = path.join(sessionsRoot, projectDirName, dirName);
    try {
      if ((await fsp.stat(candidate)).isDirectory()) {
        return candidate;
      }
    } catch {
      // Not in this project.
    }
  }
  return null;
}

/**
 * Whether a header belongs to a spawned sub-agent rather than a user-started
 * session.
 *
 * DSH writes the parent link for delegated sessions and marks their origin; the
 * depth is the recursion budget and stays positive for every descendant. A
 * CloudCLI-created fork deliberately omits all three fields and stays visible.
 */
function isDshSubagentHeader(header: DshSessionHeader): boolean {
  return header.parentSession !== null
    || header.origin === 'subagent'
    || (header.delegationDepth !== null && header.delegationDepth > 0);
}

type DshSessionEntry = {
  id: string;
  parentSession: string | null;
  dirPath: string;
};

/**
 * Lists every persisted DSH session directory under the sessions root.
 *
 * DSH has no central parent index: the link to a parent lives only in each
 * session's header, so callers that need the tree (permanent delete) have to
 * read every log's first line.
 */
async function readDshSessionEntries(sessionsRoot: string): Promise<DshSessionEntry[]> {
  let projectDirNames: string[];
  try {
    projectDirNames = (await fsp.readdir(sessionsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const entries: DshSessionEntry[] = [];
  for (const projectDirName of projectDirNames) {
    const projectDir = path.join(sessionsRoot, projectDirName);
    let sessionDirNames: string[];
    try {
      sessionDirNames = (await fsp.readdir(projectDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !isDshScratchDirectoryName(entry.name))
        .map((entry) => entry.name);
    } catch {
      continue;
    }

    for (const sessionDirName of sessionDirNames) {
      const dirPath = path.join(projectDir, sessionDirName);
      const logPath = findDshSessionLogPath(dirPath);
      if (!logPath) {
        continue;
      }
      const header = await readDshSessionHeader(logPath);
      entries.push({
        id: header?.id ?? sessionDirName,
        parentSession: header?.parentSession ?? null,
        dirPath,
      });
    }
  }
  return entries;
}

/**
 * Session indexer for DSH harness JSONL transcripts.
 *
 * The harness persists one session as
 * `<sessions-root>/--<project-key>--/<session-id>/session[.vN].jsonl.zstd`. The
 * project-key directory name is a one-way encoding of the session cwd (see
 * `projectKey`), so cwds are resolved by mapping every registered project path
 * through the same encoder instead of trying to reverse the slug.
 */
export class DshSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'dsh' as const;

  /**
   * Scans the DSH harness sessions root for every registered project and
   * upserts discovered session logs into the DB.
   *
   * The scan is intentionally full every time (`since` is ignored): DSH is a
   * newer provider whose historical transcripts predate any `scan_state`
   * cursor, so an incremental filter would silently hide them. The harness
   * keeps one small log per session, so a full scan stays cheap and
   * `createSession` upserts are idempotent.
   */
  async synchronize(_since?: Date): Promise<number> {
    const sessionsRoot = getDshSessionsRoot();
    const projectPaths = projectsDb
      .getProjectPaths()
      .map((project) => project.project_path)
      .filter((projectPath): projectPath is string => typeof projectPath === 'string' && projectPath.length > 0);

    let processed = 0;
    for (const projectPath of projectPaths) {
      const projectDir = path.join(sessionsRoot, projectKey(projectPath));
      let sessionDirNames: string[];
      try {
        const entries = await fsp.readdir(projectDir, { withFileTypes: true });
        sessionDirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch {
        // No DSH session directory exists for this project yet.
        continue;
      }

      for (const sessionDirName of sessionDirNames) {
        // `.tmp-` directories are fork scratch space caught mid-write by this
        // scan. They are renamed away moments later, so indexing one produces a
        // row whose transcript never existed; the caller decides what to do
        // with a row an earlier scan already inserted (see `synchronizeFile`).
        if (isDshScratchDirectoryName(sessionDirName)) {
          continue;
        }

        const logPath = findDshSessionLogPath(path.join(projectDir, sessionDirName));
        if (!logPath) {
          continue;
        }
        try {
          const indexedSessionId = await this.upsertSessionLog(logPath, projectPath, sessionDirName);
          if (indexedSessionId) {
            processed += 1;
          }
        } catch (error) {
          // One broken session (corrupt log, DB hiccup) must not abort the
          // whole scan: a rejection would stall the scan_state cursor and
          // force a full re-scan on the next cycle, permanently wedging the
          // indexer. Skip the bad session and keep going.
          console.warn(
            `[DSH] Skipping session ${sessionDirName}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    return processed;
  }

  /**
   * Indexes one DSH session log triggered by the filesystem watcher.
   *
   * Returns `null` for fork scratch directories, which look exactly like a
   * session log until the fork renames them into place.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!isDshSessionLogFile(path.basename(filePath))) {
      return null;
    }

    const sessionDir = path.dirname(filePath);
    const sessionId = path.basename(sessionDir);
    if (isDshScratchDirectoryName(sessionId)) {
      return null;
    }

    const projectDir = path.dirname(sessionDir);
    const projectKeyDir = path.basename(projectDir);

    // The project-key directory name is one-way encoded, so resolve the real
    // cwd by matching registered project paths against the encoded form.
    const projectPath = projectsDb
      .getProjectPaths()
      .map((project) => project.project_path)
      .find((candidate) => typeof candidate === 'string' && projectKey(candidate) === projectKeyDir);

    if (!projectPath) {
      return null;
    }

    return this.upsertSessionLog(filePath, projectPath, sessionId);
  }

  /**
   * Resolves the on-disk transcript path for one DSH session id, mirroring the
   * harness directory layout, so a permanent delete can remove the file even
   * before the watcher indexed the row. Returns null when no log exists yet.
   */
  async resolveTranscriptPath(providerSessionId: string, projectPath: string): Promise<string | null> {
    return findDshSessionLogPath(path.join(
      getDshSessionsRoot(),
      projectKey(projectPath),
      encodeSessionSegment(providerSessionId),
    ));
  }

  /**
   * Permanently removes a session and every spawned descendant from disk.
   *
   * DSH has no central parent index: a child names its parent only in its own
   * header, so the tree is rebuilt by scanning session headers. The generic
   * delete path has already removed the target's transcript and directory; this
   * method removes the delegated descendants it cannot see and prunes any stale
   * app rows an older synchronizer wrote for them.
   */
  async deleteProviderSession(providerSessionId: string): Promise<void> {
    const sessionsRoot = getDshSessionsRoot();
    const entries = await readDshSessionEntries(sessionsRoot);
    const childrenByParent = new Map<string, DshSessionEntry[]>();
    for (const entry of entries) {
      if (!entry.parentSession) {
        continue;
      }
      const children = childrenByParent.get(entry.parentSession) ?? [];
      children.push(entry);
      childrenByParent.set(entry.parentSession, children);
    }

    const pending = [providerSessionId];
    const seen = new Set(pending);
    const directories = new Set<string>();
    // The target's log may already be gone (the generic delete path unlinks it
    // first), so resolve its directory by id instead of by header.
    const rootDir = await findDshSessionDir(sessionsRoot, providerSessionId);
    if (rootDir) {
      directories.add(rootDir);
    }

    while (pending.length > 0) {
      const parentId = pending.pop()!;
      for (const child of childrenByParent.get(parentId) ?? []) {
        if (seen.has(child.id)) {
          continue;
        }
        seen.add(child.id);
        directories.add(child.dirPath);
        sessionsDb.deleteSessionByProviderSessionId(child.id, this.provider);
        pending.push(child.id);
      }
    }

    await Promise.all([...directories].map(async (dirPath) => {
      try {
        await fsp.rm(dirPath, { recursive: true, force: true });
      } catch {
        // Best effort: a locked directory must not block the app row's deletion.
      }
    }));
  }

  private async upsertSessionLog(
    logPath: string,
    projectPath: string,
    sessionId: string,
  ): Promise<string | null> {
    // An edited-away transcript stays on disk so the abandoned attempt remains
    // recoverable, but the indexer must never offer it back: re-indexing it
    // would resurrect the conversation the user edited away from.
    if (sessionsDb.isProviderSessionSuperseded(sessionId, this.provider)) {
      return null;
    }

    // Index only sessions whose transcript actually exists on disk. The DSH
    // scan is directory-driven, so a leftover (empty) session directory must
    // not be resurrected as a placeholder row after a permanent delete removed
    // both the row and the file.
    try {
      await fsp.access(logPath);
    } catch {
      return null;
    }

    let logText: string | null = null;
    try {
      logText = decodeSessionLogBuffer(await fsp.readFile(logPath), logPath);
    } catch {
      // A corrupt or mid-write log keeps the old behavior: index with the
      // placeholder title and leave the content watermark untouched.
    }

    const header = logText === null ? null : parseDshSessionHeader(logText);
    if (header && isDshSubagentHeader(header)) {
      // A delegated session is internal work of its parent, never a user
      // session. Deleting the row also prunes indexes written by older
      // synchronizers that did not read the header.
      sessionsDb.deleteSessionByProviderSessionId(sessionId, this.provider);
      return null;
    }

    const existing = sessionsDb.getSessionByProviderSessionId(sessionId)
      ?? sessionsDb.getSessionById(sessionId);
    // Archive is the user's explicit "hide" choice; a full re-scan must not
    // resurrect an archived session while its transcript still sits on disk.
    if (existing?.isArchived) {
      return null;
    }

    const timestamps = await readFileTimestamps(logPath);
    const derivedName = normalizeSessionName(
      this.extractSessionName(logText),
      FALLBACK_SESSION_NAME,
    );
    // A transient title-parse failure (e.g. the zstd log read mid-write) must
    // not overwrite a real stored title with the fallback placeholder.
    const sessionName =
      existing?.custom_name
      && existing.custom_name !== FALLBACK_SESSION_NAME
      && derivedName === FALLBACK_SESSION_NAME
        ? existing.custom_name
        : derivedName;

    return sessionsDb.createSession(
      sessionId,
      this.provider,
      projectPath,
      sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      logPath,
      'provider_title',
      await this.readContentUpdatedAt(logText),
    );
  }

  /**
   * Reads the newest main-line conversation timestamp out of a decoded session
   * log.
   *
   * The harness stamps each event with an epoch-millisecond `time`; only the
   * real user prompt and the assistant reply are conversation content, so an
   * injected context event or a lifecycle event cannot advance the session's
   * watermark and raise a false unread flag. This is the content-level value
   * written to `sessions.content_updated_at`.
   */
  private readContentUpdatedAt(text: string | null): Promise<string | null> {
    if (text === null) {
      // A corrupt or mid-write log leaves the row's previous content timestamp.
      return Promise.resolve(null);
    }
    return readNewestContentTimestamp(text.split(/\r?\n/), isDshMainLineEvent, (event) => event.time);
  }

  /**
   * Derives a session title from the first user message in a decoded session log.
   */
  private extractSessionName(text: string | null): string | undefined {
    if (text === null) {
      // Corrupt or unreadable logs produce no title; the fallback is used.
      return undefined;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      let event: AnyRecord;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type !== 'user/message') {
        continue;
      }
      // Skip injected context events; only the real user prompt titles a session.
      const source = (event.data as AnyRecord | null)?.source as AnyRecord | null;
      if (source?.kind && source.kind !== 'user') {
        continue;
      }
      const content = extractText(event.data?.content);
      if (content) {
        return content;
      }
    }
    return undefined;
  }
}

/**
 * Whether a DSH session-log event is a main-line conversation message.
 *
 * A real user prompt (`user/message` whose `source.kind` is absent or `user`)
 * or an assistant reply (`assistant/message`) is the conversation itself;
 * injected context and lifecycle events are not, so they must not advance the
 * session's content timestamp.
 */
function isDshMainLineEvent(event: AnyRecord): boolean {
  if (event.type === 'assistant/message') {
    return true;
  }
  if (event.type !== 'user/message') {
    return false;
  }
  const source = (event.data as AnyRecord | null)?.source as AnyRecord | null;
  return !source?.kind || source.kind === 'user';
}
