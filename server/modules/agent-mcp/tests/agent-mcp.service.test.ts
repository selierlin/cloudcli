import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  AgentMcpDetachedTurnInput,
  AgentMcpRunSnapshot,
  AgentMcpSessionRow,
  CliVersionProbe,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { withAgentMcpDelegatedChildPrompt } from '@/shared/index.js';
import { AppError, getAssistantMessagesFromEvents } from '@/shared/utils.js';

import {
  AGENT_MCP_PERMISSION_POLICIES,
  createAgentMcpService,
  type AgentMcpServiceDependencies,
} from '../agent-mcp.service.js';

type SettleInput = {
  exitCode?: number;
  lastError?: string | null;
  events?: unknown[];
  aborted?: boolean;
};

type HarnessOverrides = Partial<AgentMcpServiceDependencies> & {
  installed?: Record<string, CliVersionProbe>;
  existingDirectories?: string[];
  defaultModel?: string;
  modelOptions?: Record<string, ProviderModelOption[]>;
  historyPages?: Array<{ messages: readonly unknown[]; hasMore: boolean }>;
  parentSessionError?: string;
};

function isAgentMcpError(error: unknown, code: string): error is AppError {
  return error instanceof AppError && error.code === code;
}

function createHarness(overrides: HarnessOverrides = {}) {
  const runs = new Map<string, AgentMcpRunSnapshot>();
  const sessions = new Map<string, AgentMcpSessionRow>();
  const listeners = new Set<(appSessionId: string) => void>();
  const turnResolvers = new Map<string, () => void>();
  const installedProbes = new Map<string, CliVersionProbe>(Object.entries(overrides.installed ?? {}));
  const installedCalls: string[] = [];
  const createdSessions: Array<{ sessionId: string; provider: string; projectPath: string; message: string }> = [];
  const renamed: Array<{ sessionId: string; summary: string }> = [];
  const parentLinks: Array<{ sessionId: string; parentSessionId: string | null }> = [];
  const deleted: Array<{ sessionId: string; options: unknown }> = [];
  const upserts: Array<{ sessionId: string; change: string }> = [];
  const removed: string[] = [];
  const detachedTurns: AgentMcpDetachedTurnInput[] = [];
  const modelCalls: string[] = [];
  const historyCalls: Array<{ sessionId: string; options: unknown }> = [];
  const config = new Map<string, string>();
  const catalogCalls: Array<{ method: string; draft?: unknown }> = [];
  const historyPages = overrides.historyPages ?? [];
  const existingDirectories = new Set(overrides.existingDirectories ?? [
    '/projects/demo',
    '/projects/other',
    '/home/test/project',
  ]);
  let nextId = 0;
  const state = {
    replayGap: false,
    hasRuntime: true,
  };

  const settle = (sessionId: string, input: SettleInput = {}) => {
    const run = runs.get(sessionId);
    if (!run) {
      throw new Error(`No fake run for ${sessionId}`);
    }
    const events = (input.events ?? []).map((event) => event);
    if (input.aborted) {
      events.push({ kind: 'complete', aborted: true });
    }
    runs.set(sessionId, {
      status: 'completed',
      exitCode: input.exitCode ?? 0,
      lastError: input.lastError ?? null,
      events,
    });
    for (const listener of [...listeners]) {
      listener(sessionId);
    }
    const resolveTurn = turnResolvers.get(sessionId);
    turnResolvers.delete(sessionId);
    resolveTurn?.();
  };

  const baseDependencies: AgentMcpServiceDependencies = {
    fileSystem: {
      stat: async (filePath: string) => {
        if (!existingDirectories.has(filePath)) {
          throw new Error('ENOENT');
        }
        return { isDirectory: () => true };
      },
      existsSync: () => false,
    },
    moduleDirectory: '/fake/modules/agent-mcp',
    homeDirectory: () => '/home/test',
    environment: {},
    appConfig: {
      get: (key) => config.get(key) ?? null,
      set: (key, value) => { config.set(key, value); },
    },
    providerRegistry: {
      resolveProvider: (provider: string) => ({
        auth: {
          checkInstalled: () => {
            installedCalls.push(provider);
            return installedProbes.get(provider) ?? { installed: true, exitCode: 0, version: '1.2.3' };
          },
        },
      }),
    },
    models: {
      getProviderModels: async (provider): Promise<ProviderModelsDefinition> => {
        modelCalls.push(provider);
        return {
          OPTIONS: overrides.modelOptions?.[provider] ?? [],
          DEFAULT: overrides.defaultModel ?? `${provider}-default`,
        };
      },
    },
    sessions: {
      getSessionById: (sessionId) => sessions.get(sessionId) ?? null,
      getSessionByProviderSessionId: (providerSessionId) =>
        [...sessions.values()].find((session) => session.provider_session_id === providerSessionId) ?? null,
      createAppSession: (provider, projectPath, initialMessage) => {
        nextId += 1;
        const sessionId = `app-${nextId}`;
        sessions.set(sessionId, {
          session_id: sessionId,
          provider,
          provider_session_id: null,
          project_path: projectPath,
          model: null,
          effort: null,
          permission_mode: null,
        });
        createdSessions.push({ sessionId, provider, projectPath, message: initialMessage });
        return { sessionId };
      },
      renameSessionById: (sessionId, summary) => {
        renamed.push({ sessionId, summary });
        return { sessionId, summary };
      },
      setSessionParent: async (sessionId, parentSessionId) => {
        parentLinks.push({ sessionId, parentSessionId });
        if (overrides.parentSessionError) {
          throw new Error(overrides.parentSessionError);
        }
        return { sessionId, parentSessionId };
      },
      deleteOrArchiveSessionById: async (sessionId, options) => {
        deleted.push({ sessionId, options });
        sessions.delete(sessionId);
        return { sessionId, action: 'deleted', deletedFromDisk: false };
      },
      fetchHistory: async (sessionId, options) => {
        historyCalls.push({ sessionId, options });
        const pageIndex = Math.floor((options.offset ?? 0) / (options.limit ?? 50));
        return historyPages[pageIndex] ?? { messages: [], hasMore: false };
      },
    },
    runs: {
      getRun: (appSessionId) => runs.get(appSessionId),
      isProcessing: (appSessionId) => runs.get(appSessionId)?.status === 'running',
      hasReplayGap: () => state.replayGap,
    },
    onRunSettled: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    hasRuntime: () => state.hasRuntime,
    runDetachedTurn: async (input) => {
      detachedTurns.push(input);
      const session = sessions.get(input.sessionId);
      if (!session) {
        return { started: false, error: 'missing session' };
      }
      if (runs.get(input.sessionId)?.status === 'running') {
        return { started: false, error: 'already running' };
      }
      // Mirror dispatchRun's synchronous registration and recordSessionSelection.
      runs.set(input.sessionId, {
        status: 'running',
        exitCode: null,
        lastError: null,
        events: [],
      });
      session.model = input.options.model ?? session.model ?? null;
      session.effort = input.options.effort ?? session.effort ?? null;
      session.permission_mode = input.options.permissionMode;
      return await new Promise<{ started: boolean; error: string | null }>((resolve) => {
        turnResolvers.set(input.sessionId, () => resolve({ started: true, error: null }));
      });
    },
    broadcastSessionUpserted: async (sessionId, change) => {
      upserts.push({ sessionId, change });
    },
    broadcastSessionRemoved: (sessionId) => {
      removed.push(sessionId);
    },
    mcpCatalogService: {
      upsertManagedEntry: async (draft) => {
        catalogCalls.push({ method: 'upsert', draft });
        return draft;
      },
      resyncCatalogToProviders: async () => {
        catalogCalls.push({ method: 'resync' });
        return { outcomes: [] };
      },
    },
    getDefaultUserId: () => 7,
    maxConcurrent: 4,
    maxSpawnTotal: 100,
    installedCacheTtlMs: 30_000,
  };

  const dependencies: AgentMcpServiceDependencies = {
    ...baseDependencies,
    ...overrides,
  };
  const service = createAgentMcpService(dependencies);

  return {
    service,
    dependencies,
    state,
    createHarnessData: {
      sessions,
      runs,
      installedCalls,
      createdSessions,
      renamed,
      parentLinks,
      deleted,
      upserts,
      removed,
      detachedTurns,
      modelCalls,
      historyCalls,
      config,
      catalogCalls,
    },
    settle,
    dispose: () => service.dispose(),
  };
}

