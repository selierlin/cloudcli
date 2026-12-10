import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import { MCP_CATALOG_FORM_PROVIDER } from '@/shared/constants';
import type { McpFormState, ProviderMcpServer } from '@/shared/types';
import {
  createJsonInputFromServer,
  parseJsonMcpPayload,
  resolveJsonMcpServer,
} from '@/modules/mcp/utils/mcpFormatting';

const formWithJson = (jsonInput: string, name = 'grafana'): McpFormState => ({
  name,
  scope: 'user',
  workspacePath: '',
  transport: 'stdio',
  command: '',
  args: [],
  env: {},
  cwd: '',
  url: '',
  headers: {},
  envVars: [],
  bearerTokenEnvVar: '',
  envHttpHeaders: {},
  importMode: 'json',
  jsonInput,
});

const parse = (jsonInput: string, name = 'grafana') => parseJsonMcpPayload(
  MCP_CATALOG_FORM_PROVIDER,
  formWithJson(jsonInput, name),
  {
    supportedTransports: ['stdio', 'http', 'sse'],
    supportsWorkingDirectory: true,
    includeProviderSpecificFields: true,
  },
);

test('createJsonInputFromServer: renders a stdio server the submit parser round-trips', () => {
  const server: ProviderMcpServer = {
    provider: 'claude',
    name: 'grafana',
    scope: 'user',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-grafana', '--disable-write'],
    env: { GRAFANA_URL: '<redacted>', GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE: '<redacted>' },
    cwd: '.',
  };

  const json = createJsonInputFromServer(server);
  const rendered = JSON.parse(json);
  assert.equal(rendered.type, 'stdio');
  assert.equal(rendered.command, 'uvx');
  assert.deepEqual(rendered.args, ['mcp-grafana', '--disable-write']);
  assert.deepEqual(rendered.env, { GRAFANA_URL: '<redacted>', GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE: '<redacted>' });
  assert.equal(rendered.cwd, '.');

  // The redaction marker must survive the round-trip verbatim so the API can
  // restore the stored secret on save instead of persisting the placeholder.
  const payload = parseJsonMcpPayload(MCP_CATALOG_FORM_PROVIDER, formWithJson(json), {
    supportedTransports: ['stdio', 'http', 'sse'],
    supportsWorkingDirectory: true,
    includeProviderSpecificFields: true,
  });
  assert.equal(payload.transport, 'stdio');
  assert.equal(payload.command, 'uvx');
  assert.deepEqual(payload.args, ['mcp-grafana', '--disable-write']);
  assert.deepEqual(payload.env, { GRAFANA_URL: '<redacted>', GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE: '<redacted>' });
});

test('createJsonInputFromServer: renders an http server with url and headers', () => {
  const server: ProviderMcpServer = {
    provider: 'claude',
    name: 'github',
    scope: 'user',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    headers: { Authorization: '<redacted>', 'X-MCP-Readonly': 'true' },
  };

  const rendered = JSON.parse(createJsonInputFromServer(server));
  assert.equal(rendered.type, 'http');
  assert.equal(rendered.url, 'https://api.githubcopilot.com/mcp/');
  assert.deepEqual(rendered.headers, { Authorization: '<redacted>', 'X-MCP-Readonly': 'true' });
  assert.equal(rendered.command, undefined);
});

describe('parseJsonMcpPayload: transport inference', () => {
  test('an explicit type is still honoured', () => {
    assert.equal(parse('{"type":"stdio","command":"npx"}').transport, 'stdio');
    assert.equal(parse('{"type":"sse","url":"https://example.com/sse"}').transport, 'sse');
  });

  test('a command without type is inferred as stdio', () => {
    const payload = parse('{"command":"npx","args":["@upstash/context7-mcp"]}');
    assert.equal(payload.transport, 'stdio');
    assert.equal(payload.command, 'npx');
    assert.deepEqual(payload.args, ['@upstash/context7-mcp']);
  });

  test('a url without type is inferred as http', () => {
    const payload = parse('{"url":"https://api.example.com/mcp"}');
    assert.equal(payload.transport, 'http');
    assert.equal(payload.url, 'https://api.example.com/mcp');
  });

  test('transport wins over type when both are present', () => {
    const payload = parse('{"type":"stdio","transport":"http","url":"https://example.com/mcp"}');
    assert.equal(payload.transport, 'http');
  });

  test('an unrecognised type falls back to shape inference', () => {
    assert.equal(parse('{"type":"websocket","command":"npx"}').transport, 'stdio');
  });

  test('neither type nor a usable shape is rejected', () => {
    assert.throws(() => parse('{"args":["x"]}'), /type/);
  });
});

