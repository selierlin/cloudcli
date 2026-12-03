import assert from 'node:assert/strict';
import test from 'node:test';

import type { AnyRecord } from '@/shared/types.js';
import { resolveSessionTitleGenerationCwd } from '@/shared/utils.js';

import { generateSessionTitleWithClaude } from '../claude-title.client.js';

type CapturedQuery = {
  prompt: string;
  options: AnyRecord;
};

function fakeResultQuery(
  captured: CapturedQuery[],
  result: AnyRecord,
): (params: CapturedQuery) => AsyncIterable<AnyRecord> {
  return (params) => {
    captured.push(params);
    return (async function* () {
      yield result;
    })();
  };
}

test('the title query is ephemeral, tool-free and cannot resume a conversation', async () => {
  const captured: CapturedQuery[] = [];
  const createQuery = fakeResultQuery(captured, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '  "Sorting arrays"  ',
  });

  const title = await generateSessionTitleWithClaude(
    { userPrompt: 'How do I sort an array?', assistantReply: 'Use Array.prototype.sort().' },
    createQuery,
  );

  assert.equal(title, '"Sorting arrays"');
  assert.equal(captured.length, 1);

  const { options, prompt } = captured[0];
  assert.equal(options.persistSession, false);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.allowedTools, []);
  assert.equal(options.maxTurns, 1);
  assert.equal(options.cwd, resolveSessionTitleGenerationCwd());
  assert.deepEqual(options.settingSources, ['user']);
  assert.equal('resume' in options, false);
  assert.equal('forkSession' in options, false);
  assert.match(prompt, /How do I sort an array\?/);
});

test('an API error reported inside a success result never becomes a title', async () => {
  const captured: CapturedQuery[] = [];
  const createQuery = fakeResultQuery(captured, {
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: 'API Error: rate limited',
  });

  const title = await generateSessionTitleWithClaude(
    { userPrompt: 'Question', assistantReply: 'Answer' },
    createQuery,
  );

  assert.equal(title, null);
});

test('an authentication failure is rejected even when the CLI also emitted it as assistant text', async () => {
  const createQuery = (): AsyncIterable<AnyRecord> => (async function* () {
    // The CLI reports a missing login both as streamed assistant text and in
    // the final result; neither may be persisted as a session title.
    yield {
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] },
    };
    yield {
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'Not logged in · Please run /login',
    };
  })();

  const title = await generateSessionTitleWithClaude(
    { userPrompt: 'Question', assistantReply: 'Answer' },
    createQuery,
  );

  assert.equal(title, null);
});