async function expectRejection(
  operation: () => Promise<unknown>,
  code: string,
): Promise<AppError> {
  try {
    await operation();
  } catch (error) {
    assert.ok(isAgentMcpError(error, code), `expected ${code}, got ${String(error)}`);
    return error;
  }
  assert.fail(`expected rejection with ${code}`);
}

test('listProviders returns all 12 providers with effective MCP modes and caches installation probes', async () => {
  const harness = createHarness({
    installed: {
      claude: { installed: true, exitCode: 0, version: '2.0.0' },
      codex: { installed: false, exitCode: 1, version: null },
    },
  });
  try {
    const result = await harness.service.listProviders();
    assert.equal(result.providers.length, 12);
    assert.deepEqual(
      result.providers.map((provider) => provider.id),
      ['claude', 'cursor', 'codex', 'opencode', 'dsh', 'workbuddy', 'pi', 'zcode', 'omp', 'openclaw', 'traecli', 'antigravity'],
    );
    const byId = new Map(result.providers.map((provider) => [provider.id, provider]));
    assert.deepEqual(byId.get('claude')?.permissionModes, ['acceptEdits', 'bypassPermissions']);
    assert.equal(byId.get('claude')?.defaultPermissionMode, 'acceptEdits');
    assert.equal(byId.get('claude')?.version, '2.0.0');
    assert.equal(byId.get('codex')?.installed, false);
    assert.equal(byId.get('codex')?.version, null);
    assert.deepEqual(byId.get('pi')?.permissionModes, ['readonly', 'bypassPermissions']);
    assert.equal(byId.get('pi')?.defaultPermissionMode, 'readonly');
    assert.equal(byId.get('omp')?.defaultPermissionMode, 'readonly');
    assert.equal(byId.get('dsh')?.defaultPermissionMode, 'auto');
    assert.equal(byId.get('workbuddy')?.defaultPermissionMode, 'auto');
    assert.equal(byId.get('zcode')?.defaultPermissionMode, 'acceptEdits');
    assert.deepEqual(byId.get('antigravity')?.permissionModes, ['auto']);
    assert.deepEqual(byId.get('cursor')?.permissionModes, ['bypassPermissions']);
    assert.equal(Object.keys(AGENT_MCP_PERMISSION_POLICIES).length, 12);
    assert.equal(harness.createHarnessData.installedCalls.length, 12);

    await harness.service.listProviders();
    assert.equal(harness.createHarnessData.installedCalls.length, 12, 'second list uses the 30s cache');
    assert.equal(harness.createHarnessData.modelCalls.length, 0, 'unfiltered list does not load model catalogs');
  } finally {
    harness.dispose();
  }
});

