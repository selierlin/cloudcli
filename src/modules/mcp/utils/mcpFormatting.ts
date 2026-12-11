import {
  MCP_CATALOG_FORM_PROVIDER,
  MCP_GLOBAL_SUPPORTED_TRANSPORTS,
  MCP_SUPPORTED_TRANSPORTS,
  MCP_SUPPORTS_WORKING_DIRECTORY,
} from '@/shared/constants';
import type {
  KeyValueMap,
  McpFormState,
  McpProvider,
  McpScope,
  McpTransport,
  ProviderMcpServer,
  UpsertMcpCatalogEntryPayload,
  UpsertProviderMcpServerPayload,
} from '@/shared/types';

type CreateMcpPayloadOptions = {
  supportedTransports?: McpTransport[];
  supportsWorkingDirectory?: boolean;
  includeProviderSpecificFields?: boolean;
  unsupportedTransportMessage?: (transport: McpTransport) => string;
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const readString = (value: unknown): string | undefined => (
  typeof value === 'string' && value.trim() ? value.trim() : undefined
);

const readStringArray = (value: unknown): string[] | undefined => (
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined
);

const readStringRecord = (value: unknown): KeyValueMap | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }

  const normalized: KeyValueMap = {};
  Object.entries(value).forEach(([key, entry]) => {
    if (typeof entry === 'string') {
      normalized[key] = entry;
    }
  });

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

export const formatKeyValueLines = (value: KeyValueMap): string => (
  Object.entries(value).map(([key, entry]) => `${key}=${entry}`).join('\n')
);

export const parseKeyValueLines = (value: string): KeyValueMap => {
  const normalized: KeyValueMap = {};
  value.split('\n').forEach((line) => {
    const [key, ...valueParts] = line.split('=');
    if (key?.trim()) {
      normalized[key.trim()] = valueParts.join('=').trim();
    }
  });
  return normalized;
};

export const parseListLines = (value: string): string[] => (
  value.split('\n').map((entry) => entry.trim()).filter(Boolean)
);

export const maskSecret = (value: unknown): string => {
  const normalizedValue = String(value ?? '');
  if (normalizedValue.length <= 4) {
    return '****';
  }

  return `${normalizedValue.slice(0, 2)}****${normalizedValue.slice(-2)}`;
};

export const isMcpScope = (value: unknown): value is McpScope => (
  value === 'user' || value === 'local' || value === 'project'
);

export const isMcpTransport = (value: unknown): value is McpTransport => (
  value === 'stdio' || value === 'http' || value === 'sse'
);

export const getProjectPath = (project: { fullPath?: string; path?: string }): string => (
  project.fullPath || project.path || ''
);

export const getErrorMessage = (error: unknown): string => (
  error instanceof Error ? error.message : 'Unknown error'
);

/**
 * Machine-readable outcome of reading one pasted MCP JSON document.
 *
 * The parser below and the form's live validation both go through this, so the
 * red error under the textarea and the error thrown on submit can never
 * disagree about what a given document means.
 */
export type McpJsonResolution =
  | {
    ok: true;
    /** Name taken from the `mcpServers` key, when the document was wrapped. */
    name?: string;
    config: Record<string, unknown>;
    transport: McpTransport;
  }
  | {
    ok: false;
    code: 'notAnObject' | 'multipleServers' | 'missingTransport' | 'missingCommand' | 'missingUrl';
    transport?: McpTransport;
  };

/**
 * Picks the transport from an explicit `type` / `transport`, falling back to the
 * shape of the document: a `command` means stdio, a `url` means http. This is
 * the same rule the server applies in `normalizeServerConfig`, so a document
 * Claude Desktop accepts does not need a hand-added `type` here.
 */
const inferTransport = (config: Record<string, unknown>): McpTransport | undefined => {
  const declared = readString(config.transport) ?? readString(config.type);
  if (isMcpTransport(declared)) {
    return declared;
  }

  if (readString(config.command)) {
    return 'stdio';
  }

  if (readString(config.url)) {
    return 'http';
  }

  return undefined;
};

