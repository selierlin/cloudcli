import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { AppError } from '@/shared/utils.js';

import { createAgentMcpRouter } from '../agent-mcp.routes.js';
import type { AgentMcpService } from '../agent-mcp.service.js';

function createFakeService(overrides: Partial<Record<keyof AgentMcpService, unknown>> = {}) {
  const service = {
    getMcpToken: () => 'test-token',
    listProviders: async () => ({ providers: [{ id: 'claude' }] }),
    spawn: async () => ({
      sessionId: 'app-1',
      provider: 'claude',
      projectPath: '/projects/demo',
      permissionMode: 'acceptEdits',
      model: 'claude-default',
      status: 'running',
    }),
    wait: async () => ({
      sessionId: 'app-1',
      provider: 'claude',
      status: 'completed',
      permissionMode: 'acceptEdits',
      result: 'done',
      truncated: false,
      chars: 4,
    }),
    continue: async () => ({
      sessionId: 'app-1',
      provider: 'claude',
      projectPath: '/projects/demo',
      permissionMode: 'acceptEdits',
      model: 'claude-default',
      status: 'running',
    }),
    ...overrides,
  } as unknown as AgentMcpService;
  return service;
}

async function withRouter(
  service: AgentMcpService,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/agent-mcp', createAgentMcpRouter(service));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const postTool = (
  baseUrl: string,
  toolName: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) => fetch(`${baseUrl}/api/agent-mcp/tools/${toolName}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

test('agent-mcp route rejects missing or wrong tokens and accepts bearer or x-agent-mcp-token', async () => {
  const service = createFakeService();
  await withRouter(service, async (baseUrl) => {
    const missing = await postTool(baseUrl, 'agent_list_providers');
    assert.equal(missing.status, 401);

    const wrong = await postTool(baseUrl, 'agent_list_providers', {}, {
      authorization: 'Bearer wrong-token',
    });
    assert.equal(wrong.status, 401);

    const bearer = await postTool(baseUrl, 'agent_list_providers', {}, {
      authorization: 'Bearer test-token',
    });
    assert.equal(bearer.status, 200);
    const bearerBody = await bearer.json() as { success: boolean; data: { providers: unknown[] } };
    assert.equal(bearerBody.success, true);
    assert.equal(bearerBody.data.providers.length, 1);

    const headerToken = await postTool(baseUrl, 'agent_list_providers', {}, {
      'x-agent-mcp-token': 'test-token',
    });
    assert.equal(headerToken.status, 200);
  });
});

test('agent-mcp route returns 404 for unknown tools', async () => {
  await withRouter(createFakeService(), async (baseUrl) => {
    const response = await postTool(baseUrl, 'agent_unknown', {}, {
      authorization: 'Bearer test-token',
    });
    assert.equal(response.status, 404);
    const body = await response.json() as { success: boolean; error: string };
    assert.equal(body.success, false);
  });
});

test('agent-mcp route maps execution errors to HTTP 200 structured payloads', async () => {
  const service = createFakeService({
    spawn: async () => {
      throw new AppError('A run is already in progress.', {
        code: 'SESSION_BUSY',
        statusCode: 200,
        details: {
          retryable: true,
          hint: 'Call agent_wait for the session to finish, then retry.',
        },
      });
    },
    continue: async () => {
      throw new AppError('Recorded mode is not allowed.', {
        code: 'PERMISSION_MODE_REQUIRED',
        statusCode: 200,
        details: {
          retryable: false,
          hint: 'Retry with an explicit permissionMode from allowedModes.',
          provider: 'claude',
          recordedMode: 'plan',
          recordedModeSource: 'session',
          allowedModes: ['acceptEdits', 'bypassPermissions'],
        },
      });
    },
  });

  await withRouter(service, async (baseUrl) => {
    const busy = await postTool(baseUrl, 'agent_spawn', { message: 'hi' }, {
      authorization: 'Bearer test-token',
    });
    assert.equal(busy.status, 200);
    assert.deepEqual(await busy.json(), {
      success: false,
      error: {
        code: 'SESSION_BUSY',
        message: 'A run is already in progress.',
        retryable: true,
        hint: 'Call agent_wait for the session to finish, then retry.',
      },
    });

    const required = await postTool(baseUrl, 'agent_continue', { sessionId: 'app-1', message: 'go' }, {
      authorization: 'Bearer test-token',
    });
    assert.equal(required.status, 200);
    const requiredBody = await required.json() as {
      success: boolean;
      error: {
        code: string;
        retryable: boolean;
        hint: string;
        provider: string;
        recordedMode: string;
        recordedModeSource: string;
        allowedModes: string[];
      };
    };
    assert.equal(requiredBody.success, false);
    assert.equal(requiredBody.error.code, 'PERMISSION_MODE_REQUIRED');
    assert.equal(requiredBody.error.provider, 'claude');
    assert.equal(requiredBody.error.recordedMode, 'plan');
    assert.equal(requiredBody.error.recordedModeSource, 'session');
    assert.deepEqual(requiredBody.error.allowedModes, ['acceptEdits', 'bypassPermissions']);
    assert.equal(requiredBody.error.retryable, false);
    assert.match(requiredBody.error.hint, /allowedModes/);
  });
});

test('agent-mcp route forwards parsed tool input and returns success data', async () => {
  const calls: Array<{ tool: string; input: unknown }> = [];
  const service = createFakeService({
    listProviders: async (input: Record<string, unknown>) => {
      calls.push({ tool: 'list_providers', input });
      return { providers: [] };
    },
    spawn: async (input: Record<string, unknown>) => {
      calls.push({ tool: 'spawn', input });
      return {
        sessionId: 'app-9',
        provider: 'codex',
        projectPath: '/projects/demo',
        permissionMode: 'acceptEdits',
        model: 'codex-default',
        status: 'running',
      };
    },
    wait: async (input: Record<string, unknown>) => {
      calls.push({ tool: 'wait', input });
      return {
        sessionId: 'app-9',
        provider: 'codex',
        status: 'completed',
        permissionMode: 'acceptEdits',
        result: 'review done',
        truncated: false,
        chars: 11,
      };
    },
  });

  await withRouter(service, async (baseUrl) => {
    const list = await postTool(baseUrl, 'agent_list_providers', {
      provider: 'codex',
    }, { authorization: 'Bearer test-token' });
    assert.equal(list.status, 200);
    assert.equal((await list.json() as { success: boolean }).success, true);

    const spawn = await postTool(baseUrl, 'agent_spawn', {
      message: 'review',
      provider: 'codex',
      projectPath: '/projects/demo',
    }, { authorization: 'Bearer test-token' });
    assert.equal(spawn.status, 200);
    assert.equal((await spawn.json() as { success: boolean }).success, true);

    const wait = await postTool(baseUrl, 'agent_wait', {
      sessionId: 'app-9',
      timeoutMs: 50,
    }, { authorization: 'Bearer test-token' });
    assert.equal(wait.status, 200);
    const waitBody = await wait.json() as { success: boolean; data: { result: string } };
    assert.equal(waitBody.success, true);
    assert.equal(waitBody.data.result, 'review done');

    assert.deepEqual(calls, [
      { tool: 'list_providers', input: { provider: 'codex' } },
      { tool: 'spawn', input: { message: 'review', provider: 'codex', projectPath: '/projects/demo' } },
      { tool: 'wait', input: { sessionId: 'app-9', timeoutMs: 50 } },
    ]);
  });
});

test('agent-mcp route forwards the parent session header to agent_spawn only', async () => {
  const spawnContexts: Array<{ parentSessionId?: string | null } | undefined> = [];
  const service = createFakeService({
    spawn: async (_input: Record<string, unknown>, context?: { parentSessionId?: string | null }) => {
      spawnContexts.push(context);
      return {
        sessionId: 'app-2',
        provider: 'claude',
        projectPath: '/projects/demo',
        permissionMode: 'acceptEdits',
        model: 'claude-default',
        status: 'running',
      };
    },
  });

  await withRouter(service, async (baseUrl) => {
    const withParent = await postTool(baseUrl, 'agent_spawn', { message: 'child' }, {
      authorization: 'Bearer test-token',
      'x-agent-mcp-parent-session-id': '  parent-app  ',
    });
    assert.equal(withParent.status, 200);

    const withoutParent = await postTool(baseUrl, 'agent_spawn', { message: 'child' }, {
      authorization: 'Bearer test-token',
    });
    assert.equal(withoutParent.status, 200);

    const waitWithHeader = await postTool(baseUrl, 'agent_wait', {
      sessionId: 'app-2',
      timeoutMs: 0,
    }, {
      authorization: 'Bearer test-token',
      'x-agent-mcp-parent-session-id': 'ignored-for-wait',
    });
    assert.equal(waitWithHeader.status, 200);
  });

  assert.deepEqual(spawnContexts, [{ parentSessionId: 'parent-app' }, undefined]);
});