test('listProviders with provider returns only that provider with catalog defaultModel and deduplicated model ids', async () => {
  const harness = createHarness({
    installed: {
      codex: { installed: true, exitCode: 0, version: '0.155.1' },
    },
    defaultModel: 'gpt-6.3-astra',
    modelOptions: {
      codex: [
        { value: 'gpt-6.3-astra', label: 'Astra' },
        { value: ' gpt-6.3-mini ', label: 'Mini' },
        { value: 'gpt-6.3-astra', label: 'Duplicate' },
        { value: '   ', label: 'Blank' },
      ],
    },
  });
  try {
    const result = await harness.service.listProviders({ provider: 'codex' });
    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0]?.id, 'codex');
    assert.equal(result.providers[0]?.installed, true);
    assert.equal(result.providers[0]?.defaultModel, 'gpt-6.3-astra');
    assert.deepEqual(result.providers[0]?.models, ['gpt-6.3-astra', 'gpt-6.3-mini']);
    assert.deepEqual(harness.createHarnessData.modelCalls, ['codex']);

    await expectRejection(
      () => harness.service.listProviders({ provider: 'missing' }),
      'PROVIDER_NOT_FOUND',
    );

    harness.dependencies.models = {
      getProviderModels: async () => {
        throw new Error('catalog broken');
      },
    };
    const error = await expectRejection(
      () => harness.service.listProviders({ provider: 'codex' }),
      'MODEL_CATALOG_FAILED',
    );
    assert.match(error.message, /catalog broken/);
    assert.equal((error.details as Record<string, unknown>).provider, 'codex');
  } finally {
    harness.dispose();
  }
});

test('spawn validates provider, installation, permission mode, and projectPath', async () => {
  const harness = createHarness({
    installed: {
      cursor: { installed: false, exitCode: 1, version: null },
    },
  });
  try {
    await expectRejection(
      () => harness.service.spawn({ message: 'hi', projectPath: '/projects/demo', provider: 'missing' }),
      'PROVIDER_NOT_FOUND',
    );
    await expectRejection(
      () => harness.service.spawn({ message: 'hi', projectPath: '/projects/demo', provider: 'cursor' }),
      'PROVIDER_NOT_INSTALLED',
    );
    await expectRejection(
      () => harness.service.spawn({ message: 'hi', projectPath: '/projects/demo', provider: 'claude', permissionMode: 'plan' }),
      'PERMISSION_MODE_NOT_ALLOWED',
    );
    await expectRejection(
      () => harness.service.spawn({ message: 'hi', projectPath: '/projects/demo', provider: 'dsh', permissionMode: 'bypassPermissions' }),
      'PERMISSION_MODE_NOT_ALLOWED',
    );
    for (const projectPath of ['/', '~', '/home/test', '/does/not/exist', undefined]) {
      await expectRejection(
        () => harness.service.spawn({ message: 'hi', projectPath, provider: 'claude' }),
        'PROJECT_NOT_FOUND',
      );
    }
    assert.equal(harness.createHarnessData.createdSessions.length, 0);
    assert.equal(harness.createHarnessData.detachedTurns.length, 0);
  } finally {
    harness.dispose();
  }
});

test('spawn creates, renames, broadcasts, resolves defaults, and passes an explicit non-empty permissionMode', async () => {
  const harness = createHarness();
  try {
    const result = await harness.service.spawn({
      message: '  inspect the code  ',
      projectPath: '/projects/demo/',
      provider: 'claude',
      name: 'Reviewer',
      effort: 'high',
    });
    assert.equal(result.sessionId, 'app-1');
    assert.equal(result.provider, 'claude');
    assert.equal(result.projectPath, '/projects/demo');
    assert.equal(result.permissionMode, 'acceptEdits');
    assert.equal(result.model, 'claude-default');
    assert.equal(result.status, 'running');
    assert.match(result.hint ?? '', /agent_wait/);

    const data = harness.createHarnessData;
    assert.deepEqual(data.createdSessions, [{
      sessionId: 'app-1',
      provider: 'claude',
      projectPath: '/projects/demo',
      message: 'inspect the code',
    }]);
    assert.deepEqual(data.renamed, [{ sessionId: 'app-1', summary: 'Reviewer' }]);
    assert.deepEqual(data.upserts, [{ sessionId: 'app-1', change: 'metadata' }]);
    assert.equal(data.detachedTurns.length, 1);
    const turn = data.detachedTurns[0];
    assert.equal(turn.sessionId, 'app-1');
    assert.equal(turn.userId, 7);
    assert.equal(turn.content, withAgentMcpDelegatedChildPrompt('inspect the code'));
    assert.equal(turn.unattended, true);
    assert.deepEqual(turn.options, {
      permissionMode: 'acceptEdits',
      model: 'claude-default',
      effort: 'high',
    });
    assert.equal(data.sessions.get('app-1')?.permission_mode, 'acceptEdits');
    assert.equal(data.sessions.get('app-1')?.model, 'claude-default');
    assert.equal(data.parentLinks.length, 0);
    assert.equal('parentSessionId' in result, false);
  } finally {
    harness.dispose();
  }
});

