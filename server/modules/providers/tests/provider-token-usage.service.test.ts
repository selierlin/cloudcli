import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  createProviderTokenUsageService,
  summarizeClaudeTokenUsage,
} from '@/modules/providers/services/provider-token-usage.service.js';
import {
  createZcodeDatabase,
  seedZcodeRichSession,
} from '@/modules/providers/tests/fixtures/zcode-session-db.js';
import {
  openclawHeaderEntry,
  openclawMessageEntry,
  seedOpenclawSession,
} from '@/modules/providers/tests/fixtures/openclaw-agent-db.js';
import { setOpenclawHomeDirForTests } from '@/modules/providers/list/openclaw/openclaw-models.provider.js';
import { AppError } from '@/shared/utils.js';

function createSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'app-session',
    provider: 'claude',
    provider_session_id: 'provider-session',
    project_path: null,
    jsonl_path: null,
    custom_name: null,
    name_source: 'legacy_unknown' as const,
    name_is_provisional: 0,
    model: null,
    effort: null,
    isPinned: 0,
    permission_mode: null,
    forked_from_session_id: null,
    parent_session_id: null,
    isArchived: 0,
    is_ephemeral: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    content_updated_at: null,
    ...overrides,
  };
}

test('an Antigravity session reports the CLI context window instead of tailing its protobuf store', async () => {
  // Its `jsonl_path` names a SQLite file of protobuf steps; the Claude reader
  // would parse it as JSONL and find nothing. Live turns publish usage over
  // ACP, so an empty snapshot with the CLI's own window is the honest answer.
  const service = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({
      provider: 'antigravity',
      jsonl_path: '/nonexistent/conversation.db',
    }),
  });

  assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
    used: 0,
    total: 1_048_576,
    inputTokens: 0,
    outputTokens: 0,
    breakdown: { input: 0, output: 0 },
  });
});

test('token usage lookup requires only the app-facing session id for Claude', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'assistant',
        message: {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 5,
            output_tokens: 30,
          },
        },
      }),
      '{incomplete',
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 155,
      total: 180_000,
      inputTokens: 125,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheCreationTokens: 5,
      cacheTokens: 25,
      breakdown: { input: 125, output: 30 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage uses the latest token_count snapshot', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
            model_context_window: 100_000,
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 40, output_tokens: 9, total_tokens: 49 },
            model_context_window: 250_000,
          },
        },
      }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'codex',
        jsonl_path: sessionFilePath,
      }),
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 49,
      total: 250_000,
      inputTokens: 40,
      outputTokens: 9,
      breakdown: { input: 40, output: 9 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('OpenCode token usage resolves its provider-native id from the session row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-opencode-'));
  const databasePath = path.join(tempDirectory, 'opencode.db');
  const database = new Database(databasePath);

  try {
    database.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER
      )
    `);
    database.prepare(`
      INSERT INTO session (
        id,
        tokens_input,
        tokens_output,
        tokens_reasoning,
        tokens_cache_read,
        tokens_cache_write
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run('provider-session', 12, 7, 3, 5, 2);
  } finally {
    database.close();
  }

  try {
    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'opencode' }),
      getOpenCodeDatabasePath: () => databasePath,
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 29,
      inputTokens: 17,
      outputTokens: 7,
      breakdown: { input: 17, output: 7 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Cursor returns an explicit unsupported token usage result', async () => {
  const service = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({ provider: 'cursor' }),
  });

  const result = await service.getSessionTokenUsage('app-session');

  assert.equal(result.unsupported, true);
  assert.equal(result.used, 0);
  assert.equal(result.total, 0);
});

