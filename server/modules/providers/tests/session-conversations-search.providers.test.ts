import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { searchConversations } from '@/modules/providers/services/session-conversations-search.service.js';

type SearchTestContext = {
  tempDirectory: string;
  workspacePath: string;
};

async function withIsolatedSearchDatabase(
  runTest: (context: SearchTestContext) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'conversation-search-provider-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  try {
    await runTest({
      tempDirectory,
      workspacePath: path.join(tempDirectory, 'workspace'),
    });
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

async function writeTranscript(
  tempDirectory: string,
  fileName: string,
  entries: unknown[],
): Promise<string> {
  const filePath = path.join(tempDirectory, fileName);
  await writeFile(filePath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
  return filePath;
}

function collectMatches(result: Awaited<ReturnType<typeof searchConversations>>) {
  return result.results.flatMap((project) => project.sessions.flatMap((session) => session.matches));
}

function collectSessionResults(result: Awaited<ReturnType<typeof searchConversations>>) {
  return result.results.flatMap((project) => project.sessions);
}

test('Pi content search matches visible user and assistant text only', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const transcriptPath = await writeTranscript(tempDirectory, 'pi-session.jsonl', [
      { type: 'session', version: 3, id: 'pi-session-1', timestamp: '2026-01-01T00:00:00.000Z', cwd: workspacePath },
      { type: 'model_change', id: 'model-1', timestamp: '2026-01-01T00:00:00.100Z', model: 'test-model' },
      {
        type: 'message',
        id: 'pi-system',
        timestamp: '2026-01-01T00:00:00.200Z',
        message: { role: 'system', content: [{ type: 'text', text: 'PiSystemNeedle' }] },
      },
      {
        type: 'message',
        id: 'pi-user',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'PiUserNeedle 请检查构建 pipeline' }] },
      },
      {
        type: 'message',
        id: 'pi-assistant',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'PiThinkingNeedle' },
            { type: 'toolCall', name: 'bash', arguments: { command: 'echo PiToolNeedle' } },
            { type: 'text', text: 'PiAssistantNeedle done' },
          ],
        },
      },
      {
        type: 'message',
        id: 'pi-tool-result',
        timestamp: '2026-01-01T00:00:03.000Z',
        message: { role: 'toolResult', content: [{ type: 'text', text: 'PiToolResultNeedle' }] },
      },
      {
        type: 'message',
        id: 'pi-string-content',
        timestamp: '2026-01-01T00:00:03.500Z',
        message: { role: 'user', content: 'PiStringContentNeedle' },
      },
      { type: 'session_info', id: 'pi-session-info', timestamp: '2026-01-01T00:00:04.000Z', name: 'PiSessionInfoNeedle' },
    ]);
    sessionsDb.createSession(
      'pi-session-1',
      'pi',
      workspacePath,
      'Pi Named Session',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:03.000Z',
      transcriptPath,
    );

    const userResult = await searchConversations('PiUserNeedle');
    assert.equal(userResult.totalMatches, 1);
    const userMatch = collectMatches(userResult)[0];
    assert.equal(userMatch?.role, 'user');
    assert.equal(userMatch?.provider, 'pi');
    assert.equal(userMatch?.timestamp, '2026-01-01T00:00:01.000Z');
    assert.match(userMatch?.snippet ?? '', /PiUserNeedle/);

    const assistantResult = await searchConversations('PiAssistantNeedle');
    assert.equal(assistantResult.totalMatches, 1);
    assert.equal(collectMatches(assistantResult)[0]?.role, 'assistant');

    for (const internalNeedle of [
      'PiSystemNeedle',
      'PiThinkingNeedle',
      'PiToolNeedle',
      'PiToolResultNeedle',
      'PiSessionInfoNeedle',
    ]) {
      const result = await searchConversations(internalNeedle);
      assert.equal(result.totalMatches, 0, `${internalNeedle} must not be searchable`);
    }

    // Case-insensitive and CJK matching both use the same visible text; string
    // content (not just block arrays) is searchable too.
    assert.equal((await searchConversations('piUserNeedle')).totalMatches, 1);
    assert.equal((await searchConversations('请检查构建')).totalMatches, 1);
    assert.equal((await searchConversations('PiStringContentNeedle')).totalMatches, 1);

    const titleResult = await searchConversations('Pi Named');
    assert.equal(titleResult.titleResults.length, 1);
    assert.equal(titleResult.titleResults[0]?.provider, 'pi');
    assert.equal(titleResult.titleResults[0]?.sessionTitle, 'Pi Named Session');
  });
});

