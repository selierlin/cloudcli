import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_MCP_DELEGATED_CHILD_PREAMBLE,
  AGENT_MCP_ORCHESTRATION_INSTRUCTIONS,
  withAgentMcpDelegatedChildPrompt,
} from '../index.js';

test('Agent MCP orchestration guidance names the trigger and the tool sequence', () => {
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /explicitly asks to delegate/);
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /`agent_list_providers`/);
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /`agent_spawn`/);
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /`agent_wait`/);
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /`agent_continue`/);
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /`pi`\/`omp` with `readonly`/);
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /`acceptEdits` auto-approves file edits only/);
  assert.match(AGENT_MCP_ORCHESTRATION_INSTRUCTIONS, /pass `bypassPermissions` explicitly/);
});

test('the delegated child prompt prepends the child notice without altering the task', () => {
  const prompt = withAgentMcpDelegatedChildPrompt('Inspect the failing test.');

  assert.equal(prompt, `${AGENT_MCP_DELEGATED_CHILD_PREAMBLE}Inspect the failing test.`);
  assert.match(prompt, /Do not call `agent_spawn`/);
  assert.match(prompt, /Your final reply is returned to the parent session/);
});
