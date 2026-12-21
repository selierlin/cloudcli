import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  claudeRuntime,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

const SESSION_ID = 'app-reuse-session';
const NATIVE_ID = 'native-reuse-session';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  closeCalls: () => number;
  stopped: string[];
  stdin: AnyRecord[];
  options: () => AnyRecord | null;
};

type ScriptedFactory = {
  createQuery: NonNullable<ProviderRuntimeContext['createQuery']>;
  scripts: Scripted[];
};

/** Creates one scripted SDK query per `createQuery` call, sharing stdin visibility. */
function createScriptedFactory(): ScriptedFactory {
  const scripts: Scripted[] = [];
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    const queue: Array<Record<string, unknown> | null> = [];
    let wake: (() => void) | null = null;
    let released = false;
    let closeCalls = 0;
    let startedWith: AnyRecord | null = null;
    const stopped: string[] = [];
    const stdin: AnyRecord[] = [];

    const script: Scripted = {
      emit: (message) => { queue.push(message); wake?.(); },
      end: () => { queue.push(null); wake?.(); },
      released: () => released,
      closeCalls: () => closeCalls,
      stopped,
      stdin,
      options: () => startedWith,
    };
    scripts.push(script);

    startedWith = options as AnyRecord;
    void (async () => {
      for await (const message of prompt) {
        stdin.push(message as AnyRecord);
      }
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => { stopped.push(taskId); },
      close: () => { closeCalls += 1; },
    });
  };
  return { createQuery, scripts };
}

type TestRuntime = {
  cwd: string;
  sent: NormalizedMessage[];
  writer: { send: (message: NormalizedMessage) => void; userId: null; setSessionId: (id: string) => void };
  provider: { current: string | null };
  context: ProviderRuntimeContext;
  factory: ScriptedFactory;
};

async function makeRuntime(initialProviderId: string | null = null): Promise<TestRuntime> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-query-reuse-'));
  const factory = createScriptedFactory();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const sent: NormalizedMessage[] = [];
  const provider: { current: string | null } = { current: initialProviderId };
  const writer = {
    send: (message: NormalizedMessage) => {
      sent.push(message);
      if (message.kind === 'session_created' && typeof message.newSessionId === 'string') {
        provider.current = message.newSessionId;
      }
    },
    userId: null,
    setSessionId: () => {},
  };
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => provider.current,
    resolveProviderConfigDir: () => null,
    resolveSettingsFile: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: factory.createQuery,
  };
  return { cwd, sent, writer, provider, context, factory };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });

async function waitFor(condition: () => boolean, message = 'condition never became true'): Promise<void> {
  for (let attempt = 0; attempt < 300 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), message);
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'done', duration_ms: 1, num_turns: 1 });
const completeCount = (sent: NormalizedMessage[]) => sent.filter((message) => message.kind === 'complete').length;

test('a follow-up turn reuses the live query and its held stdin', async () => {
  const runtime = await makeRuntime();
  try {
    const first = queryClaudeSDK('turn one', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts[0]?.stdin.length === 1);
    const script = runtime.factory.scripts[0];
    assert.equal(runtime.factory.scripts.length, 1);
    assert.ok(String(script.stdin[0].message?.content).includes('turn one'));

    script.emit(init());
    script.emit(result());
    await first;
    await waitFor(() => completeCount(runtime.sent) === 1);
    assert.equal(runtime.provider.current, NATIVE_ID, 'the new session id was captured and persisted');
    assert.equal(script.released(), false, 'a clean turn parks the process instead of releasing stdin');

    const second = queryClaudeSDK('turn two', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => script.stdin.length === 2);
    assert.equal(runtime.factory.scripts.length, 1, 'no second process was started');
    assert.ok(String(script.stdin[1].message?.content).includes('turn two'));
    assert.equal(runtime.factory.scripts[0].closeCalls(), 0);

    script.emit(init());
    script.emit(result());
    await second;
    await waitFor(() => completeCount(runtime.sent) === 2);
    assert.equal(script.released(), false);
  } finally {
    await claudeRuntime.disposeSession(SESSION_ID);
    await rm(runtime.cwd, { recursive: true, force: true });
  }
});

