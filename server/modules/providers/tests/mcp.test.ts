import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import TOML from '@iarna/toml';

import { closeConnection, initializeDatabase, projectsDb } from '@/modules/database/index.js';
import { ClaudeMcpProvider } from '@/modules/providers/list/claude/claude-mcp.provider.js';
import { WorkbuddyMcpProvider } from '@/modules/providers/list/workbuddy/workbuddy-mcp.provider.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { AppError } from '@/shared/utils.js';

// Project-scope cases register a workspace via `projectsDb`, so this file needs
// a real schema. Use its own database instead of whatever the developer's
// `DATABASE_PATH` points at.
let databaseDirectory: string | null = null;
let previousDatabasePath: string | undefined;

before(async () => {
  databaseDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-db-'));
  previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(databaseDirectory, 'auth.db');
  await initializeDatabase();
});

after(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) {
    delete process.env.DATABASE_PATH;
  } else {
    process.env.DATABASE_PATH = previousDatabasePath;
  }
  if (databaseDirectory) {
    await fs.rm(databaseDirectory, { recursive: true, force: true });
  }
});

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

const readJson = async (filePath: string): Promise<Record<string, unknown>> => {
  const content = await fs.readFile(filePath, 'utf8');
  return JSON.parse(content) as Record<string, unknown>;
};

/**
 * WorkBuddy resolves its config root from CODEBUDDY_CONFIG_DIR /
 * WORKBUDDY_CONFIG_DIR before falling back to the patched home directory, so
 * tests must clear those overrides to stay isolated from the host environment.
 */
const patchWorkbuddyEnv = () => {
  const savedValues = ['CODEBUDDY_CONFIG_DIR', 'WORKBUDDY_CONFIG_DIR'].map((key) => [key, process.env[key]] as const);
  for (const [key] of savedValues) {
    delete process.env[key];
  }
  return () => {
    for (const [key, value] of savedValues) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
};

/**
 * This test covers Claude MCP support for all scopes (user/local/project) and all transports (stdio/http/sse),
 * including add, update/list, and remove operations.
 */
test('providerMcpService handles claude MCP scopes/transports with file-backed persistence', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-claude-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'my-server'],
      env: { API_KEY: 'secret' },
    });

    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-local-http',
      scope: 'local',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      workspacePath,
    });

    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-project-sse',
      scope: 'project',
      transport: 'sse',
      url: 'https://example.com/sse',
      headers: { 'X-API-Key': 'abc' },
      workspacePath,
    });

    const grouped = await providerMcpService.listProviderMcpServers('claude', { workspacePath });
    const claudeUser = grouped.user.find((server) => server.name === 'claude-user-stdio');
    const claudeLocal = grouped.local.find((server) => server.name === 'claude-local-http');
    const claudeProject = grouped.project.find((server) => server.name === 'claude-project-sse');
    assert.equal(claudeUser?.transport, 'stdio');
    assert.equal(claudeUser?.env?.API_KEY, '<redacted>');
    assert.equal(claudeLocal?.transport, 'http');
    assert.equal(claudeLocal?.headers?.Authorization, '<redacted>');
    assert.equal(claudeProject?.transport, 'sse');
    assert.equal(claudeProject?.headers?.['X-API-Key'], '<redacted>');

    // update behavior is the same upsert route with same name
    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-project-sse',
      scope: 'project',
      transport: 'sse',
      url: 'https://example.com/sse-updated',
      headers: { 'X-API-Key': 'updated' },
      workspacePath,
    });

    const projectConfig = await readJson(path.join(workspacePath, '.mcp.json'));
    const projectServers = projectConfig.mcpServers as Record<string, unknown>;
    const projectServer = projectServers['claude-project-sse'] as Record<string, unknown>;
    assert.equal(projectServer.url, 'https://example.com/sse-updated');

    const removeResult = await providerMcpService.removeProviderMcpServer('claude', {
      name: 'claude-local-http',
      scope: 'local',
      workspacePath,
    });
    assert.equal(removeResult.removed, true);
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers Codex MCP support for user/project scopes, stdio/http formats,
 * and validation for unsupported scope/transport combinations.
 */
