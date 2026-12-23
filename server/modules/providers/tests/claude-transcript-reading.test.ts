import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const SESSION_ID = 'claude-transcript-reading';
const AGENT_ID = 'agent-reading';
const AGENT_TOOL_USE_ID = 'toolu_agent';
const CHUNK_BYTES = 1024 * 1024;

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-transcript-reading-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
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

const row = (value: Record<string, unknown>): string => JSON.stringify(value);

const userRow = (uuid: string, sessionId: string, content: string, parentUuid: string | null = null): string => row({
  type: 'user',
  uuid,
  parentUuid,
  sessionId,
  timestamp: '2026-12-19T10:00:00.000Z',
  message: { role: 'user', content },
});

test('transcript rows survive chunked byte-level line splitting', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-transcript-reading-'));

  try {
    // Put the first byte of a four-byte emoji at the last byte of the first
    // chunk so decoding is only correct if the line is reassembled first.
    const placeholder = '__CONTENT__';
    const template = userRow('u1', SESSION_ID, placeholder);
    const contentOffset = Buffer.byteLength(template.slice(0, template.indexOf(placeholder)));
    const paddingLength = CHUNK_BYTES - 1 - contentOffset;
    const crossingContent = `${'a'.repeat(paddingLength)}🚀 tail`;

    const mainTranscript = [
      userRow('u1', SESSION_ID, crossingContent),
      row({
        type: 'api-request-blob',
        sessionId: SESSION_ID,
        message: { role: 'user', content: 'blob' },
      }),
      '',
      userRow('other', 'some-other-session', 'belongs to another session'),
      userRow('u2', SESSION_ID, 'Xong rồi ✅', 'u1'),
      `{"type":"assistant","uuid":"a3","sessionId":"${SESSION_ID}`,
    ].join('\r\n');

    const transcriptPath = path.join(tempRoot, `${SESSION_ID}.jsonl`);
    await writeFile(transcriptPath, mainTranscript, 'utf8');

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Transcript reading', now, now, transcriptPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const contents = history.messages.map((message) =>
        typeof message.content === 'string' ? message.content : '<non-string>');

      assert.equal(contents.length, 2);
      assert.equal(contents[0].length, crossingContent.length);
      assert.ok(contents[0].endsWith('🚀 tail'));
      assert.equal(contents[1], 'Xong rồi ✅');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('a subagent transcript skips request blobs and keeps multi-byte prose', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-transcript-reading-'));

  try {
    const parentPath = path.join(tempRoot, `${SESSION_ID}.jsonl`);
    const subagentDirectory = path.join(tempRoot, SESSION_ID, 'subagents');
    await mkdir(subagentDirectory, { recursive: true });

    const parentLines = [
      row({
        type: 'assistant',
        uuid: 'assistant-1',
        sessionId: SESSION_ID,
        timestamp: '2026-12-19T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: AGENT_TOOL_USE_ID,
            name: 'Agent',
            input: { subagent_type: 'Explore', description: 'đọc tài liệu', prompt: 'look around' },
          }],
        },
      }),
      row({
        type: 'user',
        uuid: 'launch-ack',
        sessionId: SESSION_ID,
        timestamp: '2026-12-19T10:00:01.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: AGENT_TOOL_USE_ID, content: 'Async agent launched' }],
        },
        toolUseResult: {
          isAsync: true,
          status: 'async_launched',
          agentId: AGENT_ID,
          description: 'đọc tài liệu',
          resolvedModel: 'claude-opus-5',
        },
      }),
    ];
    await writeFile(parentPath, `${parentLines.join('\n')}\n`, 'utf8');

    const agentLines = [
      row({
        type: 'assistant',
        uuid: 's1',
        sessionId: SESSION_ID,
        isSidechain: true,
        timestamp: '2026-12-19T10:00:02.000Z',
        message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Đang đọc…' }] },
      }),
      row({
        type: 'api-request-blob',
        sessionId: SESSION_ID,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Đang đọc…' }] },
      }),
      '',
    ];
    await writeFile(
      path.join(subagentDirectory, `agent-${AGENT_ID}.jsonl`),
      agentLines.join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(subagentDirectory, `agent-${AGENT_ID}.meta.json`),
      JSON.stringify({ agentType: 'Explore', description: 'đọc tài liệu', toolUseId: AGENT_TOOL_USE_ID, spawnDepth: 1 }),
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      const now = new Date().toISOString();
      sessionsDb.createSession(SESSION_ID, 'claude', tempRoot, 'Transcript reading', now, now, parentPath);

      const history = await new ClaudeSessionsProvider().fetchHistory(SESSION_ID, {
        providerSessionId: SESSION_ID,
      });
      const agentRow = history.messages.find(
        (message) => message.kind === 'tool_use' && message.toolId === AGENT_TOOL_USE_ID,
      );

      assert.ok(agentRow, 'the Agent call must be in the transcript');
      assert.deepEqual(
        agentRow.subagentTools?.map((activity) => activity.content),
        ['Đang đọc…'],
      );
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
