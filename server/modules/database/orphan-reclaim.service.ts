import { promises as fs } from 'node:fs';
import path from 'node:path';

import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
import { sessionReadStateDb } from '@/modules/database/repositories/session-read-state.db.js';

/**
 * Reclaims rows whose owner is gone, so a delete path that forgot a side table
 * cannot leave debris behind forever.
 *
 * Four kinds of row are reclaimed:
 *
 * - a read watermark whose session no longer exists;
 * - a session-scoped draft whose session no longer exists;
 * - a `project:<id>` draft whose project row no longer exists;
 * - a project row with no sessions left whose directory has been deleted.
 *
 * The delete paths already reclaim their own rows (see `deleteSessionRowsWhere`
 * in sessions.db.ts and `deleteOrArchiveProject` in the Projects module), which
 * is what makes this a safety net rather than the primary mechanism. It exists
 * because that set of paths keeps growing: every new way to drop a session or a
 * project is a new chance to miss a table, and the miss is invisible until
 * someone looks at the DB months later.
 *
 * Deliberately conservative about projects. A project with no sessions is not
 * debris — the user may have just created it — so a row is only dropped when
 * its directory is *provably* gone: the parent still exists, and the directory
 * itself does not. An unmounted volume or an unavailable network share removes
 * the parent too, and those rows are left alone.
 *
 * Consumers: `server/index.ts` on boot, plus a slow timer for a long-running
 * server.
 */

/** How often a long-running server re-checks. Nothing here is urgent. */
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1_000;

let sweepTimer: NodeJS.Timeout | null = null;

type OrphanReclaimResult = {
  readState: number;
  drafts: number;
  projects: number;
};

type PathState = 'exists' | 'missing' | 'unknown';

/**
 * Classifies a path without conflating "deleted" with "could not be read".
 *
 * The project path itself is inspected with `lstat` so a symlink still counts
 * as present even when its target volume is unmounted; the parent is checked
 * with `stat` so a dangling parent symlink does not pass as a live directory.
 * Any error other than an explicit missing entry leaves the row for a later
 * pass instead of treating a permission or I/O failure as a deletion.
 */
async function readPathState(target: string, followSymlinks: boolean): Promise<PathState> {
  try {
    await (followSymlinks ? fs.stat(target) : fs.lstat(target));
    return 'exists';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown';
  }
}

/**
 * Drops project rows whose directory is gone, and returns how many went.
 *
 * The parent-directory check is the whole safety story: it separates "the user
 * deleted this folder" from "this volume is not mounted right now". A project
 * whose path is merely unreachable keeps its row, its name, and its star.
 * The delete statement re-checks the row is still unused, closing the window
 * opened by the filesystem checks for a session created or a star set meanwhile.
 */
async function reclaimDeletedProjectDirectories(): Promise<number> {
  let reclaimed = 0;

  for (const project of projectsDb.listProjectsWithoutSessions()) {
    if (await readPathState(project.project_path, false) !== 'missing') {
      continue;
    }

    const parent = path.dirname(project.project_path);
    if (parent === project.project_path || await readPathState(parent, true) !== 'exists') {
      continue;
    }

    if (projectsDb.deleteUnusedProjectById(project.project_id, project.project_path)) {
      reclaimed += 1;
    }
  }

  return reclaimed;
}

/**
 * One pass. Returns what it reclaimed, so a caller (or a test) can assert on it.
 *
 * Exported so a test can drive a pass without waiting on the timer.
 */
export async function reclaimOrphanedRows(): Promise<OrphanReclaimResult> {
  // The project pass runs first so a `project:<id>` draft it orphans by
  // dropping a project row is swept by the draft prune in the same pass. It
  // reads "has no sessions", which none of the passes here change.
  const projects = await reclaimDeletedProjectDirectories();
  const readState = sessionReadStateDb.pruneOrphanedSessions();
  const drafts = sessionDraftsDb.pruneOrphanedDrafts();

  return { readState, drafts, projects };
}

/**
 * Reclaims once, then keeps sweeping in the background.
 *
 * Never throws: a broken filesystem check must not stop the server from
 * starting, and the next sweep retries it.
 */
export async function initializeOrphanReclaim(): Promise<void> {
  try {
    const reclaimed = await reclaimOrphanedRows();
    const total = reclaimed.readState + reclaimed.drafts + reclaimed.projects;
    if (total > 0) {
      console.log('[Orphan reclaim] Reclaimed rows on startup', reclaimed);
    }
  } catch (error) {
    console.error('[Orphan reclaim] Startup pass failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (sweepTimer) {
    return;
  }

  sweepTimer = setInterval(() => {
    void reclaimOrphanedRows().catch((error: unknown) => {
      console.error('[Orphan reclaim] Periodic pass failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, SWEEP_INTERVAL_MS);
  // A cleanup timer must never be the reason the process stays alive.
  sweepTimer.unref();
}

/** Stops the periodic sweep. Consumers: the server's shutdown path. */
export function closeOrphanReclaim(): void {
  if (!sweepTimer) {
    return;
  }

  clearInterval(sweepTimer);
  sweepTimer = null;
}