test('WorkBuddy token usage reads the newest assistant usage block', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-workbuddy-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'function_call',
        id: 'fc-1',
        callId: 'call-1',
        name: 'Bash',
        message: {
          usage: {
            input_tokens: 50,
            output_tokens: 5,
            total_tokens: 55,
            cache_read_input_tokens: 40,
          },
        },
      }),
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'done' }],
        message: {
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            total_tokens: 120,
            cache_read_input_tokens: 80,
          },
        },
      }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'workbuddy',
        jsonl_path: sessionFilePath,
      }),
    });

    // The newest row wins — a mid-turn function_call usage is superseded by the
    // terminal assistant message's usage.
    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 120,
      total: 200_000,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 80,
      cacheCreationTokens: 0,
      cacheTokens: 80,
      breakdown: { input: 100, output: 20 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('WorkBuddy token usage reports an empty result for a session without a transcript', async () => {
  const service = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({ provider: 'workbuddy', jsonl_path: null }),
  });

  assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
    used: 0,
    total: 200_000,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheTokens: 0,
    breakdown: { input: 0, output: 0 },
  });
});

test('token usage reports SESSION_NOT_FOUND for an unknown app session id', async () => {
  const service = createProviderTokenUsageService({ getSessionById: () => null });

  await assert.rejects(
    () => service.getSessionTokenUsage('missing-session'),
    (error: unknown) => (
      error instanceof AppError
      && error.code === 'SESSION_NOT_FOUND'
      && error.statusCode === 404
    ),
  );
});

test('the Claude summarizer reads the newest assistant turn, not the whole conversation', () => {
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 50 } } },
    { type: 'user', message: { role: 'user', content: 'next' } },
    // The newest turn's prompt is the whole context, so its cache_read already
    // includes everything before it. Summing turns would double-count.
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100, output_tokens: 80 } } },
  ];

  assert.deepEqual(summarizeClaudeTokenUsage(entries, '200000'), {
    used: 4183,
    total: 200_000,
    inputTokens: 4103,
    outputTokens: 80,
    cacheReadTokens: 4000,
    cacheCreationTokens: 100,
    cacheTokens: 4100,
    breakdown: { input: 4103, output: 80 },
  });
});

test('the Claude summarizer skips synthetic rows that carry an all-zero usage block', () => {
  // Interrupts, API errors and "No response requested." are written as
  // assistant rows with a fully zeroed usage block. Reading one as the newest
  // turn dropped the composer counter to 0 until the next turn pushed it back.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      message: {
        model: '<synthetic>',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer skips a subagent sidechain turn', () => {
  // A sidechain turn reports the subagent's own context window. Reading it
  // made the counter drop to the subagent's number mid-run.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      isSidechain: true,
      message: { usage: { input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 5 } },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer reports zero for a transcript with no assistant turn yet', () => {
  const usage = summarizeClaudeTokenUsage([{ type: 'user', message: { role: 'user', content: 'hi' } }], '200000');

  assert.equal(usage.used, 0);
  assert.equal(usage.total, 200_000);
});

test('the Claude summarizer reports the post-compaction count once a compaction is the newest event', () => {
  // The newest assistant turn before a compaction is the request that filled
  // the window. Reading it after the boundary kept the counter at the
  // pre-compaction figure until the next reply.
  const usage = summarizeClaudeTokenUsage([
    { type: 'assistant', message: { usage: { input_tokens: 12, cache_read_input_tokens: 135_000, output_tokens: 687 } } },
    {
      type: 'system',
      subtype: 'compact_boundary',
      isSidechain: false,
      compactMetadata: { trigger: 'manual', preTokens: 135_699, postTokens: 10_956 },
    },
    { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued…' } },
  ], '200000');

  assert.equal(usage.used, 10_956);
  assert.equal(usage.inputTokens, 10_956);
  assert.equal(usage.outputTokens, 0);
  assert.equal(usage.cacheReadTokens, 0);
  assert.equal(usage.cacheCreationTokens, 0);
  assert.equal(usage.total, 200_000);
});

test('the Claude summarizer prefers an assistant turn recorded after a compaction', () => {
  const usage = summarizeClaudeTokenUsage([
    { type: 'assistant', message: { usage: { input_tokens: 135_000, output_tokens: 699 } } },
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 135_699, postTokens: 10_956 } },
    { type: 'assistant', message: { usage: { input_tokens: 47_000, output_tokens: 555 } } },
  ], '200000');

  assert.equal(usage.used, 47_555);
});