test('spawn files the new child under the calling session when parentSessionId is supplied', async () => {
  const harness = createHarness();
  try {
    const result = await harness.service.spawn(
      { message: 'child work', projectPath: '/projects/demo', provider: 'claude' },
      { parentSessionId: '  parent-app  ' },
    );
    assert.equal(result.sessionId, 'app-1');
    assert.equal(result.parentSessionId, 'parent-app');
    assert.doesNotMatch(result.hint ?? '', /top-level/);
    assert.deepEqual(harness.createHarnessData.parentLinks, [
      { sessionId: 'app-1', parentSessionId: 'parent-app' },
    ]);
    assert.equal(harness.createHarnessData.detachedTurns.length, 1);
  } finally {
    harness.dispose();
  }
});

test('spawn stays successful and reports a null parent when parent filing fails', async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const harness = createHarness({ parentSessionError: 'Session "parent-other-project" was not found.' });
  try {
    const result = await harness.service.spawn(
      { message: 'child work', projectPath: '/projects/demo', provider: 'claude' },
      { parentSessionId: 'parent-other-project' },
    );
    assert.equal(result.sessionId, 'app-1');
    assert.equal(result.status, 'running');
    assert.equal(result.parentSessionId, null);
    assert.match(result.hint ?? '', /agent_wait/);
    assert.match(result.hint ?? '', /top-level/);
    assert.deepEqual(harness.createHarnessData.parentLinks, [
      { sessionId: 'app-1', parentSessionId: 'parent-other-project' },
    ]);
    assert.ok(warnings.some((line) => line.includes('Could not file session app-1 under parent-other-project')));
  } finally {
    console.warn = originalWarn;
    harness.dispose();
  }
});

test('spawn ignores a blank parentSessionId without calling setSessionParent', async () => {
  const harness = createHarness();
  try {
    const result = await harness.service.spawn(
      { message: 'child work', projectPath: '/projects/demo', provider: 'claude' },
      { parentSessionId: '   ' },
    );
    assert.equal(result.parentSessionId, null);
    assert.doesNotMatch(result.hint ?? '', /top-level/);
    assert.equal(harness.createHarnessData.parentLinks.length, 0);
    assert.equal(harness.createHarnessData.detachedTurns.length, 1);
  } finally {
    harness.dispose();
  }
});

test('spawn uses provider-specific conservative defaults and only renames when name is passed', async () => {
  const harness = createHarness({ maxConcurrent: 10, maxSpawnTotal: 100 });
  try {
    const expectations: Array<[string, string]> = [
      ['pi', 'readonly'],
      ['omp', 'readonly'],
      ['zcode', 'acceptEdits'],
      ['workbuddy', 'auto'],
      ['traecli', 'auto'],
      ['dsh', 'auto'],
      ['codex', 'acceptEdits'],
      ['antigravity', 'auto'],
      ['cursor', 'bypassPermissions'],
    ];
    for (const [provider, expectedMode] of expectations) {
      const result = await harness.service.spawn({
        message: `run ${provider}`,
        projectPath: '/projects/demo',
        provider,
      });
      assert.equal(result.permissionMode, expectedMode);
    }
    assert.equal(harness.createHarnessData.renamed.length, 0);
    assert.equal(harness.createHarnessData.detachedTurns.length, expectations.length);
    for (const turn of harness.createHarnessData.detachedTurns) {
      assert.ok(turn.options.permissionMode.length > 0);
    }
  } finally {
    harness.dispose();
  }
});

test('spawn treats a never-started run as SPAWN_FAILED, deletes the new session, broadcasts removal, and releases the slot', async () => {
  let calls = 0;
  const harness = createHarness({
    maxConcurrent: 1,
    maxSpawnTotal: 2,
    runDetachedTurn: async () => {
      calls += 1;
      return { started: false, error: 'provider exploded' };
    },
  });
  try {
    const error = await expectRejection(
      () => harness.service.spawn({ message: 'hi', projectPath: '/projects/demo' }),
      'SPAWN_FAILED',
    );
    assert.match(error.message, /provider exploded/);
    assert.equal((error.details as Record<string, unknown>).errorCode, 'RUN_FAILED');
    assert.equal(calls, 1);
    assert.deepEqual(harness.createHarnessData.deleted.map((item) => item.sessionId), ['app-1']);
    assert.deepEqual(harness.createHarnessData.removed, ['app-1']);
    assert.equal(harness.createHarnessData.sessions.has('app-1'), false);

    // The concurrency slot was released, so another spawn attempt is admitted.
    await expectRejection(
      () => harness.service.spawn({ message: 'again', projectPath: '/projects/demo' }),
      'SPAWN_FAILED',
    );
    assert.equal(calls, 2);
  } finally {
    harness.dispose();
  }
});

test('spawn SPAWN_FAILED classifies a model_not_found start failure', async () => {
  const harness = createHarness({
    runDetachedTurn: async () => ({
      started: false,
      error: "ChatGPT: The 'gpt-6.3' model is not supported when using Codex with a ChatGPT account. (HTTP 400, model_not_found)",
    }),
  });
  try {
    const error = await expectRejection(
      () => harness.service.spawn({ message: 'hi', projectPath: '/projects/demo', provider: 'codex' }),
      'SPAWN_FAILED',
    );
    const details = error.details as Record<string, unknown>;
    assert.equal(details.errorCode, 'MODEL_NOT_FOUND');
    assert.equal(details.retryable, false);
    assert.match(String(details.hint), /agent_list_providers/);
  } finally {
    harness.dispose();
  }
});

