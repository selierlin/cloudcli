import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, mcpServersDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { BackgroundTaskSummary, WorkflowAgentActivity } from '@/shared/types.js';
import { AppError, IS_PLATFORM } from '@/shared/utils.js';

async function withProviderServer(
  run: (baseUrl: string, workspacePath: string) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-routes-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  const app = express().use(express.json()).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, path.join(tempDirectory, 'workspace'));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('session creation route names a CloudCLI session from the initial message', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'codex',
        projectPath: workspacePath,
        initialMessage: 'abcd  efg\nhij klm nop',
      }),
    });
    const payload = await response.json() as {
      data: { sessionId: string; sessionName: string };
    };

    assert.equal(response.status, 201);
    assert.equal(payload.data.sessionName, 'abcd efg hij klm');
    assert.equal(
      sessionsDb.getSessionById(payload.data.sessionId)?.custom_name,
      'abcd efg hij klm',
    );
  });
});

test('session transcript path route returns the indexed path or null', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createSession(
      'transcript-path-session',
      'claude',
      workspacePath,
      'Transcript path session',
      undefined,
      undefined,
      '/tmp/transcripts/transcript-path-session.jsonl',
    );
    sessionsDb.createAppSession('transcript-less-session', 'opencode', workspacePath, 'Transcript-less');

    const indexedResponse = await fetch(
      `${baseUrl}/api/providers/sessions/transcript-path-session/transcript-path`,
    );
    const indexedPayload = await indexedResponse.json() as { data: { transcriptPath: string | null } };
    assert.equal(indexedResponse.status, 200);
    assert.equal(indexedPayload.data.transcriptPath, '/tmp/transcripts/transcript-path-session.jsonl');

    const unavailableResponse = await fetch(
      `${baseUrl}/api/providers/sessions/transcript-less-session/transcript-path`,
    );
    const unavailablePayload = await unavailableResponse.json() as { data: { transcriptPath: string | null } };
    assert.equal(unavailableResponse.status, 200);
    assert.equal(unavailablePayload.data.transcriptPath, null);
  });
});

test('available providers route returns only installed harnesses', async () => {
  const listProviders = mock.method(providerRegistry, 'listProviders', () => [
    {
      id: 'claude',
      auth: { getStatus: async () => ({ installed: true }) },
    },
    {
      id: 'opencode',
      auth: { getStatus: async () => ({ installed: false }) },
    },
  ] as any);

  try {
    await withProviderServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/providers/available`);
      const payload = await response.json() as { data: { providers: string[] } };

      assert.equal(response.status, 200);
      assert.deepEqual(payload.data.providers, ['claude']);
    });
  } finally {
    listProviders.mock.restore();
  }
});

test('session pin route persists the requested state and validates its body', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('pinned-session', 'codex', workspacePath, 'Pin me');

    const pinResponse = await fetch(`${baseUrl}/api/providers/sessions/pinned-session/pinned`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isPinned: true }),
    });
    const pinPayload = await pinResponse.json() as { data: { sessionId: string; isPinned: boolean } };

    assert.equal(pinResponse.status, 200);
    assert.deepEqual(pinPayload.data, { sessionId: 'pinned-session', isPinned: true });
    assert.equal(sessionsDb.getSessionById('pinned-session')?.isPinned, 1);

    const invalidResponse = await fetch(`${baseUrl}/api/providers/sessions/pinned-session/pinned`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isPinned: 'true' }),
    });
    const invalidPayload = await invalidResponse.json() as { error: { code: string } };

    assert.equal(invalidResponse.status, 400);
    assert.equal(invalidPayload.error.code, 'INVALID_SESSION_PINNED');
  });
});

test('session parent route links, clears, and validates its body', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('parent-session', 'codex', workspacePath, 'Parent');
    sessionsDb.createAppSession('child-session', 'codex', workspacePath, 'Child');

    const linkResponse = await fetch(`${baseUrl}/api/providers/sessions/child-session/parent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parentSessionId: 'parent-session' }),
    });
    const linkPayload = await linkResponse.json() as {
      data: { sessionId: string; parentSessionId: string | null };
    };

    assert.equal(linkResponse.status, 200);
    assert.deepEqual(linkPayload.data, {
      sessionId: 'child-session',
      parentSessionId: 'parent-session',
    });
    assert.equal(sessionsDb.getSessionById('child-session')?.parent_session_id, 'parent-session');

    // An explicit null is the "move back to top level" request, not a no-op.
    const clearResponse = await fetch(`${baseUrl}/api/providers/sessions/child-session/parent`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parentSessionId: null }),
    });
    const clearPayload = await clearResponse.json() as {
      data: { sessionId: string; parentSessionId: string | null };
    };

    assert.equal(clearResponse.status, 200);
    assert.deepEqual(clearPayload.data, { sessionId: 'child-session', parentSessionId: null });
    assert.equal(sessionsDb.getSessionById('child-session')?.parent_session_id, null);

    // A missing field is a client bug and must not be read as a clear; a
    // non-string, non-null value is rejected by the same strict parse.
    for (const body of [{}, { parentSessionId: 42 }]) {
      const invalidResponse = await fetch(`${baseUrl}/api/providers/sessions/child-session/parent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const invalidPayload = await invalidResponse.json() as { error: { code: string } };

      assert.equal(invalidResponse.status, 400);
      assert.equal(invalidPayload.error.code, 'INVALID_SESSION_PARENT');
    }
  });
});

test('archived session batch delete permanently removes only archived sessions', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('archived-first', 'codex', workspacePath, 'First archived');
    sessionsDb.createAppSession('archived-second', 'codex', workspacePath, 'Second archived');
    sessionsDb.createAppSession('active-session', 'codex', workspacePath, 'Active');
    sessionsDb.updateSessionIsArchived('archived-first', true);
    sessionsDb.updateSessionIsArchived('archived-second', true);

    const response = await fetch(`${baseUrl}/api/providers/sessions/archived`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['archived-first', 'archived-second'] }),
    });
    const payload = await response.json() as { data: { sessionIds: string[] } };

    assert.equal(response.status, 200);
    assert.deepEqual(payload.data.sessionIds, ['archived-first', 'archived-second']);
    assert.equal(sessionsDb.getSessionById('archived-first'), null);
    assert.equal(sessionsDb.getSessionById('archived-second'), null);
    assert.ok(sessionsDb.getSessionById('active-session'));
  });
});

test('archived session batch delete rejects active sessions before deleting the batch', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('archived-session', 'codex', workspacePath, 'Archived');
    sessionsDb.createAppSession('active-session', 'codex', workspacePath, 'Active');
    sessionsDb.updateSessionIsArchived('archived-session', true);

    const response = await fetch(`${baseUrl}/api/providers/sessions/archived`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['archived-session', 'active-session'] }),
    });
    const payload = await response.json() as { error: { code: string } };

    assert.equal(response.status, 409);
    assert.equal(payload.error.code, 'SESSION_NOT_ARCHIVED');
    assert.ok(sessionsDb.getSessionById('archived-session'));
    assert.ok(sessionsDb.getSessionById('active-session'));
  });
});

test('archived session batch delete leaves archived projects and their sessions untouched', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('project-archived-session', 'codex', workspacePath, 'Archived session');
    sessionsDb.updateSessionIsArchived('project-archived-session', true);
    projectsDb.updateProjectIsArchived(workspacePath, true);

    const response = await fetch(`${baseUrl}/api/providers/sessions/archived`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['project-archived-session'] }),
    });
    const payload = await response.json() as { error: { code: string } };

    assert.equal(response.status, 409);
    assert.equal(payload.error.code, 'SESSION_PROJECT_ARCHIVED');
    assert.ok(sessionsDb.getSessionById('project-archived-session'));
    assert.equal(projectsDb.getProjectPath(workspacePath)?.isArchived, 1);
  });
});

test('a harness-native session id containing a colon stays addressable and deletable', async () => {
  // OpenClaw keys sessions as `agent:<agentId>:<key>`, and a session indexed
  // from its store keeps that key as the row's primary key, so `:sessionId`
  // routes must accept it. Point OpenClaw's state root at an empty directory so
  // the provider-side prune is a no-op and the test never touches a real store.
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  const absentStateDir = await mkdtemp(path.join(os.tmpdir(), 'openclaw-absent-'));
  process.env.OPENCLAW_STATE_DIR = absentStateDir;
  try {
    await withProviderServer(async (baseUrl, workspacePath) => {
      const nativeId = 'agent:main:cron:c27e553d-f297-445e-803f-ad9d14cd7ebe';
      sessionsDb.createSession(nativeId, 'openclaw', workspacePath, 'Automation: Memory Dreaming Promotion');

      const response = await fetch(
        `${baseUrl}/api/providers/sessions/${nativeId}?force=true`,
        { method: 'DELETE' },
      );
      const payload = await response.json() as { data: { sessionId: string } };

      assert.equal(response.status, 200);
      assert.equal(payload.data.sessionId, nativeId);
      assert.equal(sessionsDb.getSessionById(nativeId), null);
    });
  } finally {
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    await rm(absentStateDir, { recursive: true, force: true });
  }
});

test('a session id outside the safe character set is still rejected', async () => {
  await withProviderServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions/bad%20id?force=true`, {
      method: 'DELETE',
    });
    const payload = await response.json() as { error: { code: string } };

    assert.equal(response.status, 400);
    assert.equal(payload.error.code, 'INVALID_SESSION_ID');
  });
});

