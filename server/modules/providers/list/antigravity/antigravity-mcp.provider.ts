import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { getAntigravityMcpConfigPath } from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import {
  AppError,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
} from '@/shared/utils.js';

/**
 * Fields this adapter owns on one entry; every other key belongs to the CLI.
 *
 * `disabled` is kept rather than dropped so an entry the user turned off in
 * `agy` keeps its state when the app rewrites the file.
 */
const ANTIGRAVITY_CONNECTION_FIELDS = ['command', 'args', 'env', 'serverUrl', 'url', 'headers', 'disabled'] as const;

/**
 * Provider registry MCP adapter for the Antigravity CLI.
 *
 * The CLI reads `~/.gemini/config/mcp_config.json` at session start — verified
 * against 1.5.32: a session created with an empty `mcpServers` list still sees
 * the servers in that file. So the file is the integration point, and the ACP
 * runtime deliberately does not inject definitions.
 *
 * There is one global ("user") scope. The CLI speaks stdio (`command`) and
 * streamable HTTP (`serverUrl`, with `url` accepted as the legacy spelling).
 * The file also holds unrelated keys, so a write re-reads the document and
 * replaces only `mcpServers`; entries the user disabled stay disabled.
 */
export class AntigravityMcpProvider extends McpProvider {
  constructor() {
    super('antigravity', ['user'], ['stdio', 'http']);
  }

  protected async readScopedServers(_scope: McpScope, _workspacePath: string): Promise<Record<string, unknown>> {
    const config = await readAntigravityMcpConfig();
    return readObjectRecord(config.mcpServers) ?? {};
  }

  protected async writeScopedServers(
    _scope: McpScope,
    _workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    const filePath = getAntigravityMcpConfigPath();
    const config = await readAntigravityMcpConfig();
    const persisted = readObjectRecord(config.mcpServers) ?? {};
    config.mcpServers = Object.fromEntries(
      Object.entries(servers).map(([name, entry]) => [name, mergeEntry(persisted[name], entry)]),
    );

    await mkdir(path.dirname(filePath), { recursive: true });
    // The CLI writes this file 0600; entries can carry API keys in `env` and
    // `headers`, so the mode is preserved on every rewrite.
    await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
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
        ...(input.args?.length ? { args: input.args } : {}),
        ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        // CloudCLI's per-harness switch is the enable control, so an upsert
        // turns back on an entry disabled in the CLI's own settings.
        disabled: false,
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
      ...(input.headers && Object.keys(input.headers).length > 0 ? { headers: input.headers } : {}),
      disabled: false,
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
        provider: 'antigravity',
        name,
        scope,
        transport: 'stdio',
        command: config.command,
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
      };
    }

    // `url` is the documented key; `serverUrl` is the legacy spelling the CLI
    // still accepts, and an older file may use it.
    const url = readOptionalString(config.url) ?? readOptionalString(config.serverUrl);
    if (url) {
      return {
        provider: 'antigravity',
        name,
        scope,
        transport: 'http',
        url,
        headers: readStringRecord(config.headers),
      };
    }

    return null;
  }
}

/**
 * Rebuilds one entry for writing: keys the CLI owns (`disabled`, and anything a
 * future release adds) survive an edit from CloudCLI, while the connection
 * fields come from `next`.
 */
function mergeEntry(persisted: unknown, next: unknown): unknown {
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
    if (!(ANTIGRAVITY_CONNECTION_FIELDS as readonly string[]).includes(key)) {
      preserved[key] = value;
    }
  }

  return { ...preserved, ...nextRecord };
}

/** Reads the MCP document, treating a missing file as an empty one. */
async function readAntigravityMcpConfig(): Promise<Record<string, unknown>> {
  const filePath = getAntigravityMcpConfigPath();
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }

  try {
    return readObjectRecord(JSON.parse(content)) ?? {};
  } catch {
    throw new AppError(`Antigravity MCP config at ${filePath} is not valid JSON.`, {
      code: 'ANTIGRAVITY_MCP_CONFIG_INVALID',
      statusCode: 400,
    });
  }
}