test('OMP content search ignores title, file mention, thinking, and tool rows', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const transcriptPath = await writeTranscript(tempDirectory, 'omp-session.jsonl', [
      { type: 'title', title: 'OmpTitleNeedle' },
      { type: 'session', version: 3, id: 'omp-session-1', timestamp: '2026-02-01T00:00:00.000Z', cwd: workspacePath },
      {
        type: 'message',
        id: 'omp-user',
        timestamp: '2026-02-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'OmpUserNeedle please review' }] },
      },
      {
        type: 'message',
        id: 'omp-file',
        timestamp: '2026-02-01T00:00:02.000Z',
        message: { role: 'fileMention', content: [{ type: 'text', text: 'OmpMentionNeedle' }] },
      },
      {
        type: 'message',
        id: 'omp-assistant',
        timestamp: '2026-02-01T00:00:03.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'OmpThinkingNeedle' },
            { type: 'toolCall', name: 'read', arguments: { path: 'OmpToolNeedle' } },
            { type: 'text', text: 'OmpAssistantNeedle done' },
          ],
        },
      },
      {
        type: 'message',
        id: 'omp-tool-result',
        timestamp: '2026-02-01T00:00:04.000Z',
        message: { role: 'toolResult', content: [{ type: 'text', text: 'OmpToolResultNeedle' }] },
      },
    ]);
    sessionsDb.createSession(
      'omp-session-1',
      'omp',
      workspacePath,
      'OMP Named Session',
      '2026-02-01T00:00:00.000Z',
      '2026-02-01T00:00:04.000Z',
      transcriptPath,
    );

    const userResult = await searchConversations('OmpUserNeedle');
    assert.equal(userResult.totalMatches, 1);
    assert.equal(collectMatches(userResult)[0]?.provider, 'omp');
    assert.equal(collectMatches(userResult)[0]?.role, 'user');

    const assistantResult = await searchConversations('OmpAssistantNeedle');
    assert.equal(assistantResult.totalMatches, 1);
    assert.equal(collectMatches(assistantResult)[0]?.role, 'assistant');

    for (const internalNeedle of [
      'OmpTitleNeedle',
      'OmpMentionNeedle',
      'OmpThinkingNeedle',
      'OmpToolNeedle',
      'OmpToolResultNeedle',
    ]) {
      const result = await searchConversations(internalNeedle);
      assert.equal(result.totalMatches, 0, `${internalNeedle} must not be searchable`);
    }

    assert.equal((await searchConversations('ompuserneedle')).totalMatches, 1);
    const titleResult = await searchConversations('OMP Named');
    assert.equal(titleResult.titleResults[0]?.provider, 'omp');
  });
});

test('WorkBuddy searches user_query text and output_text but not reminders or reasoning', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const userTimestamp = 1794464879061;
    const transcriptPath = await writeTranscript(tempDirectory, 'workbuddy-session.jsonl', [
      { type: 'file-history-snapshot', messageId: 'snapshot-1', snapshot: {} },
      { type: 'ai-title', title: 'WorkBuddyTitleNeedle' },
      {
        type: 'message',
        id: 'wb-user',
        timestamp: userTimestamp,
        role: 'user',
        cwd: workspacePath,
        content: [{
          type: 'input_text',
          text: '<system-reminder data-role="user-context">WorkBuddyReminderNeedle</system-reminder>\n'
            + '<user_query>WorkBuddyQueryNeedle 分析一下</user_query>',
        }],
      },
      {
        type: 'message',
        id: 'wb-assistant',
        timestamp: userTimestamp + 1,
        role: 'assistant',
        content: [{ type: 'output_text', text: 'WorkBuddyReplyNeedle' }],
      },
      {
        type: 'reasoning',
        id: 'wb-reasoning',
        timestamp: userTimestamp + 2,
        role: 'assistant',
        rawContent: [{ type: 'reasoning_text', text: 'WorkBuddyReasoningNeedle' }],
      },
      {
        type: 'function_call',
        id: 'wb-function',
        timestamp: userTimestamp + 3,
        name: 'search',
        arguments: '{"query":"WorkBuddyToolNeedle"}',
      },
      {
        type: 'message',
        id: 'wb-reminder-only',
        timestamp: userTimestamp + 4,
        role: 'user',
        content: [{
          type: 'input_text',
          text: '<system-reminder data-role="user-context">OnlyReminderNeedle</system-reminder>',
        }],
      },
      {
        type: 'message',
        id: 'wb-query-mention',
        timestamp: userTimestamp + 5,
        role: 'user',
        content: [{
          type: 'input_text',
          text: '<system-reminder data-role="user-context">The task instructions are provided in '
            + '<user_query>. ReminderProseNeedle</system-reminder>\n'
            + '<user_query>ActualQueryNeedle 真正的问题</user_query>',
        }],
      },
    ]);
    sessionsDb.createSession(
      'workbuddy-session-1',
      'workbuddy',
      workspacePath,
      'WorkBuddy Named Session',
      new Date(userTimestamp).toISOString(),
      new Date(userTimestamp + 4).toISOString(),
      transcriptPath,
    );

    const userResult = await searchConversations('WorkBuddyQueryNeedle');
    assert.equal(userResult.totalMatches, 1);
    const userMatch = collectMatches(userResult)[0];
    assert.equal(userMatch?.role, 'user');
    assert.equal(userMatch?.provider, 'workbuddy');
    assert.equal(userMatch?.timestamp, new Date(userTimestamp).toISOString());
    assert.match(userMatch?.snippet ?? '', /WorkBuddyQueryNeedle/);
    assert.doesNotMatch(userMatch?.snippet ?? '', /WorkBuddyReminderNeedle/);

    const assistantResult = await searchConversations('WorkBuddyReplyNeedle');
    assert.equal(assistantResult.totalMatches, 1);
    assert.equal(collectMatches(assistantResult)[0]?.role, 'assistant');

    for (const internalNeedle of [
      'WorkBuddyReminderNeedle',
      'WorkBuddyReasoningNeedle',
      'WorkBuddyToolNeedle',
      'WorkBuddyTitleNeedle',
      'OnlyReminderNeedle',
      'ReminderProseNeedle',
    ]) {
      const result = await searchConversations(internalNeedle);
      assert.equal(result.totalMatches, 0, `${internalNeedle} must not be searchable`);
    }

    // A `<user_query>` mentioned inside the reminder must not become the
    // captured query; the real tag after the reminder close wins.
    const realQueryResult = await searchConversations('ActualQueryNeedle');
    assert.equal(realQueryResult.totalMatches, 1);
    const realQueryMatch = collectMatches(realQueryResult)[0];
    assert.match(realQueryMatch?.snippet ?? '', /ActualQueryNeedle/);
    assert.doesNotMatch(realQueryMatch?.snippet ?? '', /ReminderProseNeedle/);
  });
});

