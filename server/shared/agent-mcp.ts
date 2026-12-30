import type { AnyRecord } from './types.js';

/** Managed MCP server entry name shared by the catalog and provider runtimes. */
export const AGENT_MCP_SERVER_NAME = 'cloudcli-agent';

/** Env var carrying the calling app session id from a provider runtime to the stdio bridge. */
export const AGENT_MCP_PARENT_SESSION_ID_ENV = 'CLOUDCLI_AGENT_MCP_PARENT_SESSION_ID';

/** HTTP header carrying that id from the stdio bridge to the Agent MCP routes. */
export const AGENT_MCP_PARENT_SESSION_ID_HEADER = 'x-agent-mcp-parent-session-id';

/**
 * Built-in orchestration guidance exposed through the Agent MCP server
 * instructions. Provider runtimes that do not surface MCP server instructions
 * (currently Codex) receive the same text as developer instructions. It tells
 * a model when cross-session delegation is appropriate and how to drive the
 * tools.
 */
export const AGENT_MCP_ORCHESTRATION_INSTRUCTIONS = `## CloudCLI Agent MCP orchestration

The \`cloudcli-agent\` MCP server starts delegated work in separate CloudCLI sessions and can run it on another harness (provider), model, or effort. When its tools are available in this session, call them only when the user explicitly asks to delegate, hand off, split, parallelize, fan out, or run work in the background or in another agent/provider/harness/session; otherwise do the work yourself. If those tools are not available, ignore this section.

- Call \`agent_list_providers\` first when a provider is requested or you are unsure whether it is installed and which permission modes it accepts. When a harness is requested, explicitly pass its provider on spawn even if it matches the parent. Model ids never select a harness. Pass \`provider\` to it to get that provider's catalog \`defaultModel\` and candidate model ids before setting a \`model\` on \`agent_spawn\`.
- Choose a permission mode the child can finish unattended with. For read-only work prefer \`pi\`/\`omp\` with \`readonly\`. For Claude, \`acceptEdits\` auto-approves file edits only; unapproved Bash commands are denied immediately, so pass \`bypassPermissions\` explicitly when the task needs shell commands (tests, builds, scripts). Codex acceptEdits auto-declines MCP elicitations. Use elevated permissions only within the authorized scope.
- Call \`agent_spawn\` with a self-contained message (goal, context, constraints, relevant paths, and expected final reply). Pass \`projectPath\` explicitly when the work belongs to another project. Check the returned provider, model, projectPath and permissionMode. The child starts asynchronously: call \`agent_wait\` with its \`sessionId\` until it settles and report the child's final reply as its result; do not claim success before \`agent_wait\` reports \`completed\`.
- On completed, verify the deliverable against the task, even if the reply is empty. If truncated, reread once with a larger maxChars before any new turn. For unknown, inspect session history without respawning. Report failures, cancellations and unresolved blockers.
- Use \`agent_continue\` only for a focused follow-up on the same child, then call \`agent_wait\` again. Keep each child task to at most 3 continue rounds.
- Do not call \`agent_spawn\` from a delegated child session unless the task explicitly asks for further delegation.`;

/** First-turn notice prepended to every delegated child session's task. */
export const AGENT_MCP_DELEGATED_CHILD_PREAMBLE = `[CloudCLI delegated task]
You are a delegated child session started by another CloudCLI session through the \`cloudcli-agent\` MCP \`agent_spawn\` tool. This message is the task assigned by that parent session; carry it out directly in this session.

- Do not call \`agent_spawn\`, \`agent_continue\`, or \`agent_wait\` unless this task explicitly asks you to delegate or coordinate another session.
- Stop when the task is complete and reply with a concise final result: lead with the outcome, blockers and verification evidence, then list key findings or files changed. Your final reply is returned to the parent session.

---

`;

/**
 * Prepends the delegated-child notice to the task a parent assigned. The
 * caller keeps the original message for session titles and metadata.
 */
export function withAgentMcpDelegatedChildPrompt(message: string): string {
  return `${AGENT_MCP_DELEGATED_CHILD_PREAMBLE}${message}`;
}

/**
 * Returns a copy of a Claude-style `mcpServers` map with the parent session id
 * appended to the managed `cloudcli-agent` server's env for this run. The
 * original map and server objects are not mutated; a missing managed entry
 * leaves the map unchanged.
 */
export function withAgentMcpParentSessionId(
  mcpServers: AnyRecord | null | undefined,
  sessionId: string | null | undefined,
): AnyRecord | null | undefined {
  const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!normalizedSessionId || !mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
    return mcpServers;
  }

  const server = mcpServers[AGENT_MCP_SERVER_NAME];
  if (!server || typeof server !== 'object' || Array.isArray(server)) {
    return mcpServers;
  }

  const existingEnv = server.env && typeof server.env === 'object' && !Array.isArray(server.env)
    ? server.env as AnyRecord
    : {};

  return {
    ...mcpServers,
    [AGENT_MCP_SERVER_NAME]: {
      ...server,
      env: {
        ...existingEnv,
        [AGENT_MCP_PARENT_SESSION_ID_ENV]: normalizedSessionId,
      },
    },
  };
}