test('session creation records the composer selection on the new row', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'codex',
        projectPath: workspacePath,
        initialMessage: 'hello',
        model: 'gpt-5.4',
        effort: 'high',
        // Codex has no plan mode, so this one is not recorded.
        permissionMode: 'plan',
      }),
    });
    const payload = await response.json() as { data: { sessionId: string } };
    const row = sessionsDb.getSessionById(payload.data.sessionId);

    assert.equal(response.status, 201);
    assert.equal(row?.model, 'gpt-5.4');
    assert.equal(row?.effort, 'high');
    assert.equal(row?.permission_mode, null);
  });
});

test('conversation search streams title matches before transcript results', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession(
      'title-only-session',
      'codex',
      workspacePath,
      'Release planning notes',
    );
    // A filed hit carries its parent, so the hit row can offer "move to top
    // level"; the parent's own name must not match the query.
    sessionsDb.createAppSession('search-parent-session', 'codex', workspacePath, 'Opaque parent');
    sessionsDb.updateSessionParent('title-only-session', 'search-parent-session');
    const transcriptPath = path.join(path.dirname(workspacePath), 'codex-search.jsonl');
    await writeFile(transcriptPath, `${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-08-12T09:00:00.000Z',
      payload: {
        type: 'user_message',
        kind: 'plain',
        message: 'Release planning also appears in this conversation.',
      },
    })}\n`);
    sessionsDb.createSession(
      'transcript-session',
      'codex',
      workspacePath,
      'Unrelated session',
      undefined,
      undefined,
      transcriptPath,
    );

    const response = await fetch(
      `${baseUrl}/api/providers/search/sessions?q=release%20planning&limit=50`,
    );
    const eventStream = await response.text();
    const titleEventIndex = eventStream.indexOf('event: title-results');
    const conversationEventIndex = eventStream.indexOf('event: result');
    const doneEventIndex = eventStream.indexOf('event: done');

    assert.equal(response.status, 200);
    assert.ok(titleEventIndex >= 0);
    assert.ok(conversationEventIndex > titleEventIndex);
    assert.ok(doneEventIndex > titleEventIndex);

    const titleDataLine = eventStream
      .slice(titleEventIndex, conversationEventIndex)
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(titleDataLine);

    const titlePayload = JSON.parse(titleDataLine.slice('data: '.length)) as {
      titleResults: Array<{
        sessionId: string;
        sessionTitle: string;
        provider: string;
        parentSessionId: string | null;
      }>;
    };
    assert.equal(titlePayload.titleResults.length, 1);
    assert.equal(titlePayload.titleResults[0]?.sessionId, 'title-only-session');
    assert.equal(titlePayload.titleResults[0]?.sessionTitle, 'Release planning notes');
    assert.equal(titlePayload.titleResults[0]?.provider, 'codex');
    assert.equal(
      titlePayload.titleResults[0]?.parentSessionId,
      'search-parent-session',
      'a filed hit reports its parent so the row can offer "move to top level"',
    );
  });
});

test('conversation search finds renamed sessions by either session id column', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('renamed-app-session', 'codex', workspacePath, 'Renamed title');
    sessionsDb.assignProviderSessionId('renamed-app-session', 'provider-id-abc123');
    // An archived session is searchable too and comes back flagged, so the UI
    // can badge it instead of silently hiding it from the conversations tab.
    sessionsDb.createAppSession('archived-app-session', 'codex', workspacePath, 'Archived title');
    sessionsDb.assignProviderSessionId('archived-app-session', 'archived-id-def456');
    sessionsDb.updateSessionIsArchived('archived-app-session', true);

    const readTitleResults = async (query: string) => {
      const response = await fetch(
        `${baseUrl}/api/providers/search/sessions?q=${encodeURIComponent(query)}&limit=50`,
      );
      const eventStream = await response.text();
      const titleEventIndex = eventStream.indexOf('event: title-results');
      assert.ok(titleEventIndex >= 0);
      const titleDataLine = eventStream
        .slice(titleEventIndex)
        .split('\n')
        .find((line) => line.startsWith('data: '));
      assert.ok(titleDataLine);
      const titlePayload = JSON.parse(titleDataLine.slice('data: '.length)) as {
        titleResults: Array<{ sessionId: string; sessionTitle: string; isArchived?: boolean }>;
      };
      return titlePayload.titleResults;
    };

    // Both the engine-side id and the app-facing id match; the displayed title
    // stays the custom name instead of leaking the id.
    const byProviderId = await readTitleResults('provider-id-abc123');
    assert.equal(byProviderId.length, 1);
    assert.equal(byProviderId[0]?.sessionId, 'renamed-app-session');
    assert.equal(byProviderId[0]?.sessionTitle, 'Renamed title');
    assert.equal(byProviderId[0]?.isArchived, false);

    const byAppId = await readTitleResults('renamed-app-session');
    assert.equal(byAppId.length, 1);
    assert.equal(byAppId[0]?.sessionTitle, 'Renamed title');

    // The archived session is returned flagged as archived.
    const byArchivedId = await readTitleResults('archived-id-def456');
    assert.equal(byArchivedId.length, 1);
    assert.equal(byArchivedId[0]?.sessionId, 'archived-app-session');
    assert.equal(byArchivedId[0]?.sessionTitle, 'Archived title');
    assert.equal(byArchivedId[0]?.isArchived, true);

    // An unrelated id must not match.
    const byUnrelatedId = await readTitleResults('provider-id-zzz');
    assert.equal(byUnrelatedId.length, 0);
  });
});

test('conversation search finds archived sessions by transcript content and flags them', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    // Standalone archived session: the owning project stays active.
    const standaloneTranscriptPath = path.join(path.dirname(workspacePath), 'archived-standalone.jsonl');
    await writeFile(standaloneTranscriptPath, `${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-08-12T09:00:00.000Z',
      payload: { type: 'user_message', kind: 'plain', message: 'The real peak load reached 9000.' },
    })}\n`);
    sessionsDb.createSession('archived-standalone', 'codex', workspacePath, 'Archived standalone', undefined, undefined, standaloneTranscriptPath);
    sessionsDb.updateSessionIsArchived('archived-standalone', true);

    // Session whose owning project is itself archived.
    const archivedProjectPath = path.join(path.dirname(workspacePath), 'archived-project');
    const archivedProjectTranscriptPath = path.join(path.dirname(workspacePath), 'archived-project-session.jsonl');
    await writeFile(archivedProjectTranscriptPath, `${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-08-12T10:00:00.000Z',
      payload: { type: 'user_message', kind: 'plain', message: 'Real peak usage in the archived project.' },
    })}\n`);
    sessionsDb.createSession('archived-project-session', 'codex', archivedProjectPath, 'Archived project session', undefined, undefined, archivedProjectTranscriptPath);
    projectsDb.updateProjectIsArchived(archivedProjectPath, true);

    const contentResponse = await fetch(
      `${baseUrl}/api/providers/search/sessions?q=${encodeURIComponent('real peak')}&limit=50`,
    );
    const contentStream = await contentResponse.text();
    assert.equal(contentResponse.status, 200);

    const contentSessionsById = new Map<string, { isArchived?: boolean }>();
    const contentLines = contentStream.split('\n');
    for (let idx = 0; idx < contentLines.length; idx += 1) {
      if (contentLines[idx] !== 'event: result') continue;
      const dataLine = contentLines[idx + 1];
      if (!dataLine || !dataLine.startsWith('data: ')) continue;
      try {
        const payload = JSON.parse(dataLine.slice('data: '.length)) as {
          projectResult: { sessions: Array<{ sessionId: string; isArchived?: boolean }> };
        };
        for (const session of payload.projectResult.sessions) {
          contentSessionsById.set(session.sessionId, session);
        }
      } catch {
        // Ignore malformed lines.
      }
    }

    const standaloneHit = contentSessionsById.get('archived-standalone');
    const projectHit = contentSessionsById.get('archived-project-session');
    assert.ok(standaloneHit, 'standalone archived session should be found by content');
    assert.equal(standaloneHit?.isArchived, true);
    assert.ok(projectHit, 'session under an archived project should be found by content');
    assert.equal(projectHit?.isArchived, true);

    // Title search also surfaces the archived-project session with the flag.
    const titleResponse = await fetch(
      `${baseUrl}/api/providers/search/sessions?q=${encodeURIComponent('Archived project session')}&limit=50`,
    );
    const titleStream = await titleResponse.text();
    const titleEventIndex = titleStream.indexOf('event: title-results');
    assert.ok(titleEventIndex >= 0);
    const titleDataLine = titleStream
      .slice(titleEventIndex)
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(titleDataLine);
    const titlePayload = JSON.parse(titleDataLine.slice('data: '.length)) as {
      titleResults: Array<{ sessionId: string; isArchived?: boolean }>;
    };
    const projectTitleHit = titlePayload.titleResults.find(
      (result) => result.sessionId === 'archived-project-session',
    );
    assert.ok(projectTitleHit, 'session under an archived project should be found by title');
    assert.equal(projectTitleHit?.isArchived, true);
  });
});