test('reused query callbacks route to the current turn writer and keep remembered permissions', async () => {
  const runtime = await makeRuntime();
  try {
    const first = queryClaudeSDK('turn one', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts[0]?.stdin.length === 1);
    const script = runtime.factory.scripts[0];
    script.emit(init());
    script.emit(result());
    await first;

    const canUseTool = script.options()?.canUseTool as (
      toolName: string,
      input: unknown,
      context?: { signal?: AbortSignal },
    ) => Promise<{ behavior: string; updatedInput?: unknown; message?: string }>;
    assert.equal(typeof canUseTool, 'function');

    const secondSent: NormalizedMessage[] = [];
    const secondWriter = { send: (message: NormalizedMessage) => { secondSent.push(message); }, userId: null };
    const second = queryClaudeSDK('turn two', { sessionId: SESSION_ID, cwd: runtime.cwd }, secondWriter as never, runtime.context);
    await waitFor(() => script.stdin.length === 2);

    const approval = canUseTool('Bash', { command: 'ls -la' });
    await waitFor(() => secondSent.some((message) => message.kind === 'permission_request'));
    assert.equal(runtime.sent.some((message) => message.kind === 'permission_request'), false, 'the previous run is not disturbed');
    const request = secondSent.find((message) => message.kind === 'permission_request') as unknown as { requestId: string };
    claudeRuntime.permissions.resolve(request.requestId, { allow: true, rememberEntry: 'Bash(ls:*)' });
    const allowed = await approval;
    assert.equal(allowed.behavior, 'allow');

    const remembered = await canUseTool('Bash', { command: 'ls -la' });
    assert.equal(remembered.behavior, 'allow');
    assert.equal(secondSent.filter((message) => message.kind === 'permission_request').length, 1);

    script.emit(init());
    script.emit(result());
    await second;
  } finally {
    await claudeRuntime.disposeSession(SESSION_ID);
    await rm(runtime.cwd, { recursive: true, force: true });
  }
});

