import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TraecliSessionsProvider } from '@/modules/providers/list/traecli/traecli-sessions.provider.js';
import { translateTraecliForkError } from '@/modules/providers/list/traecli/traecli-fork.provider.js';
import { AcpRequestError } from '@/modules/providers/shared/acp/acp.client.js';
import {
  readTraecliTurnPlan,
  resolveTraecliEditBoundary,
  resolveTraecliForkMessageId,
  resolveTraecliSideQuestionMessageId,
} from '@/modules/providers/list/traecli/traecli-rollout.js';

/** One rollout message row with the turn metadata TRAE writes on real threads. */
function messageRow(input: {
  role: 'user' | 'assistant';
  turnId: string;
  id: string;
  text: string;
}): string {
  return JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: input.role,
      id: input.id,
      internal_chat_message_metadata_passthrough: { turn_id: input.turnId },
      content: [{ type: input.role === 'user' ? 'input_text' : 'output_text', text: input.text }],
    },
  });
}

/** Creates a rollout file holding the given lines and returns its path. */
function writeRollout(lines: string[]): { directory: string; filePath: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-fork-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, lines.join('\n'));
  return { directory, filePath };
}

test('the turn plan groups real prompts and assistant ids by turn', () => {
  const { directory, filePath } = writeRollout([
    messageRow({ role: 'user', turnId: 'turn-0', id: 'user-0', text: 'first' }),
    messageRow({ role: 'assistant', turnId: 'turn-0', id: 'msg_0', text: 'answer 0' }),
    messageRow({ role: 'user', turnId: 'turn-1', id: 'user-1', text: 'second' }),
    messageRow({ role: 'assistant', turnId: 'turn-1', id: 'msg_1', text: 'answer 1' }),
  ]);

  try {
    assert.deepEqual(readTraecliTurnPlan(filePath), [
      { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
      { turnId: 'turn-1', assistantIds: ['msg_1'], hasUserPrompt: true },
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the turn plan ignores injected context when deciding what a turn is', () => {
  const { directory, filePath } = writeRollout([
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        id: 'injected',
        internal_chat_message_metadata_passthrough: { turn_id: 'injected-turn' },
        content: [{ type: 'input_text', text: '<system-reminder>\nrules\n</system-reminder>' }],
      },
    }),
    messageRow({ role: 'user', turnId: 'turn-0', id: 'user-0', text: 'real prompt' }),
    messageRow({ role: 'assistant', turnId: 'turn-0', id: 'msg_0', text: 'done' }),
  ]);

  try {
    assert.deepEqual(readTraecliTurnPlan(filePath), [
      { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('keeping a middle turn anchors on the first reply of the next turn', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: ['msg_1', 'msg_2'], hasUserPrompt: true },
    { turnId: 'turn-2', assistantIds: ['msg_3'], hasUserPrompt: true },
  ];

  assert.equal(resolveTraecliForkMessageId(turns, 'turn-0'), 'msg_1');
  assert.equal(resolveTraecliForkMessageId(turns, 'turn-1'), 'msg_3');
});

test('keeping every turn, or the last one, copies the whole conversation', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: ['msg_1'], hasUserPrompt: true },
  ];

  assert.equal(resolveTraecliForkMessageId(turns, null), undefined);
  assert.equal(resolveTraecliForkMessageId(turns, 'turn-1'), undefined);
});

test('forking refuses an unfinished turn instead of copying an unanswered prompt', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: [], hasUserPrompt: true },
  ];

  assert.throws(
    () => resolveTraecliForkMessageId(turns, 'turn-0'),
    (error: { code?: string }) => error.code === 'FORK_SOURCE_NOT_READY',
  );
  assert.throws(
    () => resolveTraecliForkMessageId(turns, null),
    (error: { code?: string }) => error.code === 'FORK_SOURCE_NOT_READY',
  );
});

test('forking refuses an anchor that points at no known turn', () => {
  const turns = [{ turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true }];
  assert.throws(
    () => resolveTraecliForkMessageId(turns, 'missing'),
    (error: { code?: string }) => error.code === 'FORK_ANCHOR_INVALID',
  );
});

