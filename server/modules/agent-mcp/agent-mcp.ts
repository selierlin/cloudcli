#!/usr/bin/env node
// The MCP executable must load the root environment bootstrap before reading configuration.
// eslint-disable-next-line boundaries/no-unknown -- Entrypoint bootstraps env before reading configuration.
import '../../load-env.js';

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGENT_MCP_ORCHESTRATION_INSTRUCTIONS,
  AGENT_MCP_PARENT_SESSION_ID_ENV,
  AGENT_MCP_PARENT_SESSION_ID_HEADER,
} from '@/shared/index.js';

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const WAIT_DEFAULT_TIMEOUT_MS = 30_000;
const WAIT_MAX_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_GRACE_MS = 15_000;
const FIXED_TOOL_TIMEOUT_MS = 60_000;

const textResponse = (text: string) => ({
  content: [{ type: 'text' as const, text }],
});

const jsonResponse = (value: unknown) => textResponse(JSON.stringify(value, null, 2));

function readString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required.`);
  }
  return value.trim();
}

function getApiUrl(): string {
  return (
    process.env.CLOUDCLI_AGENT_MCP_API_URL
    || `http://127.0.0.1:${process.env.SERVER_PORT || process.env.PORT || '3001'}/api/agent-mcp`
  ).replace(/\/$/, '');
}

function getApiToken(): string {
  return process.env.CLOUDCLI_AGENT_MCP_TOKEN || '';
}

/**
 * Computes the HTTP timeout for one tool request. `agent_wait` may block up to
 * its requested `timeoutMs` (clamped to the tool contract), so the bridge must
 * wait longer than that instead of aborting at a fixed 60 seconds.
 */
export function resolveHttpTimeoutMs(toolName: string, args: Record<string, unknown>): number {
  if (toolName !== 'agent_wait') {
    return FIXED_TOOL_TIMEOUT_MS;
  }
  const rawTimeout = args.timeoutMs;
  const requested = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
    ? Math.min(WAIT_MAX_TIMEOUT_MS, Math.max(0, Math.round(rawTimeout)))
    : WAIT_DEFAULT_TIMEOUT_MS;
  return requested + WAIT_TIMEOUT_GRACE_MS;
}

type ToolCallOutcome =
  | { ok: true; data: unknown }
  | { ok: false; error: unknown };

async function callAgentApi(
  toolName: string,
  input: Record<string, unknown>,
  httpTimeoutMs: number,
): Promise<ToolCallOutcome> {
  const apiToken = getApiToken();
  if (!apiToken) {
    throw new Error('CLOUDCLI_AGENT_MCP_TOKEN is not configured.');
  }

  const parentSessionId = toolName === 'agent_spawn'
    ? (process.env[AGENT_MCP_PARENT_SESSION_ID_ENV] || '').trim()
    : '';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiToken}`,
    'Content-Type': 'application/json',
  };
  if (parentSessionId) {
    headers[AGENT_MCP_PARENT_SESSION_ID_HEADER] = parentSessionId;
  }

  const response = await fetch(`${getApiUrl()}/tools/${encodeURIComponent(toolName)}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(httpTimeoutMs),
  });

  let data: {
    success?: boolean;
    data?: unknown;
    error?: unknown;
  } | null = null;
  try {
    data = await response.json() as {
      success?: boolean;
      data?: unknown;
      error?: unknown;
    };
  } catch {
    data = null;
  }

  if (data && data.success === false && data.error && typeof data.error === 'object') {
    return { ok: false, error: data.error };
  }

  if (!response.ok || !data || data.success !== true) {
    const message = data && typeof data.error === 'string'
      ? data.error
      : `Agent MCP request failed (${response.status})`;
    throw new Error(message);
  }

  return { ok: true, data: data.data };
}

const sessionIdSchema = {
  type: 'string',
  description: 'App session id returned by agent_spawn / agent_continue (a provider-native id is also accepted and resolved).',
};

