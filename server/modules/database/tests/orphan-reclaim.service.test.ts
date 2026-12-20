import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { reclaimOrphanedRows } from '@/modules/database/orphan-reclaim.service.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
import { sessionReadStateDb } from '@/modules/database/repositories/session-read-state.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

/**
 * Runs one test against a throwaway database inside a throwaway workspace root,
 * because the project pass stats real directories and must never be pointed at
 * the developer's home.
 */
async function withIsolatedDatabase(
  runTest: (workspaceRoot: string) => void | Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'orphan-reclaim-'));
  const workspaceRoot = path.join(tempDirectory, 'workspace');
  const databasePath = path.join(tempDirectory, 'auth.db');
  await mkdir(workspaceRoot, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest(workspaceRoot);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Inserts the user every side table cascades from. */
function createReader(): void {
  getConnection()
    .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
    .run(7, 'reader', 'x');
}

test('reclaim drops read watermarks and drafts whose session is gone', async () => {
  await withIsolatedDatabase((workspaceRoot) => {
    createReader();
    sessionsDb.createSession('live-session', 'claude', workspaceRoot, 'Live');
    sessionReadStateDb.saveReadState(7, 'live-session', '2026-01-01T10:00:05.000Z');
    sessionDraftsDb.saveDraft(7, 'live-session', { text: 'still typing', queuedMessage: null });

    // Written straight to the table: this is the state a delete path that
    // forgot a side table leaves behind, which is what the sweep exists for.
    const db = getConnection();
    db.prepare('INSERT INTO session_read_state (user_id, session_id, last_seen_at) VALUES (?, ?, ?)')
      .run(7, 'ghost-session', '2026-01-01T10:00:05.000Z');
    db.prepare('INSERT INTO session_drafts (user_id, draft_scope, draft_text) VALUES (?, ?, ?)')
      .run(7, 'ghost-session', 'orphaned text');

    return reclaimOrphanedRows().then((reclaimed) => {
      assert.equal(reclaimed.readState, 1);
      assert.equal(reclaimed.drafts, 1);

      assert.deepEqual(
        sessionReadStateDb.getReadState(7).map((row) => row.sessionId),
        ['live-session'],
      );
      assert.deepEqual(
        sessionDraftsDb.getDrafts(7).map((draft) => draft.scope),
        ['live-session'],
      );
    });
  });
});

test('reclaim drops a project draft whose project row is gone', async () => {
  await withIsolatedDatabase(() => {
    createReader();
    const project = projectsDb.createProjectPath('/workspace/kept');
    assert.ok(project.project);
    sessionDraftsDb.saveDraft(7, `project:${project.project.project_id}`, {
      text: 'draft in a live project',
      queuedMessage: null,
    });
    getConnection()
      .prepare('INSERT INTO session_drafts (user_id, draft_scope, draft_text) VALUES (?, ?, ?)')
      .run(7, 'project:deleted-project-id', 'draft in a deleted project');

    return reclaimOrphanedRows().then((reclaimed) => {
      assert.equal(reclaimed.drafts, 1);
      assert.deepEqual(
        sessionDraftsDb.getDrafts(7).map((draft) => draft.scope),
        [`project:${project.project?.project_id}`],
      );
    });
  });
});

test('reclaim drops a project row whose directory was deleted', async () => {
  await withIsolatedDatabase(async (workspaceRoot) => {
    const deletedPath = path.join(workspaceRoot, 'gone-project');
    const keptPath = path.join(workspaceRoot, 'kept-project');
    await mkdir(keptPath, { recursive: true });

    // Both rows are session-less; only the one whose directory is missing
    // should go. `deletedPath` is never created, so it reads as deleted.
    const gone = projectsDb.createProjectPath(deletedPath);
    const kept = projectsDb.createProjectPath(keptPath);
    assert.ok(gone.project);
    assert.ok(kept.project);

    const reclaimed = await reclaimOrphanedRows();

    assert.equal(reclaimed.projects, 1);
    assert.equal(projectsDb.getProjectById(gone.project.project_id), null);
    assert.notEqual(projectsDb.getProjectById(kept.project.project_id), null);
  });
});

test('reclaim drops a reclaimed project draft in the same pass as its project row', async () => {
  await withIsolatedDatabase(async (workspaceRoot) => {
    createReader();
    const gone = projectsDb.createProjectPath(path.join(workspaceRoot, 'gone-project'));
    assert.ok(gone.project);
    sessionDraftsDb.saveDraft(7, `project:${gone.project.project_id}`, {
      text: 'draft in a deleted project',
      queuedMessage: null,
    });

    const reclaimed = await reclaimOrphanedRows();

    assert.equal(reclaimed.projects, 1);
    assert.equal(reclaimed.drafts, 1);
    assert.deepEqual(sessionDraftsDb.getDrafts(7), []);
  });
});

test('reclaim keeps a project whose path is a symlink whose target is missing', async (t) => {
  await withIsolatedDatabase(async (workspaceRoot) => {
    const linkPath = path.join(workspaceRoot, 'symlinked-project');
    try {
      await symlink(path.join(workspaceRoot, 'unmounted-target'), linkPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
        t.skip('symbolic links are not available in this environment');
        return;
      }
      throw error;
    }

    const linked = projectsDb.createProjectPath(linkPath);
    assert.ok(linked.project);

    const reclaimed = await reclaimOrphanedRows();

    // The link itself still exists; its target being unreachable is what an
    // unmounted volume looks like, not a deleted project.
    assert.equal(reclaimed.projects, 0);
    assert.notEqual(projectsDb.getProjectById(linked.project.project_id), null);
  });
});

test('deleteUnusedProjectById keeps a project that gained a session after listing', async () => {
  await withIsolatedDatabase(async (workspaceRoot) => {
    const projectPath = path.join(workspaceRoot, 'new-session-project');
    const created = projectsDb.createProjectPath(projectPath);
    assert.ok(created.project);

    sessionsDb.createSession('late-session', 'claude', projectPath, 'Late');

    assert.equal(
      projectsDb.deleteUnusedProjectById(created.project.project_id, projectPath),
      false,
    );
    assert.notEqual(projectsDb.getProjectById(created.project.project_id), null);
  });
});

test('reclaim keeps a session-less project whose parent directory is unreachable', async () => {
  await withIsolatedDatabase(async (workspaceRoot) => {
    // Neither the project nor its parent exists, which is what an unmounted
    // volume looks like. Dropping the row here would delete a project the user
    // still has on disk somewhere.
    const unreachable = projectsDb.createProjectPath(
      path.join(workspaceRoot, 'unmounted-volume', 'some-project'),
    );
    assert.ok(unreachable.project);

    const reclaimed = await reclaimOrphanedRows();

    assert.equal(reclaimed.projects, 0);
    assert.notEqual(projectsDb.getProjectById(unreachable.project.project_id), null);
  });
});

test('reclaim keeps a starred project whose directory was deleted', async () => {
  await withIsolatedDatabase(async (workspaceRoot) => {
    const starredPath = path.join(workspaceRoot, 'starred-project');
    const starred = projectsDb.createProjectPath(starredPath);
    assert.ok(starred.project);
    projectsDb.updateProjectIsStarredById(starred.project.project_id, true);

    const reclaimed = await reclaimOrphanedRows();

    // A star is a deliberate keepsake; losing a folder does not revoke it.
    assert.equal(reclaimed.projects, 0);
    assert.notEqual(projectsDb.getProjectById(starred.project.project_id), null);
  });
});

test('reclaim is a no-op on a clean database', async () => {
  await withIsolatedDatabase((workspaceRoot) => {
    createReader();
    sessionsDb.createSession('live-session', 'claude', workspaceRoot, 'Live');
    sessionReadStateDb.saveReadState(7, 'live-session', '2026-01-01T10:00:05.000Z');

    return reclaimOrphanedRows().then((reclaimed) => {
      assert.deepEqual(reclaimed, { readState: 0, drafts: 0, projects: 0 });
    });
  });
});
