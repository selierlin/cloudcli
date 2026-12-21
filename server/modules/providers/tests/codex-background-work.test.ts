import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexBackgroundWorkTracker } from '@/modules/providers/list/codex/codex-background-work.js';

const PRIMARY = 'thread-primary';

const collabItem = (receiver: string, sender = PRIMARY) => ({
  id: 'collab-1',
  type: 'collabAgentToolCall',
  senderThreadId: sender,
  receiverThreadIds: [receiver],
  prompt: 'Investigate the failing test',
});

test('a child turn becomes a background agent task and settles on its own turn', () => {
  const tracker = new CodexBackgroundWorkTracker(PRIMARY);

  tracker.observe('item/completed', {
    threadId: PRIMARY,
    item: collabItem('child-1'),
  });
  const started = tracker.observe('turn/started', {
    threadId: 'child-1',
    turn: { id: 'child-turn-1', status: 'inProgress' },
  });

  assert.deepEqual(started, [{
    event: 'started',
    status: 'running',
    task: {
      taskId: 'codex-agent:child-1',
      toolUseId: 'collab-1',
      taskType: 'local_agent',
      description: 'Investigate the failing test',
      startedAt: started[0].task.startedAt,
    },
  }]);
  assert.equal(tracker.hasOutstanding(), true);
  assert.equal(tracker.tasks().length, 1);
  assert.deepEqual(tracker.getStopTarget('codex-agent:child-1'), {
    kind: 'agent',
    taskId: 'codex-agent:child-1',
    threadId: 'child-1',
    turnId: 'child-turn-1',
  });

  // The primary turn completing must not settle a child agent.
  assert.deepEqual(tracker.observe('turn/completed', {
    threadId: PRIMARY,
    turn: { id: 'primary-turn-1', status: 'completed' },
  }), []);
  assert.equal(tracker.hasOutstanding(), true);

  const settled = tracker.observe('turn/completed', {
    threadId: 'child-1',
    turn: { id: 'child-turn-1', status: 'completed' },
  });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].event, 'notification');
  assert.equal(settled[0].status, 'completed');
  assert.equal(settled[0].task.taskId, 'codex-agent:child-1');
  assert.equal(tracker.hasOutstanding(), false);
});

test('a late spawn announcement refines the active child task and marks nested agents', () => {
  const tracker = new CodexBackgroundWorkTracker(PRIMARY);

  tracker.observe('turn/started', {
    threadId: 'child-1',
    turn: { id: 'child-turn-1', status: 'inProgress' },
  });
  const updated = tracker.observe('item/started', {
    threadId: PRIMARY,
    item: collabItem('child-1'),
  });
  assert.equal(updated.length, 1);
  assert.equal(updated[0].event, 'updated');
  assert.equal(updated[0].task.toolUseId, 'collab-1');
  assert.equal(updated[0].task.description, 'Investigate the failing test');

  tracker.observe('item/completed', {
    threadId: 'child-1',
    item: collabItem('grandchild-1', 'child-1'),
  });
  const nested = tracker.observe('turn/started', {
    threadId: 'grandchild-1',
    turn: { id: 'grandchild-turn-1', status: 'inProgress' },
  });
  assert.equal(nested.length, 1);
  assert.equal(nested[0].task.nested, true);
});