const tools: ToolDefinition[] = [
  {
    name: 'agent_list_providers',
    description:
      'List harness providers that can run delegated child sessions. Each entry reports installed, version, permissionModes and defaultPermissionMode; permissionModes are the modes actually usable/expected under unattended runs, not the Agent API list. Call this before agent_spawn to check installed and allowed modes. provider defaults to claude. Pass provider to return only that provider and include its model catalog defaultModel and candidate model ids (models); use these before setting model on agent_spawn when the model id is uncertain. Catalog entries are candidates only and do not prove the account can run every listed id.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Optional provider id. Returns only this provider and adds its model catalog defaultModel and candidate model ids (models).' },
      },
    },
  },
  {
    name: 'agent_spawn',
    description:
      'Start a new child session asynchronously only when the user explicitly requests delegation. A model never selects the provider. Check the returned provider, model, projectPath and permissionMode against the request. Call agent_wait with the returned sessionId before agent_continue. Defaults: provider=claude, projectPath=the MCP bridge working directory (pass an explicit absolute path if unsure), model=provider catalog DEFAULT, permissionMode=the provider-specific default. The child session appears immediately in the CloudCLI sidebar; when the caller belongs to a CloudCLI session, the server tries to file the child under that caller (one level deep; the child may live in another project), and otherwise leaves it top-level. permissionMode is persisted on the child session, so continuing it in the UI inherits that mode. Policy: keep each child task to at most 3 agent_continue rounds, then stop and report; never pass plan (claude downgrades it and traecli/antigravity/opencode cancel it); avoid bypassPermissions unless necessary. For read-only review use pi/omp readonly. For Claude, acceptEdits auto-approves file edits only; unapproved Bash commands are denied immediately in unattended runs, so pass bypassPermissions explicitly when the task needs shell commands. traecli/antigravity/dsh/openclaw/workbuddy auto. With codex acceptEdits, approvalPolicy is never and MCP elicitations are auto-declined: pass bypassPermissions if the child must call MCP tools itself. A delegated child must not spawn another child unless its task explicitly requests further delegation. Passing name marks the session manually named so AI will not auto-title it. The spawn result includes parentSessionId when the calling session was supplied (null if filing failed, e.g. the parent is missing or already nested). If null, keep using the returned sessionId; do not respawn. SPAWN_FAILED is not retry-safe: inspect the cause instead of retrying automatically. A failed run returns errorCode and retryable; when errorCode is MODEL_NOT_FOUND, call agent_list_providers with the provider to see its defaultModel and candidate model ids, or omit model to use the provider default, and do not retry the same model id. TimeoutMs on agent_wait grows in 30s default chunks and can block up to 120s; when it returns running, call agent_wait again.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 100000, description: 'Initial instruction for the child session.' },
        provider: { type: 'string', description: 'Explicitly pass the requested harness, e.g. provider="codex" even under Codex. Defaults to claude. Use agent_list_providers for valid ids.' },
        projectPath: { type: 'string', description: 'Existing project directory. Defaults to the MCP bridge process cwd; the server rejects /, ~, the home directory itself, and missing directories.' },
        model: { type: 'string', description: 'A model id never selects the provider. Defaults to the provider model catalog DEFAULT.' },
        effort: { type: 'string', description: 'Reasoning effort level passed to the runtime.' },
        permissionMode: { type: 'string', description: 'Must be one of the provider allowed permissionModes returned by agent_list_providers. The mode persists on the session.' },
        name: { type: 'string', maxLength: 120, description: 'Optional child session title; sets manual rename so AI no longer auto-titles it.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'agent_wait',
    description:
      'Wait up to timeoutMs (default 30000, max 120000, 0 = check once) for a delegated child session to settle, then return its status and the final assistant reply truncated to maxChars. If it returns status running, call agent_wait again. Result statuses: completed, failed (with error, errorCode and retryable), cancelled (manual abort), running, or unknown (no in-memory run record, e.g. after retention expiry or server restart). For unknown, check session history without respawning. On completed, verify the deliverable before claiming success, especially if result is empty. If truncated, before any new turn call agent_wait once with larger maxChars (up to 32000), then check the artifact or ask a focused follow-up if needed. Do not rely on the full child transcript; use this bounded summary. sessionId may be the app id from agent_spawn/agent_continue or a provider-native id.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        timeoutMs: { type: 'number', minimum: 0, maximum: 120000, description: 'Maximum block time in milliseconds; default 30000, 0 checks once.' },
        maxChars: { type: 'number', minimum: 500, maximum: 32000, description: 'Truncate the final reply to at most this many characters; default 8000.' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'agent_continue',
    description:
      'Send a follow-up message to an existing delegated child session and start its next detached turn asynchronously. Reuses the session provider and projectPath; you cannot switch provider here. Call agent_wait afterward. Default at most 3 continue rounds per child task. If permissionMode is omitted, the server uses the mode recorded on the session if it is allowed for unattended runs; a recorded mode outside allowedModes returns PERMISSION_MODE_REQUIRED with allowedModes, so retry with an explicit mode from that list. Omitting model reuses the session recorded model or the provider catalog DEFAULT. The effective permissionMode is persisted on the session. Returns the same shape as agent_spawn.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        message: { type: 'string', minLength: 1, maxLength: 100000, description: 'Follow-up instruction for the child session.' },
        model: { type: 'string', description: 'Optional model override; defaults to the session recorded model or catalog DEFAULT.' },
        effort: { type: 'string', description: 'Optional reasoning effort override.' },
        permissionMode: { type: 'string', description: 'Optional explicit mode from the provider allowed permissionModes. Required if the recorded session mode is not allowed.' },
      },
      required: ['sessionId', 'message'],
    },
  },
];

