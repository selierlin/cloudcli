import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import Database from 'better-sqlite3';

import { resetTraecliCommandForTests } from '@/modules/providers/list/traecli/traecli-auth.provider.js';
import {
  setTraecliHomeDirForTests,
} from '@/modules/providers/list/traecli/traecli-models.provider.js';
import {
  resetTraecliRuntimeForTests,
  traecliRuntime,
} from '@/modules/providers/list/traecli/traecli-runtime.provider.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

/**
 * ACP child that records every config option and prompt it receives. The fork
 * reports the source thread's Full Access policy, so the test proves the
 * runtime overrides it rather than inheriting it.
 */
const fakeTraecliServer = `
  import { appendFileSync } from 'node:fs';

  const calls = process.env.FAKE_CALLS_FILE;
  const record = (entry) => { if (calls) appendFileSync(calls, JSON.stringify(entry) + '\\n'); };
  const configOptions = [
    {
      id: 'mode',
      type: 'select',
      currentValue: 'bypass_permissions',
      options: [{ value: 'default' }, { value: 'plan' }, { value: 'bypass_permissions' }],
    },
    {
      id: 'model',
      type: 'select',
      currentValue: 'Other-Model',
      options: [{ value: 'Seed-Code' }, { value: 'Other-Model' }],
    },
  ];
  const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    for (const line of chunk.split('\\n')) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === 'session/fork') {
        send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fork-1', configOptions } });
      } else if (message.method === 'session/set_config_option') {
        record({ configId: message.params.configId, value: message.params.value });
        send({ jsonrpc: '2.0', id: message.id, result: { configOptions } });
      } else if (message.method === 'session/prompt') {
        record({ prompt: message.params.prompt });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: message.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'ANSWER' },
            },
          },
        });
        send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      } else if (message.method === 'session/close') {
        send({ jsonrpc: '2.0', id: message.id, result: {} });
      }
    }
  });
`;

const context: ProviderRuntimeContext = {
  resolveProviderSessionId: () => null,
  resolveProviderConfigDir: () => null,
  resolveSettingsFile: () => null,
  resolveResumeModel: async () => undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  normalizeMessage: () => [],
  async isProviderInstalled() {
    return true;
  },
};

function seedTraeHome(): { home: string; calls: string; threadId: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'traecli-side-question-'));
  const stateDir = path.join(home, 'cli');
  fs.mkdirSync(stateDir, { recursive: true });

  const threadId = 'thread-parent';
  const rolloutPath = path.join(stateDir, 'rollout.jsonl');
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        id: 'user-0',
        content: [{ type: 'input_text', text: 'first' }],
        internal_chat_message_metadata_passthrough: { turn_id: 'turn-0' },
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        id: 'msg_0',
        content: [{ type: 'output_text', text: 'answer' }],
        internal_chat_message_metadata_passthrough: { turn_id: 'turn-0' },
      },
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
  db.prepare('INSERT INTO threads (id, rollout_path, cwd) VALUES (?, ?, ?)')
    .run(threadId, rolloutPath, home);
  db.close();

  const serverPath = path.join(home, 'fake-traecli-server.mjs');
  const binaryPath = path.join(home, 'traecli');
  const calls = path.join(home, 'calls.jsonl');
  fs.writeFileSync(serverPath, fakeTraecliServer, 'utf8');
  fs.writeFileSync(binaryPath, `#!/bin/sh\nexec "${process.execPath}" "${serverPath}"\n`, { mode: 0o755 });

  process.env.TRAECLI_COMMAND = binaryPath;
  process.env.FAKE_CALLS_FILE = calls;
  resetTraecliCommandForTests();
  return { home, calls, threadId };
}

const readCalls = (file: string): Array<Record<string, unknown>> =>
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];

test.afterEach(() => {
  resetTraecliRuntimeForTests();
  setTraecliHomeDirForTests(null);
  delete process.env.TRAECLI_COMMAND;
  delete process.env.FAKE_CALLS_FILE;
  resetTraecliCommandForTests();
});

test('a side question runs read-only on the conversation’s model', async (t: TestContext) => {
  const { home, calls, threadId } = seedTraeHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  setTraecliHomeDirForTests(home);

  let answer = '';
  const outcome = await traecliRuntime.askSideQuestion!({
    appSessionId: 'app-session',
    providerSessionId: threadId,
    projectPath: home,
    question: 'why?',
    model: 'Seed-Code',
    signal: new AbortController().signal,
  }, { delta: (text) => { answer += text; } }, context);

  assert.equal(outcome.status, 'done', JSON.stringify(outcome));
  assert.equal(answer, 'ANSWER');

  const frames = readCalls(calls);
  // The fork inherits Full Access from its source thread; the aside must not.
  assert.deepEqual(frames.filter((frame) => frame.configId).map((frame) => [frame.configId, frame.value]), [
    ['mode', 'plan'],
    ['model', 'Seed-Code'],
  ]);
  assert.deepEqual(frames.find((frame) => frame.prompt)?.prompt, [{ type: 'text', text: 'why?' }]);
});