test('reasoning effort is persisted and returned with the active session model', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('effort-session', 'codex', workspacePath);

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-effort`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ effort: 'ultra' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { effort: string; sessionId: string };
    };

    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.effort, 'ultra');
    assert.equal(sessionsDb.getSessionById('effort-session')?.effort, 'ultra');

    const readResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-model`,
    );
    const readPayload = await readResponse.json() as {
      data: { effort: string | null; sessionId: string };
    };

    assert.equal(readResponse.status, 200);
    assert.equal(readPayload.data.sessionId, 'effort-session');
    assert.equal(readPayload.data.effort, 'ultra');
  });
});

test('permission mode is persisted per session and seeds the project selection', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('mode-session', 'codex', workspacePath);
    const postMode = (permissionMode: string) => fetch(
      `${baseUrl}/api/providers/codex/sessions/mode-session/active-permission-mode`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ permissionMode }),
      },
    );

    // Codex has no plan mode.
    assert.equal((await postMode('plan')).status, 400);
    assert.equal((await postMode('acceptEdits')).status, 200);
    assert.equal(sessionsDb.getSessionById('mode-session')?.permission_mode, 'acceptEdits');
    // A Claude URL cannot store Claude's plan mode on this Codex session.
    const crossProvider = await fetch(
      `${baseUrl}/api/providers/claude/sessions/mode-session/active-permission-mode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissionMode: 'plan' }) },
    );
    assert.equal(crossProvider.status, 400);
    assert.equal(sessionsDb.getSessionById('mode-session')?.permission_mode, 'acceptEdits');

    const readResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/mode-session/active-model`,
    );
    const readPayload = await readResponse.json() as { data: { permissionMode: string | null } };
    assert.equal(readPayload.data.permissionMode, 'acceptEdits');

    const projectResponse = await fetch(
      `${baseUrl}/api/providers/codex/project-selection?workspacePath=${encodeURIComponent(workspacePath)}`,
    );
    const projectPayload = await projectResponse.json() as { data: { permissionMode: string | null } };
    assert.equal(projectResponse.status, 200);
    assert.equal(projectPayload.data.permissionMode, 'acceptEdits');

    assert.equal((await fetch(`${baseUrl}/api/providers/codex/project-selection`)).status, 400);
  });
});

test('model routes expose immutable defaults and full custom model CRUD', async () => {
  await withProviderServer(async (baseUrl) => {
    const initialResponse = await fetch(`${baseUrl}/api/providers/codex/models`);
    const initialPayload = await initialResponse.json() as {
      data: {
        cache?: unknown;
        models: {
          OPTIONS: Array<{ recordId?: number; value: string; isCustom: boolean }>;
        };
      };
    };
    assert.equal(initialResponse.status, 200);
    assert.equal('cache' in initialPayload.data, false);
    const predefined = initialPayload.data.models.OPTIONS[0];
    assert.equal(predefined.isCustom, false);
    assert.equal(predefined.recordId, undefined);

    const createResponse = await fetch(`${baseUrl}/api/providers/codex/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'Gateway GPT', id: 'gateway/gpt' }),
    });
    const createPayload = await createResponse.json() as {
      data: { model: { recordId: number; value: string; label: string; isCustom: boolean } };
    };
    assert.equal(createResponse.status, 201);
    assert.equal(createPayload.data.model.isCustom, true);
    const customRecordId = createPayload.data.model.recordId;

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Gateway GPT Updated', id: 'gateway/gpt-v2' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { model: { value: string; label: string } };
    };
    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.model.value, 'gateway/gpt-v2');
    assert.equal(updatePayload.data.model.label, 'Gateway GPT Updated');

    const immutableResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/999999`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Changed', id: 'changed' }),
      },
    );
    const immutablePayload = await immutableResponse.json() as { error: { code: string } };
    assert.equal(immutableResponse.status, 404);
    assert.equal(immutablePayload.error.code, 'MODEL_NOT_FOUND');

    const deleteResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      { method: 'DELETE' },
    );
    const deletePayload = await deleteResponse.json() as {
      data: { models: { OPTIONS: Array<{ recordId: number }> } };
    };
    assert.equal(deleteResponse.status, 200);
    assert.equal(
      deletePayload.data.models.OPTIONS.some((option) => option.recordId === customRecordId),
      false,
    );
  });
});

test('session outline route returns lightweight user summaries', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('outline-route-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('outline-route-session', 'claude-native-outline');

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: [
            { id: 'r1', sessionId: 'outline-route-session', timestamp: '2026-08-26T10:00:00.000Z', provider: 'claude', kind: 'text', role: 'user', content: 'Outline first question\nline two' },
            { id: 'r2', sessionId: 'outline-route-session', timestamp: '2026-08-26T10:01:00.000Z', provider: 'claude', kind: 'text', role: 'assistant', content: 'A reply' },
          ],
          total: 2, hasMore: false, offset: 0, limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const response = await fetch(`${baseUrl}/api/providers/sessions/outline-route-session/outline`);
    assert.equal(response.status, 200);
    const payload = await response.json() as {
      data: Array<{ timestamp: string; snippet: string }>;
    };
    assert.deepEqual(payload.data, [
      { timestamp: '2026-08-26T10:00:00.000Z', snippet: 'Outline first question' },
    ]);
  });
});

test('session messages route compresses large history responses', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('compressed-history-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('compressed-history-session', 'claude-native-history');

    const content = 'large history payload '.repeat(300);
    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: [
            {
              id: 'history-message',
              sessionId: 'claude-native-history',
              timestamp: '2026-08-26T10:00:00.000Z',
              provider: 'claude',
              kind: 'text',
              role: 'assistant',
              content,
            },
          ],
          total: 1,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const response = await fetch(
      `${baseUrl}/api/providers/sessions/compressed-history-session/messages`,
      { headers: { 'accept-encoding': 'gzip' } },
    );
    const payload = await response.json() as {
      data: { messages: Array<{ content: string }> };
    };

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-encoding'), 'gzip');
    assert.equal(payload.data.messages[0]?.content, content);
  });
});

test('an unbounded messages read above its byte cap is refused', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('capped-history-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('capped-history-session', 'claude-native-capped');

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: [
            {
              id: 'capped-message',
              sessionId: 'claude-native-capped',
              timestamp: '2026-08-26T10:00:00.000Z',
              provider: 'claude',
              kind: 'text',
              role: 'assistant',
              content: 'history payload '.repeat(100),
            },
          ],
          total: 1,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const refused = await fetch(
      `${baseUrl}/api/providers/sessions/capped-history-session/messages?maxBytes=1024`,
    );
    const refusal = await refused.json() as { error: { code: string } };
    assert.equal(refused.status, 413);
    assert.equal(refusal.error.code, 'HISTORY_TOO_LARGE');

    // The same read under a cap it meets is served: the refusal is size, not
    // the parameter itself.
    const served = await fetch(
      `${baseUrl}/api/providers/sessions/capped-history-session/messages?maxBytes=10000`,
    );
    assert.equal(served.status, 200);
  });
});

test('turn pagination cursor keeps the original snapshot when a newer turn is appended', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('turn-page-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('turn-page-session', 'claude-native-turn-page');

    const transcriptMessage = (
      id: string,
      role: 'user' | 'assistant',
      label: string,
      ordinal: number,
    ) => ({
      id,
      sessionId: 'claude-native-turn-page',
      timestamp: new Date(Date.UTC(2026, 8, 16, 10, 0, ordinal)).toISOString(),
      provider: 'claude' as const,
      kind: 'text' as const,
      role,
      content: `${label}:${'x'.repeat(10_000)}`,
    });
    const history = [
      transcriptMessage('u1', 'user', 'first question', 0),
      transcriptMessage('a1', 'assistant', 'first answer', 1),
      transcriptMessage('u2', 'user', 'second question', 2),
      transcriptMessage('a2', 'assistant', 'second answer', 3),
      transcriptMessage('u3', 'user', 'third question', 4),
      transcriptMessage('a3', 'assistant', 'third answer', 5),
    ];

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: [...history],
          total: history.length,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const firstResponse = await fetch(
      `${baseUrl}/api/providers/sessions/turn-page-session/messages?pageMode=turns&byteBudget=25000`,
    );
    const firstPayload = await firstResponse.json() as {
      data: {
        messages: Array<{ id: string }>;
        total: number;
        pageInfo: { snapshotVersion: string; nextCursor: string | null };
      };
    };

    assert.equal(firstResponse.status, 200);
    assert.deepEqual(firstPayload.data.messages.map((message) => message.id), ['u3', 'a3']);
    assert.equal(firstPayload.data.total, 6);
    assert.ok(firstPayload.data.pageInfo.snapshotVersion);
    assert.ok(firstPayload.data.pageInfo.nextCursor);

    history.push(
      transcriptMessage('u4', 'user', 'fourth question', 6),
      transcriptMessage('a4', 'assistant', 'fourth answer', 7),
    );
    const secondResponse = await fetch(
      `${baseUrl}/api/providers/sessions/turn-page-session/messages?pageMode=turns&byteBudget=25000&cursor=${encodeURIComponent(firstPayload.data.pageInfo.nextCursor!)}`,
    );
    const secondPayload = await secondResponse.json() as typeof firstPayload;

    assert.equal(secondResponse.status, 200);
    assert.deepEqual(secondPayload.data.messages.map((message) => message.id), ['u2', 'a2']);
    assert.equal(secondPayload.data.total, 6);
    assert.equal(
      secondPayload.data.pageInfo.snapshotVersion,
      firstPayload.data.pageInfo.snapshotVersion,
    );
  });
});