/** Executes one tool call against the HTTP route and formats an MCP tool result. */
export async function executeAgentMcpTool(name: string, args: Record<string, unknown>) {
  if (!tools.some((tool) => tool.name === name)) {
    throw new Error(`Unknown tool: ${name}`);
  }

  const payload: Record<string, unknown> = { ...args };
  if (
    name === 'agent_spawn'
    && (payload.projectPath === undefined || payload.projectPath === null)
  ) {
    payload.projectPath = process.cwd();
  }

  const httpTimeoutMs = resolveHttpTimeoutMs(name, payload);
  const outcome = await callAgentApi(name, payload, httpTimeoutMs);
  if (!outcome.ok) {
    return {
      ...jsonResponse(outcome.error),
      isError: true,
    };
  }
  return jsonResponse(outcome.data);
}

export async function handleMessage(message: JsonRpcRequest) {
  if (message.method === 'initialize') {
    return {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'cloudcli-agent', version: '1.0.0' },
      instructions: AGENT_MCP_ORCHESTRATION_INSTRUCTIONS,
    };
  }

  if (message.method === 'tools/list') {
    return { tools };
  }

  if (message.method === 'tools/call') {
    const params = message.params || {};
    const name = readString(params.name, 'name');
    const args = (params.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>;
    return executeAgentMcpTool(name, args);
  }

  if (message.method.startsWith('notifications/')) {
    return undefined;
  }

  throw new Error(`Unsupported method: ${message.method}`);
}

function writeMessage(message: Record<string, unknown>) {
  // MCP stdio transport uses newline-delimited JSON (one JSON-RPC message per
  // line, no embedded newlines). This is NOT the LSP Content-Length framing.
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id: string | number | null | undefined, result: unknown) {
  if (id === undefined) {
    return;
  }
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id: string | number | null | undefined, error: unknown) {
  if (id === undefined) {
    return;
  }
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32000,
      message: error instanceof Error ? error.message : String(error),
    },
  });
}

let bridgeStarted = false;

/** Starts the newline-delimited JSON-RPC stdio bridge loop. */
export function runAgentMcpBridge(): void {
  if (bridgeStarted) {
    return;
  }
  bridgeStarted = true;

  // JSON-RPC lines carry arbitrary UTF-8 (task messages can be long CJK text).
  // Decode through the stream so a multi-byte character split across two raw
  // chunks is reassembled instead of turning into replacement characters.
  process.stdin.setEncoding('utf8');
  let buffer = '';
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const rawMessage = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!rawMessage) {
        continue;
      }

      void (async () => {
        let request: JsonRpcRequest;
        try {
          request = JSON.parse(rawMessage) as JsonRpcRequest;
        } catch (error) {
          sendError(null, error);
          return;
        }
        try {
          const result = await handleMessage(request);
          sendResult(request.id, result);
        } catch (error) {
          sendError(request.id, error);
        }
      })();
    }
  });
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
if (entryPath && entryPath === modulePath) {
  runAgentMcpBridge();
}