test('forking refuses an anchor id that the transcript repeats', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: ['msg_dup'], hasUserPrompt: true },
    { turnId: 'turn-2', assistantIds: ['msg_dup'], hasUserPrompt: true },
  ];
  assert.throws(
    () => resolveTraecliForkMessageId(turns, 'turn-0'),
    (error: { code?: string }) => error.code === 'FORK_ANCHOR_INVALID',
  );
});

test('a side question copies the current conversation when its latest turn has a reply', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: ['msg_1'], hasUserPrompt: true },
  ];

  assert.equal(resolveTraecliSideQuestionMessageId(turns), undefined);
});

test('a side question waits for the in-flight turn to produce a reply before anchoring', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: [], hasUserPrompt: true },
  ];

  assert.throws(
    () => resolveTraecliSideQuestionMessageId(turns),
    (error: { code?: string }) => error.code === 'FORK_SOURCE_NOT_READY',
  );
});

test('a side question refuses a conversation with no completed turn', () => {
  const turns = [{ turnId: 'turn-0', assistantIds: [], hasUserPrompt: true }];
  assert.throws(
    () => resolveTraecliSideQuestionMessageId(turns),
    (error: { code?: string }) => error.code === 'SIDE_QUESTION_NOT_READY',
  );
});

test('editing the first prompt has no prefix to keep', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: ['msg_1'], hasUserPrompt: true },
  ];

  assert.deepEqual(resolveTraecliEditBoundary(turns, 'turn-0'), { found: true, resumeThroughId: null });
  assert.deepEqual(resolveTraecliEditBoundary(turns, 'turn-1'), { found: true, resumeThroughId: 'turn-0' });
  assert.deepEqual(resolveTraecliEditBoundary(turns, 'missing'), { found: false, resumeThroughId: null });
});

test('editing refuses a prompt whose turn has no reply to anchor the cut on', () => {
  const turns = [
    { turnId: 'turn-0', assistantIds: ['msg_0'], hasUserPrompt: true },
    { turnId: 'turn-1', assistantIds: [], hasUserPrompt: true },
  ];
  assert.deepEqual(resolveTraecliEditBoundary(turns, 'turn-1'), { found: false, resumeThroughId: null });
});

test('a fork error naming a pre-compaction message becomes an actionable error', () => {
  const translated = translateTraecliForkError(new AcpRequestError('Invalid params', {
    code: -32602,
    details: 'fork message `msg_4380` was not found in session `01a274a9`',
  }));

  assert.equal((translated as { code?: string }).code, 'FORK_ANCHOR_COMPACTED');
  assert.match((translated as Error).message, /context compaction/);
});

test('other fork errors pass through unchanged', () => {
  const acpError = new AcpRequestError('Invalid params', { code: -32602, details: 'something else' });
  assert.equal(translateTraecliForkError(acpError), acpError);

  const plainError = new Error('boom');
  assert.equal(translateTraecliForkError(plainError), plainError);
});

test('history reads a cleared context through its superseded transcript path', async () => {
  const { directory, filePath } = writeRollout([
    messageRow({ role: 'user', turnId: 'turn-0', id: 'user-0', text: 'before clear' }),
    messageRow({ role: 'assistant', turnId: 'turn-0', id: 'msg_0', text: 'answer before clear' }),
  ]);

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      // The session row no longer points at this thread; the cleared-context
      // segment supplies both the old provider id and its transcript path.
      providerSessionId: 'thread-no-longer-pointed-at',
      transcriptPath: filePath,
    });

    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0]!.content, 'before clear');
    assert.equal(history.messages[1]!.content, 'answer before clear');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('history stamps the turn anchors users need for editing and forking', async () => {
  const { directory, filePath } = writeRollout([
    messageRow({ role: 'user', turnId: 'turn-0', id: 'user-0', text: 'first' }),
    messageRow({ role: 'assistant', turnId: 'turn-0', id: 'msg_0', text: 'answer 0' }),
  ]);

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });

    assert.equal(history.messages[0]!.transcriptAnchorId, 'turn-0');
    assert.equal(history.messages[0]!.forkAnchorId, 'turn-0');
    assert.equal(history.messages[1]!.transcriptAnchorId, undefined);
    assert.equal(history.messages[1]!.forkAnchorId, 'turn-0');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