test('cursor pagination answers a stale cursor with a fresh tail and reset', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('cursor-page-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('cursor-page-session', 'claude-native-cursor-page');

    const transcriptMessage = (
      id: string,
      role: 'user' | 'assistant',
      label: string,
      ordinal: number,
    ) => ({
      id,
      sessionId: 'claude-native-cursor-page',
      timestamp: new Date(Date.UTC(2026, 8, 16, 10, 0, ordinal)).toISOString(),
      provider: 'claude' as const,
      kind: 'text' as const,
      role,
      content: `${label}:${'x'.repeat(10_000)}`,
    });
    const history = [
      transcriptMessage('u1', 'user', 'first question', 0),
      transcriptMessage('a1', 'assistant', 'first answer', 1),
      transcriptMessage('u2', 'user', 'second question', 2),
      transcriptMessage('a2', 'assistant', 'second answer', 3),
      transcriptMessage('u3', 'user', 'third question', 4),
      transcriptMessage('a3', 'assistant', 'third answer', 5),
    ];

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: [...history],
          total: history.length,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const firstResponse = await fetch(
      `${baseUrl}/api/providers/sessions/cursor-page-session/messages?pageMode=cursor&byteBudget=25000`,
    );
    const firstPayload = await firstResponse.json() as {
      data: {
        messages: Array<{ id: string }>;
        pageInfo: {
          mode: string;
          hasOlder: boolean;
          hasNewer: boolean;
          reset?: boolean;
          nextCursor: string | null;
        };
      };
    };
    assert.equal(firstResponse.status, 200);
    assert.equal(firstPayload.data.pageInfo.mode, 'cursor');
    assert.equal(firstPayload.data.pageInfo.hasOlder, true);
    assert.equal(firstPayload.data.pageInfo.hasNewer, false);
    assert.equal(firstPayload.data.pageInfo.reset, undefined);
    assert.ok(firstPayload.data.pageInfo.nextCursor);

    // Rewriting a row before the cursor boundary replaces the transcript the
    // cursor was cut from. Turn mode answers 409; cursor mode hands back a tail.
    history[1] = transcriptMessage('a1', 'assistant', 'first answer replaced', 1);

    const staleResponse = await fetch(
      `${baseUrl}/api/providers/sessions/cursor-page-session/messages?pageMode=cursor&byteBudget=25000&cursor=${encodeURIComponent(firstPayload.data.pageInfo.nextCursor!)}`,
    );
    const stalePayload = await staleResponse.json() as typeof firstPayload;

    assert.equal(staleResponse.status, 200);
    assert.equal(stalePayload.data.pageInfo.reset, true);
    assert.deepEqual(stalePayload.data.messages.map((message) => message.id), ['u3', 'a3']);

    const invalidResponse = await fetch(
      `${baseUrl}/api/providers/sessions/cursor-page-session/messages?pageMode=cursor&cursor=not-a-cursor`,
    );
    assert.equal(invalidResponse.status, 400);
  });
});

test('cursor pagination seeks by rowSeq without a content locator', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('seek-seq-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('seek-seq-session', 'claude-native-seek-seq');

    const transcriptMessage = (
      id: string,
      role: 'user' | 'assistant',
      label: string,
      ordinal: number,
    ) => ({
      id,
      sessionId: 'claude-native-seek-seq',
      timestamp: new Date(Date.UTC(2026, 8, 16, 10, 0, ordinal)).toISOString(),
      provider: 'claude' as const,
      kind: 'text' as const,
      role,
      content: `${label}:${'x'.repeat(10_000)}`,
    });
    const history = [
      transcriptMessage('u1', 'user', 'first question', 0),
      transcriptMessage('a1', 'assistant', 'first answer', 1),
      transcriptMessage('u2', 'user', 'second question', 2),
      transcriptMessage('a2', 'assistant', 'second answer', 3),
      transcriptMessage('u3', 'user', 'third question', 4),
      transcriptMessage('a3', 'assistant', 'third answer', 5),
    ];

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: [...history],
          total: history.length,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const response = await fetch(
      `${baseUrl}/api/providers/sessions/seek-seq-session/messages?pageMode=cursor&byteBudget=25000&seekSeq=1`,
    );
    const payload = await response.json() as {
      data: { messages: Array<{ id: string }>; pageInfo: { targetSeq?: number } };
    };

    assert.equal(response.status, 200);
    assert.deepEqual(payload.data.messages.map((message) => message.id), ['u1', 'a1']);
    assert.equal(payload.data.pageInfo.targetSeq, 1);

    const invalid = await fetch(
      `${baseUrl}/api/providers/sessions/seek-seq-session/messages?pageMode=cursor&seekSeq=-1`,
    );
    assert.equal(invalid.status, 400);
  });
});

test('the refresh route returns the catalog of a provider with nothing to list again', async () => {
  await withProviderServer(async (baseUrl) => {
    type CatalogPayload = { success: boolean; data: { provider: string; models: { OPTIONS: unknown[]; DEFAULT: string } } };
    const read = await (await fetch(`${baseUrl}/api/providers/cursor/models`)).json() as CatalogPayload;

    const response = await fetch(`${baseUrl}/api/providers/cursor/models/refresh`, { method: 'POST' });
    const refreshed = await response.json() as CatalogPayload;

    assert.equal(response.status, 200);
    assert.equal(refreshed.success, true);
    assert.equal(refreshed.data.provider, 'cursor');
    assert.deepEqual(refreshed.data.models, read.data.models);
    assert.equal('BEDROCK' in refreshed.data.models, false);
  });
});

