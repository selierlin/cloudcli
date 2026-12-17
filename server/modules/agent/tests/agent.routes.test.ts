import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { createAgentRouter } from '../agent.routes.js';

type AgentDependencies = Parameters<typeof createAgentRouter>[0];
type AuditEvent = Parameters<AgentDependencies['audit']['record']>[0];

function createDependencies(
  overrides: Partial<AgentDependencies> = {},
): AgentDependencies {
  const unexpectedProviderCall = async (): Promise<never> => {
    throw new Error('Provider runtime should not be called');
  };

  return {
    fileSystem: {} as AgentDependencies['fileSystem'],
    crypto: nodeCrypto,
    homeDirectory: () => '/home/test',
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      AgentDependencies['spawnProcess'],
    platformMode: true,
    users: { getFirstUser: () => ({ id: 1, username: 'test-user' }) },
    apiKeys: { validateApiKey: () => undefined },
    githubTokens: { getActiveGithubToken: () => null },
    projects: { createProjectPath: () => ({ outcome: 'created' }) },
    models: {} as AgentDependencies['models'],
    sessions: {
      getSessionById: () => null,
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'app-session-1' }),
    },
    // A registry stand-in: the runtime writes straight to the audience, which
    // is all the tests above this file's registration tests need.
    runs: {
      startRun: ((input: { connection: { send(data: string): void } | null }) => ({
        // The gateway writer's shape: a runtime that feature-detects it (codex)
        // hands it objects to serialize, as the real one expects.
        writer: { isWebSocketWriter: true, send: (data: unknown) => input.connection?.send(JSON.stringify(data)), getSessionId: () => null },
        events: [],
      })) as unknown as AgentDependencies['runs']['startRun'],
      completeRunIfCurrent: () => undefined,
      isProcessing: () => false,
    },
    queryClaude: unexpectedProviderCall as AgentDependencies['queryClaude'],
    queryCursor: unexpectedProviderCall as AgentDependencies['queryCursor'],
    queryCodex: unexpectedProviderCall as AgentDependencies['queryCodex'],
    queryOpenCode: unexpectedProviderCall as AgentDependencies['queryOpenCode'],
    queryDsh: unexpectedProviderCall as AgentDependencies['queryDsh'],
    queryWorkbuddy: unexpectedProviderCall as AgentDependencies['queryWorkbuddy'],
    queryPi: unexpectedProviderCall as AgentDependencies['queryPi'],
    queryZcode: unexpectedProviderCall as AgentDependencies['queryZcode'],
    queryOmp: unexpectedProviderCall as AgentDependencies['queryOmp'],
    queryOpenclaw: unexpectedProviderCall as AgentDependencies['queryOpenclaw'],
    queryTraecli: unexpectedProviderCall as AgentDependencies['queryTraecli'],
    queryAntigravity: unexpectedProviderCall as AgentDependencies['queryAntigravity'],
    GithubClient: class {} as unknown as AgentDependencies['GithubClient'],
    audit: { record: () => undefined },
    ...overrides,
  };
}

async function withAgentServer(
  dependencies: AgentDependencies,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/agent', createAgentRouter(dependencies));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Agent route rejects missing project input before invoking provider dependencies', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Inspect this project', stream: false }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 400);
    assert.equal(body.error, 'Either githubUrl or projectPath is required');
  });
});

test('Agent route validates API keys through the injected repository', async () => {
  const receivedKeys: string[] = [];
  await withAgentServer(createDependencies({
    platformMode: false,
    apiKeys: {
      validateApiKey: (apiKey) => {
        receivedKeys.push(apiKey);
        return undefined;
      },
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'invalid-key' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run' }),
    });
    assert.equal(response.status, 401);
  });

  assert.deepEqual(receivedKeys, ['invalid-key']);
});

test('Agent route rejects GitHub lookalike hosts before cloning', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com.evil.example/owner/repo',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Invalid GitHub URL');
  });
});

