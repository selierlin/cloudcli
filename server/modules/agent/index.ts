// createAgentModule: used by the server entrypoint to assemble Agent routes with provider runtimes.
export { createAgentModule } from './agent.module.js';
// AGENT_RUN_PROVIDERS / AGENT_PERMISSION_MODES: consumed by the agent-mcp module
// to validate provider ids without duplicating the Agent API allow-list.
export { AGENT_RUN_PROVIDERS, AGENT_PERMISSION_MODES } from './agent.routes.js';
