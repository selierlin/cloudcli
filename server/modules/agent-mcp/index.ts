import { createAgentMcpModule } from './agent-mcp.module.js';

let sharedAgentMcpModule: ReturnType<typeof createAgentMcpModule> | null = null;

/**
 * Returns the process-wide Agent MCP module singleton. Consumers: the server
 * entrypoint (router mount and startup catalog sync) and route tests.
 */
export function getAgentMcpModule(): ReturnType<typeof createAgentMcpModule> {
  if (!sharedAgentMcpModule) {
    sharedAgentMcpModule = createAgentMcpModule();
  }
  return sharedAgentMcpModule;
}

/**
 * Lazily starts the Agent MCP stdio entrypoint. Consumers: the CLI dispatcher's
 * `agent-mcp` command; the lazy import keeps environment bootstrap ahead of
 * configuration reads.
 */
export async function startAgentMcp(): Promise<void> {
  const { runAgentMcpBridge } = await import('./agent-mcp.js');
  runAgentMcpBridge();
}

/**
 * Upserts the `cloudcli-agent` catalog entry and resyncs enabled harnesses.
 * Consumers: server/index.ts startup and tests.
 */
export async function syncAgentMcpCatalogEntry(): Promise<void> {
  await getAgentMcpModule().syncCatalogEntry();
}

export { createAgentMcpModule } from './agent-mcp.module.js';
export { createAgentMcpRouter } from './agent-mcp.routes.js';
export { createAgentMcpService, AGENT_MCP_PERMISSION_POLICIES } from './agent-mcp.service.js';
