import { promises as fs } from 'node:fs';
import path from 'node:path';

import { projectsDb, sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import { AppError, removeDirectoryBesideTranscript } from '@/shared/utils.js';

function uniqueJsonlPathsFromSessions(
  sessions: Array<{ jsonl_path: string | null }>,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const row of sessions) {
    const raw = row.jsonl_path?.trim();
    if (!raw) {
      continue;
    }
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(raw);
    if (seen.has(absolute)) {
      continue;
    }
    seen.add(absolute);
    result.push(absolute);
  }

  return result;
}

async function unlinkJsonlIfExists(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return;
    }
    console.warn(`[project-delete] Failed to remove ${filePath}:`, (error as Error).message);
  }
}

/**
 * Loads all session rows for the project path and removes each distinct
 * `jsonl_path` file on disk along with the directory the provider keeps beside
 * it (subagent transcripts and tool output). Dropping only the transcript
 * would strand that folder forever once the rows are gone, since nothing in
 * the app can reach it any more.
 */
export async function deleteSessionJsonlFilesForProjectPath(projectPath: string): Promise<void> {
  const sessions = sessionsDb.getSessionsByProjectPathIncludingArchived(projectPath);
  // Including the transcripts a session has left behind: editing a message on
  // a provider that rewinds by branching moves the session onto a copy, and
  // the row stops pointing at the file the replaced turns are still in.
  const paths = uniqueJsonlPathsFromSessions([
    ...sessions,
    ...sessions.flatMap((session) => sessionsDb
      .getSupersededTranscriptPaths(session.session_id)
      .map((jsonl_path) => ({ jsonl_path }))),
  ]);

  for (const filePath of paths) {
    await unlinkJsonlIfExists(filePath);
    await removeDirectoryBesideTranscript(filePath);
  }

  for (const session of sessions) {
    sessionsDb.clearSupersededProviderSessions(session.session_id);
  }
}

/**
 * - **Soft delete** (`force` false): set `isArchived` on the `projects` row (hide from the active list; DB only).
 * - **Force** (`force` true): for each session row for that `project_path`, delete the file at `jsonl_path`
 *   (and the sibling `<id>/` directory when set), then remove session rows, the project's unsent composer draft, and the `projects` row.
 */
export async function deleteOrArchiveProject(projectId: string, force: boolean): Promise<void> {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  if (!force) {
    projectsDb.updateProjectIsArchivedById(projectId, true);
    return;
  }

  await deleteSessionJsonlFilesForProjectPath(row.project_path);
  sessionsDb.deleteSessionsByProjectPath(row.project_path);
  // A draft typed before the project's first send is keyed by `project:<id>`,
  // not by a session id, so the session delete above cannot reach it. Once the
  // project row is gone the composer that owns it can never be opened again.
  sessionDraftsDb.deleteProjectDraft(projectId);
  projectsDb.deleteProjectById(projectId);
}

/**
 * Restores one archived project row back into the active project list.
 */
export function restoreArchivedProject(projectId: string): void {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  projectsDb.updateProjectIsArchivedById(projectId, false);
}
