import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { resetTraecliCommandForTests } from '@/modules/providers/list/traecli/traecli-auth.provider.js';
import {
  resetTraecliRuntimeForTests,
  traecliRuntime,
} from '@/modules/providers/list/traecli/traecli-runtime.provider.js';
import { createNormalizedMessage } from '@/shared/utils.js';
import type { ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

type CapturedMessage = Record<string, any>;

/**
 * Minimal ACP server that holds the turn open until `_session/steering`
 * arrives. The steering reply is what lets the turn finish, so the runtime's
 * `steer()` observes the same "active turn" the real CLI reports while a tool
 * call is running.
 */
const fakeTraecliServer = `
  import { writeFileSync } from 'node:fs';

  let promptRequestId = null;
  const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    for (const line of chunk.split('\\n')) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === 'session/new') {
        send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'acp-session', configOptions: [] } });
      } else if (message.method === 'session/prompt') {
        promptRequestId = message.id;
        const marker = process.env.FAKE_PROMPT_MARKER;
        if (marker) writeFileSync(marker, 'prompt');
      } else if (message.method === '_session/steering') {
        const rejected = process.env.FAKE_STEER_OUTCOME === 'rejected';
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: rejected
            ? { outcome: 'rejected', rejectionKind: 'noActiveTurn' }
            : { outcome: 'injected' },
        });
        if (promptRequestId !== null) {
          send({ jsonrpc: '2.0', id: promptRequestId, result: { stopReason: 'end_turn' } });
          promptRequestId = null;
        }
      }
    }
  });
`;

const createContext = (): ProviderRuntimeContext => ({
  resolveProviderSessionId: () => null,
  resolveProviderConfigDir: () => null,
  resolveSettingsFile: () => null,
  resolveResumeModel: async () => undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  normalizeMessage: (raw, sessionId) => {
    const event = raw as { content?: string };
    return [createNormalizedMessage({
      kind: 'text',
      role: 'assistant',
      content: event.content ?? '',
      sessionId,
      provider: 'traecli',
    })];
  },
  async isProviderInstalled() {
    return true;
  },
});

const createWriter = (messages: CapturedMessage[]): ProviderRuntimeWriter => ({
  userId: null,
  send: (message) => {
    messages.push(message as CapturedMessage);
  },
});

const withFakeTraecli = (t: TestContext): { cwd: string; marker: string } => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-traecli-steer-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));

  const serverPath = path.join(temporaryDirectory, 'fake-traecli-server.mjs');
  const binaryPath = path.join(temporaryDirectory, 'traecli');
  fs.writeFileSync(serverPath, fakeTraecliServer, 'utf8');
  fs.writeFileSync(binaryPath, `#!/bin/sh\nexec "${process.execPath}" "${serverPath}"\n`, { mode: 0o755 });

  const marker = path.join(temporaryDirectory, 'prompt.marker');
  const originalCommand = process.env.TRAECLI_COMMAND;
  const originalMarker = process.env.FAKE_PROMPT_MARKER;
  process.env.TRAECLI_COMMAND = binaryPath;
  process.env.FAKE_PROMPT_MARKER = marker;
  resetTraecliCommandForTests();

  t.after(() => {
    process.env.TRAECLI_COMMAND = originalCommand;
    process.env.FAKE_PROMPT_MARKER = originalMarker;
    resetTraecliCommandForTests();
    resetTraecliRuntimeForTests();
  });
  return { cwd: temporaryDirectory, marker };
};

async function waitForFile(filePath: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the fake TRAE turn to start');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test.beforeEach(() => {
  resetTraecliRuntimeForTests();
});

test.afterEach(() => {
  resetTraecliRuntimeForTests();
});

test('steering without a live run is refused so the caller sends a new turn', async () => {
  assert.equal(await traecliRuntime.steer!('missing-session', 'hello', {}), false);
});

test('an injected message is echoed as its own user row with the composer id', async (t) => {
  const { cwd, marker } = withFakeTraecli(t);
  const messages: CapturedMessage[] = [];
  const run = traecliRuntime.run(
    'hello',
    { sessionId: 'app-session', cwd, permissionMode: 'default' },
    createWriter(messages),
    createContext(),
  );

  await waitForFile(marker);
  assert.equal(
    await traecliRuntime.steer!('app-session', 'change course', { messageId: 'steer-1' }),
    true,
  );

  const echo = messages.find((message) => message.kind === 'text' && message.role === 'user');
  assert.equal(echo?.id, 'steer-1');
  assert.equal(echo?.content, 'change course');

  await run;
  assert.ok(messages.some((message) => message.kind === 'complete'));
});

test('a rejected steer reports false and echoes nothing', async (t) => {
  process.env.FAKE_STEER_OUTCOME = 'rejected';
  t.after(() => { delete process.env.FAKE_STEER_OUTCOME; });
  const { cwd, marker } = withFakeTraecli(t);
  const messages: CapturedMessage[] = [];
  const run = traecliRuntime.run(
    'hello',
    { sessionId: 'app-session', cwd, permissionMode: 'default' },
    createWriter(messages),
    createContext(),
  );

  await waitForFile(marker);
  assert.equal(await traecliRuntime.steer!('app-session', 'change course', { messageId: 'steer-1' }), false);
  assert.equal(messages.some((message) => message.kind === 'text' && message.role === 'user'), false);

  await run;
});
