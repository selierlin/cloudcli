import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
import { sessionReadStateDb } from '@/modules/database/repositories/session-read-state.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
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

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('createSession does not resurrect archived rows; restore stays explicit', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    // A re-indexed transcript (e.g. a synchronizer full re-scan) must not
    // resurrect the archived row: the row keeps its archived flag, existing
    // name, and stays out of the active lists.
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name');

    assert.equal(sessionsDb.getAllSessions().length, 0);
    assert.deepEqual(sessionsDb.getArchivedSessions().map((session) => session.session_id), ['session-reused']);
    const stillArchived = sessionsDb.getSessionById('session-reused');
    assert.equal(stillArchived?.isArchived, 1);
    assert.equal(stillArchived?.custom_name, 'First Name');

    // Restoring is the only path back into the active lists.
    sessionsDb.updateSessionIsArchived('session-reused', false);
    const activeSessions = sessionsDb.getAllSessions();
    assert.equal(activeSessions.length, 1);
    assert.equal(activeSessions[0]?.session_id, 'session-reused');
    assert.equal(activeSessions[0]?.isArchived, 0);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});

test("a newer file mtime does not resurrect an archived session whose content is unchanged", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const contentAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-pooled.jsonl";

    sessionsDb.createSession("session-pooled", "claude", "/workspace/demo-project", "A Name", createdAt, contentAt, jsonlPath, "provider_title", contentAt);
    sessionsDb.updateSessionIsArchived("session-pooled", true);

    // A pooled provider CLI rewrites its transcript's metadata when the
    // process exits, so a restart bumps the mtime of every transcript that was
    // open. The conversation itself did not move: the content timestamp is
    // unchanged, which is what must decide whether the row comes back.
    sessionsDb.createSession("session-pooled", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T12:00:00.000Z", jsonlPath, "provider_title", contentAt);

    assert.equal(sessionsDb.getSessionById("session-pooled")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // A real new message still brings the session back.
    sessionsDb.createSession("session-pooled", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T13:00:00.000Z", jsonlPath, "provider_title", "2026-07-18T13:00:00.000Z");

    assert.equal(sessionsDb.getSessionById("session-pooled")?.isArchived, 0);
  });
});

test("a metadata-only rescan does not resurrect an archived row created by the app", async () => {
  await withIsolatedDatabase(() => {
    const contentAt = "2026-07-18T10:00:00.000Z";

    // An app-created row has no provider id, so its first index takes the
    // ON CONFLICT branch. It must follow the same content-level rule as the
    // UPDATE branch: a rescan that reports no new content leaves it archived.
    sessionsDb.createAppSession("session-app-archived", "claude", "/workspace/demo-project");
    sessionsDb.createSession("session-app-archived", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", contentAt, "/transcripts/session-app-archived.jsonl", "provider_title", contentAt);
    sessionsDb.updateSessionIsArchived("session-app-archived", true);

    sessionsDb.createSession("session-app-archived", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T12:00:00.000Z", "/transcripts/session-app-archived.jsonl", "provider_title", contentAt);

    assert.equal(sessionsDb.getSessionById("session-app-archived")?.isArchived, 1);

    sessionsDb.createSession("session-app-archived", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T13:00:00.000Z", "/transcripts/session-app-archived.jsonl", "provider_title", "2026-07-18T13:00:00.000Z");

    assert.equal(sessionsDb.getSessionById("session-app-archived")?.isArchived, 0);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-newest', 'session-same-second'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});

test('pinned sessions persist and precede newer unpinned conversations', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession(
      'pinned-session',
      'claude',
      '/workspace/project-a',
      'Pinned',
      '2026-07-18T09:00:00.000Z',
      '2026-07-18T10:00:00.000Z',
    );
    sessionsDb.createSession(
      'newer-session',
      'codex',
      '/workspace/project-a',
      'Newer',
      '2026-07-18T11:00:00.000Z',
      '2026-07-18T12:00:00.000Z',
    );

    sessionsDb.updateSessionIsPinned('pinned-session', true);

    assert.equal(sessionsDb.getSessionById('pinned-session')?.isPinned, 1);
    assert.deepEqual(
      sessionsDb.getRecentSessionsPage(10, 0).sessions.map((session) => session.session_id),
      ['pinned-session', 'newer-session'],
    );

    sessionsDb.updateSessionIsPinned('pinned-session', false);
    assert.equal(sessionsDb.getSessionById('pinned-session')?.isPinned, 0);
  });
});

test('createSession stores the content fingerprint and it reads back normalized', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession(
      'session-fingerprint',
      'claude',
      '/workspace/demo-project',
      'Fingerprinted',
      undefined,
      undefined,
      undefined,
      undefined,
      '2026-01-01T10:00:05.000Z',
    );

    assert.equal(
      sessionsDb.getSessionContentUpdatedAt('session-fingerprint', 'claude'),
      '2026-01-01T10:00:05.000Z',
    );
  });
});

test('a later index without a fingerprint keeps the stored one', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession(
      'session-keep',
      'claude',
      '/workspace/demo-project',
      'Keep',
      undefined,
      undefined,
      undefined,
      undefined,
      '2026-01-01T10:00:05.000Z',
    );
    // A rescan that cannot read a timestamp (null) must not erase the value a
    // previous index recorded.
    sessionsDb.createSession('session-keep', 'claude', '/workspace/demo-project', 'Keep');

    assert.equal(
      sessionsDb.getSessionContentUpdatedAt('session-keep', 'claude'),
      '2026-01-01T10:00:05.000Z',
    );
  });
});

