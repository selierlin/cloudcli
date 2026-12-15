import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  TraecliSessionsProvider,
  readTraecliContentUpdatedAt,
  readTraecliIndexSummary,
} from '@/modules/providers/list/traecli/traecli-sessions.provider.js';
import { normalizeSessionName } from '@/shared/utils.js';

test('TRAE CLI live chunks normalize to stable text and thinking ids', () => {
  const provider = new TraecliSessionsProvider();

  const text = provider.normalizeMessage({
    type: 'agent_message_chunk',
    content: 'hello',
    messageId: 'traecli-run-text-0',
  }, 'session-1');
  assert.equal(text.length, 1);
  assert.equal(text[0]!.kind, 'text');
  assert.equal(text[0]!.content, 'hello');
  assert.equal(text[0]!.id, 'traecli-run-text-0');
  assert.equal(text[0]!.provider, 'traecli');

  const thinking = provider.normalizeMessage({
    type: 'agent_thought_chunk',
    content: 'pondering',
    messageId: 'traecli-run-thinking-0',
  }, 'session-1');
  assert.equal(thinking[0]!.kind, 'thinking');

  const tool = provider.normalizeMessage({
    type: 'tool_call',
    toolCallId: 'call-1',
    toolName: 'Bash',
    input: { command: 'ls' },
  }, 'session-1');
  assert.equal(tool[0]!.kind, 'tool_use');
  assert.equal(tool[0]!.toolId, 'call-1');

  const result = provider.normalizeMessage({
    type: 'tool_call_update',
    toolCallId: 'call-1',
    content: [{ type: 'text', text: 'ok' }],
  }, 'session-1');
  assert.equal(result[0]!.kind, 'tool_result');
  assert.equal(result[0]!.content, 'ok');

  // ACP wraps tool output one level deeper than a message block does.
  const acpResult = provider.normalizeMessage({
    type: 'tool_call_update',
    toolCallId: 'call-1',
    content: [{ type: 'content', content: { type: 'text', text: 'acp ok' } }],
  }, 'session-1');
  assert.equal(acpResult[0]!.content, 'acp ok');
});

test('rollout history drops injected context and keeps the real turn', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-history-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1' } }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<system-reminder>\nskills and rules\n</system-reminder>' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/tmp</cwd>\n</environment_context>' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: '# AGENTS.md instructions for /tmp/project\n\n<INSTRUCTIONS>\nrules\n</INSTRUCTIONS>',
        }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'run echo' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'reasoning',
        content: [{ type: 'reasoning_text', text: 'let me think' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'done' }],
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { total_tokens: 42 }, model_context_window: 1000 },
      },
    }),
  ].join('\n'));

  try {
    const provider = new TraecliSessionsProvider();
    const history = await provider.fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });

    assert.equal(history.total, 3);
    assert.deepEqual(history.messages.map((message) => message.kind), ['text', 'thinking', 'text']);
    assert.equal(history.messages[0]!.content, 'run echo');
    assert.equal(history.messages[1]!.content, 'let me think');
    assert.deepEqual(history.tokenUsage, { used: 42, total: 1000 });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('rollout content watermark ignores token-count events', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-rollout-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    JSON.stringify({
      timestamp: '2026-12-13T10:00:00.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    }),
    JSON.stringify({
      timestamp: '2026-12-13T10:05:00.000Z',
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 10 } } },
    }),
  ].join('\n'));

  try {
    assert.equal(readTraecliContentUpdatedAt(filePath), '2026-12-13T10:00:00.000Z');
    assert.equal(normalizeSessionName('', 'Untitled Trae Session'), 'Untitled Trae Session');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** Builds the user row TRAE CLI writes when a slash command expands a skill. */
function skillRow(command: string, extraTags = ''): string {
  return JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{
        type: 'input_text',
        text: `<skill>\n<name>probe-skill</name>\n<command-name>${command}</command-name>${extraTags}`
          + '\n<path>/tmp/probe/.trae/skills/probe-skill/SKILL.md</path>\n\n# probe skill\nDo the thing.\n</skill>',
      }],
    },
  });
}

