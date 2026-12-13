import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import TOML from '@iarna/toml';

import { getTraeHomeDir } from '@/modules/providers/list/traecli/traecli-models.provider.js';
import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import {
  AppError,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
} from '@/shared/utils.js';

/** The user-level config TRAE CLI reads and `traecli mcp` writes. */
const TRAECLI_CONFIG_FILE = 'traecli.toml';

/** Connection fields this adapter owns; every other key on an entry belongs to TRAE CLI. */
const TRAECLI_CONNECTION_FIELDS = [
  'type',
  'command',
  'args',
  'env',
  'env_vars',
  'cwd',
  'url',
  'bearer_token_env_var',
  'http_headers',
  'env_http_headers',
] as const;

const configPath = (): string => path.join(getTraeHomeDir(), TRAECLI_CONFIG_FILE);

const readTraeConfig = async (): Promise<Record<string, unknown>> => {
  let content: string;
  try {
    content = await readFile(configPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }

  try {
    return readObjectRecord(TOML.parse(content)) ?? {};
  } catch {
    throw new AppError(`TRAE CLI config at ${configPath()} is not valid TOML.`, {
      code: 'TRAECLI_CONFIG_INVALID',
      statusCode: 400,
    });
  }
};

/**
 * Rebuilds one entry for writing: fields TRAE CLI owns (`startup_timeout_sec`,
 * `tool_timeout_sec`, `enabled_tools`, `defer`, OAuth settings, …) survive an
 * edit from CloudCLI, while the connection fields come from `next`. An entry
 * that is not being changed is returned untouched.
 */
const mergeEntry = (persisted: unknown, next: unknown): unknown => {
  const nextRecord = readObjectRecord(next);
  if (!nextRecord) {
    return next;
  }

  const previous = readObjectRecord(persisted);
  if (!previous || JSON.stringify(previous) === JSON.stringify(nextRecord)) {
    return next;
  }

  const preserved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(previous)) {
    if (!(TRAECLI_CONNECTION_FIELDS as readonly string[]).includes(key)) {
      preserved[key] = value;
    }
  }

  return { ...preserved, ...nextRecord };
};

/**
 * Provider registry MCP adapter for TRAE CLI.
 *
 * TRAE CLI is Codex-derived and keeps its MCP servers under `mcp_servers` in
 * `~/.trae/traecli.toml`; `traecli mcp` reads and writes that same table. The
 * CLI exposes only a global ("user") scope, so this adapter advertises `user`
 * alone and speaks the CLI's two transports: stdio and streamable HTTP.
 *
 * The file also holds unrelated TRAE settings, so writes re-read the whole
 * document and replace only `mcp_servers`; per-entry merges keep the fields
 * TRAE owns. The file is created with the same 0600 mode `traecli mcp` uses,
 * because MCP entries can carry API keys in `env` / `http_headers`.
 */
export class TraecliMcpProvider extends McpProvider {
  constructor() {
    super('traecli', ['user'], ['stdio', 'http']);
  }

  protected async readScopedServers(_scope: McpScope, _workspacePath: string): Promise<Record<string, unknown>> {
    const config = await readTraeConfig();
    return readObjectRecord(config.mcp_servers) ?? {};
  }

  protected async writeScopedServers(
    _scope: McpScope,
    _workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    const filePath = configPath();
    const config = await readTraeConfig();
    const persisted = readObjectRecord(config.mcp_servers) ?? {};
    config.mcp_servers = Object.fromEntries(
      Object.entries(servers).map(([name, entry]) => [name, mergeEntry(persisted[name], entry)]),
    );

    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, TOML.stringify(config as never), { encoding: 'utf8', mode: 0o600 });
    await chmod(filePath, 0o600);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', {
          code: 'MCP_COMMAND_REQUIRED',
          statusCode: 400,
        });
      }

      return {
        command: input.command,
        args: input.args ?? [],
        ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        ...(input.envVars?.length ? { env_vars: input.envVars } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        // CloudCLI's per-harness switch is the enable control, so an upsert
        // turns back on an entry disabled through `traecli mcp disable`.
        enabled: true,
      };
    }

    if (!input.url?.trim()) {
      throw new AppError('url is required for http MCP servers.', {
        code: 'MCP_URL_REQUIRED',
        statusCode: 400,
      });
    }

    return {
      url: input.url,
      ...(input.bearerTokenEnvVar ? { bearer_token_env_var: input.bearerTokenEnvVar } : {}),
      ...(input.headers && Object.keys(input.headers).length > 0 ? { http_headers: input.headers } : {}),
      ...(input.envHttpHeaders && Object.keys(input.envHttpHeaders).length > 0
        ? { env_http_headers: input.envHttpHeaders }
        : {}),
      enabled: true,
    };
  }

  protected normalizeServerConfig(
    scope: McpScope,
    name: string,
    rawConfig: unknown,
  ): ProviderMcpServer | null {
    const config = readObjectRecord(rawConfig);
    if (!config) {
      return null;
    }

    if (typeof config.command === 'string') {
      return {
        provider: 'traecli',
        name,
        scope,
        transport: 'stdio',
        command: config.command,
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
        cwd: readOptionalString(config.cwd),
        envVars: readStringArray(config.env_vars),
      };
    }

    if (typeof config.url === 'string') {
      return {
        provider: 'traecli',
        name,
        scope,
        transport: 'http',
        url: config.url,
        headers: readStringRecord(config.http_headers),
        bearerTokenEnvVar: readOptionalString(config.bearer_token_env_var),
        envHttpHeaders: readStringRecord(config.env_http_headers),
      };
    }

    return null;
  }
}