test('the custom-only route restricts a provider catalog to its custom models', async () => {
  await withProviderServer(async (baseUrl) => {
    type Catalog = {
      OPTIONS: Array<{ value: string; isCustom: boolean }>;
      DEFAULT: string;
      CUSTOM_MODELS_ONLY?: boolean;
    };
    const readCatalog = async (provider: string): Promise<Catalog> => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models`);
      return (await response.json() as { data: { models: Catalog } }).data.models;
    };
    const putCustomOnly = async (provider: string, body: unknown) => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models/custom-only`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        payload: await response.json() as {
          data?: { provider: string; models: Catalog };
          error?: { code: string };
        },
      };
    };

    const builtIn = await readCatalog('codex');
    assert.equal(builtIn.CUSTOM_MODELS_ONLY, false);
    assert.ok(builtIn.OPTIONS.length > 0);

    for (const [model, id] of [['Gateway One', 'gateway/one'], ['Gateway Two', 'gateway/two']]) {
      const created = await fetch(`${baseUrl}/api/providers/codex/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, id }),
      });
      assert.equal(created.status, 201);
    }

    const enabled = await putCustomOnly('codex', { enabled: true });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.payload.data?.provider, 'codex');
    assert.deepEqual(
      enabled.payload.data?.models.OPTIONS.map((option) => option.value),
      ['gateway/one', 'gateway/two'],
    );
    assert.equal(enabled.payload.data?.models.DEFAULT, 'gateway/one');
    assert.equal(enabled.payload.data?.models.CUSTOM_MODELS_ONLY, true);
    // Persisted, and scoped to the one provider.
    assert.deepEqual(await readCatalog('codex'), enabled.payload.data?.models);
    assert.equal((await readCatalog('cursor')).CUSTOM_MODELS_ONLY, false);

    for (const invalid of [{}, { enabled: 'true' }, { enabled: 1 }, []]) {
      const rejected = await putCustomOnly('codex', invalid);
      assert.equal(rejected.status, 400, JSON.stringify(invalid));
      assert.equal(rejected.payload.error?.code, 'INVALID_CUSTOM_MODELS_ONLY');
    }
    assert.equal((await readCatalog('codex')).CUSTOM_MODELS_ONLY, true);

    const disabled = await putCustomOnly('codex', { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.payload.data?.models.DEFAULT, builtIn.DEFAULT);
    assert.equal(
      disabled.payload.data?.models.OPTIONS.length,
      builtIn.OPTIONS.length + 2,
    );
  });
});

test('custom model routes accept, validate, and return reasoning-effort levels', async () => {
  await withProviderServer(async (baseUrl) => {
    const postModel = async (provider: string, body: unknown) => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        payload: await response.json() as {
          data?: {
            model: { recordId: number; effort?: unknown };
            models: { OPTIONS: Array<{ value: string; effort?: unknown }> };
          };
          error?: { code: string; message?: string };
        },
      };
    };

    const created = await postModel('claude', {
      model: 'My Custom Model',
      id: 'my-custom-model',
      effort: { values: [' low ', 'high'], default: 'high' },
    });
    const expectedEffort = { default: 'high', values: [{ value: 'low' }, { value: 'high' }] };
    assert.equal(created.status, 201);
    assert.deepEqual(created.payload.data?.model.effort, expectedEffort);

    const catalogResponse = await fetch(`${baseUrl}/api/providers/claude/models`);
    const catalogPayload = await catalogResponse.json() as {
      data: { models: { OPTIONS: Array<{ value: string; effort?: unknown }>; EFFORT_LEVELS?: string[] } };
    };
    assert.deepEqual(
      catalogPayload.data.models.OPTIONS.find((option) => option.value === 'my-custom-model')?.effort,
      expectedEffort,
    );
    // The model library's toggles come from here, not from the built-in models.
    assert.deepEqual(
      catalogPayload.data.models.EFFORT_LEVELS,
      ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    );

    // OpenCode's allowed levels do not depend on which upstream providers the
    // machine running the tests has connected.
    const openCodeModel = await postModel('opencode', {
      model: 'Router model',
      id: 'openrouter/router-model',
      effort: { values: ['none', 'high'] },
    });
    assert.equal(openCodeModel.status, 201, JSON.stringify(openCodeModel.payload));
    assert.deepEqual(openCodeModel.payload.data?.model.effort, { values: [{ value: 'none' }, { value: 'high' }] });

    // A PATCH from a client that predates effort metadata keeps the levels.
    const renameResponse = await fetch(
      `${baseUrl}/api/providers/claude/models/${created.payload.data?.model.recordId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Renamed', id: 'my-custom-model' }),
      },
    );
    const renamePayload = await renameResponse.json() as { data: { model: { effort?: unknown } } };
    assert.equal(renameResponse.status, 200);
    assert.deepEqual(renamePayload.data.model.effort, expectedEffort);

    const invalidPayloads: Array<{ provider: string; effort: unknown; code: string }> = [
      { provider: 'claude', effort: { values: ['low', 'low'] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['low', ''] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['low'], default: 'high' }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['turbo'] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: 'high', code: 'INVALID_MODEL_EFFORT' },
      { provider: 'cursor', effort: { values: ['low'] }, code: 'MODEL_EFFORT_NOT_SUPPORTED' },
    ];
    for (const [index, invalid] of invalidPayloads.entries()) {
      const rejected = await postModel(invalid.provider, {
        model: `Invalid ${index}`,
        id: `invalid-${index}`,
        effort: invalid.effort,
      });
      assert.equal(rejected.status, 400, JSON.stringify(invalid));
      assert.equal(rejected.payload.error?.code, invalid.code, JSON.stringify(invalid));
    }

    // An oversized list is refused by its length, before any entry is walked:
    // the JSON parser accepts bodies of up to 50 MB.
    const oversized = await postModel('claude', {
      model: 'Oversized',
      id: 'oversized',
      effort: { values: Array.from({ length: 33 }, (_, index) => `level-${index}`) },
    });
    assert.equal(oversized.status, 400);
    assert.equal(oversized.payload.error?.code, 'INVALID_MODEL_EFFORT');
    assert.match(oversized.payload.error?.message ?? '', /at most 32 effort levels/);
  });
});

test('turn pagination can seek to one bounded middle turn with continuations on both sides', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('turn-seek-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('turn-seek-session', 'claude-native-turn-seek');

    const history = Array.from({ length: 3 }, (_, turnIndex) => [
      {
        id: `u${turnIndex + 1}`,
        sessionId: 'claude-native-turn-seek',
        timestamp: `2026-09-16T10:00:0${turnIndex * 2}.000Z`,
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'user' as const,
        content: `question ${turnIndex + 1}:${'q'.repeat(10_000)}`,
      },
      {
        id: `a${turnIndex + 1}`,
        sessionId: 'claude-native-turn-seek',
        timestamp: `2026-09-16T10:00:0${turnIndex * 2 + 1}.000Z`,
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'assistant' as const,
        content: `answer ${turnIndex + 1}:${'a'.repeat(10_000)}`,
      },
    ]).flat();

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: history,
          total: history.length,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const response = await fetch(
      `${baseUrl}/api/providers/sessions/turn-seek-session/messages?pageMode=turns&byteBudget=25000&seekTimestamp=${encodeURIComponent('2026-09-16T10:00:00.000Z')}&seekSnippet=${encodeURIComponent('question 2:')}`,
    );
    const payload = await response.json() as {
      data: {
        messages: Array<{ id: string }>;
        pageInfo: {
          nextCursor: string | null;
          newerCursor: string | null;
          partial: { older: boolean; newer: boolean };
        };
      };
    };

    assert.equal(response.status, 200);
    assert.deepEqual(payload.data.messages.map((message) => message.id), ['u2', 'a2']);
    assert.ok(payload.data.pageInfo.nextCursor, 'older continuation should be available');
    assert.ok(payload.data.pageInfo.newerCursor, 'newer continuation should be available');
    assert.deepEqual(payload.data.pageInfo.partial, { older: false, newer: false });

    const newerResponse = await fetch(
      `${baseUrl}/api/providers/sessions/turn-seek-session/messages?pageMode=turns&byteBudget=25000&cursor=${encodeURIComponent(payload.data.pageInfo.newerCursor!)}`,
    );
    const newerPayload = await newerResponse.json() as typeof payload;
    assert.equal(newerResponse.status, 200);
    assert.deepEqual(newerPayload.data.messages.map((message) => message.id), ['u3', 'a3']);
    assert.equal(newerPayload.data.pageInfo.newerCursor, null);

    // Asking for whole Turns on each side widens the same seek to content
    // above and below the hit, which is what lets the client centre it.
    const wideResponse = await fetch(
      `${baseUrl}/api/providers/sessions/turn-seek-session/messages?pageMode=turns&byteBudget=100000&seekSeq=3&seekBeforeTurns=1&seekAfterTurns=1`,
    );
    const widePayload = await wideResponse.json() as typeof payload;
    assert.equal(wideResponse.status, 200);
    assert.deepEqual(
      widePayload.data.messages.map((message) => message.id),
      ['u1', 'a1', 'u2', 'a2', 'u3', 'a3'],
    );
  });
});

test('seek keeps an interior hit visible when its turn is larger than the byte budget', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('oversized-seek-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('oversized-seek-session', 'claude-native-oversized-seek');

    const history = [
      {
        id: 'oversized-user',
        sessionId: 'claude-native-oversized-seek',
        timestamp: '2026-09-16T10:00:00.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'user' as const,
        content: `question:${'q'.repeat(7_000)}`,
      },
      {
        id: 'tool-use',
        sessionId: 'claude-native-oversized-seek',
        timestamp: '2026-09-16T10:00:01.000Z',
        provider: 'claude' as const,
        kind: 'tool_use' as const,
        role: 'assistant' as const,
        toolId: 'call-1',
        toolName: 'Read',
        toolInput: { file_path: '/tmp/example.txt' },
      },
      {
        id: 'tool-result',
        sessionId: 'claude-native-oversized-seek',
        timestamp: '2026-09-16T10:00:02.000Z',
        provider: 'claude' as const,
        kind: 'tool_result' as const,
        role: 'user' as const,
        toolId: 'call-1',
        content: `unique interior seek result:${'r'.repeat(3_000)}`,
      },
      {
        id: 'oversized-answer',
        sessionId: 'claude-native-oversized-seek',
        timestamp: '2026-09-16T10:00:03.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'assistant' as const,
        content: `answer:${'a'.repeat(7_000)}`,
      },
    ];

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: history,
          total: history.length,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const response = await fetch(
      `${baseUrl}/api/providers/sessions/oversized-seek-session/messages?pageMode=turns&byteBudget=5000&seekSnippet=${encodeURIComponent('unique interior seek result:')}`,
    );
    const payload = await response.json() as {
      data: {
        messages: Array<{ id: string }>;
        pageInfo: {
          nextCursor: string | null;
          newerCursor: string | null;
          partial: { older: boolean; newer: boolean };
        };
      };
    };

    assert.equal(response.status, 200);
    assert.deepEqual(
      payload.data.messages.map((message) => message.id),
      ['tool-use', 'tool-result', 'oversized-answer'],
      'the hit keeps its tool call and a row below it, so it is not pinned to the page edge',
    );
    assert.ok(payload.data.pageInfo.nextCursor, 'the omitted prefix should remain pageable');
    assert.deepEqual(payload.data.pageInfo.partial, { older: true, newer: false });
  });
});