describe('parseJsonMcpPayload: mcpServers wrapper', () => {
  test('a single wrapped server is unwrapped and its key becomes the name', () => {
    const payload = parse(
      JSON.stringify({
        mcpServers: {
          proxyman: { command: '/Applications/Proxyman.app/Contents/MacOS/mcp-server', args: [] },
        },
      }),
      '',
    );
    assert.equal(payload.name, 'proxyman');
    assert.equal(payload.transport, 'stdio');
    assert.equal(payload.command, '/Applications/Proxyman.app/Contents/MacOS/mcp-server');
  });

  test('a name typed in the form wins over the wrapper key', () => {
    const payload = parse('{"mcpServers":{"proxyman":{"command":"npx"}}}', 'my-proxyman');
    assert.equal(payload.name, 'my-proxyman');
  });

  test('multiple wrapped servers are rejected instead of silently taking the first', () => {
    assert.throws(
      () => parse('{"mcpServers":{"a":{"command":"npx"},"b":{"command":"uvx"}}}'),
      /exactly one/,
    );
  });

  test('an empty mcpServers object is rejected', () => {
    assert.throws(() => parse('{"mcpServers":{}}'), /exactly one/);
  });

  test('a wrapped server that is not an object is rejected', () => {
    assert.throws(() => parse('{"mcpServers":{"a":"npx"}}'), /object/);
  });

  test('a wrapped http server keeps its url and headers', () => {
    const payload = parse(
      JSON.stringify({
        mcpServers: {
          github: {
            url: 'https://api.githubcopilot.com/mcp/',
            headers: { Authorization: 'Bearer token' },
          },
        },
      }),
      '',
    );
    assert.equal(payload.name, 'github');
    assert.equal(payload.transport, 'http');
    assert.equal(payload.url, 'https://api.githubcopilot.com/mcp/');
    assert.deepEqual(payload.headers, { Authorization: 'Bearer token' });
  });
});

describe('parseJsonMcpPayload: invalid input', () => {
  test('non-object JSON is rejected', () => {
    assert.throws(() => parse('["npx"]'), /object/);
    assert.throws(() => parse('"npx"'), /object/);
  });

  test('malformed JSON is rejected', () => {
    assert.throws(() => parse('{command:'));
  });

  test('stdio without a command is rejected', () => {
    assert.throws(() => parse('{"type":"stdio"}'), /command/);
  });

  test('http without a url is rejected', () => {
    assert.throws(() => parse('{"type":"http"}'), /url/);
  });
});

describe('resolveJsonMcpServer', () => {
  test('reports a machine-readable code for each failure', () => {
    assert.deepEqual(resolveJsonMcpServer(['npx']), { ok: false, code: 'notAnObject' });
    assert.deepEqual(
      resolveJsonMcpServer({ mcpServers: { a: { command: 'x' }, b: { command: 'y' } } }),
      { ok: false, code: 'multipleServers' },
    );
    assert.deepEqual(resolveJsonMcpServer({ args: [] }), { ok: false, code: 'missingTransport' });
    assert.deepEqual(resolveJsonMcpServer({ type: 'stdio' }), { ok: false, code: 'missingCommand' });
    assert.deepEqual(resolveJsonMcpServer({ type: 'sse' }), { ok: false, code: 'missingUrl', transport: 'sse' });
  });

  test('returns the unwrapped config and inferred transport on success', () => {
    const resolution = resolveJsonMcpServer({ mcpServers: { proxyman: { command: 'npx' } } });
    assert.equal(resolution.ok, true);
    if (!resolution.ok) {
      return;
    }
    assert.equal(resolution.name, 'proxyman');
    assert.equal(resolution.transport, 'stdio');
    assert.deepEqual(resolution.config, { command: 'npx' });
  });

  test('a bare object resolves without a wrapper name', () => {
    const resolution = resolveJsonMcpServer({ url: 'https://example.com/mcp' });
    assert.equal(resolution.ok, true);
    if (!resolution.ok) {
      return;
    }
    assert.equal(resolution.name, undefined);
    assert.equal(resolution.transport, 'http');
  });
});