test('GitHub cloning keeps credentials out of arguments and remote URL', async () => {
  const token = 'secret-token';
  let cloneArgs: readonly string[] = [];
  let cloneEnvironment: NodeJS.ProcessEnv | undefined;
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => { throw new Error('missing'); },
      mkdir: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    githubTokens: { getActiveGithubToken: () => token },
    spawnProcess: ((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      cloneArgs = args;
      cloneEnvironment = options.env;
      process.nextTick(() => child.emit('error', new Error('expected test failure')));
      return child;
    }) as unknown as AgentDependencies['spawnProcess'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        message: 'Run',
        stream: false,
      }),
    });
    assert.equal(response.status, 500);
  });

  assert.deepEqual(cloneArgs.slice(0, 5), [
    'clone', '--depth', '1', '--', 'https://github.com/owner/repo.git',
  ]);
  assert.equal(cloneArgs.length, 6);
  assert.equal(cloneArgs.join(' ').includes(token), false);
  assert.equal(cloneEnvironment?.CLOUDCLI_GITHUB_TOKEN, token);
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(cloneEnvironment?.GIT_CONFIG_VALUE_0, '');
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
});

test('Agent route reuses a matching checkout without cloning or deleting it', async () => {
  const spawnedArguments: string[][] = [];
  const removedPaths: string[] = [];
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end('https://github.com/owner/repo.git\n');
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
      rm: async (targetPath: string) => { removedPaths.push(targetPath); },
    } as unknown as AgentDependencies['fileSystem'],
    spawnProcess,
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        projectPath: '/home/test/.claude/external-projects/existing',
        message: 'Run',
        stream: false,
        cleanup: true,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.deepEqual(removedPaths, []);
});

test('Agent route starts codex on the catalog default when the request names no model', async () => {
  const codexCalls: { model?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      // `getProviderModels` resolves to a `ProviderModelsDefinition` - `OPTIONS`
      // and `DEFAULT`, with nothing wrapped around it.
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
    } as unknown as AgentDependencies['models'],
    queryCodex: (async (_prompt: string, options: { model?: string }) => {
      codexCalls.push(options);
    }) as unknown as AgentDependencies['queryCodex'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'codex',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(codexCalls.map((call) => call.model), ['catalog-default']);
});

test('Agent route forwards the requested model to ZCode', async () => {
  const zcodeCalls: Array<{ model?: string; permissionMode?: string }> = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryZcode: (async (_prompt: string, options: { model?: string; permissionMode?: string }) => {
      zcodeCalls.push(options);
    }) as unknown as AgentDependencies['queryZcode'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'zcode',
        model: 'deepseek-v4-flash',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(zcodeCalls.map((call) => call.model), ['deepseek-v4-flash']);
  assert.equal(zcodeCalls[0].permissionMode, 'bypassPermissions');
});

test('Agent route starts a fork provider on the catalog default when the request names no model', async () => {
  const workbuddyCalls: { model?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
    } as unknown as AgentDependencies['models'],
    queryWorkbuddy: (async (_prompt: string, options: { model?: string }) => {
      workbuddyCalls.push(options);
    }) as unknown as AgentDependencies['queryWorkbuddy'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'workbuddy',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(workbuddyCalls.map((call) => call.model), ['catalog-default']);
});

test('Agent route starts dsh on the catalog default model', async () => {
  const dshCalls: Record<string, unknown>[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
    } as unknown as AgentDependencies['models'],
    queryDsh: (async (_prompt: string, options: Record<string, unknown>) => {
      dshCalls.push(options);
    }) as unknown as AgentDependencies['queryDsh'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'dsh',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.equal(dshCalls.length, 1);
  assert.equal(dshCalls[0].model, 'catalog-default');
});

test('Agent route forwards an explicit dsh model and reasoning effort', async () => {
  const dshCalls: Record<string, unknown>[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
    } as unknown as AgentDependencies['models'],
    queryDsh: (async (_prompt: string, options: Record<string, unknown>) => {
      dshCalls.push(options);
    }) as unknown as AgentDependencies['queryDsh'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'dsh',
        model: 'workbuddy/deepseek-v4.1-flash',
        effort: 'high',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.equal(dshCalls.length, 1);
  assert.equal(dshCalls[0].model, 'workbuddy/deepseek-v4.1-flash');
  assert.equal(dshCalls[0].effort, 'high');
});

test('Non-streaming response joins the reply out of stream_delta frames, skipping thinking', async () => {
  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async (
      _prompt: string,
      _options: unknown,
      writer: { send(data: unknown): void },
    ) => {
      const frame = (extra: Record<string, unknown>) => writer.send({
        id: 'row-1',
        sessionId: 'app-session-1',
        timestamp: '2026-10-02T00:00:00.000Z',
        provider: 'claude',
        ...extra,
      });
      frame({ kind: 'stream_delta', streamChannel: 'thinking', content: 'reasoning trace' });
      frame({ kind: 'stream_delta', streamChannel: 'text', content: 'Hello' });
      frame({ kind: 'stream_delta', streamChannel: 'text', content: ', world' });
      frame({ kind: 'stream_end' });
      frame({ kind: 'complete', exitCode: 0 });
    }) as unknown as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { messages: Array<{ kind: string; role: string; content: string }> };

    assert.equal(response.status, 200);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].kind, 'text');
    assert.equal(body.messages[0].role, 'assistant');
    // The thinking channel must not be concatenated into the reply.
    assert.equal(body.messages[0].content, 'Hello, world');
  });
});