test('subAgentActivity labels a child without owning its execution state', () => {
  const tracker = new CodexBackgroundWorkTracker(PRIMARY);
  assert.deepEqual(tracker.observe('item/started', {
    threadId: PRIMARY,
    item: { id: 'act-1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/reviewer' },
  }), []);
  const started = tracker.observe('turn/started', {
    threadId: 'child-1',
    turn: { id: 'child-turn-1', status: 'inProgress' },
  });
  assert.equal(started[0].task.description, 'reviewer');
  assert.equal(tracker.hasOutstanding(), true);

  // Activity completion only updates the label; the child turn owns the verdict.
  assert.deepEqual(tracker.observe('item/completed', {
    threadId: PRIMARY,
    item: { id: 'act-1', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child-1', agentPath: '/root/reviewer' },
  }), []);
  assert.equal(tracker.hasOutstanding(), true);
});

test('commands still running at turn completion become background tasks', () => {
  const tracker = new CodexBackgroundWorkTracker(PRIMARY);

  assert.deepEqual(tracker.observe('item/started', {
    threadId: PRIMARY,
    turnId: 'turn-1',
    item: { id: 'cmd-1', type: 'commandExecution', command: 'sleep 30', status: 'inProgress', processId: 4242 },
  }), []);
  // In-progress commands are not background work until their turn ends.
  assert.deepEqual(tracker.tasks(), []);

  const backgrounded = tracker.observe('turn/completed', {
    threadId: PRIMARY,
    turnId: 'turn-1',
    turn: { id: 'turn-1', status: 'completed' },
  });
  assert.equal(backgrounded.length, 1);
  assert.equal(backgrounded[0].event, 'started');
  assert.equal(backgrounded[0].task.taskId, 'codex-primary-command:cmd-1');
  assert.equal(backgrounded[0].task.taskType, 'local_bash');
  assert.equal(backgrounded[0].task.description, 'sleep 30');
  assert.deepEqual(tracker.getStopTarget('codex-primary-command:cmd-1'), {
    kind: 'command',
    taskId: 'codex-primary-command:cmd-1',
    threadId: PRIMARY,
    itemId: 'cmd-1',
    processId: '4242',
  });

  const completed = tracker.observe('item/completed', {
    threadId: PRIMARY,
    item: { id: 'cmd-1', type: 'commandExecution', command: 'sleep 30', status: 'completed', exitCode: 0 },
  });
  assert.equal(completed.length, 1);
  assert.equal(completed[0].event, 'notification');
  assert.equal(completed[0].status, 'completed');
  assert.equal(tracker.hasOutstanding(), false);
  // A replayed item/completed does not emit a second notification.
  assert.deepEqual(tracker.observe('item/completed', {
    threadId: PRIMARY,
    item: { id: 'cmd-1', type: 'commandExecution', command: 'sleep 30', status: 'completed', exitCode: 0 },
  }), []);
});

test('a background command with a non-zero exit is reported as failed', () => {
  const tracker = new CodexBackgroundWorkTracker(PRIMARY);
  tracker.observe('item/started', {
    threadId: PRIMARY,
    turnId: 'turn-1',
    item: { id: 'cmd-1', type: 'commandExecution', command: 'false', status: 'inProgress' },
  });
  tracker.observe('turn/completed', { threadId: PRIMARY, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } });
  const completed = tracker.observe('item/completed', {
    threadId: PRIMARY,
    item: { id: 'cmd-1', type: 'commandExecution', command: 'false', status: 'failed', exitCode: 1 },
  });
  assert.equal(completed[0].status, 'failed');
});

test('unifiedExecInteraction commands are ignored', () => {
  const tracker = new CodexBackgroundWorkTracker(PRIMARY);
  tracker.observe('item/started', {
    threadId: PRIMARY,
    item: {
      id: 'interactive-1',
      type: 'commandExecution',
      command: 'bash',
      status: 'inProgress',
      source: 'unifiedExecInteraction',
    },
  });
  tracker.observe('turn/completed', { threadId: PRIMARY, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } });
  assert.deepEqual(tracker.tasks(), []);
});

test('thread close, settleTask and settleAll settle outstanding work', () => {
  const tracker = new CodexBackgroundWorkTracker(PRIMARY);
  tracker.observe('item/completed', { threadId: PRIMARY, item: collabItem('child-1') });
  tracker.observe('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'inProgress' } });
  assert.equal(tracker.hasOutstanding(), true);

  const closed = tracker.observe('thread/closed', { threadId: 'child-1' });
  assert.equal(closed.length, 1);
  assert.equal(closed[0].status, 'stopped');
  assert.equal(tracker.hasOutstanding(), false);

  // settleTask removes one task; settleAll returns the remaining notifications.
  tracker.observe('item/started', {
    threadId: PRIMARY,
    turnId: 'turn-1',
    item: { id: 'cmd-1', type: 'commandExecution', command: 'sleep', status: 'inProgress' },
  });
  tracker.observe('item/started', {
    threadId: PRIMARY,
    turnId: 'turn-1',
    item: { id: 'cmd-2', type: 'commandExecution', command: 'tail', status: 'inProgress' },
  });
  tracker.observe('turn/completed', { threadId: PRIMARY, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } });
  const single = tracker.settleTask('codex-primary-command:cmd-1', 'stopped');
  assert.equal(single?.status, 'stopped');
  assert.equal(tracker.hasOutstanding(), true);
  const rest = tracker.settleAll('stopped');
  assert.equal(rest.length, 1);
  assert.equal(rest[0].task.taskId, 'codex-primary-command:cmd-2');
  assert.equal(tracker.hasOutstanding(), false);
  assert.equal(tracker.settleTask('codex-primary-command:cmd-2', 'stopped'), null);
});