test('spawn enforces concurrency and spawn-total limits and releases concurrency when a run settles', async () => {
  const harness = createHarness({ maxConcurrent: 2, maxSpawnTotal: 3 });
  try {
    const first = await harness.service.spawn({ message: 'a', projectPath: '/projects/demo' });
    const second = await harness.service.spawn({ message: 'b', projectPath: '/projects/demo' });
    const busy = await expectRejection(
      () => harness.service.spawn({ message: 'c', projectPath: '/projects/demo' }),
      'CONCURRENCY_LIMIT',
    );
    assert.match(String((busy.details as Record<string, unknown>).hint), /slot/);

    harness.settle(first.sessionId, { exitCode: 0 });
    const third = await harness.service.spawn({ message: 'c', projectPath: '/projects/demo' });
    assert.equal(third.status, 'running');
    harness.settle(second.sessionId, { exitCode: 0 });
    const cap = await expectRejection(
      () => harness.service.spawn({ message: 'd', projectPath: '/projects/demo' }),
      'SPAWN_TOTAL_LIMIT',
    );
    assert.match(String((cap.details as Record<string, unknown>).hint), /daemon.*bridges.*agent_continue/);
  } finally {
    harness.dispose();
  }
});

test('spawn returns terminal status when the run settles before confirmation', async () => {
  const runs = new Map<string, AgentMcpRunSnapshot>();
  const session = {
    session_id: 'app-fast',
    provider: 'claude',
    provider_session_id: null,
    project_path: '/projects/demo',
    model: null,
    effort: null,
    permission_mode: null,
  };
  const harness = createHarness({
    runDetachedTurn: async () => {
      runs.set('app-fast', {
        status: 'completed',
        exitCode: 0,
        lastError: null,
        events: [{ kind: 'text', role: 'assistant', content: 'fast done' }],
      });
      return { started: true, error: null };
    },
    runs: {
      getRun: (id) => runs.get(id),
      isProcessing: (id) => runs.get(id)?.status === 'running',
      hasReplayGap: () => false,
    },
  });
  try {
    harness.createHarnessData.sessions.set('app-fast', session);
    // Force the newly created session id to match the pre-seeded run.
    harness.dependencies.sessions.createAppSession = () => {
      harness.createHarnessData.sessions.set('app-fast', session);
      return { sessionId: 'app-fast' };
    };
    const result = await harness.service.spawn({ message: 'hi', projectPath: '/projects/demo' });
    assert.equal(result.status, 'completed');
  } finally {
    harness.dispose();
  }
});

test('spawn returns errorCode and retryable when the run settles as failed before confirmation', async () => {
  const runs = new Map<string, AgentMcpRunSnapshot>();
  const session = {
    session_id: 'app-fast',
    provider: 'codex',
    provider_session_id: null,
    project_path: '/projects/demo',
    model: null,
    effort: null,
    permission_mode: null,
  };
  const harness = createHarness({
    runDetachedTurn: async () => {
      runs.set('app-fast', {
        status: 'completed',
        exitCode: 1,
        lastError: "ChatGPT: The 'gpt-6.3' model is not supported when using Codex with a ChatGPT account. (HTTP 400, model_not_found)",
        events: [],
      });
      return { started: true, error: null };
    },
    runs: {
      getRun: (id) => runs.get(id),
      isProcessing: (id) => runs.get(id)?.status === 'running',
      hasReplayGap: () => false,
    },
  });
  try {
    harness.createHarnessData.sessions.set('app-fast', session);
    harness.dependencies.sessions.createAppSession = () => {
      harness.createHarnessData.sessions.set('app-fast', session);
      return { sessionId: 'app-fast' };
    };
    const result = await harness.service.spawn({
      message: 'hi',
      projectPath: '/projects/demo',
      provider: 'codex',
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'MODEL_NOT_FOUND');
    assert.equal(result.retryable, false);
    assert.match(result.hint ?? '', /agent_list_providers/);
  } finally {
    harness.dispose();
  }
});

test('wait resolves provider-native ids, returns running on timeoutMs=0 and timeout, and classifies terminal states', async () => {
  const harness = createHarness();
  try {
    const spawn = await harness.service.spawn({ message: 'start', projectPath: '/projects/demo' });
    harness.createHarnessData.sessions.get(spawn.sessionId)!.provider_session_id = 'native-1';

    const immediate = await harness.service.wait({ sessionId: 'native-1', timeoutMs: 0 });
    assert.equal(immediate.sessionId, spawn.sessionId);
    assert.equal(immediate.status, 'running');
    assert.equal(immediate.result, null);

    const startedAt = Date.now();
    const timedOut = await harness.service.wait({ sessionId: spawn.sessionId, timeoutMs: 25 });
    assert.equal(timedOut.status, 'running');
    assert.ok(Date.now() - startedAt >= 15, 'timeoutMs actually waits before returning running');

    const waiting = harness.service.wait({ sessionId: spawn.sessionId, timeoutMs: 500 });
    setTimeout(() => {
      harness.settle(spawn.sessionId, {
        exitCode: 0,
        events: [
          { kind: 'text', role: 'assistant', content: 'first' },
          { kind: 'stream_delta', streamChannel: 'text', content: 'final ' },
          { kind: 'stream_delta', streamChannel: 'text', content: 'answer' },
          { kind: 'stream_end' },
        ],
      });
    }, 15);
    const completed = await waiting;
    assert.equal(completed.status, 'completed');
    assert.equal(completed.result, 'final answer');
    assert.equal(completed.truncated, false);
    assert.equal(completed.chars, 12);
    assert.equal(completed.permissionMode, 'acceptEdits');

    const failedSpawn = await harness.service.spawn({ message: 'fail', projectPath: '/projects/demo' });
    harness.settle(failedSpawn.sessionId, {
      exitCode: 1,
      lastError: 'boom',
      events: [{ kind: 'text', role: 'assistant', content: 'partial' }],
    });
    const failed = await harness.service.wait({ sessionId: failedSpawn.sessionId, timeoutMs: 0 });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'boom');
    assert.equal(failed.errorCode, 'RUN_FAILED');
    assert.equal(failed.retryable, false);
    assert.equal(failed.result, 'partial');

    const abortedSpawn = await harness.service.spawn({ message: 'abort', projectPath: '/projects/demo' });
    harness.settle(abortedSpawn.sessionId, {
      exitCode: 0,
      aborted: true,
      events: [{ kind: 'text', role: 'assistant', content: 'partial' }],
    });
    const cancelled = await harness.service.wait({ sessionId: abortedSpawn.sessionId, timeoutMs: 0 });
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    harness.dispose();
  }
});

