import express from 'express';

import { AGENT_MCP_PARENT_SESSION_ID_HEADER } from '@/shared/index.js';
import type { AgentMcpErrorPayload } from '@/shared/types.js';
import { AppError, errorMessage, secretsMatch } from '@/shared/utils.js';

import type { AgentMcpService } from './agent-mcp.service.js';

function readBearerToken(header: unknown): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S.*)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function readParentSessionId(header: unknown): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed || null;
}

function toErrorPayload(error: AppError): AgentMcpErrorPayload {
  const details = error.details && typeof error.details === 'object'
    ? error.details as Record<string, unknown>
    : {};
  const { retryable, hint, ...extra } = details;
  return {
    code: error.code,
    message: error.message,
    retryable: retryable === true,
    hint: typeof hint === 'string' ? hint : '',
    ...extra,
  };
}

/**
 * Creates the HTTP tool router backing the `cloudcli-agent` stdio bridge.
 *
 * Consumers: server/index.ts (mounted before the global API-key middleware)
 * and route tests. Every tool call is authenticated with the managed MCP token
 * from app_config, independent of user login and Agent API keys.
 */
export function createAgentMcpRouter(service: AgentMcpService): express.Router {
  const router = express.Router();

  router.use((req, res, next) => {
    const expected = service.getMcpToken();
    const token = readBearerToken(req.headers.authorization)
      || String(req.headers['x-agent-mcp-token'] || '');
    if (!token || !secretsMatch(token, expected)) {
      res.status(401).json({ success: false, error: 'Invalid Agent MCP token.' });
      return;
    }
    next();
  });

  router.post('/tools/:toolName', async (req, res) => {
    const toolName = req.params.toolName;
    const input = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body
      : {}) as Record<string, unknown>;

    try {
      let result: unknown;
      switch (toolName) {
        case 'agent_list_providers':
          result = await service.listProviders(input);
          break;
        case 'agent_spawn': {
          const parentSessionId = readParentSessionId(req.headers[AGENT_MCP_PARENT_SESSION_ID_HEADER]);
          result = await service.spawn(
            input,
            parentSessionId ? { parentSessionId } : undefined,
          );
          break;
        }
        case 'agent_wait':
          result = await service.wait(input);
          break;
        case 'agent_continue':
          result = await service.continue(input);
          break;
        default:
          res.status(404).json({ success: false, error: `Unknown Agent MCP tool "${toolName}".` });
          return;
      }

      res.json({ success: true, data: result });
    } catch (error) {
      if (error instanceof AppError) {
        res.status(200).json({ success: false, error: toErrorPayload(error) });
        return;
      }
      res.status(500).json({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: errorMessage(error) || 'Agent MCP tool failed.',
          retryable: false,
          hint: 'Check the CloudCLI server logs for details.',
        } satisfies AgentMcpErrorPayload,
      });
    }
  });

  return router;
}
