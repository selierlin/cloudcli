import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'projects-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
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

test('projectsDb.createProjectPath returns created for fresh paths', async () => {
  await withIsolatedDatabase(() => {
    const created = projectsDb.createProjectPath('/workspace/new-project');

    assert.equal(created.outcome, 'created');
    assert.ok(created.project);
    assert.equal(created.project?.project_path, '/workspace/new-project');
    assert.equal(created.project?.isArchived, 0);
  });
});

test('projectsDb.createProjectPath returns reactivated_archived for archived duplicates', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/archived-project', 'Archived Project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    projectsDb.updateProjectIsArchived('/workspace/archived-project', true);

    const reused = projectsDb.createProjectPath('/workspace/archived-project', 'Renamed Project');
    assert.equal(reused.outcome, 'reactivated_archived');
    assert.ok(reused.project);
    assert.equal(reused.project?.project_id, initial.project?.project_id);
    assert.equal(reused.project?.isArchived, 0);
  });
});

test('projectsDb.createProjectPath returns active_conflict for active duplicates', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    const conflict = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(conflict.outcome, 'active_conflict');
    assert.ok(conflict.project);
    assert.equal(conflict.project?.project_id, initial.project?.project_id);
    assert.equal(conflict.project?.isArchived, 0);
  });
});

test('projectsDb.touchLastActiveAt advances but never rewinds the timestamp', async () => {
  await withIsolatedDatabase(() => {
    projectsDb.createProjectPath('/workspace/activity-project');
    const readActivity = () => projectsDb.getProjectPath('/workspace/activity-project')?.last_active_at;

    assert.equal(readActivity(), null);

    projectsDb.touchLastActiveAt('/workspace/activity-project', '2026-01-01T10:00:00.000Z');
    assert.equal(readActivity(), '2026-01-01T10:00:00.000Z');

    projectsDb.touchLastActiveAt('/workspace/activity-project', '2025-12-31T10:00:00.000Z');
    assert.equal(readActivity(), '2026-01-01T10:00:00.000Z');

    projectsDb.touchLastActiveAt('/workspace/activity-project', '2026-01-02T09:30:00.000Z');
    assert.equal(readActivity(), '2026-01-02T09:30:00.000Z');
  });
});

test('projectsDb.touchLastActiveAt ignores a missing or unusable timestamp', async () => {
  await withIsolatedDatabase(() => {
    projectsDb.createProjectPath('/workspace/quiet-project');
    projectsDb.touchLastActiveAt('/workspace/quiet-project', undefined);
    projectsDb.touchLastActiveAt('/workspace/quiet-project', 'not-a-date');

    assert.equal(projectsDb.getProjectPath('/workspace/quiet-project')?.last_active_at, null);
  });
});