test('the Claude summarizer reads the live spelling of the compaction metadata', () => {
  const usage = summarizeClaudeTokenUsage([
    { type: 'assistant', message: { usage: { input_tokens: 135_000, output_tokens: 699 } } },
    {
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 135_699, post_tokens: 9_800 },
    },
  ], '200000');

  assert.equal(usage.used, 9_800);
});

test('the Claude summarizer ignores a compaction that reports no post-compaction count or belongs to a subagent', () => {
  const beforeCompaction = { type: 'assistant', message: { usage: { input_tokens: 135_000, output_tokens: 699 } } };

  assert.equal(summarizeClaudeTokenUsage([
    beforeCompaction,
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 135_699 } },
  ], '200000').used, 135_699);

  assert.equal(summarizeClaudeTokenUsage([
    beforeCompaction,
    { type: 'system', subtype: 'compact_boundary', isSidechain: true, compactMetadata: { preTokens: 90_000, postTokens: 4_000 } },
  ], '200000').used, 135_699);
});

/** Padding rows large enough to push earlier rows out of the 4MB tail window. */
function paddingLines(totalBytes: number): string {
  const line = JSON.stringify({ type: 'attachment', filler: 'x'.repeat(4096) });
  return Array.from({ length: Math.ceil(totalBytes / line.length) }, () => line).join('\n');
}

