/**
 * The message contract both trees compile against.
 *
 * `server/` and `src/` are build-isolated: neither may import the other. This
 * directory is the one place both tsconfigs include, so a transcript field is
 * defined here once and a change fails typecheck on both sides at the same
 * time instead of drifting apart until runtime.
 *
 * Only wire shapes belong here. View models, UI state and server-only helpers
 * stay in their own tree.
 */

export type LLMProvider =
  | 'claude'
  | 'cursor'
  | 'codex'
  | 'opencode'
  | 'dsh'
  | 'workbuddy'
  | 'pi'
  | 'zcode'
  | 'omp'
  | 'openclaw'
  | 'traecli'
  | 'antigravity';

/** Where a background task — a spawned agent, a workflow run or a backgrounded command — stands. */
export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'stopped';

/**
 * A tool result as carried on a normalized row or a subagent timeline entry.
 *
 * `content` stays `unknown`: the provider decides whether it is text, a block
 * list or a structured object, and each renderer narrows it itself.
 */
export type ToolResult = {
  content?: unknown;
  isError?: boolean;
  timestamp?: string | number | Date;
  toolUseResult?: unknown;
  [key: string]: unknown;
};

/** A non-image file attached to a chat message, described by its path in the server-managed attachment store plus display metadata. */
export type ChatAttachment = {
  /** Absolute path inside the server-managed chat attachment store. */
  path?: string;
  name?: string;
  mimeType?: string;
  size?: number;
  /** Stored file name minted by the upload route, used to release the upload. */
  storedName?: string;
  /** False when the stored file no longer exists, so the composer re-uploads it. */
  restorable?: boolean;
};

/** A chat attachment that is an image, extending ChatAttachment with the inline data URL Claude history uses when no stored path exists. */
export type ChatImage = {
  /** Inline data URL (Claude history stores image attachments as base64). */
  data?: string;
} & ChatAttachment;

/**
 * A compaction, as the transcript records it.
 *
 * `running` is the status the CLI sends when it starts compacting, `done` the
 * boundary it sends when it has, `failed` a compaction that did not finish.
 * The token counts and duration only come with a boundary.
 */
export type CompactionInfo = {
  phase: 'running' | 'done' | 'failed';
  trigger?: 'manual' | 'auto';
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  error?: string | null;
};

/** One stored memory an assistant reply drew on, naming the file and line range read plus what was taken from it. */
export type MemoryCitation = {
  /** File and line range that was read, e.g. `MEMORY.md:137-142`. */
  source: string;
  /** What the reply took from that range, when the provider states it. */
  note?: string;
};

/**
 * One entry in a subagent's recorded timeline, flattened from either
 * provider's transcript. `kind` decides which fields carry the entry, so read
 * only the set that matches.
 */
export type SubagentActivity = {
  kind: 'tool' | 'text' | 'thinking';
  timestamp?: string;
  /** Tool-call identity; only set when `kind` is `tool`. */
  toolId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: ToolResult | null;
  /** Message body; only set when `kind` is `text` or `thinking`. */
  content?: string;
};

/** Identity and lifecycle of one spawned subagent, present on the tool call that spawned it. */
export type SubagentInfo = {
  /** Provider-native agent id — Claude `agentId`, Codex `agent_thread_id`. */
  id: string;
  /** Human-facing label: Claude's agent type, or Codex's assigned nickname. */
  name?: string;
  /** Agent type/preset when the provider records one. */
  type?: string;
  description?: string;
  status: BackgroundTaskStatus;
  model?: string;
  /** Total entries the agent recorded, which exceeds the received timeline when a long run was truncated for transport. */
  activityCount?: number;
};

/** One agent a workflow run spawned, as its journal records it. */
export type WorkflowAgentInfo = {
  id: string;
  label?: string;
  phase?: string;
  /** `stopped` is an agent the journal never settled although the run itself has. */
  status: BackgroundTaskStatus;
};

/** A `Workflow` call's run as the backend read it from disk. */
export type WorkflowInfo = {
  runId: string;
  name: string;
  description?: string;
  status: BackgroundTaskStatus;
  agents: WorkflowAgentInfo[];
  agentCounts: { total: number; completed: number; failed: number; running: number; stopped: number };
  scriptPath?: string;
};

/** Where one agent of a running workflow stands, as the SDK reports it on the run's progress events. */
export type WorkflowAgentProgress = {
  index: number;
  label?: string;
  /** The title of the script phase the agent runs under, when it has one. */
  phase?: string;
  agentId?: string;
  model?: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  startedAt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  resultPreview?: string;
};