test('Non-streaming response finalizes one reply per stream_end and keeps full text rows', async () => {
  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async (
      _prompt: string,
      _options: unknown,
      writer: { send(data: unknown): void },
    ) => {
      const frame = (extra: Record<string, unknown>) => writer.send({
        id: 'row-1',
        sessionId: 'app-session-1',
        timestamp: '2026-10-02T00:00:00.000Z',
        provider: 'claude',
        ...extra,
      });
      // First reply, streamed.
      frame({ kind: 'stream_delta', content: 'first' });
      frame({ kind: 'stream_end' });
      // Second reply, streamed, ended.
      frame({ kind: 'stream_delta', content: 'second' });
      frame({ kind: 'stream_end' });
      // Third reply: an unstreamed full row, as Pi/WorkBuddy emit for
      // channels they did not stream.
      frame({ kind: 'text', role: 'assistant', content: 'third' });
      frame({ kind: 'complete', exitCode: 0 });
    }) as unknown as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { messages: Array<{ content: string }> };

    assert.equal(response.status, 200);
    assert.deepEqual(body.messages.map((message) => message.content), ['first', 'second', 'third']);
  });
});

// This file is checked by tsc (unlike agent.routes.ts, which is @ts-nocheck), so
// these cases are the only compile-time proof that the recorded event shape is
// right; they also assert the fields explicitly, since a silent typo in the
// route would otherwise be invisible.
test('Agent route audits a missing API key without recording the request as a user', async () => {
  const events: AuditEvent[] = [];
  await withAgentServer(createDependencies({
    platformMode: false,
    audit: { record: (event) => { events.push(event); } },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'probe/1.0' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run' }),
    });
    assert.equal(response.status, 401);
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'agent_auth_failure');
  assert.equal(events[0].userId, null);
  assert.equal(events[0].username, null);
  assert.equal(typeof events[0].ip, 'string');
  assert.equal(events[0].userAgent, 'probe/1.0');
});

test('Agent route audits an invalid API key without leaking the key', async () => {
  const events: AuditEvent[] = [];
  await withAgentServer(createDependencies({
    platformMode: false,
    audit: { record: (event) => { events.push(event); } },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'invalid-key', 'user-agent': 'probe/1.0' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run' }),
    });
    assert.equal(response.status, 401);
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'agent_auth_failure');
  assert.equal(events[0].userAgent, 'probe/1.0');
  // The attempted key is a secret; no fragment of it may reach the audit trail (D20).
  assert.equal(JSON.stringify(events[0]).includes('invalid-key'), false);
});