test('an oversized turn reports which side is missing across byte-budget pages', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('oversized-turn-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('oversized-turn-session', 'claude-native-oversized');

    const history = [
      {
        id: 'oversized-user',
        sessionId: 'claude-native-oversized',
        timestamp: '2026-09-16T10:00:00.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'user' as const,
        content: `question:${'q'.repeat(10_000)}`,
      },
      {
        id: 'oversized-answer',
        sessionId: 'claude-native-oversized',
        timestamp: '2026-09-16T10:00:01.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'assistant' as const,
        content: `answer:${'a'.repeat(10_000)}`,
      },
    ];

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: history,
          total: history.length,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const firstResponse = await fetch(
      `${baseUrl}/api/providers/sessions/oversized-turn-session/messages?pageMode=turns&byteBudget=5000`,
    );
    const firstPayload = await firstResponse.json() as {
      data: {
        messages: Array<{ id: string }>;
        pageInfo: {
          nextCursor: string | null;
          partial: { older: boolean; newer: boolean };
        };
      };
    };
    assert.deepEqual(firstPayload.data.messages.map((message) => message.id), ['oversized-answer']);
    assert.deepEqual(firstPayload.data.pageInfo.partial, { older: true, newer: false });

    const secondResponse = await fetch(
      `${baseUrl}/api/providers/sessions/oversized-turn-session/messages?pageMode=turns&byteBudget=5000&cursor=${encodeURIComponent(firstPayload.data.pageInfo.nextCursor!)}`,
    );
    const secondPayload = await secondResponse.json() as typeof firstPayload;
    assert.deepEqual(secondPayload.data.messages.map((message) => message.id), ['oversized-user']);
    assert.deepEqual(secondPayload.data.pageInfo.partial, { older: false, newer: true });
    assert.equal(secondPayload.data.pageInfo.nextCursor, null);
  });
});

test('turn pagination snapshot ignores provider ids regenerated on each history read', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('regenerated-id-session', 'codex', workspacePath);
    sessionsDb.assignProviderSessionId('regenerated-id-session', 'codex-native-regenerated');

    const semanticHistory = [
      { role: 'user' as const, content: `first question:${'q'.repeat(10_000)}` },
      { role: 'assistant' as const, content: `first answer:${'a'.repeat(10_000)}` },
      { role: 'user' as const, content: `second question:${'q'.repeat(10_000)}` },
      { role: 'assistant' as const, content: `second answer:${'a'.repeat(10_000)}` },
    ];
    let readCount = 0;
    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => {
          readCount += 1;
          return {
            messages: semanticHistory.map((entry, index) => ({
              ...entry,
              id: `read-${readCount}-row-${index}`,
              sessionId: 'codex-native-regenerated',
              timestamp: new Date(Date.UTC(2026, 8, 16, 10, 0, index)).toISOString(),
              provider: 'codex' as const,
              kind: 'text' as const,
            })),
            total: semanticHistory.length,
            hasMore: false,
            offset: 0,
            limit: null,
          };
        },
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const firstResponse = await fetch(
      `${baseUrl}/api/providers/sessions/regenerated-id-session/messages?pageMode=turns&byteBudget=25000`,
    );
    const firstPayload = await firstResponse.json() as {
      data: { pageInfo: { nextCursor: string | null } };
    };
    const secondResponse = await fetch(
      `${baseUrl}/api/providers/sessions/regenerated-id-session/messages?pageMode=turns&byteBudget=25000&cursor=${encodeURIComponent(firstPayload.data.pageInfo.nextCursor!)}`,
    );
    const secondPayload = await secondResponse.json() as {
      data?: { messages: Array<{ content: string }> };
      error?: { code: string };
    };

    assert.equal(secondResponse.status, 200);
    assert.deepEqual(
      secondPayload.data?.messages.map((message) => message.content.split(':')[0]),
      ['first question', 'first answer'],
    );
  });
});

test('turn pagination returns page metadata before a new session has provider history', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('empty-turn-page-session', 'claude', workspacePath);

    const response = await fetch(
      `${baseUrl}/api/providers/sessions/empty-turn-page-session/messages?pageMode=turns`,
    );
    const payload = await response.json() as {
      data: {
        messages: unknown[];
        pageInfo: {
          mode: string;
          snapshotVersion: string;
          headVersion: string;
          lineage: string;
          startSeq: number;
          endSeq: number;
          nextCursor: string | null;
          newerCursor: string | null;
          partial: { older: boolean; newer: boolean };
        };
      };
    };

    assert.equal(response.status, 200);
    assert.deepEqual(payload.data.messages, []);
    assert.deepEqual(payload.data.pageInfo, {
      mode: 'turns',
      // The empty read and an empty first row both hash to the empty digest.
      snapshotVersion: '47DEQpj8HBSa-_TImW-5JC',
      headVersion: '47DEQpj8HBSa-_TImW-5JC',
      lineage: '47DEQpj8HBSa-_TImW-5JC',
      startSeq: 0,
      endSeq: 0,
      nextCursor: null,
      newerCursor: null,
      partial: { older: false, newer: false },
    });
  });
});

test('turn pagination rejects a fabricated newer cursor at the snapshot tail', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('fabricated-cursor-session', 'claude', workspacePath);
    sessionsDb.assignProviderSessionId('fabricated-cursor-session', 'claude-native-fabricated-cursor');

    const history = [
      {
        id: 'u1',
        sessionId: 'claude-native-fabricated-cursor',
        timestamp: '2026-09-16T10:00:00.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'user' as const,
        content: 'question 1',
      },
      {
        id: 'a1',
        sessionId: 'claude-native-fabricated-cursor',
        timestamp: '2026-09-16T10:00:01.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'assistant' as const,
        content: 'answer 1',
      },
    ];

    mock.method(providerRegistry, 'resolveProvider', (() => ({
      sessions: {
        fetchHistory: async () => ({
          messages: history,
          total: history.length,
          hasMore: false,
          offset: 0,
          limit: null,
        }),
      },
    })) as unknown as typeof providerRegistry.resolveProvider);
    t.after(() => mock.reset());

    const response = await fetch(
      `${baseUrl}/api/providers/sessions/fabricated-cursor-session/messages?pageMode=turns`,
    );
    const payload = await response.json() as {
      data: {
        total: number;
        pageInfo: { snapshotVersion: string; lineage: string; endSeq: number };
      };
    };
    assert.equal(response.status, 200);

    // The server only issues newer cursors strictly inside the snapshot. A
    // client that fabricates one at the tail boundary used to crash pagination
    // with an out-of-bounds read; it must be rejected as an invalid cursor.
    const fabricatedCursor = Buffer.from(JSON.stringify({
      v: 2,
      sessionId: 'fabricated-cursor-session',
      direction: 'newer',
      rowSeq: payload.data.pageInfo.endSeq,
      n: payload.data.pageInfo.endSeq,
      lineage: payload.data.pageInfo.lineage,
      prefixHash: 'fabricated',
    }), 'utf8').toString('base64url');

    const rejected = await fetch(
      `${baseUrl}/api/providers/sessions/fabricated-cursor-session/messages?pageMode=turns&cursor=${encodeURIComponent(fabricatedCursor)}`,
    );
    const rejectedPayload = await rejected.json() as {
      error: { code: string };
    };
    assert.equal(rejected.status, 400);
    assert.equal(rejectedPayload.error.code, 'INVALID_HISTORY_CURSOR');
  });
});

test('session outline route reports unknown sessions as 404', async () => {
  await withProviderServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions/nope/outline`);
    assert.equal(response.status, 404);
  });
});

test('session branch route rejects a URL provider other than Claude', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('claude-branch-session', 'claude', workspacePath);

    const response = await fetch(
      `${baseUrl}/api/providers/codex/sessions/claude-branch-session/branch`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messageId: 'message-1_text_0' }),
      },
    );
    const payload = await response.json() as { error: { code: string } };

    assert.equal(response.status, 400);
    assert.equal(payload.error.code, 'BRANCH_UNSUPPORTED_PROVIDER');
  });
});

test('the running-sessions route reports a session held open for background work', async () => {
  // The client polls this route to keep every tab's activity map in step, so
  // a session whose turn ended but whose agent is still running has to be in
  // the payload — flagged as background work, with the tasks to show and stop.
  const tasks: BackgroundTaskSummary[] = [{
    taskId: 'a73dc7a6442f7c415',
    toolUseId: 'toolu_013sUz4iWcNjN6BskVkHUCAr',
    taskType: 'local_agent',
    description: 'Investigate the flaky test',
    startedAt: 1_700_000_000_000,
  }];
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () => [{
    id: 'claude',
    runtime: { listBackgroundWork: () => [{ sessionId: 'held-session', tasks }] },
  } as unknown as IProvider];

  try {
    await withProviderServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/providers/sessions/running`);
      const payload = await response.json() as { data: { sessions: unknown[] } };

      assert.equal(response.status, 200);
      assert.deepEqual(payload.data.sessions, [{
        sessionId: 'held-session',
        provider: 'claude',
        startedAt: 1_700_000_000_000,
        lastSeq: 0,
        background: true,
        canInterrupt: false,
        tasks,
        projectId: null,
      }]);
    });
  } finally {
    providerRegistry.listProviders = realListProviders;
  }
});

