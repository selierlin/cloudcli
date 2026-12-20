import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_MCP_PARENT_SESSION_ID_ENV,
  AGENT_MCP_SERVER_NAME,
  withAgentMcpParentSessionId,
} from '@/shared/index.js';

test('withAgentMcpParentSessionId clones only the managed server config and preserves existing env', () => {
  const original = {
    [AGENT_MCP_SERVER_NAME]: {
      command: 'node',
      args: ['/fake/agent-mcp.js'],
      env: {
        CLOUDCLI_AGENT_MCP_TOKEN: 'token',
        CLOUDCLI_AGENT_MCP_API_URL: 'http://127.0.0.1:3001/api/agent-mcp',
      },
    },
    other: { command: 'other' },
  };

  const exposed = withAgentMcpParentSessionId(original, '  parent-app  ');
  assert.notEqual(exposed, original);
  assert.notEqual(exposed?.[AGENT_MCP_SERVER_NAME], original[AGENT_MCP_SERVER_NAME]);
  assert.deepEqual(exposed?.[AGENT_MCP_SERVER_NAME], {
    command: 'node',
    args: ['/fake/agent-mcp.js'],
    env: {
      CLOUDCLI_AGENT_MCP_TOKEN: 'token',
      CLOUDCLI_AGENT_MCP_API_URL: 'http://127.0.0.1:3001/api/agent-mcp',
      [AGENT_MCP_PARENT_SESSION_ID_ENV]: 'parent-app',
    },
  });
  assert.equal((original[AGENT_MCP_SERVER_NAME].env as Record<string, string>)[AGENT_MCP_PARENT_SESSION_ID_ENV], undefined);
  assert.equal(exposed?.other, original.other);
});

test('withAgentMcpParentSessionId leaves config untouched without a session id or managed server', () => {
  const withServer = { [AGENT_MCP_SERVER_NAME]: { command: 'node', env: { TOKEN: 'x' } } };
  assert.equal(withAgentMcpParentSessionId(withServer, '   '), withServer);
  assert.equal(withAgentMcpParentSessionId(withServer, null), withServer);

  const withoutServer = { other: { command: 'other' } };
  assert.equal(withAgentMcpParentSessionId(withoutServer, 'parent-app'), withoutServer);
  assert.equal(withAgentMcpParentSessionId(null, 'parent-app'), null);
});
