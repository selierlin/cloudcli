import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  sessionDraftsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { deleteOrArchiveProject } from '@/modules/projects/services/project-delete.service.js';

async function withIsolatedDatabase(runTest: (workspace: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'project-delete-'));
  const workspace = path.join(tempDirectory, 'workspace');
  await mkdir(workspace, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest(workspace);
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

test('force-deleting a project drops the draft typed before its first send', async () => {
  await withIsolatedDatabase(async (workspace) => {
    createReader();
    const projectPath = path.join(workspace, 'doomed-project');
    const created = projectsDb.createProjectPath(projectPath);
    assert.ok(created.project);
    const projectId = created.project.project_id;

    sessionDraftsDb.saveDraft(7, `project:${projectId}`, {
      text: 'typed but never sent',
      queuedMessage: null,
    });

    await deleteOrArchiveProject(projectId, true);

    assert.equal(projectsDb.getProjectById(projectId), null);
    // A project-scoped draft is keyed by the project id, not by a session id, so
    // the session delete path cannot reach it and the composer that owned it is
    // gone once the project row is.
    assert.deepEqual(sessionDraftsDb.getDrafts(7), []);
  });
});

test('force-deleting a project removes transcripts and the directory beside them', async () => {
  await withIsolatedDatabase(async (workspace) => {
    createReader();
    const projectPath = path.join(workspace, 'doomed-project');
    const created = projectsDb.createProjectPath(projectPath);
    assert.ok(created.project);

    const transcriptDirectory = path.join(workspace, 'transcripts');
    const transcriptPath = path.join(transcriptDirectory, 'doomed.jsonl');
    const sidecarPath = path.join(transcriptDirectory, 'doomed', 'tool-results');
    await mkdir(sidecarPath, { recursive: true });
    await writeFile(transcriptPath, '{}\n', 'utf8');
    await writeFile(path.join(sidecarPath, 'payload.txt'), 'orphaned payload', 'utf8');

    sessionsDb.createSession(
      'doomed-session',
      'claude',
      projectPath,
      'Doomed',
      undefined,
      undefined,
      transcriptPath,
    );

    await deleteOrArchiveProject(created.project.project_id, true);

    assert.equal(existsSync(transcriptPath), false);
    // Dropping only the transcript would strand the sibling <id>/ folder
    // (subagent transcripts and tool output) forever once the row is gone.
    assert.equal(existsSync(path.join(transcriptDirectory, 'doomed')), false);
  });
});

test('force-deleting a project drops its sessions and their drafts', async () => {
  await withIsolatedDatabase(async (workspace) => {
    createReader();
    const projectPath = path.join(workspace, 'doomed-project');
    const created = projectsDb.createProjectPath(projectPath);
    assert.ok(created.project);

    sessionsDb.createSession('doomed-session', 'claude', projectPath, 'Doomed');
    sessionDraftsDb.saveDraft(7, 'doomed-session', {
      text: 'half-typed question',
      queuedMessage: null,
    });

    await deleteOrArchiveProject(created.project.project_id, true);

    assert.equal(sessionsDb.getSessionById('doomed-session'), null);
    assert.deepEqual(sessionDraftsDb.getDrafts(7), []);
  });
});