test('Agent route does not audit in platform mode', async () => {
  const events: AuditEvent[] = [];
  await withAgentServer(createDependencies({
    platformMode: true,
    audit: { record: (event) => { events.push(event); } },
  }), async (baseUrl) => {
    // No project/github input: rejected before any provider work, after auth.
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Inspect this project', stream: false }),
    });
    assert.notEqual(response.status, 401);
  });

  assert.equal(events.length, 0);
});

test('Agent route still returns 401 when the audit sink throws', async () => {
  await withAgentServer(createDependencies({
    platformMode: false,
    audit: { record: () => { throw new Error('sink unavailable'); } },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run' }),
    });
    assert.equal(response.status, 401);
  });
});

/**
 * Runs one Agent request with no `model` against stub catalogs and returns the
 * model each provider runtime was started with, plus the catalogs read.
 */
async function runWithoutModel(
  provider: 'claude' | 'cursor',
  catalogs: Record<string, { OPTIONS: { value: string; isCustom?: boolean }[]; DEFAULT: string; CUSTOM_MODELS_ONLY?: boolean }>,
  requestedModel?: string,
): Promise<{ models: (string | undefined)[]; catalogReads: string[] }> {
  const models: (string | undefined)[] = [];
  const catalogReads: string[] = [];
  const recordModel = (async (_prompt: string, options: { model?: string }) => {
    models.push(options.model);
  }) as unknown as AgentDependencies['queryClaude'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        return catalogs[catalogProvider];
      },
    } as unknown as AgentDependencies['models'],
    queryClaude: recordModel,
    queryCursor: recordModel,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider,
        stream: false,
        ...(requestedModel ? { model: requestedModel } : {}),
      }),
    });
    assert.equal(response.status, 200);
  });

  return { models, catalogReads };
}

async function startClaudeRunWith(extraBody: Record<string, unknown>): Promise<{ unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }> {
  const runOptions: { unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }[] = [];
  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [{ value: 'sonnet' }], DEFAULT: 'sonnet' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async (_prompt: string, options: { unattended?: boolean }) => {
      runOptions.push(options);
    }) as unknown as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', provider: 'claude', stream: false, ...extraBody }),
    });
    assert.equal(response.status, 200);
  });

  assert.equal(runOptions.length, 1);
  return runOptions[0];
}

test('Agent route marks a Claude run unattended by default, as no person can answer an MCP server there', async () => {
  assert.equal((await startClaudeRunWith({})).unattended, true);
});

test('Agent route runs Claude attended when the caller says a person is watching', async () => {
  const attended = await startClaudeRunWith({ unattended: false });
  assert.equal(attended.unattended, false);
  // The runtime test pins that onElicitation survives this mode.
  assert.equal(attended.permissionMode, 'bypassPermissions');
  // curl -d sends every field as a string, as it does for stream and cleanup.
  assert.equal((await startClaudeRunWith({ unattended: 'false' })).unattended, false);
});

test('Agent route keeps a Claude run unattended for any value other than false', async () => {
  // Waiting on a form nobody sees holds the run, so a malformed value keeps the declining default.
  for (const value of [true, 'true', 'no', 0, null]) {
    assert.equal((await startClaudeRunWith({ unattended: value })).unattended, true, `unattended: ${JSON.stringify(value)}`);
  }
});

test('Agent route starts Claude and Cursor on the first custom model while only custom models are listed', async () => {
  // What the Providers service returns with "Use only my models" on.
  const customOnly = (value: string) => ({
    OPTIONS: [{ value, isCustom: true }, { value: `${value}-mini`, isCustom: true }],
    DEFAULT: value,
    CUSTOM_MODELS_ONLY: true,
  });
  const catalogs = { claude: customOnly('gateway/claude'), cursor: customOnly('gateway/cursor') };

  assert.deepEqual(await runWithoutModel('claude', catalogs), {
    models: ['gateway/claude'],
    catalogReads: ['claude'],
  });
  assert.deepEqual(await runWithoutModel('cursor', catalogs), {
    models: ['gateway/cursor'],
    catalogReads: ['cursor'],
  });
  // A model named in the request still wins.
  assert.deepEqual((await runWithoutModel('claude', catalogs, 'opus')).models, ['opus']);
  assert.deepEqual((await runWithoutModel('cursor', catalogs, 'gpt-5')).models, ['gpt-5']);
});

