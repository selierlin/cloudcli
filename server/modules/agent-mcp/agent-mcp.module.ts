import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';

import { appConfigDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { mcpCatalogService, providerRegistry, providerModelsService, providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import {
  broadcastSessionRemoved,
  broadcastSessionUpserted,
  chatRunRegistry,
  onRunSettled,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import { getModuleDirectory } from '@/shared/utils.js';

import { createAgentMcpRouter } from './agent-mcp.routes.js';
import { createAgentMcpService } from './agent-mcp.service.js';

function readPositiveInteger(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Assembles the production Agent MCP service and router with the real
 * database, provider registry/runtime, sessions service, run registry and
 * websocket broadcasters. Consumers: server/index.ts and the module barrel.
 */
export function createAgentMcpModule() {
  const service = createAgentMcpService({
    fileSystem: {
      stat,
      existsSync: (filePath) => fs.existsSync(filePath),
    },
    moduleDirectory: getModuleDirectory(import.meta.url),
    homeDirectory: os.homedir,
    appConfig: appConfigDb,
    providerRegistry,
    models: providerModelsService,
    sessions: {
      getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId),
      getSessionByProviderSessionId: (providerSessionId) =>
        sessionsDb.getSessionByProviderSessionId(providerSessionId),
      createAppSession: (provider, projectPath, initialMessage) =>
        sessionsService.createAppSession(provider, projectPath, initialMessage),
      renameSessionById: (sessionId, summary) =>
        sessionsService.renameSessionById(sessionId, summary),
      setSessionParent: (sessionId, parentSessionId) =>
        sessionsService.setSessionParent(sessionId, parentSessionId),
      deleteOrArchiveSessionById: (sessionId, options) =>
        sessionsService.deleteOrArchiveSessionById(sessionId, options),
      fetchHistory: (sessionId, options) =>
        sessionsService.fetchHistory(sessionId, options),
    },
    runs: {
      getRun: (appSessionId) => chatRunRegistry.getRun(appSessionId),
      isProcessing: (appSessionId) => chatRunRegistry.isProcessing(appSessionId),
      hasReplayGap: (appSessionId, afterSeq) => chatRunRegistry.hasReplayGap(appSessionId, afterSeq),
    },
    onRunSettled,
    hasRuntime: (provider) => providerRuntimeService.hasRuntime(provider),
    runDetachedTurn: (input) =>
      runDetachedChatTurn(input, { runtime: providerRuntimeService }),
    broadcastSessionUpserted,
    broadcastSessionRemoved,
    mcpCatalogService,
    getDefaultUserId: () => userDb.getFirstUserId(),
    maxConcurrent: readPositiveInteger('CLOUDCLI_AGENT_MCP_MAX_CONCURRENT', 4),
    maxSpawnTotal: readPositiveInteger('CLOUDCLI_AGENT_MCP_MAX_SPAWN_TOTAL', 100),
  });

  return {
    service,
    router: createAgentMcpRouter(service),
    syncCatalogEntry: () => service.syncCatalogEntry(),
    dispose: () => service.dispose(),
  };
}