test('WorkBuddy finds a user query in a later input_text block', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const transcriptPath = await writeTranscript(tempDirectory, 'workbuddy-multi-block.jsonl', [
      {
        type: 'message',
        id: 'wb-user',
        timestamp: 1794464879061,
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<system-reminder data-role="user-context">MultiBlockReminderNeedle</system-reminder>',
          },
          { type: 'input_text', text: '<user_query>SecondBlockNeedle 后续问题</user_query>' },
        ],
      },
    ]);
    sessionsDb.createSession(
      'workbuddy-multi-block',
      'workbuddy',
      workspacePath,
      'WorkBuddy Multi Block',
      undefined,
      undefined,
      transcriptPath,
    );

    const result = await searchConversations('SecondBlockNeedle');
    assert.equal(result.totalMatches, 1);
    assert.match(collectMatches(result)[0]?.snippet ?? '', /SecondBlockNeedle/);

    assert.equal((await searchConversations('MultiBlockReminderNeedle')).totalMatches, 0);
  });
});

test('provider search caps matches per session and honors the global limit', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const transcriptPath = await writeTranscript(tempDirectory, 'pi-cap.jsonl', [
      { type: 'session', version: 3, id: 'pi-cap-session', timestamp: '2026-03-01T00:00:00.000Z', cwd: workspacePath },
      ...[1, 2, 3, 4].map((index) => ({
        type: 'message',
        id: `pi-cap-${index}`,
        timestamp: `2026-03-01T00:00:0${index}.000Z`,
        message: { role: 'user', content: [{ type: 'text', text: `CapNeedle message ${index}` }] },
      })),
    ]);
    sessionsDb.createSession(
      'pi-cap-session',
      'pi',
      workspacePath,
      'Pi Cap Session',
      '2026-03-01T00:00:00.000Z',
      '2026-03-01T00:00:04.000Z',
      transcriptPath,
    );

    const cappedResult = await searchConversations('CapNeedle', 50);
    assert.equal(cappedResult.totalMatches, 2);
    assert.equal(collectSessionResults(cappedResult)[0]?.matches.length, 2);

    const limitedResult = await searchConversations('CapNeedle', 1);
    assert.equal(limitedResult.totalMatches, 1);
    assert.equal(collectMatches(limitedResult).length, 1);
  });
});