/**
 * Reads a pasted MCP JSON document into a single server definition.
 *
 * Accepts both the bare `{"command": ...}` object this app's own JSON mode
 * renders and the `{"mcpServers": {"<name>": {...}}}` wrapper every
 * Claude Desktop style config ships with. A wrapper holding several servers is
 * rejected rather than silently importing the first — the form edits one server.
 */
export const resolveJsonMcpServer = (parsed: unknown): McpJsonResolution => {
  if (!isRecord(parsed)) {
    return { ok: false, code: 'notAnObject' };
  }

  let config: Record<string, unknown> = parsed;
  let name: string | undefined;

  if (isRecord(parsed.mcpServers)) {
    const entries = Object.entries(parsed.mcpServers);
    if (entries.length !== 1) {
      return { ok: false, code: 'multipleServers' };
    }

    const [key, value] = entries[0];
    if (!isRecord(value)) {
      return { ok: false, code: 'notAnObject' };
    }

    config = value;
    name = key;
  }

  const transport = inferTransport(config);
  if (!transport) {
    return { ok: false, code: 'missingTransport' };
  }

  if (transport === 'stdio' && !readString(config.command)) {
    return { ok: false, code: 'missingCommand' };
  }

  if (transport !== 'stdio' && !readString(config.url)) {
    return { ok: false, code: 'missingUrl', transport };
  }

  return { ok: true, name, config, transport };
};

const assertSupportedTransport = (
  provider: McpProvider,
  transport: McpTransport,
  options?: CreateMcpPayloadOptions,
) => {
  const supportedTransports = options?.supportedTransports ?? MCP_SUPPORTED_TRANSPORTS[provider];
  if (supportedTransports.includes(transport)) {
    return;
  }

  throw new Error(
    options?.unsupportedTransportMessage?.(transport) ?? `${provider} does not support ${transport} MCP servers`,
  );
};

/** Submit-time wording for each {@link McpJsonResolution} failure. */
const MCP_JSON_ERROR_MESSAGES: Record<
  Exclude<McpJsonResolution, { ok: true }>['code'],
  (transport?: McpTransport) => string
> = {
  notAnObject: () => 'JSON configuration must be an object',
  multipleServers: () => 'mcpServers must contain exactly one server',
  missingTransport: () => 'Missing required field: type, command or url',
  missingCommand: () => 'stdio type requires a command field',
  missingUrl: (transport) => `${transport ?? 'http'} type requires a url field`,
};

export const parseJsonMcpPayload = (
  provider: McpProvider,
  formData: McpFormState,
  options?: CreateMcpPayloadOptions,
): UpsertProviderMcpServerPayload => {
  const resolution = resolveJsonMcpServer(JSON.parse(formData.jsonInput) as unknown);
  if (!resolution.ok) {
    throw new Error(MCP_JSON_ERROR_MESSAGES[resolution.code](resolution.transport));
  }

  const { config: parsed, transport } = resolution;

  assertSupportedTransport(provider, transport, options);

  return {
    name: formData.name.trim() || resolution.name || '',
    scope: formData.scope,
    workspacePath: formData.scope === 'user' ? undefined : formData.workspacePath,
    transport,
    command: readString(parsed.command),
    args: readStringArray(parsed.args) ?? [],
    env: readStringRecord(parsed.env) ?? {},
    cwd: (options?.supportsWorkingDirectory ?? MCP_SUPPORTS_WORKING_DIRECTORY[provider])
      ? readString(parsed.cwd)
      : undefined,
    url: readString(parsed.url),
    headers: readStringRecord(parsed.headers ?? parsed.http_headers) ?? {},
    envVars: (options?.includeProviderSpecificFields ?? provider === 'codex')
      ? readStringArray(parsed.envVars ?? parsed.env_vars) ?? []
      : undefined,
    bearerTokenEnvVar: (options?.includeProviderSpecificFields ?? provider === 'codex')
      ? readString(parsed.bearerTokenEnvVar ?? parsed.bearer_token_env_var)
      : undefined,
    envHttpHeaders: (options?.includeProviderSpecificFields ?? provider === 'codex')
      ? readStringRecord(parsed.envHttpHeaders ?? parsed.env_http_headers) ?? {}
      : undefined,
  };
};