test('Agent route starts Claude on its built-in default and leaves Cursor to its CLI while built-in models are listed', async () => {
  const catalogs = {
    claude: {
      OPTIONS: [{ value: 'default', isCustom: false }, { value: 'gateway/claude', isCustom: true }],
      DEFAULT: 'default',
      CUSTOM_MODELS_ONLY: false,
    },
    cursor: {
      OPTIONS: [{ value: 'auto', isCustom: false }, { value: 'gateway/cursor', isCustom: true }],
      DEFAULT: 'auto',
      CUSTOM_MODELS_ONLY: false,
    },
  };

  // Claude's built-in DEFAULT is what its runtime falls back to anyway.
  assert.deepEqual((await runWithoutModel('claude', catalogs)).models, ['default']);
  // Cursor leaves the choice to its CLI, as before.
  assert.deepEqual((await runWithoutModel('cursor', catalogs)).models, [undefined]);

  // The flag on with no custom models lists the built-ins, so Cursor still
  // leaves the choice to its CLI.
  const flagWithoutCustomModels = {
    ...catalogs,
    cursor: { OPTIONS: [{ value: 'auto', isCustom: false }], DEFAULT: 'auto', CUSTOM_MODELS_ONLY: true },
  };
  assert.deepEqual((await runWithoutModel('cursor', flagWithoutCustomModels)).models, [undefined]);
});

test('Agent route reads no model catalog for a continued session of an unregistered provider', async () => {
  // A legacy row (e.g. 'gemini', removed in #964) has no catalog: the
  // Providers service throws "Unsupported provider" for it. Continuing such a
  // session runs no provider runtime, as before, instead of failing on the
  // catalog read.
  const catalogReads: string[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        throw new Error(`Unsupported provider "${catalogProvider}"`);
      },
    } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: () => ({
        session_id: 'legacy-session',
        provider: 'gemini',
        provider_session_id: null,
        project_path: '/home/test/project',
      }),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => { throw new Error('a continued session must not create a row'); },
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        sessionId: 'legacy-session',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(catalogReads, []);
});

test('Agent route keeps bypassing permissions when the request names no permissionMode', async () => {
  assert.equal((await startClaudeRunWith({})).permissionMode, 'bypassPermissions');
});

test('Agent route passes an allowed permissionMode to the Claude runtime', async () => {
  for (const mode of ['default', 'acceptEdits', 'plan']) {
    assert.equal((await startClaudeRunWith({ permissionMode: mode })).permissionMode, mode);
  }
});

test('Agent route maps permissionMode per provider and rejects modes a provider cannot honour', async () => {
  const codexModes: (string | undefined)[] = [];
  const dependencies = createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: { getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'm' }) } as unknown as AgentDependencies['models'],
    queryCodex: (async (_prompt: string, options: { permissionMode?: string }) => {
      codexModes.push(options.permissionMode);
    }) as unknown as AgentDependencies['queryCodex'],
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const post = (body: Record<string, unknown>) => fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', stream: false, ...body }),
    });
    assert.equal((await post({ provider: 'codex', permissionMode: 'acceptEdits' })).status, 200);
    // Codex `default` is refused: the Codex runtime cannot surface approval requests, so none could be answered.
    for (const [provider, permissionMode] of [['codex', 'default'], ['codex', 'plan'], ['cursor', 'default'], ['claude', 'yolo'], ['claude', 42]]) {
      const response = await post({ provider, permissionMode });
      assert.equal(response.status, 400, `${provider}/${String(permissionMode)}`);
      assert.match(((await response.json()) as { error: string }).error, /permissionMode must be one of/);
    }
  });
  assert.deepEqual(codexModes, ['acceptEdits']);
});