test('a changed launch signature closes the warm query and starts a new one', async () => {
  const runtime = await makeRuntime();
  const otherCwd = await mkdtemp(path.join(os.tmpdir(), 'claude-query-reuse-other-'));
  try {
    const first = queryClaudeSDK('turn one', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts[0]?.stdin.length === 1);
    const firstScript = runtime.factory.scripts[0];
    firstScript.emit(init());
    firstScript.emit(result());
    await first;

    const second = queryClaudeSDK('turn two', { sessionId: SESSION_ID, cwd: otherCwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts.length === 2 && runtime.factory.scripts[1].stdin.length === 1);
    await waitFor(() => firstScript.released());
    assert.equal(firstScript.closeCalls(), 1, 'the mismatched warm process was closed');

    const secondScript = runtime.factory.scripts[1];
    secondScript.emit(init());
    secondScript.emit(result());
    await second;
    assert.equal(completeCount(runtime.sent), 2);
  } finally {
    await claudeRuntime.disposeSession(SESSION_ID);
    await rm(runtime.cwd, { recursive: true, force: true });
    await rm(otherCwd, { recursive: true, force: true });
  }
});

test('a config dir discovered after the first turn does not prevent reuse', async () => {
  const runtime = await makeRuntime();
  let configDirCalls = 0;
  runtime.context.resolveProviderConfigDir = () => (
    ++configDirCalls === 1 ? null : '/home/test/.claude'
  );
  try {
    const first = queryClaudeSDK('turn one', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts[0]?.stdin.length === 1);
    const script = runtime.factory.scripts[0];
    script.emit(init());
    script.emit(result());
    await first;

    const second = queryClaudeSDK('turn two', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => script.stdin.length === 2);
    assert.equal(runtime.factory.scripts.length, 1, 'the known config dir does not force a new process');
    script.emit(init());
    script.emit(result());
    await second;
    assert.equal(completeCount(runtime.sent), 2);
  } finally {
    await claudeRuntime.disposeSession(SESSION_ID);
    await rm(runtime.cwd, { recursive: true, force: true });
  }
});

test('editing or rewinding never reuses a process that already moved past the anchor', async () => {
  const runtime = await makeRuntime();
  try {
    const first = queryClaudeSDK('turn one', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts[0]?.stdin.length === 1);
    runtime.factory.scripts[0].emit(init());
    runtime.factory.scripts[0].emit(result());
    await first;

    const editOptions = { sessionId: SESSION_ID, cwd: runtime.cwd, resumeAnchorId: 'anchor-1' };
    const second = queryClaudeSDK('edited', editOptions, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts.length === 2 && runtime.factory.scripts[1].stdin.length === 1);
    assert.equal(runtime.factory.scripts[0].closeCalls(), 1);
    runtime.factory.scripts[1].emit(init());
    runtime.factory.scripts[1].emit(result());
    await second;

    const third = queryClaudeSDK('edited again', editOptions, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts.length === 3 && runtime.factory.scripts[2].stdin.length === 1);
    assert.equal(runtime.factory.scripts[1].closeCalls(), 1, 'the same anchor gets a fresh launch too');
    runtime.factory.scripts[2].emit(init());
    runtime.factory.scripts[2].emit(result());
    await third;
  } finally {
    await claudeRuntime.disposeSession(SESSION_ID);
    await rm(runtime.cwd, { recursive: true, force: true });
  }
});

test('different sessions keep separate live queries and disposeSession closes only one', async () => {
  const runtime = await makeRuntime();
  const otherSession = 'app-reuse-other';
  try {
    const first = queryClaudeSDK('one', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    const second = queryClaudeSDK('two', { sessionId: otherSession, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts.length === 2 && runtime.factory.scripts.every((script) => script.stdin.length === 1));
    const [firstScript, secondScript] = runtime.factory.scripts;
    firstScript.emit(init());
    firstScript.emit(result());
    secondScript.emit(init());
    secondScript.emit(result());
    await Promise.all([first, second]);
    assert.equal(firstScript.released(), false);
    assert.equal(secondScript.released(), false);

    await claudeRuntime.disposeSession(SESSION_ID);
    await waitFor(() => firstScript.released());
    assert.equal(firstScript.closeCalls(), 1);
    assert.equal(secondScript.released(), false, 'the other session stays warm');
    assert.equal(secondScript.closeCalls(), 0);
  } finally {
    await claudeRuntime.disposeSession(SESSION_ID);
    await claudeRuntime.disposeSession(otherSession);
    await rm(runtime.cwd, { recursive: true, force: true });
  }
});

test('disposeSession stops a held background task, closes the query and settles its run', async () => {
  const runtime = await makeRuntime();
  try {
    const done = queryClaudeSDK('start', { sessionId: SESSION_ID, cwd: runtime.cwd }, runtime.writer as never, runtime.context);
    await waitFor(() => runtime.factory.scripts[0]?.stdin.length === 1);
    const script = runtime.factory.scripts[0];
    script.emit(init());
    script.emit({
      type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wf', name: 'Workflow', input: { script: 'export const meta = {}' } }] },
    });
    script.emit({
      type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: 'wf1', tool_use_id: 'toolu_wf', description: 'Held workflow wf1', task_type: 'local_workflow',
    });
    script.emit({
      type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_wf', content: 'Workflow launched in background. Task ID: wf1' }] },
      tool_use_result: { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' },
    });
    script.emit(result());
    await waitFor(() => listClaudeSDKBackgroundWork().some((entry) => entry.sessionId === SESSION_ID));

    await claudeRuntime.disposeSession(SESSION_ID);
    await done;
    await waitFor(() => script.released());
    assert.deepEqual(script.stopped, ['wf1']);
    assert.equal(script.closeCalls(), 1);
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  } finally {
    const script = runtime.factory.scripts[0];
    script?.end();
    await claudeRuntime.disposeSession(SESSION_ID);
    await rm(runtime.cwd, { recursive: true, force: true });
  }
});