test('archived and unsupported provider sessions are handled correctly', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const archivedTranscriptPath = await writeTranscript(tempDirectory, 'pi-archived.jsonl', [
      {
        type: 'message',
        id: 'pi-archived-user',
        timestamp: '2026-04-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'ArchivedNeedle content' }] },
      },
    ]);
    sessionsDb.createSession(
      'pi-archived-session',
      'pi',
      workspacePath,
      'Archived Pi Session',
      undefined,
      undefined,
      archivedTranscriptPath,
    );
    sessionsDb.updateSessionIsArchived('pi-archived-session', true);

    const archivedResult = await searchConversations('ArchivedNeedle');
    assert.equal(archivedResult.totalMatches, 1);
    assert.equal(collectSessionResults(archivedResult)[0]?.isArchived, true);

    // A row whose transcript is missing still matches by title, but cannot
    // produce content hits.
    const missingPath = path.join(tempDirectory, 'does-not-exist.jsonl');
    sessionsDb.createSession(
      'pi-missing-session',
      'pi',
      workspacePath,
      'Missing Transcript Needle',
      undefined,
      undefined,
      missingPath,
    );
    const missingTitleResult = await searchConversations('Missing Transcript');
    assert.equal(missingTitleResult.titleResults.length, 1);
    assert.equal(missingTitleResult.totalMatches, 0);

    // Providers outside the supported set must not be scanned even when their
    // indexed transcript contains the query.
    const unsupportedTranscriptPath = await writeTranscript(tempDirectory, 'opencode-session.jsonl', [
      { type: 'message', role: 'user', content: 'OpenCodeNeedle' },
    ]);
    sessionsDb.createSession(
      'opencode-session-1',
      'opencode',
      workspacePath,
      'Unsupported Session',
      undefined,
      undefined,
      unsupportedTranscriptPath,
    );
    const unsupportedResult = await searchConversations('OpenCodeNeedle');
    assert.equal(unsupportedResult.totalMatches, 0);
  });
});

test('provider search treats regex metacharacters literally and requires exact phrases', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const transcriptPath = await writeTranscript(tempDirectory, 'pi-literal.jsonl', [
      {
        type: 'message',
        id: 'pi-literal-1',
        timestamp: '2026-05-01T00:00:00.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Use foo.bar(baz) and [x] and $1 literally. Also alpha beta gamma.' }],
        },
      },
    ]);
    sessionsDb.createSession(
      'pi-literal-session',
      'pi',
      workspacePath,
      'Pi Literal Session',
      undefined,
      undefined,
      transcriptPath,
    );

    assert.equal((await searchConversations('foo.bar(baz)')).totalMatches, 1);
    assert.equal((await searchConversations('[x]')).totalMatches, 1);
    assert.equal((await searchConversations('$1')).totalMatches, 1);
    assert.equal((await searchConversations('alpha beta')).totalMatches, 1);
    assert.equal((await searchConversations('alpha delta')).totalMatches, 0);
  });
});

test('provider search matches emoji and case-insensitive text', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const transcriptPath = await writeTranscript(tempDirectory, 'pi-emoji.jsonl', [
      {
        type: 'message',
        id: 'pi-emoji-1',
        timestamp: '2026-06-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Hello NeedleCase 你好 🚀' }] },
      },
    ]);
    sessionsDb.createSession(
      'pi-emoji-session',
      'pi',
      workspacePath,
      'Pi Emoji Session',
      undefined,
      undefined,
      transcriptPath,
    );

    assert.equal((await searchConversations('needlecase')).totalMatches, 1);
    assert.equal((await searchConversations('你好')).totalMatches, 1);
    assert.equal((await searchConversations('🚀')).totalMatches, 1);
  });
});

test('TRAE CLI search skips injected context and skill expansions', async () => {
  await withIsolatedSearchDatabase(async ({ tempDirectory, workspacePath }) => {
    const transcriptPath = await writeTranscript(tempDirectory, 'traecli-session.jsonl', [
      {
        type: 'response_item',
        timestamp: '2026-08-01T00:00:00.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<system-reminder>\nTraeInjectedNeedle\n</system-reminder>' }],
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-08-01T00:00:01.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '$probe-skill TraeUserNeedle' }],
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-08-01T00:00:02.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_text',
            text: '<skill>\n<command-name>/probe-skill</command-name>\n# body\nTraeSkillNeedle\n</skill>',
          }],
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-08-01T00:00:03.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'TraeAssistantNeedle' }],
        },
      },
    ]);
    sessionsDb.createSession(
      'traecli-thread-1',
      'traecli',
      workspacePath,
      '',
      undefined,
      undefined,
      transcriptPath,
    );

    const userResult = await searchConversations('TraeUserNeedle');
    assert.equal(userResult.totalMatches, 1);
    const sessionResult = collectSessionResults(userResult)[0];
    assert.equal(sessionResult?.provider, 'traecli');
    // The skill expansion must not become the session summary.
    assert.equal(sessionResult?.sessionSummary, '$probe-skill TraeUserNeedle');

    // Neither the injected reminder nor the SKILL.md body is user text.
    for (const internalNeedle of ['TraeInjectedNeedle', 'TraeSkillNeedle']) {
      assert.equal((await searchConversations(internalNeedle)).totalMatches, 0, internalNeedle);
    }
  });
});
