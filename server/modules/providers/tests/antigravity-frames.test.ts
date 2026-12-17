import assert from 'node:assert/strict';
import test from 'node:test';

import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';

const provider = new AntigravitySessionsProvider();

test('a replayed user chunk becomes one user text row', () => {
  const [message] = provider.normalizeMessage(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } },
    'app-session',
  );

  assert.equal(message.kind, 'text');
  assert.equal(message.role, 'user');
  assert.equal(message.content, 'hello');
  assert.equal(message.provider, 'antigravity');
});

test('an assistant chunk keeps its messageId so live deltas upsert one row', () => {
  const [message] = provider.normalizeMessage(
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'par' }, messageId: 'step-3' },
    'app-session',
  );

  assert.equal(message.kind, 'text');
  assert.equal(message.role, 'assistant');
  assert.equal(message.id, 'step-3');
});

test('a thought chunk is a thinking row with its own id', () => {
  const [message] = provider.normalizeMessage(
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering' }, messageId: 'step-4' },
    'app-session',
  );

  assert.equal(message.kind, 'thinking');
  assert.equal(message.id, 'step-4-thinking');
});

test('a replayed completed tool_call emits the card and its result together', () => {
  const messages = provider.normalizeMessage(
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      name: 'run_command',
      rawInput: { command: 'echo hi' },
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'hi' } }],
    },
    'app-session',
  );

  assert.equal(messages.length, 2);
  assert.equal(messages[0]?.kind, 'tool_use');
  assert.equal(messages[0]?.toolName, 'run_command');
  assert.deepEqual(messages[0]?.toolInput, { command: 'echo hi' });
  assert.equal(messages[0]?.toolId, 'call-1');
  assert.equal(messages[1]?.kind, 'tool_result');
  assert.equal(messages[1]?.content, 'hi');
  assert.equal(messages[1]?.isError, false);
});

test('a live tool_call in progress emits only the card', () => {
  const messages = provider.normalizeMessage(
    { sessionUpdate: 'tool_call', toolCallId: 'call-2', name: 'read_file', rawInput: {}, status: 'in_progress' },
    'app-session',
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.kind, 'tool_use');
});

test('a tool_call_update only produces a row once the call settles', () => {
  const progress = provider.normalizeMessage(
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'in_progress' },
    'app-session',
  );
  assert.deepEqual(progress, []);

  const [settled] = provider.normalizeMessage(
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'failed', rawOutput: { output: 'boom' } },
    'app-session',
  );
  assert.equal(settled?.kind, 'tool_result');
  assert.equal(settled?.content, 'boom');
  assert.equal(settled?.isError, true);
});

test('a tool output falls back to the structured rawOutput when no content blocks exist', () => {
  const [message] = provider.normalizeMessage(
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-3',
      name: 'read_file',
      status: 'completed',
      rawOutput: { output: 'file body', exit_code: 0 },
    },
    'app-session',
  );

  const result = provider.normalizeMessage(
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-3', status: 'completed', rawOutput: { output: 'file body' } },
    'app-session',
  )[0];
  assert.equal(message?.kind, 'tool_use');
  assert.equal(result?.content, 'file body');
});

test('frames the transcript cannot show normalize to nothing', () => {
  for (const update of [
    { sessionUpdate: 'usage_update', used: 10, size: 100 },
    { sessionUpdate: 'available_commands_update', availableCommands: [] },
    { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
    { sessionUpdate: 'config_option_update', configOptions: [] },
    { sessionUpdate: 'tool_call', name: 'no-id' },
  ]) {
    assert.deepEqual(provider.normalizeMessage(update, 'app-session'), [], JSON.stringify(update));
  }
});