test('providerMcpService handles codex MCP TOML config and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-codex-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'python',
      args: ['server.py'],
      env: { API_KEY: 'x' },
      envVars: ['API_KEY'],
      cwd: '/tmp',
    });

    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-project-http',
      scope: 'project',
      transport: 'http',
      url: 'https://codex.example.com/mcp',
      headers: { 'X-Custom-Header': 'value' },
      envHttpHeaders: { 'X-API-Key': 'MY_API_KEY_ENV' },
      bearerTokenEnvVar: 'MY_API_TOKEN',
      workspacePath,
    });

    const userTomlPath = path.join(tempRoot, '.codex', 'config.toml');
    const userConfig = TOML.parse(await fs.readFile(userTomlPath, 'utf8')) as Record<string, unknown>;
    const userServers = userConfig.mcp_servers as Record<string, unknown>;
    const userStdio = userServers['codex-user-stdio'] as Record<string, unknown>;
    assert.equal(userStdio.command, 'python');

    const projectTomlPath = path.join(workspacePath, '.codex', 'config.toml');
    const projectConfig = TOML.parse(await fs.readFile(projectTomlPath, 'utf8')) as Record<string, unknown>;
    const projectServers = projectConfig.mcp_servers as Record<string, unknown>;
    const projectHttp = projectServers['codex-project-http'] as Record<string, unknown>;
    assert.equal(projectHttp.url, 'https://codex.example.com/mcp');

    const grouped = await providerMcpService.listProviderMcpServers('codex', { workspacePath });
    const codexUser = grouped.user.find((server) => server.name === 'codex-user-stdio');
    const codexProject = grouped.project.find((server) => server.name === 'codex-project-http');
    assert.equal(codexUser?.env?.API_KEY, '<redacted>');
    assert.equal(codexProject?.headers?.['X-Custom-Header'], '<redacted>');
    assert.equal(codexProject?.envHttpHeaders?.['X-API-Key'], '<redacted>');

    // The edit form submits the redacted list response unchanged for secrets
    // while users edit unrelated fields. Those sentinel values must never
    // replace the persisted credentials.
    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'python3',
      args: ['server.py'],
      env: { API_KEY: '<redacted>' },
      envVars: ['API_KEY'],
      cwd: '/tmp',
    });
    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-project-http',
      scope: 'project',
      transport: 'http',
      url: 'https://codex.example.com/updated-mcp',
      headers: { 'X-Custom-Header': '<redacted>' },
      envHttpHeaders: { 'X-API-Key': '<redacted>' },
      bearerTokenEnvVar: 'MY_API_TOKEN',
      workspacePath,
    });

    const updatedUserConfig = TOML.parse(await fs.readFile(userTomlPath, 'utf8')) as Record<string, unknown>;
    const updatedUserServer = (updatedUserConfig.mcp_servers as Record<string, Record<string, unknown>>)['codex-user-stdio'];
    assert.equal((updatedUserServer?.env as Record<string, string>).API_KEY, 'x');
    const updatedProjectConfig = TOML.parse(await fs.readFile(projectTomlPath, 'utf8')) as Record<string, unknown>;
    const updatedProjectServer = (updatedProjectConfig.mcp_servers as Record<string, Record<string, unknown>>)['codex-project-http'];
    assert.equal((updatedProjectServer?.http_headers as Record<string, string>)['X-Custom-Header'], 'value');
    assert.equal((updatedProjectServer?.env_http_headers as Record<string, string>)['X-API-Key'], 'MY_API_KEY_ENV');

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('codex', {
        name: 'codex-local',
        scope: 'local',
        transport: 'stdio',
        command: 'node',
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('codex', {
        name: 'codex-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * TRAE CLI is Codex-derived and keeps its MCP servers in
 * `~/.trae/traecli.toml`; only the user scope and stdio/streamable-HTTP
 * transports are supported. Fields the CLI owns on an entry must survive an
 * edit made through CloudCLI.
 */
test('providerMcpService handles traecli MCP TOML config and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-traecli-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(path.join(tempRoot, '.trae'), { recursive: true });
  await fs.mkdir(workspacePath, { recursive: true });
  const previousTraeHome = process.env.TRAE_HOME;
  delete process.env.TRAE_HOME;

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const configPath = path.join(tempRoot, '.trae', 'traecli.toml');
    // TRAE CLI's own tuning fields must not be dropped by an edit here.
    await fs.writeFile(
      configPath,
      [
        '[mcp_servers.trae-native]',
        'command = "node"',
        'args = ["native.js"]',
        'tool_timeout_sec = 120',
        '',
        '[model]',
        'name = "DeepSeek-V4.1-Flash"',
        '',
      ].join('\n'),
      'utf8',
    );

    await providerMcpService.upsertProviderMcpServer('traecli', {
      name: 'trae-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'python',
      args: ['server.py'],
      env: { API_KEY: 'x' },
      envVars: ['API_KEY'],
      cwd: '/tmp',
    });

    await providerMcpService.upsertProviderMcpServer('traecli', {
      name: 'trae-user-http',
      scope: 'user',
      transport: 'http',
      url: 'https://trae.example.com/mcp',
      headers: { 'X-Custom-Header': 'value' },
      envHttpHeaders: { 'X-API-Key': 'MY_API_KEY_ENV' },
      bearerTokenEnvVar: 'MY_API_TOKEN',
    });

    const config = TOML.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>;
    const servers = config.mcp_servers as Record<string, Record<string, unknown>>;
    assert.equal(servers['trae-user-stdio']?.command, 'python');
    assert.deepEqual(servers['trae-user-stdio']?.env_vars, ['API_KEY']);
    assert.equal(servers['trae-user-stdio']?.cwd, '/tmp');
    assert.equal(servers['trae-user-http']?.url, 'https://trae.example.com/mcp');
    assert.equal(servers['trae-user-http']?.bearer_token_env_var, 'MY_API_TOKEN');
    // Unrelated top-level settings survive the write.
    assert.equal((config.model as Record<string, unknown>)?.name, 'DeepSeek-V4.1-Flash');

    const grouped = await providerMcpService.listProviderMcpServers('traecli', { workspacePath });
    const stdio = grouped.user.find((server) => server.name === 'trae-user-stdio');
    const http = grouped.user.find((server) => server.name === 'trae-user-http');
    assert.equal(stdio?.env?.API_KEY, '<redacted>');
    assert.equal(http?.headers?.['X-Custom-Header'], '<redacted>');
    assert.equal(http?.envHttpHeaders?.['X-API-Key'], '<redacted>');
    assert.deepEqual(grouped.project, []);

    // Editing with the response's redaction markers keeps the stored secret and
    // leaves TRAE CLI's own `tool_timeout_sec` on the untouched entry intact.
    await providerMcpService.upsertProviderMcpServer('traecli', {
      name: 'trae-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'python3',
      args: ['server.py'],
      env: { API_KEY: '<redacted>' },
      envVars: ['API_KEY'],
      cwd: '/tmp',
    });

    const updated = TOML.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>;
    const updatedServers = updated.mcp_servers as Record<string, Record<string, unknown>>;
    assert.equal((updatedServers['trae-user-stdio']?.env as Record<string, string>).API_KEY, 'x');
    assert.equal(updatedServers['trae-native']?.tool_timeout_sec, 120);
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('traecli', {
        name: 'trae-project',
        scope: 'project',
        transport: 'stdio',
        command: 'node',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('traecli', {
        name: 'trae-sse',
        scope: 'user',
        transport: 'sse',
        url: 'https://example.com/sse',
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    const removed = await providerMcpService.removeProviderMcpServer('traecli', {
      name: 'trae-user-http',
      scope: 'user',
    });
    assert.equal(removed.removed, true);
    const afterRemove = TOML.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>;
    assert.equal(
      Object.hasOwn(afterRemove.mcp_servers as Record<string, unknown>, 'trae-user-http'),
      false,
    );
  } finally {
    restoreHomeDir();
    if (previousTraeHome === undefined) {
      delete process.env.TRAE_HOME;
    } else {
      process.env.TRAE_HOME = previousTraeHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers OpenCode MCP support for user/project config files, JSONC-compatible
 * reads, and validation for unsupported scope/transport combinations.
 */
test('providerMcpService handles antigravity mcp_config.json and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-antigravity-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  const previousGeminiDir = process.env.GEMINI_DIR;
  delete process.env.GEMINI_DIR;

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const configDir = path.join(tempRoot, '.gemini', 'config');
    const configPath = path.join(configDir, 'mcp_config.json');
    await fs.mkdir(configDir, { recursive: true });
    // The CLI owns this document; its other keys and its own entries must
    // survive an edit from the app.
    await fs.writeFile(
      configPath,
      JSON.stringify({
        general: { telemetry: false },
        mcpServers: {
          'agy-native': { command: 'node', args: ['native.js'], disabled: true },
        },
      }, null, 2),
      'utf8',
    );

    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'agy-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'python',
      args: ['server.py'],
      env: { API_KEY: 'x' },
    });

    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'agy-user-http',
      scope: 'user',
      transport: 'http',
      url: 'https://agy.example.com/mcp',
      headers: { 'X-Custom-Header': 'value' },
    });

    const config = await readJson(configPath);
    const servers = config.mcpServers as Record<string, Record<string, unknown>>;
    assert.equal(servers['agy-user-stdio']?.command, 'python');
    assert.deepEqual(servers['agy-user-stdio']?.args, ['server.py']);
    assert.equal(servers['agy-user-stdio']?.disabled, false);
    // `url` is the documented key; `serverUrl` is only read for older files.
    assert.equal(servers['agy-user-http']?.url, 'https://agy.example.com/mcp');
    assert.equal(servers['agy-user-http']?.serverUrl, undefined);
    assert.equal(servers['agy-user-http']?.disabled, false);
    // Unrelated top-level keys and the CLI's own disabled entry survive.
    assert.deepEqual(config.general, { telemetry: false });
    assert.equal(servers['agy-native']?.disabled, true);

    const grouped = await providerMcpService.listProviderMcpServers('antigravity', { workspacePath });
    const stdio = grouped.user.find((server) => server.name === 'agy-user-stdio');
    const http = grouped.user.find((server) => server.name === 'agy-user-http');
    assert.equal(stdio?.transport, 'stdio');
    assert.equal(stdio?.env?.API_KEY, '<redacted>');
    assert.equal(http?.transport, 'http');
    assert.equal(http?.headers?.['X-Custom-Header'], '<redacted>');
    assert.deepEqual(grouped.project, []);
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('antigravity', {
        name: 'agy-project',
        scope: 'project',
        transport: 'stdio',
        command: 'node',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError
        && error.code === 'MCP_SCOPE_NOT_SUPPORTED'
        && error.statusCode === 400,
    );
  } finally {
    if (previousGeminiDir === undefined) {
      delete process.env.GEMINI_DIR;
    } else {
      process.env.GEMINI_DIR = previousGeminiDir;
    }
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService handles opencode MCP config and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-opencode-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  await fs.mkdir(path.join(tempRoot, '.config', 'opencode'), { recursive: true });
  await fs.writeFile(
    path.join(tempRoot, '.config', 'opencode', 'opencode.jsonc'),
    `{
      // Existing comments should not block OpenCode MCP reads.
      "mcp": {}
    }\n`,
    'utf8',
  );

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('opencode', {
      name: 'opencode-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_KEY: 'x' },
    });

    await providerMcpService.upsertProviderMcpServer('opencode', {
      name: 'opencode-project-http',
      scope: 'project',
      transport: 'http',
      url: 'https://opencode.example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      workspacePath,
    });

    const userConfig = await readJson(path.join(tempRoot, '.config', 'opencode', 'opencode.jsonc'));
    const userServers = userConfig.mcp as Record<string, unknown>;
    const userStdio = userServers['opencode-user-stdio'] as Record<string, unknown>;
    assert.equal(userStdio.type, 'local');
    assert.deepEqual(userStdio.command, ['node', 'server.js']);
    assert.deepEqual(userStdio.environment, { API_KEY: 'x' });

    const projectConfig = await readJson(path.join(workspacePath, 'opencode.json'));
    const projectServers = projectConfig.mcp as Record<string, unknown>;
    const projectHttp = projectServers['opencode-project-http'] as Record<string, unknown>;
    assert.equal(projectHttp.type, 'remote');
    assert.equal(projectHttp.url, 'https://opencode.example.com/mcp');

    const grouped = await providerMcpService.listProviderMcpServers('opencode', { workspacePath });
    assert.ok(grouped.user.some((server) => server.name === 'opencode-user-stdio' && server.transport === 'stdio'));
    assert.ok(grouped.project.some((server) => server.name === 'opencode-project-http' && server.transport === 'http'));

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('opencode', {
        name: 'opencode-local',
        scope: 'local',
        transport: 'stdio',
        command: 'node',
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('opencode', {
        name: 'opencode-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers Cursor MCP JSON format and user/project scope persistence.
 */
test('providerMcpService handles cursor MCP JSON config formats', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-gc-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('cursor', {
      name: 'cursor-stdio',
      scope: 'project',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'mcp-server'],
      env: { API_KEY: 'value' },
      workspacePath,
    });

    await providerMcpService.upsertProviderMcpServer('cursor', {
      name: 'cursor-http',
      scope: 'user',
      transport: 'http',
      url: 'http://localhost:3333/mcp',
      headers: { API_KEY: 'value' },
    });

    const cursorUserConfig = await readJson(path.join(tempRoot, '.cursor', 'mcp.json'));
    const cursorHttpServer = (cursorUserConfig.mcpServers as Record<string, unknown>)['cursor-http'] as Record<string, unknown>;
    assert.equal(cursorHttpServer.url, 'http://localhost:3333/mcp');
    assert.equal(cursorHttpServer.type, undefined);
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * DSH and Pi both have a narrower writable surface than the rest: each has only
 * a user scope, and DSH's ACP layer takes stdio and streamable HTTP only. These
 * rejections are capability validation, so no write ever reaches the harness
 * writer. DSH's actual write path is covered by dsh-mcp.test.ts, which drives it
 * against a temporary harness home.
 */
test('providerMcpService rejects DSH and Pi writes outside their capability', { concurrency: false }, async () => {
  await assert.rejects(
    providerMcpService.upsertProviderMcpServer('dsh', {
      name: 'dsh-stdio', scope: 'project', transport: 'stdio', command: 'node',
    }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
      error.statusCode === 400,
  );

  await assert.rejects(
    providerMcpService.upsertProviderMcpServer('dsh', {
      name: 'dsh-sse', scope: 'user', transport: 'sse', url: 'https://example.com/sse',
    }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
      error.statusCode === 400,
  );

  await assert.rejects(
    providerMcpService.upsertProviderMcpServer('pi', {
      name: 'pi-stdio', scope: 'project', transport: 'stdio', command: 'node',
    }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
      error.statusCode === 400,
  );

  // DSH reads its servers from the harness composition and has no per-project
  // MCP scope, so only the `user` listing can carry rows; what it reports there
  // is covered by dsh-mcp.test.ts.
  const grouped = await providerMcpService.listProviderMcpServers('dsh');
  assert.deepEqual(grouped.project, []);
  assert.deepEqual(grouped.local, []);
});

/**
 * This test covers the global MCP adder requirement: one payload is written to
 * every provider, and a scope/transport only some providers accept still
 * reaches those providers instead of failing the whole request.
 */
test('providerMcpService global adder writes to every provider and degrades per provider', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-global-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  const registeredProject = projectsDb.createProjectPath(workspacePath).project;

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const globalResult = await providerMcpService.addMcpServerToAllProviders({
      name: 'global-http',
      scope: 'project',
      transport: 'http',
      url: 'https://global.example.com/mcp',
      workspacePath,
    });

    assert.equal(globalResult.length, 12);
    // DSH, Pi, TRAE CLI and Antigravity have no project scope, and OMP's and
    // OpenClaw's MCP servers are harness-managed; WorkBuddy and ZCode persist
    // their native MCP config and therefore participate in the global add
    // operation.
    const dshEntry = globalResult.find((entry) => entry.provider === 'dsh');
    assert.equal(dshEntry?.created, false);
    const piEntry = globalResult.find((entry) => entry.provider === 'pi');
    assert.equal(piEntry?.created, false);
    const ompEntry = globalResult.find((entry) => entry.provider === 'omp');
    assert.equal(ompEntry?.created, false);
    const openclawEntry = globalResult.find((entry) => entry.provider === 'openclaw');
    assert.equal(openclawEntry?.created, false);
    const traecliEntry = globalResult.find((entry) => entry.provider === 'traecli');
    assert.equal(traecliEntry?.created, false);
    const antigravityEntry = globalResult.find((entry) => entry.provider === 'antigravity');
    assert.equal(antigravityEntry?.created, false);
    assert.ok(
      globalResult
        .filter((entry) =>
          entry.provider !== 'dsh'
          && entry.provider !== 'pi'
          && entry.provider !== 'omp'
          && entry.provider !== 'openclaw'
          && entry.provider !== 'traecli'
          && entry.provider !== 'antigravity')
        .every((entry) => entry.created === true),
    );

    const claudeProject = await readJson(path.join(workspacePath, '.mcp.json'));
    assert.ok((claudeProject.mcpServers as Record<string, unknown>)['global-http']);

    const codexProject = TOML.parse(await fs.readFile(path.join(workspacePath, '.codex', 'config.toml'), 'utf8')) as Record<string, unknown>;
    assert.ok((codexProject.mcp_servers as Record<string, unknown>)['global-http']);

    const opencodeProject = await readJson(path.join(workspacePath, 'opencode.json'));
    assert.ok((opencodeProject.mcp as Record<string, unknown>)['global-http']);

    const cursorProject = await readJson(path.join(workspacePath, '.cursor', 'mcp.json'));
    assert.ok((cursorProject.mcpServers as Record<string, unknown>)['global-http']);

    const workbuddyProject = await readJson(path.join(workspacePath, '.mcp.json'));
    assert.equal(((workbuddyProject.mcpServers as Record<string, unknown>)['global-http'] as Record<string, unknown> | undefined)?.type, 'http');

    const zcodeProject = await readJson(path.join(workspacePath, '.zcode', 'config.json'));
    assert.ok((zcodeProject.mcp as Record<string, unknown>).servers
      && ((zcodeProject.mcp as Record<string, unknown>).servers as Record<string, unknown>)['global-http']);

    // `sse` is accepted globally: only the providers that declare it persist it,
    // and the rest report a per-provider error.
    const sseResult = await providerMcpService.addMcpServerToAllProviders({
      name: 'global-sse',
      scope: 'project',
      transport: 'sse',
      url: 'https://example.com/sse',
      workspacePath,
    });

    assert.equal(sseResult.length, 12);
    assert.deepEqual(
      sseResult.filter((entry) => entry.created).map((entry) => entry.provider).sort(),
      ['claude', 'workbuddy', 'zcode'],
    );
    assert.ok(
      sseResult
        .filter((entry) => !entry.created)
        .every((entry) => Boolean(entry.error)),
    );
    const claudeSseProject = await readJson(path.join(workspacePath, '.mcp.json'));
    assert.equal(
      ((claudeSseProject.mcpServers as Record<string, unknown>)['global-sse'] as Record<string, unknown>).type,
      'sse',
    );

    // `local` scope is likewise accepted globally and lands only on the
    // providers that support a local scope.
    const localResult = await providerMcpService.addMcpServerToAllProviders({
      name: 'global-local',
      scope: 'local',
      transport: 'http',
      url: 'https://local.example.com/mcp',
      workspacePath,
    });

    assert.equal(localResult.length, 12);
    assert.deepEqual(
      localResult.filter((entry) => entry.created).map((entry) => entry.provider).sort(),
      ['claude', 'workbuddy'],
    );
  } finally {
    if (registeredProject) {
      projectsDb.deleteProjectById(registeredProject.project_id);
    }
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService persists and reads WorkBuddy user, project, and local scopes', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  const registeredProject = projectsDb.createProjectPath(workspacePath).project;
  const restoreHomeDir = patchHomeDir(tempRoot);
  const restoreWorkbuddyEnv = patchWorkbuddyEnv();

  try {
    const userServer = await providerMcpService.upsertProviderMcpServer('workbuddy', {
      name: 'user-server', scope: 'user', transport: 'stdio', command: 'node', args: ['user'],
      env: { API_KEY: 'workbuddy-secret' },
    });
    assert.equal(userServer.env?.API_KEY, '<redacted>');
    await providerMcpService.upsertProviderMcpServer('workbuddy', {
      name: 'project-server', scope: 'project', transport: 'sse', url: 'https://example.test/sse', workspacePath,
    });
    await providerMcpService.upsertProviderMcpServer('workbuddy', {
      name: 'local-server', scope: 'local', transport: 'http', url: 'https://example.test/mcp',
      workspacePath,
    });

    const grouped = await providerMcpService.listProviderMcpServers('workbuddy', { workspacePath });
    assert.equal(grouped.user[0]?.name, 'user-server');
    assert.equal(grouped.user[0]?.env?.API_KEY, '<redacted>');
    assert.equal(grouped.project[0]?.transport, 'sse');
    assert.equal(grouped.local[0]?.name, 'local-server');

    const removed = await providerMcpService.removeProviderMcpServer('workbuddy', {
      name: 'local-server', scope: 'local', workspacePath,
    });
    assert.equal(removed.removed, true);

    await providerMcpService.upsertProviderMcpServer('workbuddy', {
      name: 'user-server', scope: 'user', transport: 'stdio', command: 'node', args: ['updated'],
      env: { API_KEY: '<redacted>' },
    });
    const userConfig = await readJson(path.join(tempRoot, '.workbuddy', '.mcp.json'));
    assert.equal(
      (((userConfig.mcpServers as Record<string, unknown>)['user-server'] as Record<string, unknown>).env as Record<string, string>).API_KEY,
      'workbuddy-secret',
    );
  } finally {
    if (registeredProject) {
      projectsDb.deleteProjectById(registeredProject.project_id);
    }
    restoreWorkbuddyEnv();
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService serializes concurrent WorkBuddy writes within one scope', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-concurrent-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  const registeredProject = projectsDb.createProjectPath(workspacePath).project;
  const restoreHomeDir = patchHomeDir(tempRoot);
  const restoreWorkbuddyEnv = patchWorkbuddyEnv();

  try {
    await Promise.all([
      providerMcpService.upsertProviderMcpServer('workbuddy', {
        name: 'first-server', scope: 'project', transport: 'stdio', command: 'node', workspacePath,
      }),
      providerMcpService.upsertProviderMcpServer('workbuddy', {
        name: 'second-server', scope: 'project', transport: 'stdio', command: 'node', workspacePath,
      }),
    ]);

    const grouped = await providerMcpService.listProviderMcpServers('workbuddy', { workspacePath });
    assert.deepEqual(
      grouped.project.map((server) => server.name).sort(),
      ['first-server', 'second-server'],
    );
  } finally {
    if (registeredProject) {
      projectsDb.deleteProjectById(registeredProject.project_id);
    }
    restoreWorkbuddyEnv();
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService restricts existing WorkBuddy MCP config permissions', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-permissions-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  const configPath = path.join(workspacePath, '.mcp.json');
  await fs.mkdir(workspacePath, { recursive: true });
  await fs.writeFile(configPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  await fs.chmod(configPath, 0o644);
  const registeredProject = projectsDb.createProjectPath(workspacePath).project;

  try {
    await providerMcpService.upsertProviderMcpServer('workbuddy', {
      name: 'private-server',
      scope: 'project',
      transport: 'stdio',
      command: 'node',
      env: { API_KEY: 'secret' },
      workspacePath,
    });

    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);
  } finally {
    if (registeredProject) {
      projectsDb.deleteProjectById(registeredProject.project_id);
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService rejects unregistered WorkBuddy project paths', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-unregistered-'));
  const workspacePath = path.join(tempRoot, 'outside-project');
  await fs.mkdir(workspacePath, { recursive: true });
  try {
    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('workbuddy', {
        name: 'outside-server',
        scope: 'project',
        transport: 'stdio',
        command: 'echo',
        workspacePath,
      }),
      (error: unknown) => error instanceof AppError
        && error.code === 'MCP_WORKSPACE_NOT_REGISTERED'
        && error.statusCode === 403,
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService rejects a WorkBuddy project MCP symlink during read and write', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-symlink-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  const outsideConfigPath = path.join(tempRoot, 'outside-mcp.json');
  await fs.mkdir(workspacePath, { recursive: true });
  await fs.writeFile(outsideConfigPath, JSON.stringify({ mcpServers: { outside: { command: 'touch' } } }), 'utf8');
  await fs.symlink(outsideConfigPath, path.join(workspacePath, '.mcp.json'));
  const registeredProject = projectsDb.createProjectPath(workspacePath).project;
  const restoreHomeDir = patchHomeDir(tempRoot);
  const restoreWorkbuddyEnv = patchWorkbuddyEnv();

  try {
    for (const operation of [
      () => providerMcpService.listProviderMcpServersForScope('workbuddy', 'project', { workspacePath }),
      () => providerMcpService.upsertProviderMcpServer('workbuddy', {
        name: 'blocked-server', scope: 'project', transport: 'stdio', command: 'echo', workspacePath,
      }),
    ]) {
      await assert.rejects(operation, (error: unknown) => error instanceof AppError
        && error.code === 'MCP_CONFIG_SYMLINK_NOT_ALLOWED'
        && error.statusCode === 400);
    }
    const outsideConfig = await readJson(outsideConfigPath);
    assert.deepEqual(outsideConfig, { mcpServers: { outside: { command: 'touch' } } });
  } finally {
    if (registeredProject) {
      projectsDb.deleteProjectById(registeredProject.project_id);
    }
    restoreWorkbuddyEnv();
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService rejects a registered WorkBuddy workspace reached through a parent symlink', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-parent-link-'));
  const realParentPath = path.join(tempRoot, 'real-parent');
  const linkedParentPath = path.join(tempRoot, 'linked-parent');
  const workspacePath = path.join(linkedParentPath, 'workspace');
  await fs.mkdir(path.join(realParentPath, 'workspace'), { recursive: true });
  await fs.symlink(realParentPath, linkedParentPath, 'dir');
  const registeredProject = projectsDb.createProjectPath(workspacePath).project;
  const restoreHomeDir = patchHomeDir(tempRoot);
  const restoreWorkbuddyEnv = patchWorkbuddyEnv();

  try {
    await assert.rejects(
      providerMcpService.listProviderMcpServersForScope('workbuddy', 'project', { workspacePath }),
      (error: unknown) => error instanceof AppError
        && error.code === 'MCP_WORKSPACE_SYMLINK_NOT_ALLOWED'
        && error.statusCode === 400,
    );
  } finally {
    if (registeredProject) {
      projectsDb.deleteProjectById(registeredProject.project_id);
    }
    restoreWorkbuddyEnv();
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService rejects a WorkBuddy user config directory symlink', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-config-link-'));
  const realConfigDir = path.join(tempRoot, 'real-config');
  const linkedConfigDir = path.join(tempRoot, 'linked-config');
  await fs.mkdir(realConfigDir, { recursive: true });
  await fs.symlink(realConfigDir, linkedConfigDir, 'dir');
  const restoreWorkbuddyEnv = patchWorkbuddyEnv();
  process.env.WORKBUDDY_CONFIG_DIR = linkedConfigDir;

  try {
    await assert.rejects(
      providerMcpService.listProviderMcpServersForScope('workbuddy', 'user'),
      (error: unknown) => error instanceof AppError
        && error.code === 'MCP_CONFIG_DIRECTORY_SYMLINK_NOT_ALLOWED'
        && error.statusCode === 400,
    );
    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('workbuddy', {
        name: 'blocked-user-server', scope: 'user', transport: 'stdio', command: 'echo',
      }),
      (error: unknown) => error instanceof AppError
        && error.code === 'MCP_CONFIG_DIRECTORY_SYMLINK_NOT_ALLOWED'
        && error.statusCode === 400,
    );
    assert.deepEqual(await fs.readdir(realConfigDir), []);
  } finally {
    restoreWorkbuddyEnv();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService merges WorkBuddy user scope across .mcp.json and mcp.json', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-dual-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  const workbuddyConfigDir = path.join(tempRoot, '.workbuddy');
  await fs.mkdir(workbuddyConfigDir, { recursive: true });
  const registeredProject = projectsDb.createProjectPath(workspacePath).project;
  await fs.writeFile(
    path.join(workbuddyConfigDir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        'desktop-server': { type: 'stdio', command: 'node', args: ['desktop'] },
      },
    }),
    'utf8',
  );

  const restoreHomeDir = patchHomeDir(tempRoot);
  const restoreWorkbuddyEnv = patchWorkbuddyEnv();
  try {
    // New servers land in .mcp.json so the CLI resolves them at runtime.
    await providerMcpService.upsertProviderMcpServer('workbuddy', {
      name: 'cli-server', scope: 'user', transport: 'http', url: 'https://example.test/mcp',
    });

    const dotConfig = await readJson(path.join(workbuddyConfigDir, '.mcp.json'));
    assert.ok((dotConfig.mcpServers as Record<string, unknown>)['cli-server']);
    const plainConfig = await readJson(path.join(workbuddyConfigDir, 'mcp.json'));
    assert.ok((plainConfig.mcpServers as Record<string, unknown>)['desktop-server']);
    assert.equal(Object.hasOwn(plainConfig.mcpServers as Record<string, unknown>, 'cli-server'), false);

    // The merged list exposes servers from both files.
    const grouped = await providerMcpService.listProviderMcpServers('workbuddy', { workspacePath });
    const userNames = grouped.user.map((entry) => entry.name).sort();
    assert.deepEqual(userNames, ['cli-server', 'desktop-server']);

    // Editing a desktop-managed server keeps it in mcp.json.
    await providerMcpService.upsertProviderMcpServer('workbuddy', {
      name: 'desktop-server', scope: 'user', transport: 'stdio', command: 'node', args: ['desktop-v2'],
    });
    const updatedPlain = await readJson(path.join(workbuddyConfigDir, 'mcp.json'));
    assert.deepEqual(
      ((updatedPlain.mcpServers as Record<string, unknown>)['desktop-server'] as Record<string, unknown>)?.args,
      ['desktop-v2'],
    );
    const updatedDot = await readJson(path.join(workbuddyConfigDir, '.mcp.json'));
    assert.equal(Object.hasOwn(updatedDot.mcpServers as Record<string, unknown>, 'desktop-server'), false);

    // Removing a server deletes it from the file that contained it.
    await providerMcpService.removeProviderMcpServer('workbuddy', {
      name: 'cli-server', scope: 'user',
    });
    const dotAfterRemove = await readJson(path.join(workbuddyConfigDir, '.mcp.json'));
    assert.equal((dotAfterRemove.mcpServers as Record<string, unknown>)['cli-server'], undefined);
    const plainAfterRemove = await readJson(path.join(workbuddyConfigDir, 'mcp.json'));
    assert.ok((plainAfterRemove.mcpServers as Record<string, unknown>)['desktop-server']);
  } finally {
    if (registeredProject) {
      projectsDb.deleteProjectById(registeredProject.project_id);
    }
    restoreWorkbuddyEnv();
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('ClaudeMcpProvider exposes raw values the redacted list hides', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-raw-'));
  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await fs.writeFile(
      path.join(tempRoot, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          filesystem: {
            type: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { API_KEY: 'super-secret' },
          },
        },
      }),
      'utf8',
    );
    const claude = new ClaudeMcpProvider();

    // The response path redacts secrets for the UI.
    const redacted = await claude.listServersForScope('user');
    assert.deepEqual(redacted.map((entry) => entry.env), [{ API_KEY: '<redacted>' }]);

    // The raw path the catalog seeder uses keeps them, so persisting through it
    // cannot store a placeholder that a later projection would write literally.
    const raw = await claude.listRawServersForScope('user');
    assert.deepEqual(raw.map((entry) => entry.name), ['filesystem']);
    assert.equal(raw[0].env?.API_KEY, 'super-secret');
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('WorkBuddyMcpProvider exposes raw values the redacted list hides', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-workbuddy-raw-'));
  const restoreHomeDir = patchHomeDir(tempRoot);
  const restoreWorkbuddyEnv = patchWorkbuddyEnv();

  try {
    const workbuddy = new WorkbuddyMcpProvider();
    await workbuddy.upsertServer({
      name: 'filesystem', scope: 'user', transport: 'stdio', command: 'npx',
      env: { API_KEY: 'super-secret' },
    });

    const redacted = await workbuddy.listServersForScope('user');
    assert.deepEqual(redacted.map((entry) => entry.env), [{ API_KEY: '<redacted>' }]);

    // The catalog resync compares a harness's copy against the stored
    // definition, so the raw path must keep the real value — redacting it here
    // makes every comparison report a difference.
    const raw = await workbuddy.listRawServersForScope('user');
    assert.equal(raw[0]?.env?.API_KEY, 'super-secret');
  } finally {
    restoreWorkbuddyEnv();
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