test('skill expansion renders as the typed slash command, with its args folded back in', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-skill-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    // The CLI writes the typed arguments as their own user row before the expansion.
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly: ARGS-OK' }] },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'developer context' }] },
    }),
    skillRow('/probe-skill'),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ARGS-OK' }] },
    }),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });

    assert.equal(history.total, 2);
    assert.equal(history.messages[0]!.kind, 'text');
    assert.equal(history.messages[0]!.role, 'user');
    assert.equal(history.messages[0]!.content, '/probe-skill Reply with exactly: ARGS-OK');
    assert.equal(history.messages[1]!.content, 'ARGS-OK');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a typed command line is not prefixed with the command twice', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-typed-skill-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    // Real rollouts record the whole typed line (`$name args`) as the user row
    // before the expansion, and the expansion carries no <command-args>.
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '$probe-skill check the build' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'developer context' }] },
    }),
    skillRow('/probe-skill'),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });

    assert.equal(history.total, 1);
    assert.equal(history.messages[0]!.content, '$probe-skill check the build');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a bare skill invocation renders as one slash-command line', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-bare-skill-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    skillRow('/probe-skill'),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    }),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });

    assert.equal(history.total, 2);
    assert.equal(history.messages[0]!.content, '/probe-skill');
    // The skill file never reaches the user bubble.
    assert.ok(!history.messages[0]!.content!.includes('probe skill'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** One conversation row with the turn id TRAE attaches to every message. */
function turnRow(
  role: 'user' | 'assistant',
  turnId: string,
  text: string,
  messageId?: string,
): string {
  return JSON.stringify({
    type: 'response_item',
    payload: {
      ...(messageId ? { id: messageId } : {}),
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
  });
}

const COMPACTED_ROW = JSON.stringify({ type: 'compacted', payload: {} });

test('compaction withdraws anchors whose fork cut predates it', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-compacted-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    turnRow('user', 'turn-a', 'first prompt'),
    turnRow('assistant', 'turn-a', 'first answer', 'msg_a'),
    turnRow('user', 'turn-b', 'second prompt'),
    turnRow('assistant', 'turn-b', 'second answer', 'msg_b'),
    COMPACTED_ROW,
    turnRow('user', 'turn-c', 'third prompt'),
    turnRow('assistant', 'turn-c', 'third answer', 'msg_c'),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });
    const [firstPrompt, firstAnswer, secondPrompt, secondAnswer, thirdPrompt, thirdAnswer]
      = history.messages;

    // The first prompt starts the thread over instead of forking, so it stays
    // editable; forking from its turn would cut at turn-b, which was compacted.
    assert.equal(firstPrompt!.transcriptAnchorId, 'turn-a');
    assert.equal(firstPrompt!.forkAnchorId, undefined);
    assert.equal(firstAnswer!.forkAnchorId, undefined);

    // Editing turn-b also cuts at turn-b's own answer, which predates the
    // compaction; forking through it cuts at turn-c, which survived.
    assert.equal(secondPrompt!.transcriptAnchorId, undefined);
    assert.equal(secondPrompt!.forkAnchorId, 'turn-b');
    assert.equal(secondAnswer!.forkAnchorId, 'turn-b');

    assert.equal(thirdPrompt!.transcriptAnchorId, 'turn-c');
    assert.equal(thirdPrompt!.forkAnchorId, 'turn-c');
    assert.equal(thirdAnswer!.forkAnchorId, 'turn-c');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a compaction before a turn reply keeps that prompt editable', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-compacted-mid-turn-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    turnRow('user', 'turn-a', 'first prompt'),
    turnRow('assistant', 'turn-a', 'first answer', 'msg_a'),
    turnRow('user', 'turn-b', 'second prompt'),
    COMPACTED_ROW,
    turnRow('assistant', 'turn-b', 'second answer', 'msg_b'),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });
    const secondPrompt = history.messages[2]!;

    // The cut for editing turn-b is its answer, which the compaction kept.
    assert.equal(secondPrompt.transcriptAnchorId, 'turn-b');
    assert.equal(secondPrompt.forkAnchorId, 'turn-b');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a rollout without compaction keeps every anchor', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-uncompacted-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    turnRow('user', 'turn-a', 'first prompt'),
    turnRow('assistant', 'turn-a', 'first answer', 'msg_a'),
    turnRow('user', 'turn-b', 'second prompt'),
    turnRow('assistant', 'turn-b', 'second answer', 'msg_b'),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });

    assert.deepEqual(
      history.messages.map((message) => [message.transcriptAnchorId, message.forkAnchorId]),
      [
        ['turn-a', 'turn-a'],
        [undefined, 'turn-a'],
        ['turn-b', 'turn-b'],
        [undefined, 'turn-b'],
      ],
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a trailing turn without a reply withholds the previous fork anchors', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-running-turn-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    turnRow('user', 'turn-a', 'first prompt'),
    turnRow('assistant', 'turn-a', 'first answer', 'msg_a'),
    turnRow('user', 'turn-b', 'second prompt'),
    turnRow('assistant', 'turn-b', 'second answer', 'msg_b'),
    turnRow('user', 'turn-c', 'third prompt'),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });
    const [, firstAnswer, secondPrompt, secondAnswer, thirdPrompt] = history.messages;

    // Keeping turn-b needs turn-c's first reply, which has not been written
    // yet, so the reply the reader just clicked cannot anchor a branch.
    assert.equal(firstAnswer!.forkAnchorId, 'turn-a');
    assert.equal(secondPrompt!.forkAnchorId, undefined);
    assert.equal(secondAnswer!.forkAnchorId, undefined);

    // The prompt of the trailing turn is its own whole-turn copy.
    assert.equal(thirdPrompt!.forkAnchorId, 'turn-c');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('index summary skips injected context and uses the slash command as the title fallback', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-summary-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  fs.writeFileSync(filePath, [
    JSON.stringify({
      timestamp: '2026-12-13T10:00:00.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<system-reminder>\nrules\n</system-reminder>' }] },
    }),
    JSON.stringify({
      timestamp: '2026-12-13T10:00:01.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/project\n\nrules' }] },
    }),
    JSON.stringify({
      timestamp: '2026-12-13T10:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<skill>\n<command-name>/probe-skill</command-name>\n<path>/tmp/SKILL.md</path>\n# body\n</skill>' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-13T10:00:03.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
    }),
  ].join('\n'));

  try {
    const summary = readTraecliIndexSummary(filePath);
    assert.equal(summary.firstUserText, '/probe-skill');
    assert.equal(summary.updatedAt, '2026-12-13T10:00:03.000Z');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('rollout history attaches user images and keeps image-only turns', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-images-'));
  const filePath = path.join(directory, 'rollout.jsonl');
  const blobHash = 'ab'.repeat(32);
  const blobPath = path.join(
    `${filePath.replace(/\.jsonl$/, '')}.artifacts`,
    'rollout-blobs',
    'sha256',
    blobHash.slice(0, 2),
    blobHash,
  );
  fs.mkdirSync(path.dirname(blobPath), { recursive: true });
  fs.writeFileSync(blobPath, 'data:image/jpeg;base64,BBBB');

  fs.writeFileSync(filePath, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1' } }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '看图' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
        ],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: `traex-rollout-blob:v1:sha256:${blobHash}:123` }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '收到' }] },
    }),
  ].join('\n'));

  try {
    const history = await new TraecliSessionsProvider().fetchHistory('session-1', {
      limit: null,
      offset: 0,
      transcriptPath: filePath,
    });

    const userMessages = history.messages.filter((message) => message.role === 'user');
    assert.equal(userMessages.length, 2);
    assert.equal(userMessages[0]!.content, '看图');
    assert.deepEqual(userMessages[0]!.images, [{ data: 'data:image/png;base64,AAAA' }]);
    assert.equal(userMessages[1]!.content, '');
    assert.deepEqual(userMessages[1]!.images, [{ data: 'data:image/jpeg;base64,BBBB' }]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