test('wait classifies a model_not_found runtime failure with errorCode, retryable and a targeted hint', async () => {
  const harness = createHarness();
  try {
    const spawn = await harness.service.spawn({ message: 'start', projectPath: '/projects/demo', provider: 'codex' });
    harness.settle(spawn.sessionId, {
      exitCode: 1,
      lastError: "ChatGPT: The 'gpt-6.3' model is not supported when using Codex with a ChatGPT account. (HTTP 400, model_not_found)",
    });
    const failed = await harness.service.wait({ sessionId: spawn.sessionId, timeoutMs: 0 });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.errorCode, 'MODEL_NOT_FOUND');
    assert.equal(failed.retryable, false);
    assert.match(failed.hint ?? '', /defaultModel/);
    assert.match(failed.hint ?? '', /agent_list_providers/);
  } finally {
    harness.dispose();
  }
});

test('wait truncates to maxChars, falls back to history on replay gaps, and reports unknown without a run', async () => {
  const historyPages = [
    {
      messages: [{ kind: 'text', role: 'user', content: 'question' }],
      hasMore: true,
    },
    {
      messages: [{ kind: 'text', role: 'assistant', content: 'history answer' }],
      hasMore: false,
    },
  ];
  const harness = createHarness({ historyPages });
  try {
    const spawn = await harness.service.spawn({ message: 'start', projectPath: '/projects/demo' });
    harness.settle(spawn.sessionId, {
      exitCode: 0,
      events: [{ kind: 'text', role: 'assistant', content: '0123456789' }],
    });
    const original = await harness.service.wait({ sessionId: spawn.sessionId, maxChars: 500 });
    assert.equal(original.truncated, false);
    assert.equal(original.chars, 10);

    const longSpawn = await harness.service.spawn({ message: 'long', projectPath: '/projects/demo' });
    harness.settle(longSpawn.sessionId, {
      exitCode: 0,
      events: [{ kind: 'text', role: 'assistant', content: 'x'.repeat(700) }],
    });
    const truncated = await harness.service.wait({ sessionId: longSpawn.sessionId, maxChars: 500 });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.chars, 700);
    assert.equal(truncated.result?.length, 500);

    const gapSpawn = await harness.service.spawn({ message: 'gap', projectPath: '/projects/demo' });
    harness.state.replayGap = true;
    harness.settle(gapSpawn.sessionId, {
      exitCode: 0,
      events: [{ kind: 'text', role: 'assistant', content: 'ignored because gap' }],
    });
    const fromHistory = await harness.service.wait({ sessionId: gapSpawn.sessionId, timeoutMs: 0 });
    assert.equal(fromHistory.result, 'history answer');
    assert.deepEqual(harness.createHarnessData.historyCalls.map((call) => call.options), [
      { limit: 50, offset: 0 },
      { limit: 50, offset: 50 },
    ]);

    const unknownSpawn = await harness.service.spawn({ message: 'unknown', projectPath: '/projects/demo' });
    harness.createHarnessData.runs.delete(unknownSpawn.sessionId);
    const unknown = await harness.service.wait({ sessionId: unknownSpawn.sessionId, timeoutMs: 0 });
    assert.equal(unknown.status, 'unknown');
    assert.match(unknown.hint ?? '', /No in-memory run/);
    assert.match(unknown.hint ?? '', /history.*do not respawn/i);

    await expectRejection(
      () => harness.service.wait({ sessionId: 'missing-session', timeoutMs: 0 }),
      'SESSION_NOT_FOUND',
    );
  } finally {
    harness.dispose();
  }
});