test('the CLI update route refuses while that provider is busy in a session', {
  skip: IS_PLATFORM ? 'platform mode refuses every CLI update before the busy check' : false,
}, async () => {
  // A session held open for background work counts as busy, like a running
  // chat: replacing the CLI under it could break the work it is still doing.
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () => [{
    id: 'claude',
    runtime: { listBackgroundWork: () => [{ sessionId: 'held-session', tasks: [] }] },
  } as unknown as IProvider];

  // The route runs the real service, so the CLI it would update is a stub that
  // only logs its calls: if the busy guard ever broke, this test must not run
  // `claude update` on the developer's own install.
  const cliDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-routes-cli-'));
  const callLog = path.join(cliDirectory, 'calls.log');
  const stubPath = path.join(cliDirectory, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  await writeFile(callLog, '');
  await writeFile(
    stubPath,
    process.platform === 'win32'
      ? `@echo off\r\necho %* >> "${callLog}"\r\necho 2.1.200 (Claude Code)\r\n`
      : `#!/bin/sh\necho "$*" >> "${callLog}"\necho "2.1.200 (Claude Code)"\n`,
  );
  await chmod(stubPath, 0o755);
  const previousCliPath = process.env.CLAUDE_CLI_PATH;
  process.env.CLAUDE_CLI_PATH = stubPath;

  try {
    await withProviderServer(async (baseUrl) => {
      const busy = await fetch(`${baseUrl}/api/providers/claude/cli/update`, { method: 'POST' });
      const busyPayload = await busy.json() as { error: { code: string } };
      assert.equal(busy.status, 409);
      assert.equal(busyPayload.error.code, 'PROVIDER_CLI_BUSY');
      assert.equal(await readFile(callLog, 'utf8'), '', 'a refused update never runs the CLI');
    });
  } finally {
    providerRegistry.listProviders = realListProviders;
    if (previousCliPath === undefined) {
      delete process.env.CLAUDE_CLI_PATH;
    } else {
      process.env.CLAUDE_CLI_PATH = previousCliPath;
    }
    await rm(cliDirectory, { recursive: true, force: true });
  }
});

const WORKFLOW_SESSION_ID = 'claude-workflow-routes-session';
const WORKFLOW_RUN_ID = 'wf_16fbf852-274';
const FINISHED_AGENT_ID = 'aa1e064cf8bd159d6';
const UNREPORTED_AGENT_ID = 'ab89f2cde612a51b1';

/**
 * Writes a workflow run's directory the way a real run leaves it under the
 * session's transcript directory: one `agent-<id>.jsonl` per agent, in the
 * row shape an Agent subagent's transcript has, and the journal beside them.
 */
async function writeWorkflowRun(projectDirectory: string): Promise<string> {
  const sessionPath = path.join(projectDirectory, `${WORKFLOW_SESSION_ID}.jsonl`);
  await mkdir(projectDirectory, { recursive: true });
  await writeFile(sessionPath, `${JSON.stringify({ type: 'user', uuid: 'u1', sessionId: WORKFLOW_SESSION_ID, timestamp: '2026-08-21T10:32:10.000Z', message: { role: 'user', content: 'audit the frontend' } })}\n`, 'utf8');

  const runDir = path.join(projectDirectory, WORKFLOW_SESSION_ID, 'subagents', 'workflows', WORKFLOW_RUN_ID);
  await mkdir(runDir, { recursive: true });

  const agentRows = (agentId: string) => [
    { parentUuid: null, isSidechain: true, agentId, type: 'user', uuid: `${agentId}-u1`, timestamp: '2026-08-21T10:32:20.000Z', message: { role: 'user', content: 'You are the analysis step of a code-quality audit.' } },
    { parentUuid: `${agentId}-u1`, isSidechain: true, agentId, type: 'assistant', uuid: `${agentId}-a1`, timestamp: '2026-08-21T10:32:25.000Z', message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'tool_use', id: `toolu_${agentId}_1`, name: 'Grep', input: { pattern: 'useSidebar' } }] } },
    { parentUuid: `${agentId}-a1`, isSidechain: true, agentId, type: 'user', uuid: `${agentId}-u2`, timestamp: '2026-08-21T10:32:26.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${agentId}_1`, content: 'src/modules/sidebar/useSidebar.ts' }] } },
    { parentUuid: `${agentId}-u2`, isSidechain: true, agentId, type: 'assistant', uuid: `${agentId}-a2`, timestamp: '2026-08-21T10:32:40.000Z', message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'text', text: 'One hook owns the sidebar.' }] } },
  ];
  for (const agentId of [FINISHED_AGENT_ID, UNREPORTED_AGENT_ID]) {
    await writeFile(path.join(runDir, `agent-${agentId}.jsonl`), `${agentRows(agentId).map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    await writeFile(path.join(runDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', spawnDepth: 1 }), 'utf8');
  }
  const journal = [
    { type: 'started', key: 'v2:one', agentId: FINISHED_AGENT_ID, label: 'audit:sidebar', phase: 'Audit' },
    { type: 'started', key: 'v2:two', agentId: UNREPORTED_AGENT_ID, label: 'synthesize', phase: 'Synthesize' },
    { type: 'result', key: 'v2:one', agentId: FINISHED_AGENT_ID, result: { area: 'sidebar' } },
  ];
  await writeFile(path.join(runDir, 'journal.jsonl'), `${journal.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

  return sessionPath;
}

test('the workflow agent route reads an agent\'s timeline and status from its run directory', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const sessionPath = await writeWorkflowRun(workspacePath);
    const now = new Date().toISOString();
    sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', workspacePath, 'Workflow session', now, now, sessionPath);

    const agentUrl = (runId: string, agentId: string) =>
      `${baseUrl}/api/providers/sessions/${WORKFLOW_SESSION_ID}/workflows/${runId}/agents/${agentId}`;

    // The SDK streams none of an agent's rows to the parent, so its transcript
    // is the only record of what it did — read on demand, capped like an
    // Agent card's, and settled by the journal beside it.
    const finishedResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, FINISHED_AGENT_ID));
    const finished = (await finishedResponse.json() as { data: WorkflowAgentActivity }).data;
    assert.equal(finishedResponse.status, 200);
    assert.deepEqual(finished.agent, { id: FINISHED_AGENT_ID, label: 'audit:sidebar', model: 'claude-opus-4-1', status: 'completed' });
    assert.equal(finished.activityCount, 2);
    assert.deepEqual(finished.activity.map((entry) => entry.kind), ['tool', 'text']);
    assert.equal(finished.activity[0]?.toolName, 'Grep');
    assert.deepEqual(finished.activity[0]?.toolInput, { pattern: 'useSidebar' });
    assert.deepEqual(finished.activity[0]?.toolResult, { content: 'src/modules/sidebar/useSidebar.ts', isError: false });
    assert.equal(finished.activity[1]?.content, 'One hook owns the sidebar.');

    // A `started` with no `result` or `failed`, and no live run of the session
    // to still be working in: nothing can report for it any more.
    const unreportedResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, UNREPORTED_AGENT_ID));
    const unreported = (await unreportedResponse.json() as { data: WorkflowAgentActivity }).data;
    assert.equal(unreportedResponse.status, 200);
    assert.equal(unreported.agent.status, 'stopped');
    assert.equal(unreported.agent.label, 'synthesize');

    // Both ids name a file under the session directory, so neither may carry
    // anything but the harness's own shapes — not even a well-formed
    // directory that happens to exist.
    for (const [runId, agentId, code] of [
      [`${WORKFLOW_RUN_ID}%2F..`, FINISHED_AGENT_ID, 'INVALID_WORKFLOW_RUN_ID'],
      ['subagents', FINISHED_AGENT_ID, 'INVALID_WORKFLOW_RUN_ID'],
      [WORKFLOW_RUN_ID, '..%2Fjournal', 'INVALID_WORKFLOW_AGENT_ID'],
      [WORKFLOW_RUN_ID, 'aa1e064cf8bd159d', 'INVALID_WORKFLOW_AGENT_ID'],
    ] as const) {
      const response = await fetch(agentUrl(runId, agentId));
      const payload = await response.json() as { error: { code: string } };
      assert.equal(response.status, 400, `${runId}/${agentId}`);
      assert.equal(payload.error.code, code);
    }

    const missingResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, 'a0000000000000000'));
    const missing = await missingResponse.json() as { error: { code: string } };
    assert.equal(missingResponse.status, 404);
    assert.equal(missing.error.code, 'WORKFLOW_AGENT_NOT_FOUND');
  });
});

