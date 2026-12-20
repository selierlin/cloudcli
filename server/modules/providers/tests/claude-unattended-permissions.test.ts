import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { queryClaudeSDK, resolveToolApproval } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

type CanUseToolResult = {
  behavior: string;
  message?: string;
  updatedInput?: unknown;
};

type CanUseTool = (
  toolName: string,
  input: unknown,
  context?: { signal?: AbortSignal },
) => Promise<CanUseToolResult>;

let sessionCounter = 0;

async function withRuntime(
  runOptions: Record<string, unknown>,
  run: (args: { canUseTool: CanUseTool; sent: NormalizedMessage[] }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-unattended-'));
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  let captured: Record<string, unknown> | null = null;
  let finish: () => void = () => {};
  const finished = new Promise<void>((resolve) => { finish = resolve; });

  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    resolveProviderConfigDir: () => null,
    resolveSettingsFile: () => null,
    createQuery: ({ options }) => {
      captured = options as Record<string, unknown>;
      const iterator = (async function* () {
        await finished;
        yield* [] as Record<string, unknown>[];
      })();
      return Object.assign(iterator, { interrupt: async () => {}, stopTask: async () => {} });
    },
  };

  let done: Promise<unknown> | null = null;
  try {
    done = queryClaudeSDK(
      'hello',
      { sessionId: `app-unattended-${++sessionCounter}`, cwd, ...runOptions },
      writer as never,
      context,
    );
    for (let attempt = 0; attempt < 200 && !captured; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    assert.ok(captured, 'queryClaudeSDK did not start the SDK');
    const canUseTool = (captured as Record<string, unknown>).canUseTool as CanUseTool | undefined;
    assert.equal(typeof canUseTool, 'function', 'queryClaudeSDK did not install canUseTool');
    await run({ canUseTool: canUseTool as CanUseTool, sent });
  } finally {
    finish();
    if (done) {
      await done;
    }
    await rm(cwd, { recursive: true, force: true });
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs = 1000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('canUseTool waited for approval')), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

test('an unattended permission request is denied immediately instead of waiting for an approver', async () => {
  await withRuntime({ unattended: true, permissionMode: 'acceptEdits' }, async ({ canUseTool, sent }) => {
    const input = { command: 'cat sample.txt | python3 -c "print(1)"' };
    const result = await withTimeout(canUseTool('Bash', input));

    assert.equal(result.behavior, 'deny');
    assert.match(result.message ?? '', /unattended/);
    assert.match(result.message ?? '', /Read, Grep, or Glob/);
    assert.equal(sent.some((message) => message.kind === 'permission_request'), false);
  });
});

test('an unattended bypassPermissions run still allows the tool', async () => {
  await withRuntime({ unattended: true, permissionMode: 'bypassPermissions' }, async ({ canUseTool, sent }) => {
    const input = { command: 'printf ok' };
    const result = await canUseTool('Bash', input);

    assert.equal(result.behavior, 'allow');
    assert.deepEqual(result.updatedInput, input);
    assert.equal(sent.some((message) => message.kind === 'permission_request'), false);
  });
});

test('an attended acceptEdits run still sends a permission request and accepts an answer', async () => {
  await withRuntime({ unattended: false, permissionMode: 'acceptEdits' }, async ({ canUseTool, sent }) => {
    const pending = canUseTool('Bash', { command: 'printf ok' });
    let permission: NormalizedMessage | undefined;
    for (let attempt = 0; attempt < 100 && !permission; attempt += 1) {
      permission = sent.find((message) => message.kind === 'permission_request');
      if (!permission) {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
    }
    assert.ok(permission, 'an attended run did not send a permission request');

    resolveToolApproval(permission.requestId as string, { allow: true });
    const result = await pending;
    assert.equal(result.behavior, 'allow');
  });
});
