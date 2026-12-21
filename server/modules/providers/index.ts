// providerRegistry: the module-level registry of every provider implementation
// (built eagerly at load, safe to enumerate during startup) for modules that need
// to walk all harnesses, e.g. the Browser feature's MCP migration.
export { providerRegistry } from './provider.registry.js';
export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
// mcpCatalogService: owns the app-side user-scope MCP catalog (SSOT) that the
// MCP matrix routes read and edit.
export { mcpCatalogService } from './services/mcp-catalog.service.js';
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// sessionsService: used by the websocket module's chat gateway to resolve an
// edited message's resume point, which only the providers module can read.
export { sessionsService } from './services/sessions.service.js';

// reapOrphanedOpenCodeServers: used by the server entrypoint at startup to stop
// OpenCode turn servers a killed CloudCLI process left running.
export { reapOrphanedOpenCodeServers } from './list/opencode/opencode-runtime.provider.js';

// recoverOrphanedCodexRuns: used by the server entrypoint at startup to stop
// orphaned Codex app-server processes and keep interrupted turns addressable.
export { recoverOrphanedCodexRuns } from './list/codex/codex-active-runs.js';

// stopAllCodexAppServerPoolConnections: used by the server entrypoint's shutdown
// hook to stop warm/held Codex app-server connections.
export { stopAllCodexAppServerPoolConnections } from './list/codex/codex-app-server.pool.js';

// stopAllClaudeQueries: used by the server entrypoint's shutdown hook to close
// warm/held Claude SDK query connections so no Claude CLI child is left behind.
export { stopAllClaudeQueries } from './list/claude/claude-runtime.provider.js';

// stopAllPiRpcConnections: used by the server entrypoint's shutdown hook to stop
// warm/held `pi --mode rpc` processes so no Pi CLI child is left behind.
export { stopAllPiRpcConnections } from './list/pi/pi-runtime.provider.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// initializeEphemeralCleanup/closeEphemeralCleanup: used by server/index.ts to
// reclaim leftover btw copies on boot and to keep sweeping long-idle ones.
export {
  closeEphemeralCleanup,
  initializeEphemeralCleanup,
} from './services/ephemeral-cleanup.service.js';

// providerSettingsSourceService: used by server/index.ts to hand the shell
// service the active claude settings file (the `claude --settings` equivalent)
// so terminal launches match the chat-side relay/auth configuration.
export { providerSettingsSourceService } from './services/provider-settings-source.service.js';

// getWorkbuddyCommand: used by the websocket shell service to spawn the
// WorkBuddy CLI at its resolved absolute path (not reliant on the PTY's PATH).
export { getWorkbuddyCommand } from './list/workbuddy/workbuddy-auth.provider.js';

// getPiCommand: used by the websocket shell service to spawn the Pi CLI at its
// resolved absolute path (not reliant on the PTY's PATH).
export { getPiCommand } from './list/pi/pi-auth.provider.js';

// getZcodeCommand: used by the websocket shell service to spawn the ZCode CLI
// (either the `zcode` binary or `node <bundle>`) without relying on the PTY's PATH.
export { getZcodeCommand } from './list/zcode/zcode-auth.provider.js';

// getOpenclawCommand: used by the websocket shell service to spawn the OpenClaw
// CLI at its resolved absolute path (not reliant on the PTY's PATH).
export { getOpenclawCommand } from './list/openclaw/openclaw-auth.provider.js';

// getTraecliCommand: used by the websocket shell service to spawn the TRAE CLI
// TUI at its resolved absolute path (not reliant on the PTY's PATH).
export { getTraecliCommand } from './list/traecli/traecli-auth.provider.js';

// getAntigravityCommand: used by the websocket shell service to spawn the
// Antigravity CLI at its resolved absolute path (not reliant on the PTY's PATH).
// buildAntigravityEnv: the same shell spawn needs the gateway credentials the
// daemon's environment does not export.
export { buildAntigravityEnv, getAntigravityCommand } from './list/antigravity/antigravity-auth.provider.js';

// sideQuestionsService: used by the websocket module's `chat.side_question` handler and
// the provider routes' side-question endpoints. State is in memory; a new
// service instance starts empty, as after a CloudCLI restart.
export {
  createSideQuestionsService,
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  MAX_SIDE_QUESTIONS_PER_SESSION,
  sideQuestionsService,
} from './services/side-questions.service.js';