test('continue reuses session provider/project, resolves model and permission mode from the session row', async () => {
  const harness = createHarness();
  try {
    const data = harness.createHarnessData;
    data.sessions.set('existing', {
      session_id: 'existing',
      provider: 'codex',
      provider_session_id: 'native-existing',
      project_path: '/projects/other',
      model: 'recorded-model',
      effort: 'low',
      permission_mode: 'acceptEdits',
    });

    const result = await harness.service.continue({
      sessionId: 'native-existing',
      message: 'follow up',
    });
    assert.equal(result.sessionId, 'existing');
    assert.equal(result.provider, 'codex');
    assert.equal(result.projectPath, '/projects/other');
    assert.equal(result.permissionMode, 'acceptEdits');
    assert.equal(result.model, 'recorded-model');
    const turn = data.detachedTurns.at(-1)!;
    assert.equal(turn.sessionId, 'existing');
    assert.equal(turn.content, 'follow up');
    assert.deepEqual(turn.options, {
      permissionMode: 'acceptEdits',
      model: 'recorded-model',
    });
    assert.equal(turn.unattended, true);

    // Explicit overrides win.
    harness.settle('existing', { exitCode: 0 });
    const overridden = await harness.service.continue({
      sessionId: 'existing',
      message: 'override',
      model: 'explicit-model',
      effort: 'max',
      permissionMode: 'bypassPermissions',
    });
    assert.equal(overridden.model, 'explicit-model');
    assert.equal(overridden.permissionMode, 'bypassPermissions');
    const overrideTurn = data.detachedTurns.at(-1)!;
    assert.deepEqual(overrideTurn.options, {
      permissionMode: 'bypassPermissions',
      model: 'explicit-model',
      effort: 'max',
    });
  } finally {
    harness.dispose();
  }
});

test('continue defaults missing model and permission mode, and rejects a recorded disallowed mode with PERMISSION_MODE_REQUIRED', async () => {
  const harness = createHarness();
  try {
    const data = harness.createHarnessData;
    data.sessions.set('no-record', {
      session_id: 'no-record',
      provider: 'claude',
      provider_session_id: null,
      project_path: '/projects/demo',
      model: null,
      effort: null,
      permission_mode: null,
    });
    const defaults = await harness.service.continue({ sessionId: 'no-record', message: 'go' });
    assert.equal(defaults.permissionMode, 'acceptEdits');
    assert.equal(defaults.model, 'claude-default');
    assert.deepEqual(data.detachedTurns.at(-1)?.options, {
      permissionMode: 'acceptEdits',
      model: 'claude-default',
    });
    harness.settle('no-record', { exitCode: 0 });

    data.sessions.set('plan-session', {
      session_id: 'plan-session',
      provider: 'claude',
      provider_session_id: null,
      project_path: '/projects/demo',
      model: null,
      effort: null,
      permission_mode: 'plan',
    });
    const error = await expectRejection(
      () => harness.service.continue({ sessionId: 'plan-session', message: 'go' }),
      'PERMISSION_MODE_REQUIRED',
    );
    const details = error.details as Record<string, unknown>;
    assert.equal(details.provider, 'claude');
    assert.equal(details.recordedMode, 'plan');
    assert.equal(details.recordedModeSource, 'session');
    assert.deepEqual(details.allowedModes, ['acceptEdits', 'bypassPermissions']);
    assert.equal(details.retryable, false);
    assert.match(String(details.hint), /allowedModes/);
    assert.equal(data.detachedTurns.filter((turn) => turn.sessionId === 'plan-session').length, 0);
    assert.equal(data.sessions.get('plan-session')?.permission_mode, 'plan');

    // Explicit mode overrides the disallowed recorded value.
    const explicit = await harness.service.continue({
      sessionId: 'plan-session',
      message: 'go',
      permissionMode: 'acceptEdits',
    });
    assert.equal(explicit.permissionMode, 'acceptEdits');
    assert.equal(data.detachedTurns.at(-1)?.options.permissionMode, 'acceptEdits');
  } finally {
    harness.dispose();
  }
});

test('continue reports SESSION_NOT_FOUND and SESSION_BUSY, and never deletes an existing session when startup fails', async () => {
  const harness = createHarness();
  try {
    const data = harness.createHarnessData;
    await expectRejection(
      () => harness.service.continue({ sessionId: 'missing', message: 'go' }),
      'SESSION_NOT_FOUND',
    );

    data.sessions.set('busy', {
      session_id: 'busy',
      provider: 'claude',
      provider_session_id: null,
      project_path: '/projects/demo',
      model: null,
      effort: null,
      permission_mode: 'acceptEdits',
    });
    data.runs.set('busy', { status: 'running', exitCode: null, lastError: null, events: [] });
    const busy = await expectRejection(
      () => harness.service.continue({ sessionId: 'busy', message: 'go' }),
      'SESSION_BUSY',
    );
    assert.equal((busy.details as Record<string, unknown>).retryable, true);
    data.runs.delete('busy');

    harness.dependencies.runDetachedTurn = async () => ({ started: false, error: 'nope' });
    await expectRejection(
      () => harness.service.continue({ sessionId: 'busy', message: 'go' }),
      'SPAWN_FAILED',
    );
    assert.equal(data.deleted.length, 0);
    assert.equal(data.removed.length, 0);
    assert.ok(data.sessions.has('busy'));
  } finally {
    harness.dispose();
  }
});

test('getMcpToken persists, catalog draft includes bridge env, and sync upserts then resyncs', async () => {
  const harness = createHarness({ environment: { SERVER_PORT: '3011' } });
  try {
    const data = harness.createHarnessData;
    const token = harness.service.getMcpToken();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(harness.service.getMcpToken(), token);
    assert.equal(data.config.get('agent_mcp_token'), token);

    const draft = harness.service.getCatalogDraft();
    assert.equal(draft.name, 'cloudcli-agent');
    assert.equal(draft.transport, 'stdio');
    assert.equal(draft.config.command, 'cloudcli');
    assert.deepEqual(draft.config.args, ['agent-mcp']);
    assert.deepEqual(draft.config.env, {
      CLOUDCLI_AGENT_MCP_TOKEN: token,
      CLOUDCLI_AGENT_MCP_API_URL: 'http://127.0.0.1:3011/api/agent-mcp',
    });

    await harness.service.syncCatalogEntry();
    assert.deepEqual(data.catalogCalls.map((call) => call.method), ['upsert', 'resync']);
  } finally {
    harness.dispose();
  }
});

