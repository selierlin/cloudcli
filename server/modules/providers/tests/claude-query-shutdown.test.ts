import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  queryClaudeSDK,
  stopAllClaudeQueries,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

function createQueryFactory() {
  const scripts: Array<{
    emit: (message: Record<string, unknown>) => void;
    end: () => void;
    released: () => boolean;
    closeCalls: () => number;
    stdinCount: () => number;
  }> = [];
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    const queue: Array<Record<string, unknown> | null> = [];
    let wake: (() => void) | null = null;
    let released = false;
    let closeCalls = 0;
    let stdinCount = 0;
    const script = {
      emit: (message: Record<string, unknown>) => { queue.push(message); wake?.(); },
      end: () => { queue.push(null); wake?.(); },
      released: () => released,
      closeCalls: () => closeCalls,
      stdinCount: () => stdinCount,
    };
    scripts.push(script);
    void (async () => {
      for await (const _message of prompt) { /* held stdin */
        stdinCount += 1;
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
      stopTask: async () => {},
      close: () => { closeCalls += 1; },
    });
  };
  return { createQuery, scripts };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300 && !condition(); attempt += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: 'native-shutdown' });
const result = () => ({ type: 'result', subtype: 'success', session_id: 'native-shutdown', result: 'done', duration_ms: 1, num_turns: 1 });

test('stopAllClaudeQueries closes every warm query and later runs become one-shot', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-query-shutdown-'));
  const factory = createQueryFactory();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveProviderConfigDir: () => null,
    resolveSettingsFile: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: factory.createQuery,
  };

  try {
    const sessionIds = ['shutdown-a', 'shutdown-b'];
    for (const [index, sessionId] of sessionIds.entries()) {
      const done = queryClaudeSDK('hello', { sessionId, cwd }, writer as never, context);
      await waitFor(() => factory.scripts.length === index + 1 && factory.scripts[index]!.stdinCount() === 1);
      const script = factory.scripts[index]!;
      script.emit(init());
      script.emit(result());
      await done;
    }
    assert.equal(factory.scripts.length, 2);
    assert.equal(factory.scripts[0]!.released(), false);
    assert.equal(factory.scripts[1]!.released(), false);

    await stopAllClaudeQueries();
    await waitFor(() => factory.scripts.every((script) => script.released()));
    assert.equal(factory.scripts[0]!.closeCalls(), 1);
    assert.equal(factory.scripts[1]!.closeCalls(), 1);

    // After shutdown the pool refuses new entries, so a late one-shot run
    // closes its process as soon as its turn finishes.
    const late = queryClaudeSDK('late', { sessionId: 'shutdown-c', cwd }, writer as never, context);
    await waitFor(() => factory.scripts.length === 3 && factory.scripts[2]!.stdinCount() === 1);
    const lateScript = factory.scripts[2]!;
    lateScript.emit(init());
    lateScript.emit(result());
    await late;
    await waitFor(() => lateScript.released());
    assert.equal(lateScript.closeCalls(), 1);
  } finally {
    for (const script of factory.scripts) {
      script.end();
    }
    await rm(cwd, { recursive: true, force: true });
  }
});