test('content timestamp lookup prefers the newest row when a provider session id is duplicated', async () => {
  await withIsolatedDatabase(() => {
    const db = getConnection();
    projectsDb.createProjectPath('/workspace/demo-project');
    // Two rows can briefly share `(provider_session_id, provider)` while a
    // watcher-indexed row is merged into an app row. Without a tie-break,
    // `LIMIT 1` may return the stale NULL row, which the synchronizer reads as
    // "no new content" and silently drops the unread warning.
    const insert = db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, name_source, project_path, isArchived, created_at, updated_at, content_updated_at)
       VALUES (?, 'claude', ?, ?, 'provider_title', '/workspace/demo-project', 0, ?, ?, ?)`,
    );
    insert.run('stale-dup', 'session-dup', 'Stale', '2026-01-01T09:00:00.000Z', '2026-01-01T09:00:00.000Z', null);
    insert.run('fresh-dup', 'session-dup', 'Fresh', '2026-01-01T10:00:00.000Z', '2026-01-01T10:00:00.000Z', '2026-01-01T10:00:05.000Z');

    assert.equal(
      sessionsDb.getSessionContentUpdatedAt('session-dup', 'claude'),
      '2026-01-01T10:00:05.000Z',
    );
  });
});

test('deleting a session also drops its read-state rows', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-doomed', 'claude', '/workspace/demo-project', 'Doomed');
    // `session_read_state` cascades from users(id), so the owner must exist.
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
      .run(7, 'reader', 'x');
    sessionReadStateDb.saveReadState(7, 'session-doomed', '2026-01-01T10:00:05.000Z');
    assert.equal(sessionReadStateDb.getReadState(7).length, 1);

    sessionsDb.deleteSessionById('session-doomed');

    // `session_read_state` has no FK into `sessions`, so the delete is what
    // reclaims it; otherwise a reused id could inherit a stale watermark.
    assert.deepEqual(sessionReadStateDb.getReadState(7), []);
  });
});

test('deleting a parent session releases the sessions filed under it', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('parent-row', 'claude', '/workspace/demo-project', 'Parent');
    sessionsDb.createSession('child-row', 'claude', '/workspace/demo-project', 'Child');
    sessionsDb.updateSessionParent('child-row', 'parent-row');
    assert.equal(sessionsDb.getSessionById('child-row')?.parent_session_id, 'parent-row');

    sessionsDb.deleteSessionById('parent-row');

    // The ownership link is not a foreign key, so the delete itself has to
    // clear it; otherwise the child would point at a row that no longer exists.
    assert.equal(sessionsDb.getSessionById('parent-row'), null);
    assert.equal(sessionsDb.getSessionById('child-row')?.parent_session_id, null);
  });
});

test('deleting a session by provider id releases the sessions filed under it', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('parent-native', 'opencode', '/workspace/demo-project', 'Parent');
    sessionsDb.createSession('child-native', 'opencode', '/workspace/demo-project', 'Child');
    sessionsDb.updateSessionParent('child-native', 'parent-native');

    sessionsDb.deleteSessionByProviderSessionId('parent-native', 'opencode');

    assert.equal(sessionsDb.getSessionById('parent-native'), null);
    assert.equal(sessionsDb.getSessionById('child-native')?.parent_session_id, null);
  });
});

test('deleting every session in a project also drops their read-state rows', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('project-a-1', 'claude', '/workspace/a', 'A1');
    sessionsDb.createSession('project-a-2', 'claude', '/workspace/a', 'A2');
    sessionsDb.createSession('project-b-1', 'claude', '/workspace/b', 'B1');
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
      .run(7, 'reader', 'x');
    sessionReadStateDb.saveReadState(7, 'project-a-1', '2026-01-01T10:00:05.000Z');
    sessionReadStateDb.saveReadState(7, 'project-a-2', '2026-01-01T10:00:05.000Z');
    sessionReadStateDb.saveReadState(7, 'project-b-1', '2026-01-01T10:00:05.000Z');

    sessionsDb.deleteSessionsByProjectPath('/workspace/a');

    // Only the surviving project keeps its watermark; the deleted project's
    // rows would otherwise linger with no session to belong to.
    assert.deepEqual(
      sessionReadStateDb.getReadState(7).map((row) => row.sessionId),
      ['project-b-1'],
    );
  });
});

test('deleting a session also drops its composer draft', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-doomed', 'claude', '/workspace/demo-project', 'Doomed');
    sessionsDb.createSession('session-kept', 'claude', '/workspace/demo-project', 'Kept');
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
      .run(7, 'reader', 'x');
    sessionDraftsDb.saveDraft(7, 'session-doomed', { text: 'half-typed question', queuedMessage: null });
    sessionDraftsDb.saveDraft(7, 'session-kept', { text: 'still typing', queuedMessage: null });

    sessionsDb.deleteSessionById('session-doomed');

    // `session_drafts` has no FK into `sessions`, so without this reclaim the
    // row would sit there forever with no composer able to load or clear it.
    const remaining = sessionDraftsDb.getDrafts(7);
    assert.deepEqual(remaining.map((draft) => draft.scope), ['session-kept']);
    assert.equal(remaining[0]?.text, 'still typing');
  });
});

test('deleting every session in a project also drops their composer drafts', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('project-a-1', 'claude', '/workspace/a', 'A1');
    sessionsDb.createSession('project-b-1', 'claude', '/workspace/b', 'B1');
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
      .run(7, 'reader', 'x');
    sessionDraftsDb.saveDraft(7, 'project-a-1', { text: 'draft in a', queuedMessage: null });
    sessionDraftsDb.saveDraft(7, 'project-b-1', { text: 'draft in b', queuedMessage: null });

    // The project-wide delete is a separate path from `deleteSessionById`, so
    // it needs its own coverage: missing it is exactly how the table grew
    // orphans while single-session deletes looked correct.
    sessionsDb.deleteSessionsByProjectPath('/workspace/a');

    assert.deepEqual(
      sessionDraftsDb.getDrafts(7).map((draft) => draft.scope),
      ['project-b-1'],
    );
  });
});

test('merging a duplicate on provider-id assignment drops the duplicate watermark', async () => {
  await withIsolatedDatabase(() => {
    // The app row exists without a provider id; the watcher indexed the same
    // transcript first, so a duplicate row keyed by the provider id is merged
    // into the app row.
    sessionsDb.createAppSession('app-session', 'claude', '/workspace/demo-project');
    sessionsDb.createSession('provider-session', 'claude', '/workspace/demo-project', 'From disk');
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
      .run(7, 'reader', 'x');
    sessionReadStateDb.saveReadState(7, 'provider-session', '2026-01-01T10:00:05.000Z');
    sessionDraftsDb.saveDraft(7, 'provider-session', { text: 'duplicate draft', queuedMessage: null });
    sessionDraftsDb.saveDraft(7, 'app-session', { text: 'app draft', queuedMessage: null });

    sessionsDb.assignProviderSessionId('app-session', 'provider-session');

    assert.equal(sessionsDb.getSessionById('app-session')?.provider_session_id, 'provider-session');
    assert.deepEqual(sessionReadStateDb.getReadState(7), []);
    assert.deepEqual(
      sessionDraftsDb.getDrafts(7).map((draft) => draft.scope),
      ['app-session'],
    );
  });
});

test('repointing a session drops the discarded rows watermarks', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session', 'codex', '/workspace/demo-project');
    sessionsDb.createSession('new-provider-session', 'codex', '/workspace/demo-project', 'New');
    sessionsDb.createSession('old-provider-session', 'codex', '/workspace/demo-project', 'Old');
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
      .run(7, 'reader', 'x');
    sessionReadStateDb.saveReadState(7, 'new-provider-session', '2026-01-01T10:00:05.000Z');
    sessionReadStateDb.saveReadState(7, 'old-provider-session', '2026-01-01T10:00:05.000Z');
    sessionDraftsDb.saveDraft(7, 'new-provider-session', { text: 'new draft', queuedMessage: null });
    sessionDraftsDb.saveDraft(7, 'old-provider-session', { text: 'old draft', queuedMessage: null });
    sessionDraftsDb.saveDraft(7, 'app-session', { text: 'current draft', queuedMessage: null });

    sessionsDb.repointSessionToProviderSession('app-session', {
      providerSessionId: 'new-provider-session',
      jsonlPath: '/workspace/demo-project/new.jsonl',
      supersededProviderSessionId: 'old-provider-session',
    });

    assert.deepEqual(sessionReadStateDb.getReadState(7), []);
    assert.deepEqual(
      sessionDraftsDb.getDrafts(7).map((draft) => draft.scope),
      ['app-session'],
    );
  });
});

test('creating a forked session drops the watcher rows watermark', async () => {
  await withIsolatedDatabase(() => {
    // The watcher indexed the fork's transcript under its own (provider) id
    // before the app session claimed it.
    sessionsDb.createSession('fork-provider-session', 'claude', '/workspace/demo-project', 'Fork');
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
      .run(7, 'reader', 'x');
    sessionReadStateDb.saveReadState(7, 'fork-provider-session', '2026-01-01T10:00:05.000Z');
    sessionDraftsDb.saveDraft(7, 'fork-provider-session', { text: 'watcher row draft', queuedMessage: null });

    sessionsDb.createForkedSession({
      sessionId: 'app-fork',
      provider: 'claude',
      projectPath: '/workspace/demo-project',
      customName: 'Fork',
      providerSessionId: 'fork-provider-session',
      jsonlPath: '/workspace/demo-project/fork.jsonl',
      forkedFromSessionId: 'app-source',
      parentSessionId: null,
      nameSource: 'fork',
      model: null,
      effort: null,
    });

    assert.deepEqual(sessionReadStateDb.getReadState(7), []);
    assert.deepEqual(sessionDraftsDb.getDrafts(7), []);
  });
});

test('creating a forked session repoints sessions filed under the watcher row', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('fork-provider-session', 'claude', '/workspace/demo-project', 'Fork');
    sessionsDb.createSession('child-row', 'claude', '/workspace/demo-project', 'Child');
    sessionsDb.updateSessionParent('child-row', 'fork-provider-session');

    sessionsDb.createForkedSession({
      sessionId: 'app-fork',
      provider: 'claude',
      projectPath: '/workspace/demo-project',
      customName: 'Fork',
      providerSessionId: 'fork-provider-session',
      jsonlPath: '/workspace/demo-project/fork.jsonl',
      forkedFromSessionId: 'app-source',
      parentSessionId: null,
      nameSource: 'fork',
      model: null,
      effort: null,
    });

    // The watcher row is replaced by the app row, so a child filed under it
    // follows onto the surviving row instead of dangling.
    assert.equal(sessionsDb.getSessionById('fork-provider-session'), null);
    assert.equal(sessionsDb.getSessionById('child-row')?.parent_session_id, 'app-fork');
  });
});

test('merging a duplicate on provider-id assignment repoints filed sessions to the surviving row', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session', 'claude', '/workspace/demo-project');
    sessionsDb.createSession('provider-session', 'claude', '/workspace/demo-project', 'From disk');
    sessionsDb.createSession('child-row', 'claude', '/workspace/demo-project', 'Child');
    sessionsDb.updateSessionParent('child-row', 'provider-session');

    sessionsDb.assignProviderSessionId('app-session', 'provider-session');

    // The duplicate is merged into the app row, so a child filed under the
    // duplicate must follow onto the surviving row, not dangle.
    assert.equal(sessionsDb.getSessionById('provider-session'), null);
    assert.equal(sessionsDb.getSessionById('child-row')?.parent_session_id, 'app-session');
  });
});

test('merging a duplicate detaches the surviving row instead of pointing it at itself', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session', 'claude', '/workspace/demo-project');
    sessionsDb.createSession('provider-session', 'claude', '/workspace/demo-project', 'From disk');
    // The app row was filed under the duplicate; repointing it onto itself
    // would be a self-cycle, so the link is detached instead.
    sessionsDb.updateSessionParent('app-session', 'provider-session');

    sessionsDb.assignProviderSessionId('app-session', 'provider-session');

    assert.equal(sessionsDb.getSessionById('app-session')?.parent_session_id, null);
  });
});

test('repointing a session repoints filed sessions onto the surviving row', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session', 'codex', '/workspace/demo-project');
    sessionsDb.createSession('new-provider-session', 'codex', '/workspace/demo-project', 'New');
    sessionsDb.createSession('old-provider-session', 'codex', '/workspace/demo-project', 'Old');
    sessionsDb.createSession('child-of-new', 'codex', '/workspace/demo-project', 'Child A');
    sessionsDb.createSession('child-of-old', 'codex', '/workspace/demo-project', 'Child B');
    sessionsDb.updateSessionParent('child-of-new', 'new-provider-session');
    sessionsDb.updateSessionParent('child-of-old', 'old-provider-session');

    sessionsDb.repointSessionToProviderSession('app-session', {
      providerSessionId: 'new-provider-session',
      jsonlPath: '/workspace/demo-project/new.jsonl',
      supersededProviderSessionId: 'old-provider-session',
    });

    // Both discarded rows were artifacts of the same app conversation, so
    // children filed under either follow onto the surviving row.
    assert.equal(sessionsDb.getSessionById('new-provider-session'), null);
    assert.equal(sessionsDb.getSessionById('old-provider-session'), null);
    assert.equal(sessionsDb.getSessionById('child-of-new')?.parent_session_id, 'app-session');
    assert.equal(sessionsDb.getSessionById('child-of-old')?.parent_session_id, 'app-session');
  });
});

test('getLatestProjectSelection reads the newest session of that provider in the project', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/demo-project';
    sessionsDb.createSession('session-old', 'claude', project, 'Old', '2026-07-18T09:00:00.000Z', '2026-07-18T09:00:00.000Z');
    sessionsDb.createSession('session-new', 'claude', project, 'New', '2026-07-18T10:00:00.000Z', '2026-07-18T10:00:00.000Z');
    sessionsDb.createSession('session-codex', 'codex', project, 'Codex', '2026-07-18T11:00:00.000Z', '2026-07-18T11:00:00.000Z');
    sessionsDb.createSession('session-other', 'claude', '/workspace/other', 'Other', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.000Z');
    sessionsDb.setSessionModel('session-old', 'sonnet');
    sessionsDb.setSessionModel('session-new', 'opus');
    sessionsDb.setSessionEffort('session-new', 'high');
    sessionsDb.setSessionPermissionMode('session-new', 'acceptEdits');
    sessionsDb.setSessionModel('session-codex', 'gpt-5.4');
    sessionsDb.setSessionModel('session-other', 'haiku');

    assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(project, 'claude') }, {
      model: 'opus',
      effort: 'high',
      permission_mode: 'acceptEdits',
    });
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'cursor'), null);

    sessionsDb.updateSessionIsArchived('session-new', true);
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'claude')?.model, 'sonnet');
  });
});

test('getLatestProjectSelection ignores hidden aside sessions', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/demo-project';
    sessionsDb.createSession('visible-session', 'claude', project, 'Visible', '2026-07-18T09:00:00.000Z', '2026-07-18T09:00:00.000Z');
    sessionsDb.setSessionPermissionMode('visible-session', 'acceptEdits');
    sessionsDb.createPendingEphemeralSession({
      sessionId: 'aside-session',
      provider: 'claude',
      projectPath: project,
      customName: 'Aside',
      nameSource: 'fork',
      forkedFromSessionId: 'visible-session',
      model: 'opus',
      effort: 'high',
    });
    sessionsDb.setSessionPermissionMode('aside-session', 'plan');

    // The aside is newer and carries a mode, but it is a throwaway branch the
    // user cannot start a chat from, so the visible session wins.
    assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(project, 'claude') }, {
      model: null,
      effort: null,
      permission_mode: 'acceptEdits',
    });
  });
});

test('a fork keeps the permission mode of the session it was branched from', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createForkedSession({
      sessionId: 'fork', provider: 'claude', projectPath: '/workspace/demo-project', customName: 'Fork',
      nameSource: 'fork', parentSessionId: null,
      providerSessionId: 'native-fork', jsonlPath: '/transcripts/fork.jsonl', forkedFromSessionId: 'source',
      model: 'opus', effort: 'high', permissionMode: 'plan',
    });
    assert.equal(sessionsDb.getSessionById('fork')?.permission_mode, 'plan');
  });
});

test('an ai-generated title survives a prompt-only rescan but yields to Claude ai-title', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/title-project';
    const sessionId = 'title-session';
    sessionsDb.createSession(
      sessionId, 'claude', project, 'AI draft', undefined, undefined, null, 'ai_generated',
    );

    // A provider rescan re-derives the opening prompt; that must not replace
    // the generated title.
    sessionsDb.createSession(
      sessionId, 'claude', project, 'Opening prompt', undefined, undefined, null, 'provider_title',
    );
    assert.equal(sessionsDb.getSessionById(sessionId)?.custom_name, 'AI draft');
    assert.equal(sessionsDb.getSessionById(sessionId)?.name_source, 'ai_generated');

    // Claude's own ai-title is the one source allowed to outrank the draft.
    sessionsDb.createSession(
      sessionId, 'claude', project, 'Claude title', undefined, undefined, null, 'claude_ai_title',
    );
    assert.equal(sessionsDb.getSessionById(sessionId)?.custom_name, 'Claude title');
    assert.equal(sessionsDb.getSessionById(sessionId)?.name_source, 'claude_ai_title');
  });
});

test('an ai-generated title never replaces a manual rename', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/title-project';
    const sessionId = 'manual-title-session';
    sessionsDb.createSession(
      sessionId, 'claude', project, 'User title', undefined, undefined, null, 'manual_rename',
    );

    sessionsDb.createSession(
      sessionId, 'claude', project, 'AI draft', undefined, undefined, null, 'ai_generated',
    );

    assert.equal(sessionsDb.getSessionById(sessionId)?.custom_name, 'User title');
    assert.equal(sessionsDb.getSessionById(sessionId)?.name_source, 'manual_rename');
  });
});

test('a session message advances its project activity, and deleting the session keeps it', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/activity-project';
    const readActivity = () => projectsDb.getProjectPath(project)?.last_active_at;

    sessionsDb.createSession(
      'activity-session', 'claude', project, 'Activity',
      undefined, '2026-01-01T10:00:00.000Z', null, 'provider_title', '2026-01-01T10:00:00.000Z',
    );
    assert.equal(readActivity(), '2026-01-01T10:00:00.000Z');

    // A rescan that reports no timestamps is metadata-only: it must not count
    // as activity even though it touches the session row's updated_at.
    sessionsDb.createSession('activity-session', 'claude', project, 'Activity');
    assert.equal(readActivity(), '2026-01-01T10:00:00.000Z');

    // An older report cannot rewind what a real conversation established.
    sessionsDb.createSession(
      'activity-session', 'claude', project, 'Activity',
      undefined, '2025-12-31T10:00:00.000Z',
    );
    assert.equal(readActivity(), '2026-01-01T10:00:00.000Z');

    // A newer message moves it forward.
    sessionsDb.createSession(
      'activity-session', 'claude', project, 'Activity',
      undefined, '2026-02-01T10:00:00.000Z',
    );
    assert.equal(readActivity(), '2026-02-01T10:00:00.000Z');

    // Deleting the only session must leave the project's recorded activity in
    // place; that is what keeps the sidebar order from collapsing.
    assert.equal(sessionsDb.deleteSessionById('activity-session'), true);
    assert.equal(readActivity(), '2026-02-01T10:00:00.000Z');
  });
});

test('a title read from a transcript the chat has since left is not adopted', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-cleared', 'claude', '/workspace/demo-project', 'Look into the most', true);
    sessionsDb.assignProviderSessionId('app-cleared', 'claude-before-clear');
    // The chat is cleared while its old transcript is being read.
    sessionsDb.detachProviderSession('app-cleared');

    assert.equal(sessionsDb.adoptProviderSessionTitle('app-cleared', 'claude-before-clear', 'The old topic'), false);

    // The next run's own title still gets its chance.
    sessionsDb.assignProviderSessionId('app-cleared', 'claude-after-clear');
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-cleared', 'claude-after-clear', 'The new topic'), true);
    assert.equal(sessionsDb.getSessionById('app-cleared')?.custom_name, 'The new topic');
  });
});

test('a placeholder name gives way to the provider title once, a chosen name never does', async () => {
  await withIsolatedDatabase(() => {
    // Named after the first words of the first message, as the sessions service does.
    sessionsDb.createAppSession('app-placeholder', 'claude', '/workspace/demo-project', 'Look into the most', true);
    sessionsDb.createAppSession('app-named', 'claude', '/workspace/demo-project', 'Release checklist');
    sessionsDb.createAppSession('app-renamed', 'claude', '/workspace/demo-project', 'Can we make it', true);
    sessionsDb.updateSessionCustomName('app-renamed', 'Billing page redesign');
    for (const id of ['app-placeholder', 'app-named', 'app-renamed']) {
      sessionsDb.assignProviderSessionId(id, `claude-${id}`);
    }

    assert.equal(sessionsDb.getSessionById('app-placeholder')?.name_is_provisional, 1);
    assert.equal(sessionsDb.getSessionById('app-named')?.name_is_provisional, 0);
    // A name somebody typed is final.
    assert.equal(sessionsDb.getSessionById('app-renamed')?.name_is_provisional, 0);

    assert.equal(sessionsDb.adoptProviderSessionTitle('app-placeholder', 'claude-app-placeholder', 'Triage open GitHub issues'), true);
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-named', 'claude-app-named', 'Some AI title'), false);
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-renamed', 'claude-app-renamed', 'Some AI title'), false);

    assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, 'Triage open GitHub issues');
    assert.equal(sessionsDb.getSessionById('app-named')?.custom_name, 'Release checklist');
    assert.equal(sessionsDb.getSessionById('app-renamed')?.custom_name, 'Billing page redesign');

    // Adopted once: a later title does not move the name again.
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-placeholder', 'claude-app-placeholder', 'A different title'), false);
    assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, 'Triage open GitHub issues');
  });
});