test('packaged Electron catalog draft sets ELECTRON_RUN_AS_NODE for the node runtime command', async () => {
  const harness = createHarness({
    environment: { SERVER_PORT: '3011', ELECTRON_RUN_AS_NODE: '1' },
    fileSystem: {
      stat: async () => ({ isDirectory: () => true }),
      existsSync: () => false,
    },
    moduleDirectory: '/packaged/agent-mcp',
  });
  try {
    const draft = harness.service.getCatalogDraft();
    assert.equal(draft.config.command, process.execPath);
    assert.deepEqual(draft.config.args, ['/packaged/agent-mcp/agent-mcp.js']);
    assert.equal((draft.config.env as Record<string, string>).ELECTRON_RUN_AS_NODE, '1');
  } finally {
    harness.dispose();
  }
});

test('getAssistantMessagesFromEvents preserves Agent API extraction semantics', () => {
  const replies = getAssistantMessagesFromEvents([
    { kind: 'text', role: 'assistant', content: 'one' },
    { kind: 'stream_delta', streamChannel: 'thinking', content: 'skip' },
    { kind: 'stream_delta', streamChannel: 'text', content: 'hel' },
    { kind: 'stream_delta', content: 'lo' },
    { kind: 'stream_end', streamChannel: 'thinking' },
    { type: 'status', text: 'ignored route event' },
    null,
    'not-json',
    { kind: 'text', role: 'user', content: 'user' },
    { kind: 'stream_delta', streamChannel: 'text', content: 'tail' },
  ]);
  assert.deepEqual(replies.map((reply) => reply.content), ['one', 'hello', 'tail']);
  assert.equal(replies[1]?.kind, 'text');
  assert.equal(replies[1]?.role, 'assistant');
});

test('spawn keeps claude when only an uncatalogued model is supplied', async () => {
  const harness = createHarness();
  try {
    const result = await harness.service.spawn({ message: 'hi', projectPath: '/projects/demo', model: 'custom-alias' });
    assert.equal(result.provider, 'claude');
    assert.equal(harness.createHarnessData.detachedTurns[0]?.options.model, 'custom-alias');
  } finally {
    harness.dispose();
  }
});

test('wait rereads truncated replies up to the cap and preserves empty completed results', async () => {
  const harness = createHarness();
  try {
    for (const length of [0, 9000, 35000]) {
      const { sessionId } = await harness.service.spawn({ message: 'hi', projectPath: '/projects/demo' });
      harness.settle(sessionId, { events: length ? [{ kind: 'text', role: 'assistant', content: 'x'.repeat(length) }] : [] });
      const first = await harness.service.wait({ sessionId });
      assert.equal(first.status, 'completed');
      assert.equal(first.truncated, length > 8000);
      assert.equal(first.result, length ? 'x'.repeat(8000) : null);
      const second = await harness.service.wait({ sessionId, maxChars: 40000 });
      assert.equal(second.result?.length ?? 0, Math.min(length, 32000));
      assert.equal(second.truncated, length > 32000);
    }
  } finally {
    harness.dispose();
  }
});

test('continue is available after the daemon spawn cap is reached', async () => {
  const harness = createHarness({ maxSpawnTotal: 1 });
  try {
    const { sessionId } = await harness.service.spawn({ message: 'hi', projectPath: '/projects/demo' });
    harness.settle(sessionId);
    const result = await harness.service.continue({ sessionId, message: 'follow up' });
    assert.equal(result.status, 'running');
  } finally {
    harness.dispose();
  }
});

for (const [lastError, code] of [['model_not_found', 'MODEL_NOT_FOUND'], ['provider offline', 'RUN_FAILED']]) {
  test(`continue preserves the session on immediate ${code}`, async () => {
    const harness = createHarness();
    try {
      const { sessionId } = await harness.service.spawn({ message: 'hi', projectPath: '/projects/demo' });
      harness.settle(sessionId);
      harness.dependencies.runDetachedTurn = async () => {
        harness.createHarnessData.runs.set(sessionId, { status: 'completed', exitCode: 1, lastError, events: [] });
        return { started: true, error: null };
      };
      const result = await harness.service.continue({ sessionId, message: 'follow up' });
      assert.equal(result.status, 'failed');
      assert.equal(result.errorCode, code);
      assert.equal(result.error, lastError);
      assert.equal(result.retryable, false);
      assert.equal(result.hint?.includes('agent_list_providers'), code === 'MODEL_NOT_FOUND');
      assert.ok(harness.createHarnessData.sessions.has(sessionId));
    } finally {
      harness.dispose();
    }
  });
}

test('spawn preserves model failure guidance when parent filing also fails', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const harness = createHarness({ parentSessionError: 'missing parent' });
  try {
    harness.dependencies.runDetachedTurn = async ({ sessionId }) => {
      harness.createHarnessData.runs.set(sessionId, {
        status: 'completed', exitCode: 1, lastError: 'model_not_found', events: [],
      });
      return { started: true, error: null };
    };
    const result = await harness.service.spawn(
      { message: 'hi', projectPath: '/projects/demo' },
      { parentSessionId: 'missing' },
    );
    assert.equal(result.errorCode, 'MODEL_NOT_FOUND');
    assert.match(result.hint ?? '', /agent_list_providers.*top-level/);
  } finally {
    harness.dispose();
  }
});