test('Claude token usage reads only the tail of a large transcript', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-tail-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      paddingLines(5 * 1024 * 1024),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 7, output_tokens: 2 } } }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
      // Reading the whole file here would defeat the tail read; fail loudly.
      readTextFile: () => { throw new Error('full read must not happen when the tail has usage'); },
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 7);
    assert.equal(usage.outputTokens, 2);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Claude token usage falls back to the whole file when the tail has no usage row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-fallback-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 11, output_tokens: 3 } } }),
      paddingLines(5 * 1024 * 1024),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 11);
    assert.equal(usage.outputTokens, 3);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage reads only the tail of a large rollout', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-tail-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      paddingLines(5 * 1024 * 1024),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 21, output_tokens: 8, total_tokens: 29 },
            model_context_window: 150_000,
          },
        },
      }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: sessionFilePath }),
      readTextFile: () => { throw new Error('full read must not happen when the tail has usage'); },
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 29,
      total: 150_000,
      inputTokens: 21,
      outputTokens: 8,
      breakdown: { input: 21, output: 8 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage falls back to the whole file when the tail has no token_count row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-fallback-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } },
        },
      }),
      paddingLines(5 * 1024 * 1024),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: sessionFilePath }),
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 6);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('ZCode token usage reads the newest assistant snapshot from the SQLite store', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-zcode-'));
  try {
    const dbPath = await seedZcodeRichSession(tempDirectory, tempDirectory);

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'zcode',
        provider_session_id: 'zcode-session-1',
      }),
      getZcodeDatabasePath: () => dbPath,
      fileExists: () => true,
    });

    // ZCode already counts the cache read inside `input`; folding it in again
    // would report the warm-prefix prompt twice (the observed 44.8k vs 22.4k).
    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 35,
      inputTokens: 15,
      outputTokens: 20,
      cacheReadTokens: 3,
      cacheCreationTokens: 2,
      cacheTokens: 3,
      breakdown: { input: 15, output: 20 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('ZCode token usage skips an all-zero synthetic newest row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-zcode-zero-'));
  try {
    const dbPath = await createZcodeDatabase(tempDirectory);
    const db = new Database(dbPath);
    try {
      db.prepare(`
        INSERT INTO session (id, project_id, directory, title, time_created, time_updated)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('zcode-session-1', 'project-1', tempDirectory, 't', 1_700_000_000_000, 1_700_000_003_000);
      const insertMessage = db.prepare(`
        INSERT INTO message (id, session_id, time_created, time_updated, data, sequence)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      insertMessage.run('m1', 'zcode-session-1', 1_700_000_001_000, 1_700_000_001_000,
        JSON.stringify({
          role: 'assistant',
          tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 3, write: 2 } },
        }), 0);
      // The newest row is a synthetic all-zero turn (interrupt/error) and must
      // not zero a counter that the earlier live turn just set.
      insertMessage.run('m2', 'zcode-session-1', 1_700_000_002_000, 1_700_000_002_000,
        JSON.stringify({
          role: 'assistant',
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }), 0);
    } finally {
      db.close();
    }

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'zcode',
        provider_session_id: 'zcode-session-1',
      }),
      getZcodeDatabasePath: () => dbPath,
      fileExists: () => true,
    });

    // This row carries no `tokens.total`, so the reader falls back to
    // `input + output` — still without adding the cache read back.
    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 30);
    assert.equal(usage.inputTokens, 10);
    assert.equal(usage.outputTokens, 20);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('OpenClaw token usage reads the newest assistant snapshot from the agent store', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-openclaw-'));
  setOpenclawHomeDirForTests(tempDirectory);
  try {
    await seedOpenclawSession(tempDirectory, {
      sessionKey: 'agent:main:main',
      windowId: 'window-1',
      events: [
        { json: openclawHeaderEntry(tempDirectory) },
        { json: openclawMessageEntry('u1', { role: 'user', content: 'hello' }) },
        {
          json: openclawMessageEntry('a1', {
            role: 'assistant',
            model: 'ark/deepseek-v4-flash',
            content: [{ type: 'text', text: 'hi' }],
            usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 200 },
          }),
        },
      ],
    });

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'openclaw',
        provider_session_id: 'agent:main:main',
      }),
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 120,
      total: 200,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 10,
      cacheCreationTokens: 5,
      cacheTokens: 15,
      breakdown: { input: 115, output: 20 },
    });
  } finally {
    setOpenclawHomeDirForTests(null);
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('OpenClaw token usage skips an all-zero synthetic newest row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-openclaw-zero-'));
  setOpenclawHomeDirForTests(tempDirectory);
  try {
    await seedOpenclawSession(tempDirectory, {
      sessionKey: 'agent:main:main',
      windowId: 'window-1',
      events: [
        { json: openclawHeaderEntry(tempDirectory) },
        {
          json: openclawMessageEntry('a1', {
            role: 'assistant',
            content: [{ type: 'text', text: 'live' }],
            usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 200 },
          }),
        },
        // The newest active turn is a synthetic all-zero row and must not clear
        // the counter the live turn set.
        {
          json: openclawMessageEntry('a2', {
            role: 'assistant',
            content: [{ type: 'text', text: '' }],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          }),
        },
      ],
    });

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'openclaw',
        provider_session_id: 'agent:main:main',
      }),
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 120);
    assert.equal(usage.inputTokens, 100);
  } finally {
    setOpenclawHomeDirForTests(null);
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('OpenClaw token usage reports empty when the agent store is missing', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-openclaw-missing-'));
  setOpenclawHomeDirForTests(tempDirectory);
  try {
    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'openclaw',
        provider_session_id: 'agent:main:main',
      }),
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 0);
  } finally {
    setOpenclawHomeDirForTests(null);
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('OpenClaw token usage reports empty when the agent store is unreadable', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-openclaw-broken-'));
  setOpenclawHomeDirForTests(tempDirectory);
  try {
    // The store file exists but has none of the tables the reader queries, so
    // opening and querying it throws; usage must still report empty rather
    // than failing the route.
    const dbPath = path.join(tempDirectory, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
    await mkdir(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec('CREATE TABLE unrelated (x INTEGER)');
    db.close();

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'openclaw',
        provider_session_id: 'agent:main:main',
      }),
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 0);
  } finally {
    setOpenclawHomeDirForTests(null);
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
