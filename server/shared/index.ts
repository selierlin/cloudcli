export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
export {
  AGENT_MCP_DELEGATED_CHILD_PREAMBLE,
  AGENT_MCP_ORCHESTRATION_INSTRUCTIONS,
  AGENT_MCP_PARENT_SESSION_ID_ENV,
  AGENT_MCP_PARENT_SESSION_ID_HEADER,
  AGENT_MCP_SERVER_NAME,
  withAgentMcpDelegatedChildPrompt,
  withAgentMcpParentSessionId,
} from './agent-mcp.js';
export { isSessionContentUnread } from './session-unread.js';
export { createCompleteMessage, createNormalizedMessage, getAssistantMessagesFromEvents } from './utils.js';
export type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from './types.js';
// Providers uses these shared request payloads, validators and response helpers.
export type { CustomProviderModelEffort, CustomProviderModelInput, LLMProvider, McpScope, McpTransport, ProviderSkillCreateFile, ProviderSkillCreateInput, UpsertProviderMcpServerInput } from './types.js';
export { AppError, asyncHandler, createApiSuccessResponse, SIDE_QUESTION_ID_PATTERN } from './utils.js';

// Providers uses the shared history and runtime summary contracts through this barrel.
export type { BackgroundTaskSummary, ClearedContextSegment, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage, WorkflowAgentActivity } from './types.js';
export { sliceTailPage } from './utils.js';

// Session persistence uses canonical path normalization and fork/history metadata.
export { normalizeProjectPath } from './utils.js';
// removeDirectoryBesideTranscript: used by Providers' session delete and orphan
// prune to reclaim the `<id>/` folder a provider keeps beside a transcript.
export { removeDirectoryBesideTranscript } from './utils.js';
export type { SessionForkAncestor } from './types.js';
