import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  resetTraecliCommandForTests,
} from '@/modules/providers/list/traecli/traecli-auth.provider.js';
import {
  resetTraecliRuntimeForTests,
  traecliRuntime,
} from '@/modules/providers/list/traecli/traecli-runtime.provider.js';
import { createNormalizedMessage } from '@/shared/utils.js';
import type { ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

type CapturedMessage = Record<string, any>;

/**
 * Minimal TRAE CLI ACP server that advertises the real mode choices and echoes
 * the mode active when the prompt arrives.
 *
 * The runtime has to set `mode` explicitly: TRAE CLI's ACP server advertises
 * `default` (Workspace Edit) but keeps the thread on the headless read-only
 * policy until the client calls `session/set_config_option`. Recording the
 * value at prompt time is what proves the sandbox mode reached the harness
 * before the turn, rather than merely being sent somewhere.
 */
const fakeTraecliServer = `
  // Not the value the runtime asks for, so a test that expects 'default' only
  // passes when the runtime actually sent it.
  let activeMode = 'readonly';
  let pendingPermissionId = null;
  let promptRequestId = null;

  const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
  const configOptions = () => [{
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: activeMode,
    options: [
      { value: 'default', name: 'Workspace Edit' },
      { value: 'plan', name: 'Plan' },
      { value: 'auto', name: 'Auto' },
      { value: 'bypass_permissions', name: 'Full Access' },
    ],
  }];

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    for (const line of chunk.split('\\n')) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { sessionId: 'acp-session', configOptions: configOptions() },
        });
      } else if (message.method === 'session/set_config_option') {
        if (message.params.configId === 'mode' && process.env.FAKE_REJECT_MODE === '1') {
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'mode rejected' } });
          continue;
        }
        if (message.params.configId === 'mode') {
          activeMode = message.params.value;
        }
        send({ jsonrpc: '2.0', id: message.id, result: { configOptions: configOptions() } });
      } else if (message.method === 'session/prompt') {
        if (process.env.FAKE_REQUEST_PERMISSION === '1') {
          promptRequestId = message.id;
          pendingPermissionId = 9001;
          send({
            jsonrpc: '2.0',
            id: pendingPermissionId,
            method: 'session/request_permission',
            params: {
              sessionId: 'acp-session',
              toolCall: { toolCallId: 'tc-1' },
              options: [
                { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
              ],
            },
          });
          continue;
        }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-session',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-1',
              content: { type: 'text', text: 'mode:' + activeMode },
            },
          },
        });
        send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      } else if (pendingPermissionId !== null && message.id === pendingPermissionId) {
        // The client's answer to the permission request; report it and finish
        // the turn it asked about.
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-session',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-permission',
              content: { type: 'text', text: 'permission:' + JSON.stringify(message.result) },
            },
          },
        });
        send({ jsonrpc: '2.0', id: promptRequestId, result: { stopReason: 'end_turn' } });
        pendingPermissionId = null;
        promptRequestId = null;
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

const withFakeTraecli = (t: TestContext): string => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-traecli-mode-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));

  const serverPath = path.join(temporaryDirectory, 'fake-traecli-server.mjs');
  const binaryPath = path.join(temporaryDirectory, 'traecli');
  fs.writeFileSync(serverPath, fakeTraecliServer, 'utf8');
  fs.writeFileSync(binaryPath, `#!/bin/sh\nexec "${process.execPath}" "${serverPath}"\n`, { mode: 0o755 });

  const originalCommand = process.env.TRAECLI_COMMAND;
  process.env.TRAECLI_COMMAND = binaryPath;
  resetTraecliCommandForTests();

  t.after(() => {
    process.env.TRAECLI_COMMAND = originalCommand;
    resetTraecliCommandForTests();
    resetTraecliRuntimeForTests();
  });
  return temporaryDirectory;
};