test('Agent route runs TRAE CLI with auto permissions unless Full Access is requested', async () => {
  const traecliModes: (string | undefined)[] = [];
  const traecliUnattended: (boolean | undefined)[] = [];
  const dependencies = createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: { getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'm' }) } as unknown as AgentDependencies['models'],
    queryTraecli: (async (_prompt: string, options: { permissionMode?: string; unattended?: boolean }) => {
      traecliModes.push(options.permissionMode);
      traecliUnattended.push(options.unattended);
    }) as unknown as AgentDependencies['queryTraecli'],
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const post = (body: Record<string, unknown>) => fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', stream: false, ...body }),
    });
    assert.equal((await post({ provider: 'traecli' })).status, 200);
    assert.equal((await post({ provider: 'traecli', permissionMode: 'default' })).status, 200);
    // Full Access disables the sandbox and approval prompts, which is valid for
    // an unattended run that must write outside the workspace.
    assert.equal((await post({ provider: 'traecli', permissionMode: 'bypassPermissions' })).status, 200);
    assert.equal((await post({ provider: 'traecli', permissionMode: 'plan' })).status, 200);
  });
  assert.deepEqual(traecliModes, ['auto', 'default', 'bypassPermissions', 'plan']);
  // An Agent API caller defaults to unattended, so the runtime must decline an
  // approval request it raises in `default`/`plan` instead of waiting forever.
  assert.deepEqual(traecliUnattended, [true, true, true, true]);
});

test('Agent capabilities list the permission modes per provider behind the same API key check', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const body = await (await fetch(`${baseUrl}/api/agent/capabilities`)).json() as { permissionModes: Record<string, string[]> };
    assert.deepEqual(body.permissionModes.cursor, ['bypassPermissions']);
    assert.deepEqual(body.permissionModes.codex, ['bypassPermissions', 'acceptEdits']);
    assert.deepEqual(body.permissionModes.traecli, ['auto', 'default', 'bypassPermissions', 'plan']);
    assert.ok(body.permissionModes.claude.includes('acceptEdits'));
  });
  await withAgentServer(createDependencies({ platformMode: false }), async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/agent/capabilities`)).status, 401);
  });
});

test('Agent session status reports whether a run is in progress without starting one', async () => {
  const row = { session_id: 'app-1', provider_session_id: 'prov-1', provider: 'codex', project_path: '/p' };
  let processing = true;
  const dependencies = createDependencies({
    sessions: {
      getSessionById: (id: string) => (id === 'app-1' ? row : null),
      getSessionByProviderSessionId: (id: string) => (id === 'prov-1' ? row : null),
      createAppSession: () => { throw new Error('must not create'); },
    } as unknown as AgentDependencies['sessions'],
    runs: {
      ...createDependencies().runs,
      startRun: (() => { throw new Error('must not start'); }) as unknown as AgentDependencies['runs']['startRun'],
      isProcessing: () => processing,
    },
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const byProvider = await (await fetch(`${baseUrl}/api/agent/sessions/prov-1`)).json() as Record<string, unknown>;
    assert.deepEqual(byProvider, { sessionId: 'app-1', providerSessionId: 'prov-1', provider: 'codex', processing: true });
    processing = false;
    assert.equal(((await (await fetch(`${baseUrl}/api/agent/sessions/app-1`)).json()) as { processing: boolean }).processing, false);
    assert.equal((await fetch(`${baseUrl}/api/agent/sessions/nope`)).status, 404);
  });
});

test('Agent route enforces an explicitly requested Claude mode and leaves the implicit default as before', async () => {
  const explicit = await startClaudeRunWith({ permissionMode: 'default' });
  assert.equal(explicit.permissionMode, 'default');
  assert.equal(explicit.enforcePermissionMode, true);
  const implicit = await startClaudeRunWith({});
  assert.equal(implicit.permissionMode, 'bypassPermissions');
  assert.equal(implicit.enforcePermissionMode, false);
});