test('MCP catalog routes create, list, and delete an entry addressed by its immutable id', async () => {
  await withProviderServer(async (baseUrl) => {
    // A name that would need percent-encoding to survive as a path segment; the
    // catalog addresses entries by uuid precisely so names never take that trip.
    const name = '@modelcontextprotocol/server-filesystem';
    const createResponse = await fetch(`${baseUrl}/api/providers/mcp/catalog`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name,
        transport: 'stdio',
        config: { command: 'npx', env: { API_KEY: 'super-secret' } },
      }),
    });
    const created = await createResponse.json() as {
      data: { entry: { id: string; name: string; enabled: Record<string, boolean> }; outcomes: unknown[] };
    };

    assert.equal(createResponse.status, 201);
    assert.equal(created.data.entry.name, name);
    // A create has no enabled harness, so there is nothing to project.
    assert.deepEqual(created.data.outcomes, []);
    assert.deepEqual(
      Object.entries(created.data.entry.enabled).filter(([, value]) => value),
      [],
    );
    // The catalog stores the raw value; redaction belongs to the response layer.
    assert.equal(
      mcpServersDb.getCatalogEntry(created.data.entry.id)?.config.env?.API_KEY,
      'super-secret',
    );

    const listResponse = await fetch(`${baseUrl}/api/providers/mcp/catalog`);
    const listed = await listResponse.json() as {
      data: { entries: Array<{ id: string; name: string; config: { env?: Record<string, string> } }> };
    };
    assert.equal(listResponse.status, 200);
    assert.deepEqual(listed.data.entries.map((entry) => entry.name), [name]);
    // ...and the response is the one place the secret must not survive.
    assert.deepEqual(listed.data.entries[0]?.config.env, { API_KEY: '<redacted>' });

    const deleteResponse = await fetch(
      `${baseUrl}/api/providers/mcp/catalog/${created.data.entry.id}`,
      { method: 'DELETE' },
    );
    const deleted = await deleteResponse.json() as { data: { removed: boolean; outcomes: unknown[] } };
    assert.equal(deleteResponse.status, 200);
    assert.equal(deleted.data.removed, true);
    assert.deepEqual(deleted.data.outcomes, []);
    assert.equal(mcpServersDb.getCatalogEntry(created.data.entry.id), null);
  });
});

test('MCP catalog routes are not shadowed by the per-provider MCP routes', async () => {
  await withProviderServer(async (baseUrl) => {
    // Read as `/:provider/mcp/servers` this would be rejected with
    // UNSUPPORTED_PROVIDER, so a catalog-shaped body proves the right handler won.
    const listResponse = await fetch(`${baseUrl}/api/providers/mcp/catalog`);
    const listed = await listResponse.json() as { data?: { entries: unknown[] }; error?: { code: string } };
    assert.equal(listResponse.status, 200);
    assert.deepEqual(listed.data?.entries, []);

    // `resync` must also reach its own handler rather than the `:id` route it
    // shares a prefix with. An empty catalog makes it a no-op.
    const resyncResponse = await fetch(`${baseUrl}/api/providers/mcp/catalog/resync`, {
      method: 'POST',
    });
    const resynced = await resyncResponse.json() as { data: { outcomes: unknown[]; providers: unknown[] } };
    assert.equal(resyncResponse.status, 200);
    assert.deepEqual(resynced.data.outcomes, []);
    assert.deepEqual(resynced.data.providers, []);
  });
});

test('MCP catalog routes validate their payloads and report unknown entries', async () => {
  await withProviderServer(async (baseUrl) => {
    const post = (body: unknown) => fetch(`${baseUrl}/api/providers/mcp/catalog`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const toggle = (id: string, body: unknown) => fetch(
      `${baseUrl}/api/providers/mcp/catalog/${id}/toggle`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );

    const missingName = await post({ transport: 'stdio' });
    assert.equal(missingName.status, 400);
    assert.equal(
      ((await missingName.json()) as { error: { code: string } }).error.code,
      'MCP_NAME_REQUIRED',
    );

    const missingTransport = await post({ name: 'filesystem' });
    assert.equal(missingTransport.status, 400);
    assert.equal(
      ((await missingTransport.json()) as { error: { code: string } }).error.code,
      'MCP_TRANSPORT_REQUIRED',
    );

    const missingEnabled = await toggle('some-id', { provider: 'claude' });
    assert.equal(missingEnabled.status, 400);
    assert.equal(
      ((await missingEnabled.json()) as { error: { code: string } }).error.code,
      'INVALID_MCP_CATALOG_TOGGLE',
    );

    const unknownEntry = await fetch(`${baseUrl}/api/providers/mcp/catalog/unknown-id`, {
      method: 'DELETE',
    });
    assert.equal(unknownEntry.status, 404);
    assert.equal(
      ((await unknownEntry.json()) as { error: { code: string } }).error.code,
      'MCP_CATALOG_ENTRY_NOT_FOUND',
    );
  });
});

test('MCP catalog transfer routes encrypt exports, import them, and validate payloads', async () => {
  await withProviderServer(async (baseUrl) => {
    const post = (route: string, body: unknown) => fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const missingPassphrase = await post('/api/providers/mcp/catalog/export', {});
    assert.equal(missingPassphrase.status, 400);
    assert.equal(
      ((await missingPassphrase.json()) as { error: { code: string } }).error.code,
      'MCP_CATALOG_PASSPHRASE_REQUIRED',
    );

    const missingToken = await post('/api/providers/mcp/catalog/import', { passphrase: 'pw' });
    assert.equal(missingToken.status, 400);
    assert.equal(
      ((await missingToken.json()) as { error: { code: string } }).error.code,
      'MCP_CATALOG_TOKEN_REQUIRED',
    );

    const badConflict = await post('/api/providers/mcp/catalog/import', {
      token: 'cloudcli-mcp:v1:AAAA',
      passphrase: 'pw',
      conflict: 'merge',
    });
    assert.equal(badConflict.status, 400);
    assert.equal(
      ((await badConflict.json()) as { error: { code: string } }).error.code,
      'MCP_CATALOG_INVALID_CONFLICT',
    );

    const badToken = await post('/api/providers/mcp/catalog/import', {
      token: 'cloudcli-mcp:v1:AAAA',
      passphrase: 'pw',
    });
    assert.equal(badToken.status, 400);
    assert.equal(
      ((await badToken.json()) as { error: { code: string } }).error.code,
      'MCP_CATALOG_INVALID_TOKEN',
    );

    const createResponse = await post('/api/providers/mcp/catalog', {
      name: 'transfer-test',
      transport: 'stdio',
      config: { command: 'npx', env: { API_KEY: 'route-secret' } },
    });
    const created = await createResponse.json() as { data: { entry: { id: string } } };
    assert.equal(createResponse.status, 201);

    const exportResponse = await post('/api/providers/mcp/catalog/export', {
      passphrase: 'pw',
      ids: [created.data.entry.id],
    });
    const exported = await exportResponse.json() as { data: { token: string; count: number } };
    assert.equal(exportResponse.status, 200);
    assert.equal(exported.data.count, 1);
    assert.ok(exported.data.token.startsWith('cloudcli-mcp:v1:'));
    assert.ok(!exported.data.token.includes('route-secret'));

    const deleteResponse = await fetch(
      `${baseUrl}/api/providers/mcp/catalog/${created.data.entry.id}`,
      { method: 'DELETE' },
    );
    assert.equal(deleteResponse.status, 200);

    const importResponse = await post('/api/providers/mcp/catalog/import', {
      token: exported.data.token,
      passphrase: 'pw',
    });
    const imported = await importResponse.json() as {
      data: {
        entries: Array<{ name: string; config: { env?: Record<string, string> } }>;
        skipped: string[];
        outcomes: unknown[];
        ignoredProviders: string[];
      };
    };
    assert.equal(importResponse.status, 200);
    assert.deepEqual(imported.data.skipped, []);
    assert.deepEqual(imported.data.outcomes, []);
    assert.deepEqual(imported.data.ignoredProviders, []);
    assert.equal(imported.data.entries.length, 1);
    assert.equal(imported.data.entries[0]?.name, 'transfer-test');
    assert.deepEqual(imported.data.entries[0]?.config.env, { API_KEY: '<redacted>' });
    assert.equal(
      mcpServersDb.findCatalogEntryByName('transfer-test')?.config.env?.API_KEY,
      'route-secret',
    );
  });
});

test('a custom model id may contain spaces, but no other whitespace', async () => {
  await withProviderServer(async (baseUrl) => {
    const postModel = async (id: string) => {
      const response = await fetch(`${baseUrl}/api/providers/claude/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Gateway model', id }),
      });
      return {
        status: response.status,
        payload: await response.json() as { error?: { code: string } },
      };
    };

    // The name an OpenAI-compatible gateway lists is the name it accepts.
    const created = await postModel('Claude Sonnet 5.5');
    assert.equal(created.status, 201);

    const catalogResponse = await fetch(`${baseUrl}/api/providers/claude/models`);
    const catalogPayload = await catalogResponse.json() as {
      data: { models: { OPTIONS: Array<{ value: string }> } };
    };
    assert.ok(catalogPayload.data.models.OPTIONS.some((option) => option.value === 'Claude Sonnet 5.5'));

    for (const brokenId of ['two\nlines', 'tab\tseparated', 'no\u00a0break']) {
      const refused = await postModel(brokenId);
      assert.equal(refused.status, 400, JSON.stringify(brokenId));
      assert.equal(refused.payload.error?.code, 'INVALID_MODEL_ID');
    }
  });
});
