import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { AGENT_MCP_ORCHESTRATION_INSTRUCTIONS } from '@/shared/index.js';

import { executeAgentMcpTool, handleMessage, resolveHttpTimeoutMs } from '../agent-mcp.js';

async function withFakeApi(
  handler: (request: http.IncomingMessage, body: Record<string, unknown>) => { status?: number; body: unknown },
  run: (apiUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const result = handler(request, body);
      response.statusCode = result.status ?? 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result.body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}/api/agent-mcp`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('bridge initialize advertises the Agent MCP orchestration instructions', async () => {
  const result = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }) as {
    instructions?: string;
  };

  assert.equal(result.instructions, AGENT_MCP_ORCHESTRATION_INSTRUCTIONS);
});

test('bridge computes dynamic HTTP timeouts for agent_wait and fixed timeouts for other tools', () => {
  assert.equal(resolveHttpTimeoutMs('agent_wait', {}), 45_000);
  assert.equal(resolveHttpTimeoutMs('agent_wait', { timeoutMs: 0 }), 15_000);
  assert.equal(resolveHttpTimeoutMs('agent_wait', { timeoutMs: 120_000 }), 135_000);
  assert.equal(resolveHttpTimeoutMs('agent_wait', { timeoutMs: 999_999 }), 135_000);
  assert.equal(resolveHttpTimeoutMs('agent_wait', { timeoutMs: 'bad' }), 45_000);
  assert.equal(resolveHttpTimeoutMs('agent_spawn', { timeoutMs: 120_000 }), 60_000);
  assert.equal(resolveHttpTimeoutMs('agent_continue', {}), 60_000);
});

test('bridge maps structured execution errors to isError tool results instead of throwing', async () => {
  const previousUrl = process.env.CLOUDCLI_AGENT_MCP_API_URL;
  const previousToken = process.env.CLOUDCLI_AGENT_MCP_TOKEN;
  try {
    let received: { method?: string; url?: string; auth?: string; body?: unknown } = {};
    await withFakeApi((request, body) => {
      received = {
        method: request.method,
        url: request.url,
        auth: request.headers.authorization,
        body,
      };
      return {
        status: 200,
        body: {
          success: false,
          error: {
            code: 'SESSION_BUSY',
            message: 'Already busy.',
            retryable: true,
            hint: 'Call agent_wait first.',
          },
        },
      };
    }, async (apiUrl) => {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = apiUrl;
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = 'bridge-token';
      const result = await executeAgentMcpTool('agent_continue', {
        sessionId: 'app-1',
        message: 'hello',
      }) as { content: Array<{ type: string; text: string }>; isError?: boolean };
      assert.equal(result.isError, true);
      assert.equal(result.content[0]?.type, 'text');
      const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
      assert.equal(payload.code, 'SESSION_BUSY');
      assert.equal(payload.retryable, true);
      assert.equal(payload.hint, 'Call agent_wait first.');
    });
    assert.equal(received.method, 'POST');
    assert.equal(received.url, '/api/agent-mcp/tools/agent_continue');
    assert.equal(received.auth, 'Bearer bridge-token');
    assert.deepEqual(received.body, { sessionId: 'app-1', message: 'hello' });
  } finally {
    if (previousUrl === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_API_URL;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = previousUrl;
    }
    if (previousToken === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_TOKEN;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = previousToken;
    }
  }
});

test('bridge injects the bridge cwd as default projectPath for agent_spawn and wraps success data', async () => {
  const previousUrl = process.env.CLOUDCLI_AGENT_MCP_API_URL;
  const previousToken = process.env.CLOUDCLI_AGENT_MCP_TOKEN;
  try {
    let receivedBody: Record<string, unknown> = {};
    await withFakeApi((_request, body) => {
      receivedBody = body;
      return {
        status: 200,
        body: {
          success: true,
          data: { sessionId: 'app-2', status: 'running' },
        },
      };
    }, async (apiUrl) => {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = apiUrl;
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = 'bridge-token';
      const result = await executeAgentMcpTool('agent_spawn', { message: 'go' }) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      assert.notEqual(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0]!.text), {
        sessionId: 'app-2',
        status: 'running',
      });
    });
    assert.equal(receivedBody.message, 'go');
    assert.equal(receivedBody.projectPath, process.cwd());
  } finally {
    if (previousUrl === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_API_URL;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = previousUrl;
    }
    if (previousToken === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_TOKEN;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = previousToken;
    }
  }
});

test('bridge forwards the injected parent session id as an agent_spawn header only', async () => {
  const previousUrl = process.env.CLOUDCLI_AGENT_MCP_API_URL;
  const previousToken = process.env.CLOUDCLI_AGENT_MCP_TOKEN;
  const previousParent = process.env.CLOUDCLI_AGENT_MCP_PARENT_SESSION_ID;
  try {
    const observed: Array<{ tool: string; parent: string | undefined }> = [];
    await withFakeApi((request) => {
      const tool = String(request.url || '').split('/').pop() || '';
      observed.push({
        tool,
        parent: request.headers['x-agent-mcp-parent-session-id'] as string | undefined,
      });
      return {
        status: 200,
        body: { success: true, data: { ok: true } },
      };
    }, async (apiUrl) => {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = apiUrl;
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = 'bridge-token';
      process.env.CLOUDCLI_AGENT_MCP_PARENT_SESSION_ID = '  parent-app  ';
      await executeAgentMcpTool('agent_spawn', { message: 'child' });
      await executeAgentMcpTool('agent_wait', { sessionId: 'app-1', timeoutMs: 0 });
    });
    assert.deepEqual(observed, [
      { tool: 'agent_spawn', parent: 'parent-app' },
      { tool: 'agent_wait', parent: undefined },
    ]);
  } finally {
    if (previousUrl === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_API_URL;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = previousUrl;
    }
    if (previousToken === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_TOKEN;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = previousToken;
    }
    if (previousParent === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_PARENT_SESSION_ID;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_PARENT_SESSION_ID = previousParent;
    }
  }
});

test('bridge treats protocol-level failures (401 / unknown tool) as errors, not isError tool results', async () => {
  const previousUrl = process.env.CLOUDCLI_AGENT_MCP_API_URL;
  const previousToken = process.env.CLOUDCLI_AGENT_MCP_TOKEN;
  try {
    await withFakeApi(() => ({
      status: 401,
      body: { success: false, error: 'Invalid Agent MCP token.' },
    }), async (apiUrl) => {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = apiUrl;
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = 'bad-token';
      await assert.rejects(
        () => executeAgentMcpTool('agent_list_providers', {}),
        /Invalid Agent MCP token/,
      );
    });
  } finally {
    if (previousUrl === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_API_URL;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_API_URL = previousUrl;
    }
    if (previousToken === undefined) {
      delete process.env.CLOUDCLI_AGENT_MCP_TOKEN;
    } else {
      process.env.CLOUDCLI_AGENT_MCP_TOKEN = previousToken;
    }
  }
});