/** What a background task has spent so far, as the CLI reports it. */
export type TaskUsage = {
  totalTokens: number;
  toolUses: number;
  durationMs: number;
};

/** Which stream a `stream_delta` frame belongs to: the visible reply (`text`) or the reasoning trace (`thinking`). */
export type StreamChannel = 'text' | 'thinking';

/** Every `kind` a provider adapter can normalize a transcript event into. */
export const MESSAGE_KINDS = [
  'text',
  'tool_use',
  'tool_result',
  'thinking',
  'stream_delta',
  'stream_end',
  'error',
  'complete',
  'status',
  'permission_request',
  'permission_resolved',
  'permission_cancelled',
  'session_created',
  'history_truncated',
  'attachment_missing',
  'task_notification',
  'task_status',
] as const;

/** The union is derived from the list, so a kind cannot exist in one and not the other. */
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/**
 * A provider-agnostic transcript event as normalized by the backend adapters,
 * with all kind-specific fields kept flat.
 *
 * This is the wire contract rather than a view model: the session store holds
 * rows of this shape and chat converts them into rendered messages. Fields
 * marked client-only are still declared here because the same type is used on
 * both sides and a split would let the two copies drift again.
 */
export type NormalizedMessage = {
  id: string;
  /** Client projection identity retained while a live stream is finalized and reconciled. */
  segmentId?: string;
  /** The provider's own id for the transcript row behind this message, when the provider has stable per-row identity. */
  transcriptAnchorId?: string;
  /** Stable provider-owned anchor used only by the "fork from here" action. */
  forkAnchorId?: string;
  /** Set only on the client-side optimistic echo of an edited message, naming the anchor that echo replaces. */
  replacesAnchorId?: string;
  /** Id of the last persisted row that survived the cut that echo was sent for. */
  replacesKeptTailId?: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /** Per-run monotonic sequence number assigned by the backend to live websocket events; REST history rows do not carry it. */
  seq?: number;

  // kind-specific fields (flat for simplicity)
  role?: 'user' | 'assistant';
  content?: string;
  /** Which stream a `stream_delta` carries. `text` (also the meaning when absent) is the assistant's reply; `thinking` is its reasoning trace. */
  streamChannel?: StreamChannel;
  /** The model that answered this turn, as the backend read it off the provider's own record. */
  model?: string;
  /** Optional display-oriented metadata (local slash commands, compact summaries). */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** Set on the row that stands in for a compaction. */
  compact?: CompactionInfo;
  /** Set on the row marking where the session's context was cleared. */
  contextCleared?: boolean;
  images?: ChatImage[];
  /** Non-image files attached to a user turn after provider history normalization. */
  files?: ChatAttachment[];
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: ToolResult | null;
  /** A `tool_result` row's structured output — a launch acknowledgement's task id and metadata, a search's file list. */
  toolUseResult?: unknown;
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  reason?: string;
  newSessionId?: string;
  status?: string;
  summary?: string;
  tokenBudget?: unknown;
  /** Timeline of everything a subagent did, attached to the `tool_use` that spawned it. */
  subagentTools?: SubagentActivity[];
  /** Identity and lifecycle of the subagent this `tool_use` spawned. */
  subagent?: SubagentInfo;
  /** The workflow run this `tool_use` launched, read from its journal on disk. */
  workflow?: WorkflowInfo;
  /** Stored memory the reply drew on, when the provider reports it. */
  memoryCitations?: MemoryCitation[];
  /** Cursor-specific ordering. */
  sequence?: number;
  rowid?: number;
  /** Position in the provider reader's output, assigned before foldable rows are dropped, so holes are expected. */
  rowSeq?: number;
  /** Terminal `complete` metadata. */
  exitCode?: number;
  actualSessionId?: string;
  parentToolUseId?: string;
  isFinal?: boolean;
  /** `task_status`: one live lifecycle event of a background task. */
  event?: 'started' | 'progress' | 'updated' | 'notification';
  taskId?: string;
  toolUseId?: string;
  taskType?: string;
  workflowName?: string;
  description?: string;
  usage?: TaskUsage;
  outputFile?: string;
  /** A workflow's `progress` only: where each agent the run spawned stands. */
  agents?: WorkflowAgentProgress[];
  [key: string]: unknown;
};
