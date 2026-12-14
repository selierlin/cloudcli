import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  setTraecliHomeDirForTests,
} from '@/modules/providers/list/traecli/traecli-models.provider.js';
import { TraecliSessionsProvider } from '@/modules/providers/list/traecli/traecli-sessions.provider.js';

/** Builds one rollout row pair for a TRAE `Agent` spawn. */
function agentSpawnRows(callId: string, childThreadId: string): string[] {
  return [
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-14T04:11:49.125Z',
      payload: {
        type: 'function_call',
        name: 'Agent',
        call_id: callId,
        arguments: JSON.stringify({
          description: '回复 SUB-OK-42',
          prompt: 'Reply exactly the following text and nothing else:\nSUB-OK-42',
          subagent_type: 'general-purpose',
        }),
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-14T04:11:52.289Z',
      payload: {
        type: 'function_call_output',
        call_id: callId,
        output: 'SUB-OK-42\n\nAgent completed: agentId=/root/euclid',
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-14T04:11:49.921Z',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CollabAgentToolCall',
          id: callId,
          tool: 'spawn_agent',
          receiver_thread_ids: [childThreadId],
          receiver_agents: [{ thread_id: childThreadId, agent_nickname: '回复 SUB-OK-42' }],
          model: 'Seed-Code',
        },
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-14T04:11:49.923Z',
      payload: {
        type: 'item_completed',
        item: {
          type: 'SubAgentActivity',
          id: `subagent-activity:${callId}`,
          kind: 'started',
          agent_thread_id: childThreadId,
          agent_path: '/root/euclid',
        },
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-14T04:11:52.123Z',
      payload: {
        type: 'item_completed',
        item: {
          type: 'TaskNotification',
          task_notification: {
            type: 'subagentCompletion',
            completion: { childThreadId, status: 'completed' },
          },
        },
      },
    }),
  ];
}

/** Creates both thread rollouts into TRAE's state store and returns the parent id. */
function seedTraeHome(): { home: string; parentThreadId: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-subagent-home-'));
  const stateDir = path.join(home, 'cli');
  fs.mkdirSync(stateDir, { recursive: true });

  const parentThreadId = 'thread-parent';
  const childThreadId = 'thread-child';
  const parentRollout = path.join(stateDir, 'parent.jsonl');
  const childRollout = path.join(stateDir, 'child.jsonl');

  fs.writeFileSync(parentRollout, [
    ...agentSpawnRows('call-1', childThreadId),
  ].join('\n'));
  fs.writeFileSync(childRollout, [
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-14T04:11:50.000Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'SUB-OK-42' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-14T04:11:51.000Z',
      payload: {
        type: 'function_call',
        name: 'Bash',
        call_id: 'child-call',
        arguments: JSON.stringify({ command: 'echo hi' }),
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-14T04:11:51.500Z',
      payload: { type: 'function_call_output', call_id: 'child-call', output: 'hi' },
    }),
  ].join('\n'));

  const db = new Database(path.join(stateDir, 'state_1.sqlite'));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      name TEXT,
      first_user_message TEXT NOT NULL DEFAULT '',
      model TEXT,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      archived INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(
    'INSERT INTO threads (id, rollout_path, cwd) VALUES (?, ?, ?)',
  );
  insert.run(parentThreadId, parentRollout, '/tmp/project');
  insert.run(childThreadId, childRollout, '/tmp/project');
  db.close();

  return { home, parentThreadId };
}

test('a spawned agent hangs its child timeline and completion off the Agent row', async () => {
  const { home, parentThreadId } = seedTraeHome();
  setTraecliHomeDirForTests(home);
  try {
    const history = await new TraecliSessionsProvider().fetchHistory('app-session', {
      providerSessionId: parentThreadId,
    });

    const spawn = history.messages.find(
      (message) => message.kind === 'tool_use' && message.toolId === 'call-1',
    );
    assert.ok(spawn, 'the Agent call is still a tool_use row');

    assert.deepEqual(spawn.subagent, {
      id: 'thread-child',
      status: 'completed',
      description: '回复 SUB-OK-42',
      type: 'general-purpose',
      name: '回复 SUB-OK-42',
      model: 'Seed-Code',
      activityCount: 2,
    });
    assert.deepEqual(spawn.subagentTools?.map((entry) => entry.kind), ['text', 'tool']);
    assert.equal(spawn.subagentTools?.[0]?.content, 'SUB-OK-42');
    assert.deepEqual(spawn.subagentTools?.[1]?.toolResult, { content: 'hi' });
  } finally {
    setTraecliHomeDirForTests(null);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