const runTurn = async (
  cwd: string,
  sessionId: string,
  permissionMode: string,
  extra: Record<string, unknown> = {},
): Promise<CapturedMessage[]> => {
  const messages: CapturedMessage[] = [];
  await traecliRuntime.run(
    'hello',
    { sessionId, cwd, permissionMode, ...extra },
    createWriter(messages),
    createContext(),
  );
  return messages;
};

const promptedMode = (messages: CapturedMessage[]): string | undefined =>
  messages.find((message) => message.content?.startsWith('mode:'))?.content;

/** The fake server echoes the permission outcome it received from the client. */
const permissionOutcome = (messages: CapturedMessage[]): string | undefined =>
  messages.find((message) => message.content?.startsWith('permission:'))?.content;

test.beforeEach(() => {
  resetTraecliRuntimeForTests();
});

test.afterEach(() => {
  resetTraecliRuntimeForTests();
});

test('applies the workspace-write default before the first turn', async (t) => {
  const directory = withFakeTraecli(t);

  const messages = await runTurn(directory, 'app-session', 'default');

  assert.equal(promptedMode(messages), 'mode:default');
});

test('auto keeps the workspace-write sandbox', async (t) => {
  const directory = withFakeTraecli(t);

  const messages = await runTurn(directory, 'app-session', 'auto');

  assert.equal(promptedMode(messages), 'mode:default');
});

test('plan maps to TRAE read-only plan mode', async (t) => {
  const directory = withFakeTraecli(t);

  const messages = await runTurn(directory, 'app-session', 'plan');

  assert.equal(promptedMode(messages), 'mode:plan');
});

test('bypassPermissions maps to Full Access', async (t) => {
  const directory = withFakeTraecli(t);

  const messages = await runTurn(directory, 'app-session', 'bypassPermissions');

  assert.equal(promptedMode(messages), 'mode:bypass_permissions');
});

test('switching the permission mode mid-session reaches the next turn', async (t) => {
  const directory = withFakeTraecli(t);

  const first = await runTurn(directory, 'app-session', 'default');
  assert.equal(promptedMode(first), 'mode:default');

  const second = await runTurn(directory, 'app-session', 'bypassPermissions');
  assert.equal(
    promptedMode(second),
    'mode:bypass_permissions',
    'the reused ACP session must pick up the new permission mode',
  );
});

test('refuses to run plan when the harness rejects the mode', async (t) => {
  const directory = withFakeTraecli(t);
  process.env.FAKE_REJECT_MODE = '1';
  t.after(() => {
    delete process.env.FAKE_REJECT_MODE;
  });

  const messages = await runTurn(directory, 'app-session', 'plan');

  // Keeping a previous mode could leave the session on Full Access, so the
  // turn must fail instead of silently running under another policy.
  const error = messages.find((message) => message.kind === 'error');
  assert.match(String(error?.content), /did not accept plan mode/);
  assert.equal(messages.find((message) => message.kind === 'complete')?.exitCode, 1);
  assert.equal(promptedMode(messages), undefined);
});

test('declines a permission request when the run is unattended', async (t) => {
  const directory = withFakeTraecli(t);
  process.env.FAKE_REQUEST_PERMISSION = '1';
  t.after(() => {
    delete process.env.FAKE_REQUEST_PERMISSION;
  });

  const messages = await runTurn(directory, 'app-session', 'default', { unattended: true });

  // Waiting for an answer nobody can give would hold the turn until the ACP
  // prompt timeout, so the runtime must decline instead of forwarding it. ACP
  // wraps the outcome once more in the JSON-RPC result.
  const outcome = JSON.parse(String(permissionOutcome(messages)).slice('permission:'.length));
  assert.deepEqual(outcome, { outcome: { outcome: 'cancelled' } });
  assert.equal(
    messages.find((message) => message.kind === 'permission_request'),
    undefined,
    'no prompt is forwarded to a caller that cannot answer it',
  );
});