/**
 * Renders one stored MCP server back into the JSON text the JSON import mode edits.
 *
 * The inverse of {@link parseJsonMcpPayload}: it re-emits every field that parser
 * reads, so switching an existing server into JSON mode shows its real shape and
 * a round-trip that leaves the text untouched is a no-op. Values the response
 * redacted stay verbatim (`<redacted>`) — the API restores them on save.
 */
export const createJsonInputFromServer = (server: ProviderMcpServer): string => {
  const config: Record<string, unknown> = { type: server.transport };

  if (server.transport === 'stdio') {
    if (server.command) config.command = server.command;
    if (server.args?.length) config.args = server.args;
    if (server.cwd) config.cwd = server.cwd;
  } else {
    if (server.url) config.url = server.url;
    if (server.headers && Object.keys(server.headers).length > 0) config.headers = server.headers;
  }

  if (server.env && Object.keys(server.env).length > 0) config.env = server.env;
  if (server.envVars?.length) config.envVars = server.envVars;
  if (server.bearerTokenEnvVar) config.bearerTokenEnvVar = server.bearerTokenEnvVar;
  if (server.envHttpHeaders && Object.keys(server.envHttpHeaders).length > 0) config.envHttpHeaders = server.envHttpHeaders;

  return JSON.stringify(config, null, 2);
};

export const createMcpPayloadFromForm = (
  provider: McpProvider,
  formData: McpFormState,
  options?: CreateMcpPayloadOptions,
): UpsertProviderMcpServerPayload => {
  if (formData.importMode === 'json') {
    return parseJsonMcpPayload(provider, formData, options);
  }

  assertSupportedTransport(provider, formData.transport, options);

  const supportsWorkingDirectory = options?.supportsWorkingDirectory ?? MCP_SUPPORTS_WORKING_DIRECTORY[provider];
  const includeProviderSpecificFields = options?.includeProviderSpecificFields ?? provider === 'codex';

  return {
    name: formData.name.trim(),
    scope: formData.scope,
    workspacePath: formData.scope === 'user' ? undefined : formData.workspacePath,
    transport: formData.transport,
    command: formData.transport === 'stdio' ? formData.command.trim() : undefined,
    args: formData.transport === 'stdio' ? formData.args : undefined,
    env: formData.env,
    cwd: supportsWorkingDirectory ? formData.cwd.trim() || undefined : undefined,
    url: formData.transport !== 'stdio' ? formData.url.trim() : undefined,
    headers: formData.transport !== 'stdio' ? formData.headers : undefined,
    envVars: includeProviderSpecificFields ? formData.envVars : undefined,
    bearerTokenEnvVar: includeProviderSpecificFields ? formData.bearerTokenEnvVar.trim() || undefined : undefined,
    envHttpHeaders: includeProviderSpecificFields ? formData.envHttpHeaders : undefined,
  };
};

/**
 * Builds the catalog-entry request body from the shared MCP form.
 *
 * The catalog holds one cross-harness definition, so the form is filled in for
 * the widest field set — {@link MCP_CATALOG_FORM_PROVIDER} — and every field it
 * can produce is kept, including the ones only some harnesses use. The
 * placement fields (`scope` / `workspacePath`) are dropped: catalog entries are
 * always user scope, and a switch decides which harnesses they reach.
 */
export const createMcpCatalogEntryPayload = (
  entryId: string | null,
  formData: McpFormState,
): UpsertMcpCatalogEntryPayload => {
  const payload = createMcpPayloadFromForm(MCP_CATALOG_FORM_PROVIDER, formData, {
    supportedTransports: MCP_GLOBAL_SUPPORTED_TRANSPORTS,
    supportsWorkingDirectory: true,
    includeProviderSpecificFields: true,
  });

  return {
    ...(entryId ? { id: entryId } : {}),
    name: payload.name,
    transport: payload.transport,
    config: {
      command: payload.command,
      args: payload.args,
      env: payload.env,
      cwd: payload.cwd,
      url: payload.url,
      headers: payload.headers,
      envVars: payload.envVars,
      bearerTokenEnvVar: payload.bearerTokenEnvVar,
      envHttpHeaders: payload.envHttpHeaders,
    },
  };
};
