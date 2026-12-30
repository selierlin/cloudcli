import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';

// The transcript and realtime wire shapes live in the root contract directory
// so `src/` compiles against the exact same definitions (see shared/contracts).
import type {
  BackgroundTaskStatus,
  CompactionInfo,
  LLMProvider,
  MemoryCitation,
  MessageKind,
  NormalizedMessage,
  StreamChannel,
  SubagentActivity,
  SubagentInfo,
  TaskUsage,
  WorkflowAgentInfo,
  WorkflowAgentProgress,
  WorkflowInfo,
} from '../../shared/contracts/messages.js';
import type { GatewayEventKind, ServerEventKind } from '../../shared/contracts/server-events.js';
export type {
  BackgroundTaskStatus,
  CompactionInfo,
  GatewayEventKind,
  LLMProvider,
  MemoryCitation,
  MessageKind,
  NormalizedMessage,
  ServerEventKind,
  StreamChannel,
  SubagentActivity,
  SubagentInfo,
  TaskUsage,
  WorkflowAgentInfo,
  WorkflowAgentProgress,
  WorkflowInfo,
} from '../../shared/contracts/index.js';

//----------------- HTTP RESPONSE SHAPES ------------
/**
 * Canonical success envelope used by backend APIs that return a structured payload.
 *
 * Use this for route handlers that need a stable `success/data` shape so frontend
 * consumers can parse responses consistently across endpoints.
 */
export type ApiSuccessShape<TData = unknown> = {
  success: true;
  data: TData;
};

/**
 * Generic plain-object record used when parsing loosely typed JSON payloads.
 *
 * Use this only after runtime shape checks, not as a replacement for validated
 * domain models.
 */
export type AnyRecord = Record<string, any>;

// ---------------------------
//----------------- WEBSOCKET TRANSPORT TYPES ------------
/**
 * Minimal websocket client contract used by backend broadcaster services.
 *
 * Any transport object added to `connectedClients` must implement these two
 * members so shared services can safely send JSON strings and check whether the
 * socket is still open before broadcasting.
 */
export type RealtimeClientConnection = {
  readyState: number;
  send(data: string): void;
};

/**
 * Authenticated user payload attached to websocket upgrade requests.
 *
 * Platform and OSS auth flows currently use either `id` or `userId`; both are
 * represented here so websocket handlers can resolve a stable writer user id.
 */
export type AuthenticatedWebSocketUser = {
  id?: string | number;
  userId?: string | number;
  username?: string;
  /** Device the session token was issued for; absent in platform mode. */
  deviceId?: string;
  [key: string]: unknown;
};

/**
 * HTTP upgrade request shape after websocket authentication succeeds.
 *
 * `verifyClient` populates `request.user` with the authenticated payload, and
 * downstream websocket handlers rely on this extended request type.
 */
export type AuthenticatedWebSocketRequest = IncomingMessage & {
  user?: AuthenticatedWebSocketUser;
};

// ---------------------------
//----------------- PROVIDER MESSAGE MODEL ------------
/**
 * Providers supported by the unified server runtime.
 *
 * Use this as the source of truth whenever a function or payload needs to identify
 * a specific LLM integration.
 */
//----------------- SESSION NAME SOURCE ------------
/**
 * Where a persisted `sessions.custom_name` came from.
 *
 * Used to decide whether a later provider title may replace the current one.
 * `manual_rename` is always authoritative; lower-priority automatic sources
 * such as `history_display` and `claude_last_prompt` may be upgraded, while a
 * provider-authored `claude_custom_title` is preserved over generated titles.
 * `ai_generated` sits between the provider-authored titles and the
 * first-message fallbacks: one of those may replace it, but a provider rescan
 * that only re-derives the opening prompt must not.
 */
export type SessionNameSource =
  | 'manual_rename'
  | 'initial_message'
  | 'claude_ai_title'
  | 'claude_custom_title'
  | 'claude_last_prompt'
  | 'history_display'
  | 'first_user_prompt'
  | 'provider_title'
  | 'ai_generated'
  | 'fork'
  | 'legacy_unknown';

/**
 * One selectable model row in a provider model catalog.
 */
export type ProviderModelOption = {
  value: string;
  label: string;
  description?: string;
  /**
   * Channel or vendor this option belongs to, when a provider exposes several.
   *
   * The Pi adapter fills this with the provider id from the user's `models.json`
   * so the client can group same-named models from different channels. Single-
   * catalog providers leave it unset, and the client then renders a flat list.
   */
  group?: string;
  /** Stable SQLite row id used only by model-management actions. */
  recordId?: number;
  /** True for user-created rows; false for immutable CloudCLI defaults. */
  isCustom?: boolean;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/**
 * Where a provider CLI that runs on Amazon Bedrock sends its requests, as far
 * as the CLI's own configuration says. A provider's auth adapter reads it, its
 * models adapter hands it to the Bedrock models service, and the service fills
 * a missing field the way the AWS SDK does: `AWS_PROFILE`, `AWS_REGION`, then
 * the Region of the profile.
 */
export type BedrockTarget = {
  /**
   * `runtime` lists inference profiles, the ids Bedrock Runtime takes. `mantle`
   * lists the models of the Mantle endpoint, which Codex's `amazon-bedrock`
   * provider calls.
   */
  endpoint: 'runtime' | 'mantle';
  /** AWS profile the CLI configuration names, when it names one. */
  profile?: string;
  /** AWS Region the CLI configuration names, when it names one. */
  region?: string;
  /**
   * AWS variables the CLI takes from its own configuration over the server
   * environment, such as the `env` block of Claude's `settings.json`: access
   * keys, `AWS_PROFILE`, `AWS_REGION`, or `AWS_BEARER_TOKEN_BEDROCK`. The
   * Bedrock models service applies them over its environment for one listing.
   * They may hold secrets: nothing stores them, and no API response carries them.
   */
  environment?: Record<string, string>;
  /**
   * `bearer` when the CLI authenticates with the Bedrock API key in
   * `AWS_BEARER_TOKEN_BEDROCK`, by its own precedence over the AWS profile.
   * The list calls then send the key as a bearer token.
   */
  authentication?: 'bearer';
};

/**
 * One active inference profile of a Region, as the Bedrock models service
 * lists it for the Claude and Codex model adapters.
 */
export type BedrockInferenceProfile = {
  /** The id a Bedrock Runtime request names as its model, such as `us.anthropic.claude-fable-5-2`. */
  id: string;
  /** AWS's own sentence on the Regions the profile routes to. */
  description: string;
  /** The foundation model the profile routes to, such as `anthropic.claude-fable-5-2`. */
  modelId: string;
  /** ISO 8601 time AWS created the profile. */
  createdAt: string;
};

/**
 * One foundation model of a vendor in a Region, as the Bedrock models service
 * lists it for the Claude model adapter.
 */
export type BedrockFoundationModel = {
  id: string;
  /** AWS's display name, such as `Claude Fable 5.2`. */
  name: string;
  /** True once AWS has announced the model's end of life. It still answers until then. */
  legacy: boolean;
};

/**
 * State of a model catalog that an adapter builds from Amazon Bedrock. Present
 * on a catalog only while the provider's CLI runs on Bedrock. The model library
 * shows it next to its Refresh button.
 */
export type ProviderModelsBedrockSource = {
  /** AWS Region whose models were listed. */
  region: string;
  /** ISO 8601 time of the last listing that succeeded; null before the first. */
  refreshedAt: string | null;
  /**
   * Why the last attempt failed: Bedrock could not be asked, or the catalog
   * could not be stored. It describes the listing attempt alone. Which options
   * a merged catalog shows depends on the adapter's fallback and on "use only
   * my models" as well.
   */
  error?: string;
};

/**
 * Provider model catalog returned by `GET /api/providers/:provider/models`.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  /** Optional provider-specific note displayed alongside the model list. */
  notice?: string;
  /**
   * Set by the Claude and Codex adapters while their CLI runs on Amazon
   * Bedrock. It describes the last Bedrock listing: its Region, its time, and
   * why it failed. It says nothing about which options `OPTIONS` holds: a
   * failed listing leaves the adapter's fallback there, and "use only my
   * models" leaves the custom rows alone. The Providers service passes it
   * through to merged catalogs. Absent everywhere else.
   */
  BEDROCK?: ProviderModelsBedrockSource;
  /**
   * Reasoning-effort levels a custom entry of this catalog may declare, weakest
   * first; empty for providers without effort support. The Providers service
   * sets it on merged catalogs from the capability matrix, so the model
   * library offers the same levels on every machine. Adapter catalogs omit it.
   */
  EFFORT_LEVELS?: string[];
  /**
   * The user's "use only my models" flag for this provider, set by the
   * Providers service on merged catalogs. While it is true and at least one
   * custom model exists, `OPTIONS` holds only custom models and `DEFAULT` is
   * the first of them; with no custom models the built-ins are listed anyway.
   * Adapter catalogs omit it.
   */
  CUSTOM_MODELS_ONLY?: boolean;
};

/**
 * One persisted custom-model row in the provider model library.
 *
 * Provider modules use this shape at the database boundary. Predefined models
 * never use this type because they remain source-controlled in provider
 * adapters. `modelId` is sent to the provider runtime, while `model` is the
 * user-supplied display name shown in pickers.
 */
export type CustomProviderModelRecord = {
  recordId: number;
  provider: LLMProvider;
  modelId: string;
  model: string;
  sortOrder: number;
  /** NULL for rows that never declared effort levels, including pre-existing rows. */
  effort: CustomProviderModelEffort | null;
};

/**
 * Reasoning-effort levels a user declared for one custom model.
 *
 * `values` holds unique, non-empty level ids drawn from the levels the
 * provider's predefined models declare, and is never empty (an empty
 * declaration is stored as NULL). `default`, when present, is one of `values`
 * and documents the level the provider applies when the composer sends
 * `Default`, mirroring `ProviderModelOption['effort'].default`.
 */
export type CustomProviderModelEffort = {
  values: string[];
  default?: string;
};

/**
 * User-editable values accepted when creating or changing a custom model.
 *
 * `id` must be the exact provider-facing model identifier and cannot contain
 * whitespace. `model` is a concise display name. The provider is supplied by
 * the route path so a row can never be moved across providers accidentally.
 */
export type CustomProviderModelInput = {
  id: string;
  model: string;
  /**
   * Optional reasoning-effort declaration. `undefined` leaves stored metadata
   * untouched on update (and stores none on create) so clients that predate
   * effort metadata keep working; `null` clears it.
   */
  effort?: CustomProviderModelEffort | null;
};

// ---------------------------
//----------------- PROVIDER ACTIVE MODEL TYPES ------------
/**
 * Provider-neutral result for the model that is actively driving a session or
 * provider runtime at the time of lookup.
 *
 * `model` must always be populated. Provider adapters should use the
 * provider-specific lookup method requested by the caller, and only fall back
 * to the provider catalog `DEFAULT` value when the active model cannot be read.
 * `isFallback` marks that case, so a session really running on the catalog
 * default can be told apart from a lookup that found nothing.
 */
export type ProviderCurrentActiveModel = {
  model: string;
  isFallback?: boolean;
};

/**
 * Where a resolved session model came from.
 *
 * `session` means the app has recorded a model for this session (the user
 * picked one, or the session has been sent on at least once) and that value is
 * authoritative. `provider` means the session predates any app-recorded model
 * and the value was read back from the provider's own session state — the case
 * for sessions started directly in a provider CLI. `default` means neither was
 * available and the catalog default is standing in.
 *
 * Routes surface this so the frontend can tell a real selection apart from a
 * placeholder without re-deriving the precedence chain.
 */
export type ProviderSessionModelSource = 'session' | 'provider' | 'default';

/**
 * The model one session runs with, its persisted reasoning effort when one has
 * been recorded, and where the model answer came from.
 *
 * Returned by `providerModelsService.resolveSessionModel` and used by the
 * `/models`, `/cost` and `/status` commands, the active-model route, and the
 * composer's model picker so every surface agrees on one answer.
 */
export type ProviderSessionModel = {
  provider: LLMProvider;
  sessionId: string | null;
  model: string;
  /** NULL means this session has not recorded an effort choice yet. */
  effort: string | null;
  source: ProviderSessionModelSource;
};

// ---------------------------
//----------------- SIDE QUESTION TYPES ------------
/**
 * Status of a side question being answered on the side in parallel.
 */
export type SideQuestionStatus = 'running' | 'done' | 'error';

/**
 * A question asked while a session runs, with its answer accumulated as it streams.
 *
 * Side questions run independently on the provider's runtime and are never
 * part of the main conversation history. The client can inspect their state
 * in real time and dismiss them if needed.
 */
export type SideQuestion = {
  id: string;
  sessionId: string;        // app session id
  question: string;
  answer: string;           // '' until text arrives; partial while running
  status: SideQuestionStatus;
  error: string | null;
  model: string | null;
  createdAt: string;        // ISO
  finishedAt: string | null;
};

/**
 * Real-time event for side question state changes, broadcast to all chat clients.
 *
 * `started` and `done` include the whole row; `delta` carries incremental text;
 * `error` marks failure and may carry the existing row on a duplicate id or null
 * on other refusals. `dismissed` is sent when a side question is dismissed,
 * running or not, so every tab drops the id instead of leaving it pending
 * until a full reload. Every event is broadcast to every connected chat client
 * so side-by-side tabs stay in sync.
 */
export type SideQuestionEvent = {
  kind: 'side_question';
  sessionId: string;            // app session id
  sideQuestionId: string;
  phase: 'started' | 'delta' | 'done' | 'error' | 'dismissed';
  text?: string;                // delta only: the next piece of the answer
  error?: string;               // error only
  sideQuestion?: SideQuestion;  // started, done, and error when a row exists: the whole row
  timestamp: string;            // ISO, when the server sent it
};

/**
 * Request payload for asking a side question on the provider runtime.
 *
 * `appSessionId` is the user-facing session being asked about; `providerSessionId`
 * is the provider's own native session id needed for context (or null). `projectPath`
 * is the working directory for read-only tools. `model` is what the client asked for.
 */
export type SideQuestionRequest = {
  appSessionId: string;
  providerSessionId: string | null;
  projectPath: string | null;
  question: string;
  model: string | null;     // what the client asked for
  /**
   * Reasoning effort the client currently has selected, so an aside runs under
   * the same effort as the conversation it is asked beside. Optional because
   * most runtimes ignore it; TRAE applies it to the private fork.
   */
  effort?: string | null;
  signal: AbortSignal;
};

/**
 * Output callback for receiving streamed text of a side question answer.
 *
 * Implementations call `delta(text)` each time a piece of the answer arrives.
 */
export type SideQuestionSink = { delta(text: string): void };

/**
 * Result of asking a side question on the provider runtime.
 *
 * `status: 'done'` carries the complete final answer; `status: 'error'` carries
 * what text was delivered before failure plus the error message.
 */
export type SideQuestionOutcome =
  | { status: 'done'; answer: string }
  | { status: 'error'; error: string; answer: string };

/**
 * Side-question capability of a provider runtime.
 *
 * The service layer calls this method on the runtime to ask a question on the
 * side while a session is active, using whatever path the provider's own
 * runtime implements. It never rejects: all failures are returned as error
 * outcomes.
 */
export type SideQuestionRuntime = {
  askSideQuestion(provider: LLMProvider, request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome>;
};

/**
 * The one place a side question's mutable state lives.
 *
 * It holds `SideQuestion` objects directly, so the service, the history
 * route and the websocket handler all read and write the same object and no
 * row-to-wire mapping is needed. Side questions are deliberately in memory
 * only: a CloudCLI restart is a clean slate, and `createdAt`/`finishedAt` are
 * ISO strings, not database timestamps. Used by
 * `server/modules/providers/services/side-questions.store.ts` (the only
 * implementation) and `side-questions.service.ts` (the only consumer).
 */
export type InMemorySideQuestionsStore = {
  /** Inserts a fresh question as `running` and returns it. */
  create(input: {
    id: string;
    sessionId: string;
    question: string;
    model: string | null;
  }): SideQuestion;
  /** The whole question, whatever its status, or null once deleted. */
  getById(id: string): SideQuestion | null;
  /** Appends streamed text to the answer; a no-op once deleted. */
  appendAnswer(id: string, text: string): void;
  /** Settles a running question; a no-op once deleted. */
  finish(id: string, outcome: SideQuestionOutcome): void;
  /** The session's questions, oldest first. */
  listForSession(sessionId: string): SideQuestion[];
  /** Deletes one question of one session. Reports whether anything went. */
  delete(sessionId: string, id: string): boolean;
};

/** The owning project as it appears inside a `session_upserted` delta. */
export type SessionUpsertedProject = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
};

/**
 * Whether a `session_upserted` delta reflects a real content change or just a
 * metadata refresh.
 *
 * `content` means the transcript gained a new main-line turn and the row may be
 * flagged unread. `metadata` means only the row's bookkeeping moved — a title
 * change, a `fork`, or a bare file `touch` — and the client must not flag it.
 */
export type SessionUpsertChange = 'content' | 'metadata';

/**
 * The `session_upserted` sidebar delta, built only by
 * `modules/websocket/services/session-upsert-broadcast.service.ts`.
 *
 * Typed rather than assembled as an untyped object literal because the payload
 * used to be built in two places and silently drifted apart: one copy set
 * `providerSessionId` and the other did not, and nothing could detect it.
 *
 * `providerSessionId` is how a client recognises that a row it is currently
 * showing has been merged into its canonical app-session row, so it is always
 * present — `null` only while the provider has not reported an id yet.
 */
export type SessionUpsertedEvent = {
  kind: 'session_upserted';
  sessionId: string;
  providerSessionId: string | null;
  provider: LLMProvider;
  session: {
    id: string;
    summary: string;
    messageCount: number;
    lastActivity: string;
    /**
     * The session's content-level timestamp, or null when its provider cannot
     * supply one. Sent alongside `change` so the client can persist a read
     * watermark from the same value it will later compare against, instead of
     * re-fetching the project list to learn it.
     */
    contentUpdatedAt: string | null;
    /**
     * Whether this session is unread for the user the delta is for. Computed on
     * the server from the same content timestamp and watermark the project list
     * uses, so an incrementally-upserted row carries the same answer a full
     * refetch would — the sidebar keeps its flags without re-deriving them.
     *
     * The broadcast is user-agnostic and this deployment is single-user, so the
     * value is computed for the sole user; a multi-user broadcast would need a
     * per-connection payload.
     */
    isUnread: boolean;
    /**
     * Why this delta was emitted. Additive and always present from this
     * producer; a client that does not know the field treats it as `content`.
     */
    change: SessionUpsertChange;
    /**
     * App session this one is filed under, or null when it is top-level. The
     * client re-derives the sidebar tree from these ids, so a move announces
     * itself by carrying the new value here.
     */
    parentSessionId: string | null;
    /** App-facing parent id; null for a session without a recorded fork source. */
    forkedFromSessionId?: string | null;
    /** Active ancestors outside the current page, for the Projects tree only. */
    forkAncestors?: SessionForkAncestor[];
  };
  project: SessionUpsertedProject | null;
  timestamp: string;
};

/**
 * Minimal ancestor context for the Projects sidebar, shared by the database,
 * projects and WebSocket modules. IDs are canonical app IDs. Only active
 * ancestors in the same project and provider are included. These rows do not
 * belong to the paginated session slice and must not advance its offset.
 */
export type SessionForkAncestor = {
  id: string;
  provider: LLMProvider;
  summary: string;
  lastActivity: string;
  forkedFromSessionId: string | null;
};

/**
 * One earlier part of a conversation whose context was cleared, shared by the
 * database module (which records it) and the providers module (which reads it
 * back as history). `providerSessionId` and `jsonlPath` address the provider
 * transcript the session ran on before the clear; `jsonlPath` is null when the
 * provider keeps no per-session file. `clearedAt` is an ISO timestamp and is
 * where the "context cleared" marker sits in the stitched history. Segments
 * are read-only: nothing resumes, edits or forks from them.
 */
export type ClearedContextSegment = {
  providerSessionId: string;
  jsonlPath: string | null;
  clearedAt: string;
};

/**
 * One background task a live session still has outstanding — a spawned
 * agent, a workflow run or a backgrounded command — as the runtime tracks it
 * from the stream's `task_started` until the event that settles it.
 *
 * `taskId` is the handle a stop request names; `toolUseId` is the call that
 * launched it, which is how the client pairs the task with its card.
 * `startedAt` is the server clock at `task_started`, so a session whose turn
 * has ended can still report how long its work has been going.
 */
export type BackgroundTaskSummary = {
  taskId: string;
  toolUseId: string;
  taskType: string;
  description: string;
  workflowName?: string;
  startedAt: number;
  /**
   * The task was launched by a subagent or workflow agent, not by the
   * session's own turn: its `toolUseId` names a call in that agent's
   * transcript, so no card in this session's transcript matches it. Listed so
   * it can still be stopped; not counted as the session's own work.
   */
  nested?: boolean;
};

/**
 * One workflow agent's recorded timeline, read from its transcript on demand
 * when the card is opened — the SDK never streams an agent's own rows to the
 * parent session, so this is the only way to see what it did.
 *
 * `activityCount` is the full length of the timeline; `activity` is capped
 * for transport like a subagent's `subagentTools`.
 */
export type WorkflowAgentActivity = {
  agent: {
    id: string;
    label?: string;
    model?: string;
    status: 'running' | 'completed' | 'failed' | 'stopped';
  };
  activity: SubagentActivity[];
  activityCount: number;
};



/**
 * Output gateway shared by WebSocket and SSE provider runs.
 *
 * Runtime adapters only depend on this structural surface, which keeps them
 * independent from the transport that ultimately delivers normalized events.
 */
export type ProviderRuntimeWriter = {
  send(data: unknown): void;
  setSessionId?(sessionId: string): void;
  userId?: string | number | null;
  isWebSocketWriter?: boolean;
};

export type ProviderPermissionDecision = {
  allow: boolean;
  updatedInput?: unknown;
  message?: string;
  rememberEntry?: unknown;
};

export type ProviderRuntimePermissionGateway = {
  resolve(requestId: string, decision: ProviderPermissionDecision): void;
  listPending(sessionId: string): unknown[];
};

/**
 * Provider-scoped application capabilities supplied to a runtime for one run.
 *
 * Keeping these lookups outside concrete SDK/CLI adapters prevents the
 * adapters from importing services that resolve back through providerRegistry.
 */
export type ProviderRuntimeContext = {
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  /**
   * Resolves the engine data root that owns the session's on-disk transcript
   * (e.g. `~/.workbuddy` for WorkBuddy-created sessions vs `~/.codebuddy`).
   * Runtimes use it to launch the engine against the matching config dir.
   * Returns null when the session has no indexed transcript.
   */
  resolveProviderConfigDir(sessionId: string | null | undefined): string | null;
  /**
   * Resolves the provider-level custom settings file (the `claude --settings`
   * equivalent) configured for this provider, or null when none is active.
   * Runtimes hand the returned path to the SDK; a missing file is a caller
   * decision (skip + warn), not an error surfaced here.
   */
  resolveSettingsFile(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels(): Promise<ProviderModelsDefinition>;
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  isProviderInstalled(): Promise<boolean>;
  /**
   * Builds the SDK query for a run. Production leaves this unset and the
   * runtime uses the SDK's own; tests supply a scripted stream so the hold
   * and background-work paths can be driven without a CLI process.
   */
  // `interrupt()`'s return type is `unknown` rather than the SDK's own
  // `SDKControlInterruptResponse | undefined` (@anthropic-ai/claude-agent-sdk
  // 0.3.311): no caller here reads the resolved value, and widening it keeps
  // this structural type assignable from both the real `query()` (whose
  // return type is the SDK's own `Query`) and a test's scripted stand-in.
  createQuery?: (input: { prompt: AsyncIterable<unknown>; options: AnyRecord }) => AsyncIterable<unknown> & {
    interrupt(): Promise<unknown>;
    stopTask?(taskId: string): Promise<void>;
  };
};

export type ProviderRunFunction = (
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
) => Promise<unknown>;

/**
 * Shared options used to fetch historical provider messages.
 *
 * Consumers should pass provider-specific lookup hints (`projectPath`) only
 * when the selected provider requires them.
 *
 * `providerSessionId` is the provider-native session id from the sessions
 * index (transcript file name / provider database key). Provider adapters
 * must use it — never the app-facing session id they were called with — when
 * matching transcript rows on disk, because app-created sessions use an
 * app-allocated id that the provider has never seen.
 *
 * `transcriptPath` reads that transcript file instead of the one the session
 * row points at. It is how an earlier part of a conversation — one its context
 * was cleared off — is read back, and must be paired with that part's own
 * `providerSessionId`. Only readers that parse a per-session file honour it.
 */
export type FetchHistoryOptions = {
  projectPath?: string;
  limit?: number | null;
  offset?: number;
  providerSessionId?: string;
  transcriptPath?: string;
  /** Opts into complete-turn, byte-budget pagination while the legacy row mode remains the default. */
  pageMode?: 'rows' | 'turns' | 'cursor';
  /** Approximate maximum serialized bytes returned by one turn page. */
  byteBudget?: number;
  /** Opaque continuation token returned by the previous turn page. */
  cursor?: string;
  /** Stable facts from a search hit used to open a bounded Turn page around it. */
  seek?: HistorySeekTarget;
  /**
   * Upper bound on the serialized bytes of an unbounded (`limit: null`) read.
   *
   * A phone cannot hold a 100 MB transcript in its JS heap, so it asks for a
   * cap and gets a `HISTORY_TOO_LARGE` refusal instead of a payload it would
   * die parsing. Paged reads are already bounded by `byteBudget` and ignore it.
   */
  maxBytes?: number;
};

/** Identifies one normalized history row without depending on volatile transport ids. */
export type HistorySeekTarget = {
  /**
   * `rowSeq` of the target row, as handed out by a prompt index or `pageInfo`.
   * The primary locator: it addresses the row directly instead of scanning.
   */
  seq?: number;
  transcriptAnchorId?: string;
  timestamp?: string;
  snippet?: string;
  /**
   * Whole Turns to include before the target Turn, so the hit row has content
   * above it and the client can centre it. Omitted or `0` keeps just the
   * target Turn.
   */
  beforeTurns?: number;
  /**
   * Whole Turns to include after the target Turn, so the hit row has content
   * below it. Omitted or `0` stops the page at the target Turn's end.
   */
  afterTurns?: number;
};

/**
 * Snapshot and continuation metadata for paged history.
 *
 * `mode` says which contract produced the page: `turns` rejects a stale cursor
 * with 409; `cursor` treats it as a normal state and answers with a fresh tail
 * marked `reset`.
 */
export type TurnHistoryPageInfo = {
  mode: 'turns' | 'cursor';
  /**
   * Fingerprint of the whole read. Same value as `headVersion`, kept under its
   * original name for clients that already read it.
   */
  snapshotVersion: string;
  /** Fingerprint of the whole read; changes on every append. */
  headVersion: string;
  /** Fingerprint of the transcript's first row; changes on a rewrite, not on an append. */
  lineage: string;
  /** `rowSeq` of the first row in this page (the reader position, holes included). */
  startSeq: number;
  /** `rowSeq` of the first row after this page, or the reader row count at the tail. */
  endSeq: number;
  /**
   * Set when a page was cut around a seek target: the `rowSeq` of the row the
   * window opened on. It is the nearest surviving row, so a target that was
   * folded away still resolves to a real position in this page.
   */
  targetSeq?: number;
  nextCursor: string | null;
  /** Opaque continuation toward newer Turns; non-null only for a middle history window. */
  newerCursor: string | null;
  partial: {
    /** The page starts inside a Turn whose older prefix is not included. */
    older: boolean;
    /** The page ends inside a Turn whose newer suffix is not included. */
    newer: boolean;
  };
  /** `cursor` mode only: an older page exists before this one. */
  hasOlder?: boolean;
  /**
   * `cursor` mode only: rows exist after this page's end.
   *
   * Measured against the current read, so it turns true when the transcript
   * gained rows after this page's cursor was issued — `newerCursor` still only
   * covers the pinned read, so `hasNewer && !newerCursor` means "refresh the
   * tail", not "there is a newer cursor to follow".
   */
  hasNewer?: boolean;
  /**
   * `cursor` mode only: the cursor no longer matched the transcript. This page
   * is a fresh tail and the client must replace what it has instead of
   * stitching.
   */
  reset?: boolean;
};

/**
 * Standardized response payload returned from provider history readers.
 *
 * Use this as the contract for APIs that return paginated conversation history.
 */
export type FetchHistoryResult = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  tokenUsage?: unknown;
  pageInfo?: TurnHistoryPageInfo;
};

/**
 * One history row as a provider reader emits it, carrying its position in that
 * reader's output.
 *
 * `rowSeq` is numbered **before** `prepareTranscriptMessages` folds checklist
 * snapshots and attached tool results away, so a page boundary can name a row
 * that every later request resolves to the same content. Holes are expected:
 * where a fold removed a row, its number is simply absent.
 *
 * Deliberately not `NormalizedMessage.seq`, which numbers live websocket events
 * for replay; the two sequences belong to different streams and must not be
 * merged.
 */
export type HistoryRow = NormalizedMessage & { rowSeq: number };

/**
 * One user turn's lightweight summary used by the QuickSettings outline panel.
 *
 * Snippet is the first non-empty line of the user message content, trimmed and
 * capped to a fixed length server-side so the outline list stays small even for
 * transcripts whose underlying messages are large.
 */
export type SessionOutlineItem = {
  timestamp: string;
  snippet: string;
};

// ---------------------------
//----------------- PROVIDER SKILL TYPES ------------
/**
 * Scope where a provider skill definition was discovered.
 *
 * Provider skill adapters should use this to describe the origin of each
 * skill markdown file without leaking provider-specific folder names into route
 * contracts. `repo` is used for Codex repository lookup locations, while
 * `project` is used for providers that treat workspace-local skills as project
 * scoped.
 */
export type ProviderSkillScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/**
 * Shared input accepted by provider skill listing operations.
 *
 * Routes pass `workspacePath` when a caller wants project/repository skills for
 * a specific folder. Providers should fall back to the backend process cwd when
 * this option is omitted.
 */
export type ProviderSkillListOptions = {
  workspacePath?: string;
};

/**
 * One supporting file bundled with an uploaded provider skill.
 *
 * `relativePath` is resolved below the installed skill directory and must never
 * be absolute or contain traversal segments. Text files may use `utf8`; binary
 * scripts and assets should use `base64` so JSON transport does not corrupt
 * their bytes.
 */
export type ProviderSkillCreateFile = {
  relativePath: string;
  content: string;
  encoding: 'utf8' | 'base64';
};

/**
 * One skill markdown payload submitted for provider-managed installation.
 *
 * `content` is the raw markdown body that will be written to `SKILL.md`.
 * `directoryName` lets callers control the target folder name explicitly when
 * they want stable filesystem paths that differ from the markdown front matter
 * `name` field. `fileName` is optional upload metadata used only as a final
 * fallback when no directory name or front matter name is present. `files`
 * carries scripts, references, and other files from a complete skill folder.
 */
export type ProviderSkillCreateEntry = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: ProviderSkillCreateFile[];
};

/**
 * Shared input accepted by provider skill creation operations.
 *
 * The service layer batches multiple skill definitions in one request. Each
 * entry can contain only markdown or a complete skill folder.
 */
export type ProviderSkillCreateInput = {
  entries: ProviderSkillCreateEntry[];
};

export type ProviderSkillRemoveInput = {
  directoryName: string;
};

/**
 * Normalized skill record returned by provider skill adapters.
 *
 * The `command` value is the exact invocation text the selected provider expects
 * for this skill. Claude plugin skills use a namespaced command such as
 * `/plugin-name:skill-name`, while Codex skills use the `$skill-name` form.
 * `sourcePath` points to the skill markdown file that produced the record so
 * callers can distinguish duplicate skill names across scopes.
 */
export type ProviderSkill = {
  provider: LLMProvider;
  name: string;
  description: string;
  command: string;
  scope: ProviderSkillScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
};

/**
 * Internal source descriptor consumed by shared provider skill discovery logic.
 *
 * Concrete provider adapters build these records from their native lookup rules.
 * The shared skills provider then scans `rootDir` for child skill markdown files
 * and uses `commandForSkill` or `commandPrefix` to produce the provider-specific
 * invocation command. Set `recursive` only when a provider stores skills under
 * arbitrary nested folders below the source root.
 */
export type ProviderSkillSource = {
  scope: ProviderSkillScope;
  rootDir: string;
  recursive?: boolean;
  commandPrefix?: '/' | '$';
  commandForSkill?: (skillName: string) => string;
  pluginName?: string;
  pluginId?: string;
};

// ---------------------------
//----------------- SHARED ERROR TYPES ------------
/**
 * Optional metadata used when constructing application-level errors.
 *
 * `statusCode` should reflect the HTTP response status, while `code` identifies
 * the stable machine-readable error category.
 */
export type AppErrorOptions = {
  code?: string;
  statusCode?: number;
  details?: unknown;
};

// ---------------------------
//----------------- MCP TYPES ------------
/**
 * Scope where an MCP server definition is stored and resolved.
 *
 * `user` is global for a user account, `local` is provider-local, and `project`
 * is tied to a specific project path.
 */
export type McpScope = 'user' | 'local' | 'project';

/**
 * Transport protocol used by an MCP server definition.
 */
export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * Normalized MCP server model exposed to frontend and route handlers.
 *
 * Provider adapters should map provider-native config to this structure before
 * returning results.
 */
export type ProviderMcpServer = {
  provider: LLMProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
  /**
   * Where the definition lives, for a harness that composes its servers from
   * layers instead of a config file the app owns.
   *
   * `app` is the entry CloudCLI wrote itself, `homePatch` is the user's own
   * entry in a layer CloudCLI can rewrite in place, and `harness` is a layer it
   * cannot reach (a bundle or a profile patch) and therefore only lists.
   */
  origin?: 'app' | 'homePatch' | 'harness';
};

/**
 * Payload for create/update MCP server operations.
 *
 * Routes and services should accept this type, validate it, and then persist it
 * through provider-specific MCP repositories.
 */
export type UpsertProviderMcpServerInput = {
  name: string;
  scope?: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

/**
 * Where a "test connection" probe's saved definition lives, so the probe can
 * restore the `<redacted>` header values the edit form echoed back.
 *
 * A catalog entry is addressed by its immutable id; a harness's own server by
 * the same identity the save path uses (provider, scope, workspace path, name).
 */
export type McpTestConnectionSource =
  | { kind: 'catalog'; id: string }
  | { kind: 'provider'; provider: LLMProvider; name: string; scope: McpScope; workspacePath?: string };

/**
 * Input for the MCP "test connection" probe: the http/sse endpoint and headers
 * the form currently holds. `source` is set when the form is editing a saved
 * server, so the probe can substitute a persisted secret for each `<redacted>`
 * marker before sending; it is absent for a new server.
 */
export type McpTestConnectionInput = {
  transport: McpTransport;
  url: string;
  headers?: Record<string, string>;
  source?: McpTestConnectionSource;
};

/**
 * Outcome of probing an http/sse MCP endpoint with a JSON-RPC `initialize`.
 * `ok` is the only field callers must branch on; `status`/`serverName`/
 * `protocolVersion` describe a success and `error` a failure.
 */
export type McpTestConnectionResult = {
  ok: boolean;
  status?: number;
  serverName?: string;
  protocolVersion?: string;
  error?: string;
};

/**
 * Connection definition of one app-side catalog MCP server.
 *
 * It is exactly a `ProviderMcpServer` without the fields the catalog stores
 * separately: `provider`/`scope` never apply (the catalog is user-scope only),
 * `name` is its own column, and `transport` has its own column so the value is
 * not kept in two places. Provider adapters translate this shape into their
 * native config at projection time.
 */
export type McpCatalogConfig = Omit<
  ProviderMcpServer,
  'provider' | 'scope' | 'name' | 'transport'
>;

/**
 * One row of the app-side MCP catalog, exposed to routes and the frontend.
 *
 * `id` is the immutable route identity; `name` is the file key inside each
 * harness. `enabled` records, per harness, whether this definition should be
 * projected into that harness's user-scope config.
 */
export type McpCatalogEntry = {
  id: string;
  name: string;
  transport: McpTransport;
  config: McpCatalogConfig;
  enabled: Record<LLMProvider, boolean>;
  /**
   * Harnesses that already mount this name from their own configuration, so the
   * matrix can only state the fact: the switch would write a second definition
   * of the same server name, which the harness drops silently.
   *
   * Computed per response, never stored: the catalog has no say over a harness's
   * own layers, and the answer changes whenever the user edits them.
   */
  externallyManaged?: LLMProvider[];
  /** SQLite CURRENT_TIMESTAMP strings (`YYYY-MM-DD HH:MM:SS`, UTC). */
  createdAt: string;
  updatedAt: string;
};

/**
 * Payload for creating or updating a catalog entry.
 *
 * Omit `id` to create a new entry (one is generated); pass an existing `id` to
 * update that row. Per-harness switches are intentionally not part of this
 * payload — they are toggled separately so an edit never silently changes what
 * is projected.
 */
export type UpsertMcpCatalogEntryInput = {
  id?: string;
  name: string;
  transport: McpTransport;
  config: McpCatalogConfig;
};

/**
 * Result of one projection attempt against one harness.
 *
 * The catalog row is the commit point: it is written first, then each enabled
 * harness is written best-effort. A harness that rejects the write (unsupported
 * scope/transport, an unreadable config, a harness that refuses app-managed
 * writes) is reported here as `ok: false` instead of failing the whole request,
 * so the matrix can render it as a retryable failed cell.
 */
export type McpCatalogProjectionOutcome = {
  provider: LLMProvider;
  /** Which write was attempted last for this harness. */
  action: 'upsert' | 'remove';
  ok: boolean;
  /** Present only when `ok` is false. */
  error?: string;
};

/**
 * Per-harness tally of what one catalog resync found before writing.
 *
 * `added` counts enabled entries the harness did not hold, `updated` counts
 * entries it held with a different definition, `removed` counts disabled entries
 * still lingering in the harness, and `unchanged` counts entries that already
 * matched. Only the first three produce a write, which is what lets the UI say
 * "3 differences repaired" instead of "N writes attempted".
 */
export type McpCatalogResyncProviderSummary = {
  provider: LLMProvider;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
};

/**
 * Result of re-applying the catalog from its switches.
 *
 * `outcomes` holds only the writes the resync actually performed (one per
 * difference), and `providers` holds the pre-write tally per visited harness.
 * A harness absent from `providers` was never visited because no entry is
 * enabled for it.
 */
export type McpCatalogResyncResult = {
  outcomes: McpCatalogProjectionOutcome[];
  providers: McpCatalogResyncProviderSummary[];
};

/**
 * Result of exporting MCP catalog entries for copying to another CloudCLI
 * instance: the passphrase-encrypted token to paste there and how many entries
 * it carries.
 */
export type McpCatalogExportResult = {
  token: string;
  count: number;
};

/** How an MCP catalog import treats an entry whose name already exists in the target catalog. */
export type McpCatalogImportConflict = 'skip' | 'overwrite';

/**
 * Result of importing a transfer token: the redacted entries created or
 * overwritten, the names skipped because they already existed (or are managed
 * by CloudCLI), the per-harness projection outcomes, and the harnesses whose
 * transferred switches were ignored because they are not installed here.
 */
export type McpCatalogImportResult = {
  entries: McpCatalogEntry[];
  skipped: string[];
  outcomes: McpCatalogProjectionOutcome[];
  ignoredProviders: LLMProvider[];
};

// ---------------------------
//----------------- PROVIDER AUTH TYPES ------------
/**
 * Records that an API-key style credential is taking precedence over a
 * still-valid subscription login in `~/.claude/.credentials.json`.
 *
 * Claude Code always prefers `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` over
 * the OAuth login written by `claude /login`, so when both exist every request
 * is billed to the key (pay-as-you-go) rather than the subscription — usually
 * without the user realising it. The Claude auth provider fills this in so the
 * settings UI can say which variable won and where it was found; the fix
 * differs per source (unset the variable and restart the server for
 * `process_env`, edit the `env` block of `~/.claude/settings.json` for
 * `settings_file`). It is never set when the login in the credentials file is
 * missing or expired, because then nothing is being bypassed.
 */
export type ProviderAuthSubscriptionOverride = {
  /** The environment variable Claude Code is using instead of the login. */
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  /** Where that variable was found: the server process env or the settings.json env block. */
  source: 'process_env' | 'settings_file';
  /** Email recorded in the credentials file for the bypassed login, when known. */
  subscriptionEmail: string | null;
};

/**
 * Authentication status result returned by provider health checks.
 *
 * This shape is consumed by settings/status endpoints to report installation and
 * credential state for each provider.
 */
export type ProviderAuthStatus = {
  installed: boolean;
  provider: LLMProvider;
  /**
   * Version of the CLI the provider runs, as its `--version` printed it
   * (`2.1.295`, `2026.07.20-8cc9c0b`), or null when it is not installed or
   * printed no version.
   */
  installedVersion: string | null;
  authenticated: boolean;
  /** Whether credentials were positively verified by the provider. Desktop-managed providers may be unknown. */
  authVerified?: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  /**
   * Present only when `method` is `api_key` and a valid subscription login is
   * being bypassed; see ProviderAuthSubscriptionOverride. Omitted otherwise so
   * existing consumers that never look for it are unaffected.
   */
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
};

/**
 * What running a CLI's `--version` revealed, as returned by `probeCliVersion`.
 *
 * `installed` says only that the command could be started (or started and was
 * too slow to answer); it ignores the exit code, which is reported separately
 * for callers that also require a clean exit. `version` is null whenever the
 * command did not exit 0 or printed nothing that looks like a version.
 */
export type CliVersionProbe = {
  installed: boolean;
  exitCode: number | null;
  version: string | null;
};

// ---------------------------
//----------------- MAGPIE USAGE AND QUOTAS ------------

/** Calendar period selected in the token dialog; interpreted in the Magpie server's timezone. */
export type MagpieUsagePeriod = 'today' | '7d' | '30d';

/** One vendor quota window. Null percentages mean text, wallet, unlimited or an unread reset, never zero allowance. Amount is consumption, balance is headroom, and timestamps retain Magpie's RFC 3339 format. */
export type MagpieQuotaWindow = {
  name: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  amount: number | null;
  limit: number | null;
  unit: string | null;
  balance: number | null;
  display: string | null;
  unlimited: boolean;
  aside: boolean;
  resetsAt: string | null;
  notReadSince: string | null;
};

/** Account-level reading returned by Magpie. A failed refresh can retain a snapshot from readAt; account labels are masked and ids are fingerprints, never credentials. */
export type MagpieAccountQuota = {
  id: string;
  label: string | null;
  plan: string | null;
  balance: string | null;
  readAt: string | null;
  error: string | null;
  stale: boolean;
  last: boolean;
  windows: MagpieQuotaWindow[];
};

/** One upstream supplier, independent of CloudCLI's agent type. Usage is the selected period's request ledger; quotas are account snapshots and creditTotals only sum independent, counted windows. */
export type MagpieProviderUsage = {
  id: string;
  name: string;
  usage: {
    calls: number;
    tokens: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    costUsd: number;
    unpriced: number;
    credits: number | null;
  } | null;
  accounts: MagpieAccountQuota[];
  creditTotals: { name: string; unit: string; used: number; limit: number; remaining: number; accountCount: number }[];
};

/** Compact snapshot for the token dialog. Independent usage/ quota failures retain the other section; available=false means the configured gateway did not identify itself as Magpie. fetchedAt is retrieval time, not the vendor's reading time. */
export type MagpieUsageSnapshot = {
  available: boolean;
  period: MagpieUsagePeriod;
  fetchedAt: number;
  usageError: string | null;
  quotaError: string | null;
  providers: MagpieProviderUsage[];
};

// ---------------------------

//----------------- PROVIDER QUOTA TYPES ------------
/**
 * One rolling rate-limit window reported by a provider account.
 *
 * Windows describe consumption of a rolling budget rather than a billed
 * amount: `usedPercent` is what the provider's own CLI shows its user.
 */
export type ProviderQuotaWindow = {
  /** Share of the window already consumed, from 0 to 100. */
  usedPercent: number;
  /** Length of the rolling window in minutes, or null when the provider omits it. */
  windowMinutes: number | null;
  /** Unix timestamp in seconds when the window resets, or null when unknown. */
  resetsAt: number | null;
};

/**
 * Point-in-time quota snapshot for one provider account.
 *
 * Only providers with a readable quota source produce this. Callers treat a
 * missing snapshot as "nothing to display" rather than as a failure, so a
 * provider that is signed out or unsupported simply renders no quota.
 */
export type ProviderQuota = {
  provider: LLMProvider;
  /** Rolling windows ordered shortest first, so index 0 is the burst window. */
  windows: ProviderQuotaWindow[];
  /** Email of the local account this snapshot belongs to, or null when the provider does not report one; lets the UI distinguish one CLI login from a gateway's multi-account pool. */
  accountEmail: string | null;
  /** Plan the account is on as named by the provider, or null when unreported. */
  planType: string | null;
  /** Prepaid credit balance, or null when the account has no credits to show. */
  credits: string | null;
  /**
   * Prepaid credits already spent this cycle, or null when unreported.
   *
   * Derived from the same packages as `credits`, so the two always add up to
   * `creditsTotal` and the panel cannot show a breakdown that disagrees with
   * itself.
   */
  creditsUsed: string | null;
  /** Prepaid credit capacity for the cycle, or null when unreported. */
  creditsTotal: string | null;
  /**
   * Whether the account holds a paid subscription, or null when the provider
   * does not distinguish paid from granted capacity.
   *
   * Kept apart from `planType` because providers report this as a flag rather
   * than a plan name, and only the UI can render it in the reader's language.
   */
  isPaidAccount: boolean | null;
  /** Unix timestamp in milliseconds when this snapshot was read. */
  fetchedAt: number;
};

// ---------------------------
//----------------- SHARED DATABASE CREDENTIAL TYPES ------------
/**
 * Safe credential view returned by credential listing APIs.
 *
 * This intentionally excludes the raw credential secret while still exposing
 * metadata needed for UI rendering and management operations.
 */
export type CredentialPublicRow = {
  id: number;
  credential_name: string;
  credential_type: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

/**
 * Result returned after creating a credential record.
 *
 * Use this return shape when callers need the created id and display metadata,
 * but must never receive the stored secret value.
 */
export type CreateCredentialResult = {
  id: number | bigint;
  credentialName: string;
  credentialType: string;
};

// ---------------------------
//----------------- CHAT DRAFT QUEUE TYPES ------------
/**
 * A chat message queued to be sent when its session is next idle, in the shape
 * the composer submits it and `session_drafts.queued_message` stores it.
 *
 * `content` is the message text, `attachments` the JSON-safe descriptors
 * returned by POST /api/assets/files, and `options` the composer's send options
 * (model, effort, permission mode, ...) captured when it was queued. A session
 * has at most one: a message queued while another is waiting is merged into it
 * by the drafts repository. The User module accepts it, the Database module
 * stores and merges it, and the Scheduled Messages dispatcher sends it (read
 * through `readQueuedChatMessage`).
 */
export type QueuedChatMessage = {
  content: string;
  options?: Record<string, unknown>;
  attachments: unknown[];
};

// ---------------------------
//----------------- PROJECT PERSISTENCE TYPES ------------
/**
 * Canonical project row shape returned by the projects repository.
 *
 * Use this type whenever backend services need to pass around one database
 * project record without leaking raw SQL row typing across modules.
 */
export type ProjectRepositoryRow = {
  project_id: string;
  project_path: string;
  custom_project_name: string | null;
  isStarred: number;
  isArchived: number;
  /**
   * Newest conversation activity recorded for the project, or null when none.
   * Optional so callers that only need identity/archive fields can keep their
   * fixtures and stubs small; every repository query that returns the full row
   * selects it.
   */
  last_active_at?: string | null;
};

/**
 * Result category returned by `projectsDb.createProjectPath`.
 *
 * `created` means a fresh row was inserted, `reactivated_archived` means an
 * existing archived path was accepted and updated, and `active_conflict` means
 * an already-active path blocked project creation.
 */
export type CreateProjectPathOutcome =
  | 'created'
  | 'reactivated_archived'
  | 'active_conflict';

/**
 * Structured result returned by project-path upsert operations.
 *
 * Services should use this result to decide whether a request succeeded,
 * should return a conflict, or needs follow-up retrieval of row metadata.
 */
export type CreateProjectPathResult = {
  outcome: CreateProjectPathOutcome;
  project: ProjectRepositoryRow | null;
};

/**
 * Validation result for user-supplied workspace/project paths.
 *
 * `resolvedPath` is present only when validation succeeds. `error` is present
 * only when validation fails and is suitable for user-facing diagnostics.
 */
export type WorkspacePathValidationResult = {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
};

// ---------------------------
//----------------- GIT COMMAND EXECUTION AND WORKTREE MANAGEMENT ------------
/**
 * Captured output of one completed `git` invocation.
 *
 * Returned by `GitCommandRunner` and `GitProcessRunner` implementations so the
 * git and worktree services can read both streams without caring about
 * process plumbing.
 */
export type GitCommandResult = {
  stdout: string;
  stderr: string;
};

/**
 * Executes `git <args>` inside `cwd` and resolves with the captured output.
 *
 * All worktree services receive their git access through this contract so
 * tests can inject a fake runner instead of spawning real processes. The
 * promise must reject (with `stderr` attached when available) on a non-zero
 * exit code.
 */
export type GitCommandRunner = (args: string[], cwd: string) => Promise<GitCommandResult>;

/**
 * Executes `command args...` inside `options.cwd` and resolves with the captured output.
 *
 * This is the `spawnAsync` shape the Git routes module injects into its typed
 * services (branch deletion, branch compare) so their tests can substitute a
 * fake runner. Like `GitCommandRunner`, the promise must reject on a non-zero
 * exit code, with `stderr` attached to the error when available.
 */
export type GitProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<GitCommandResult>;

/**
 * One entry parsed from `git worktree list --porcelain`.
 *
 * This is the raw repository-level view (path/HEAD/branch/flags) before any
 * enrichment with project links or ahead/behind counts. `branch` is null for
 * detached-HEAD worktrees.
 */
export type WorktreePorcelainEntry = {
  path: string;
  headSha: string | null;
  branch: string | null;
  isDetached: boolean;
  isLocked: boolean;
  isPrunable: boolean;
};

/**
 * Fully enriched worktree row served to the UI.
 *
 * Extends the porcelain entry with everything the Worktrees panel renders:
 * dirty-file count, ahead/behind relative to the base branch (the branch
 * checked out in the main worktree), last-commit metadata, and the CloudCLI
 * project row linked to the worktree directory (if one was registered).
 */
export type WorktreeDescriptor = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/**
 * Response payload of `GET /api/worktrees`.
 *
 * `baseBranch` is the branch checked out in the main worktree — the merge
 * target offered by the UI. `worktrees` always lists the main worktree first.
 */
export type WorktreeListResult = {
  repositoryRoot: string;
  baseBranch: string | null;
  worktrees: WorktreeDescriptor[];
};

// ---------------------------
//----------------- WORKTREE SERVICE INPUTS AND RESULTS ------------
/**
 * Input accepted by the worktree-listing workflow.
 *
 * `projectPath` may point at the main checkout or any linked worktree. The
 * service uses Git to resolve the complete repository-level worktree list.
 */
export type ListWorktreesInput = {
  projectPath: string;
};

/**
 * Input accepted when creating a linked Git worktree.
 *
 * `branch` is checked out when it already exists, otherwise it is created from
 * `baseBranch`. When `baseBranch` is omitted, the main worktree branch is used.
 */
export type CreateWorktreeInput = {
  projectPath: string;
  branch: string;
  baseBranch?: string | null;
};

/**
 * Result of successfully creating a linked Git worktree.
 *
 * `createdBranch` distinguishes a new branch from an existing branch checkout,
 * allowing API clients to accurately describe what Git changed.
 */
export type CreateWorktreeResult = {
  worktreePath: string;
  branch: string;
  createdBranch: boolean;
};

/**
 * Result of atomically creating and registering a worktree for project use.
 *
 * The Worktrees application service compensates the Git creation if project
 * registration fails, so routes only receive this shape after both steps pass.
 */
export type CreateAndOpenWorktreeResult = CreateWorktreeResult & {
  project: WorktreeProjectView;
};

/**
 * Input accepted when registering an existing worktree as a CloudCLI project.
 *
 * The service verifies that `worktreePath` belongs to the repository containing
 * `projectPath` before it creates or restores any project record.
 */
export type OpenWorktreeInput = {
  projectPath: string;
  worktreePath: string;
};

/**
 * Project view returned after a worktree is opened in CloudCLI.
 *
 * This deliberately mirrors the project-selection payload used by the Projects
 * module so the frontend can switch to the worktree without another lookup.
 */
export type WorktreeProjectView = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
  sessions: [];
  sessionMeta: { hasMore: false; total: 0 };
};

/**
 * Input accepted when removing a linked Git worktree.
 *
 * `force` permits removal with local changes. `deleteBranch` requests
 * best-effort branch cleanup after the worktree directory is removed.
 */
export type RemoveWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
};

/**
 * Result of removing a linked Git worktree.
 *
 * `archivalError` reports best-effort project archival failure after Git has
 * already removed the worktree, allowing callers to represent partial success.
 */
export type RemoveWorktreeResult = {
  removedPath: string;
  branch: string | null;
  branchDeleted: boolean;
  archivedProjectId: string | null;
  archivalError: string | null;
};

/**
 * Input accepted when merging a linked worktree into the main worktree branch.
 *
 * The service verifies both worktrees are clean, supports squash and regular
 * merges, and may remove the source worktree after a successful merge.
 */
export type MergeWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  squash?: boolean;
  message?: string | null;
  removeAfterMerge?: boolean;
};

/**
 * Result of a completed worktree merge.
 *
 * `removedWorktree` is populated only when post-merge removal succeeds.
 * `cleanupError` reports failed optional removal without misrepresenting the
 * already-completed merge as a failure.
 */
export type MergeWorktreeResult = {
  mergedBranch: string;
  targetBranch: string;
  squash: boolean;
  removedWorktree: RemoveWorktreeResult | null;
  cleanupError: string | null;
};

// ---------------------------
//----------------- WORKTREE MODULE DEPENDENCY CONTRACTS ------------
/**
 * Filesystem capability required by the Worktrees module.
 *
 * Production wiring checks the real filesystem; unit tests provide a small
 * deterministic fake so worktree creation never touches developer directories.
 */
export type WorktreeFileSystem = {
  pathExists(candidatePath: string): Promise<boolean>;
};

/**
 * Project-management boundary consumed by Worktrees workflows.
 *
 * The Worktrees module uses this contract instead of importing Database or
 * Projects internals. Production adapters delegate through those modules'
 * `index.ts` barrels, while unit tests supply in-memory functions.
 */
export type WorktreeProjectGateway = {
  getProjectPathById(projectId: string): string | null;
  getProjectByPath(projectPath: string): ProjectRepositoryRow | null;
  createProject(input: {
    projectPath: string;
    customName: string;
  }): Promise<{
    outcome: 'created' | 'reactivated_archived';
    project: { projectId: string };
  }>;
  restoreProject(projectId: string): void | Promise<void>;
  archiveProject(projectId: string): void | Promise<void>;
};

/**
 * Complete application-service surface used by the Worktrees HTTP router.
 *
 * Routes parse transport values and call these functions; they do not import
 * repositories, filesystem adapters, Git runners, or individual service files.
 */
export type WorktreeServices = {
  resolveProjectPath(projectId: string): string;
  list(input: ListWorktreesInput): Promise<WorktreeListResult>;
  create(input: CreateWorktreeInput): Promise<CreateWorktreeResult>;
  createAndOpen(input: CreateWorktreeInput): Promise<CreateAndOpenWorktreeResult>;
  open(input: OpenWorktreeInput): Promise<WorktreeProjectView>;
  merge(input: MergeWorktreeInput): Promise<MergeWorktreeResult>;
  remove(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult>;
};

// ---------------------------
//----------------- FILE TREE MODULE CONTRACTS ------------
/**
 * One filesystem item returned by the File Tree API.
 *
 * The service populates metadata without following symlinks and recursively
 * attaches `children` only while the requested depth permits traversal. The
 * frontend uses the absolute `path` as the stable identifier for editor and
 * file-operation requests.
 */
export type FileTreeNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modified: string | null;
  permissions: string;
  permissionsRwx: string;
  isSymlink?: boolean;
  children?: FileTreeNode[];
};

/**
 * Minimal directory-entry shape required during File Tree traversal.
 *
 * Production adapts Node `Dirent` objects to this structural contract. Tests
 * provide small handwritten entries and therefore never read real directories.
 */
export type FileTreeDirectoryEntry = {
  name: string;
  isDirectory(): boolean;
};

/**
 * Minimal file-stat shape used for tree metadata and delete decisions.
 *
 * The numeric mode is converted to octal and rwx strings for the UI. `lstat`
 * supplies symlink state while `stat` is used when deciding file versus folder
 * deletion behavior.
 */
export type FileTreeStats = {
  size: number;
  mtime: Date;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

/**
 * Complete filesystem capability injected into File Tree services.
 *
 * The production composition root delegates these operations to Node's fs
 * APIs. Unit tests provide deterministic path-keyed fakes so service tests
 * cannot inspect, write, rename, or delete developer files.
 */
export type FileTreeFileSystem = {
  access(candidatePath: string): Promise<void>;
  stat(candidatePath: string): Promise<FileTreeStats>;
  lstat(candidatePath: string): Promise<FileTreeStats>;
  // Streamed rather than returned as an array so a directory with millions of
  // children is abandoned at the entry limit instead of being materialized.
  openDirectory(directoryPath: string): AsyncIterable<FileTreeDirectoryEntry>;
  realpath(candidatePath: string): Promise<string>;
  readTextFile(filePath: string): Promise<string>;
  writeTextFile(filePath: string, content: string): Promise<void>;
  makeDirectory(directoryPath: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  removeDirectory(directoryPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  copyFile(sourcePath: string, destinationPath: string): Promise<void>;
  createReadStream(filePath: string): Readable;
};

/**
 * Project lookup boundary consumed by File Tree workflows.
 *
 * File Tree services resolve DB-assigned project ids through this contract and
 * never import the Database module or its repositories directly.
 */
export type FileTreeProjectGateway = {
  getProjectPathById(projectId: string): string | null | Promise<string | null>;
};

/**
 * Workspace validation boundary used by filesystem browsing and folder creation.
 *
 * The injected validator enforces the configured workspace root and resolves
 * symlinks before the File Tree service exposes or mutates paths.
 */
export type FileTreeWorkspaceGateway = {
  rootPath: string;
  validatePath(candidatePath: string): Promise<WorkspacePathValidationResult>;
  /**
   * Resolves a path readable outside the workspace root — the system temp
   * directory and the Claude projects directory — or `null` when it is not
   * one. Read-only: the write policy is `validatePath` and it does not consult
   * this.
   */
  resolveReadOnlyRootPath(candidatePath: string): Promise<string | null>;
};

/**
 * Uploaded-file record passed from the Multer transport adapter into the File
 * Tree service.
 *
 * Transport-specific field names are normalized so upload workflows do not
 * depend on Express or Multer types.
 */
export type FileTreeUploadedFile = {
  originalName: string;
  temporaryPath: string;
  size: number;
  mimeType: string;
};

/**
 * Logger boundary for expected File Tree diagnostics.
 *
 * Production delegates to the server console. Unit tests use no-op or captured
 * loggers and never patch the global console singleton.
 */
export type FileTreeLogger = {
  error(message: string, error?: unknown): void;
};

/**
 * Required production dependencies for the File Tree application service.
 *
 * Filesystem, project lookup, workspace policy, MIME detection, concurrency,
 * and logging are all explicit so service construction has no hidden process,
 * repository, or machine-wide defaults.
 */
export type FileTreeServiceDependencies = {
  fileSystem: FileTreeFileSystem;
  projects: FileTreeProjectGateway;
  workspace: FileTreeWorkspaceGateway;
  resolveMimeType(filePath: string): string;
  fileSystemConcurrency: number;
  logger: FileTreeLogger;
};

/**
 * Complete File Tree application-service surface consumed by HTTP routes.
 *
 * Routes parse transport inputs and call these methods; they never resolve
 * project repositories, validate filesystem ownership, or perform filesystem
 * mutations themselves.
 */
export type FileTreeServices = {
  browseWorkspace(inputPath: string | null): Promise<{
    path: string;
    suggestions: Array<{ path: string; name: string; type: 'directory' }>;
  }>;
  createWorkspaceFolder(folderPath: string): Promise<{ success: true; path: string }>;
  readTextFile(projectId: string, filePath: string): Promise<{ content: string; path: string }>;
  openFile(projectId: string, filePath: string): Promise<{ contentType: string; stream: Readable }>;
  saveTextFile(projectId: string, filePath: string, content: string): Promise<{
    success: true;
    path: string;
    message: string;
  }>;
  listProjectFiles(
    projectId: string,
    options?: { respectGitignore: boolean },
  ): Promise<FileTreeNode[]>;
  createEntry(input: {
    projectId: string;
    parentPath: string;
    type: 'file' | 'directory';
    name: string;
  }): Promise<{ success: true; path: string; name: string; type: 'file' | 'directory'; message: string }>;
  renameEntry(input: { projectId: string; oldPath: string; newName: string }): Promise<{
    success: true;
    oldPath: string;
    newPath: string;
    newName: string;
    message: string;
  }>;
  deleteEntry(input: { projectId: string; targetPath: string }): Promise<{
    success: true;
    path: string;
    type: 'file' | 'directory';
    message: string;
  }>;
  storeUploadedFiles(input: {
    projectId: string;
    targetPath: string;
    relativePaths: string[];
    requestedFileCount: number;
    files: FileTreeUploadedFile[];
  }): Promise<{
    success: true;
    files: Array<{ name: string; path: string; size: number; mimeType: string }>;
    uploadedCount: number;
    requestedFileCount: number;
    targetPath: string;
    message: string;
  }>;
};

// ---------------------------
//----------------- VOICE MODULE CONTRACTS ------------
/**
 * Per-request voice settings parsed from authenticated HTTP headers.
 *
 * The Voice routes create this value from the optional `x-voice-*` headers and
 * pass it to the Voice service. Empty values mean "use the server-configured
 * default"; the backend base URL is intentionally absent because clients must
 * never control the server's outbound destination.
 */
export type VoiceRequestOverrides = {
  apiKey?: string;
  sttModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: string;
};

/**
 * Uploaded audio accepted by the Voice transcription service.
 *
 * Routes translate Multer's transport-specific file object into this minimal
 * shape so the service does not depend on Express or Multer types.
 */
export type VoiceAudioUpload = {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
};

/**
 * Successful speech payload returned by the Voice service.
 *
 * The route copies `contentType` to the client response and pipes `body`
 * without buffering the complete synthesized audio in application memory.
 */
export type VoiceSpeechPayload = {
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
};

/**
 * Explicit service result used by Voice routes instead of transport-aware
 * exceptions.
 *
 * Services return `ok: false` with the exact client status/message for expected
 * backend, validation, and timeout failures. Routes only translate the result
 * into HTTP output, while unexpected programming errors still reject normally.
 */
export type VoiceServiceResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; status: number; error: string };

/**
 * Complete application-service surface consumed by the Voice HTTP router.
 *
 * The composition root supplies a concrete implementation with environment
 * configuration and an injected outbound HTTP adapter. Unit tests use the same
 * contract with handwritten fetch fakes and never patch global state.
 */
export type VoiceService = {
  getHealth(): { configured: boolean };
  transcribe(input: {
    audio: VoiceAudioUpload;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<{ text: string }>>;
  synthesizeSpeech(input: {
    text: string;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<VoiceSpeechPayload>>;
};

// ---------------------------
//----------------- CLI MODULE CONTRACTS ------------
/**
 * Output boundary used by the CLI and Sandbox services.
 *
 * Production wiring delegates to the real console. Unit tests collect these
 * calls in arrays, which keeps command assertions deterministic and avoids
 * monkey-patching the global console singleton.
 */
export type CliOutput = {
  log(message?: string): void;
  error(message?: string): void;
};

/**
 * Minimal synchronous filesystem surface shared by CLI status reporting and
 * sandbox workspace validation.
 *
 * The production composition root adapts Node's filesystem module. Tests supply
 * path-keyed fakes, so service tests never inspect or modify the real machine.
 */
export type CliFileSystem = {
  pathExists(filePath: string): boolean;
  getFileStats(filePath: string): { size: number; modifiedAt: Date };
};

/**
 * Mutable environment view owned by the CLI application.
 *
 * CLI options update this object before the server starts. Production passes
 * `process.env`; tests pass a plain record to verify option precedence without
 * changing process-wide environment state.
 */
export type CliEnvironment = Record<string, string | undefined>;

/**
 * Package metadata displayed by CLI help, status, version, and update commands.
 *
 * The composition root reads this once from the application package file and
 * injects only the fields the service needs.
 */
export type CliPackageMetadata = {
  version: string;
  homepage?: string;
  bugsUrl?: string;
};

/**
 * Executable CLI application returned by the CLI composition root.
 *
 * The thin executable entrypoint passes `process.argv` arguments to `run` and
 * copies the returned code to `process.exitCode`. Tests invoke the same method
 * directly with isolated dependencies.
 */
export type CliApplication = {
  run(argumentsList: string[]): Promise<number>;
};

/**
 * Sandbox command service consumed by the top-level CLI command dispatcher.
 *
 * Keeping this behind one required dependency lets CLI tests use a tiny fake,
 * while focused Sandbox tests exercise subprocess and filesystem behavior with
 * their own handwritten adapters.
 */
export type SandboxCommandService = {
  execute(argumentsList: string[]): Promise<number>;
};

// ---------------------------
//----------------- TOOL APPROVAL TYPES ------------
/**
 * A person's answer to a pending tool-approval prompt, as the chat transport
 * delivers it.
 *
 * `null` means no answer arrived at all (an abort, a closed run). It is
 * deliberately distinct from `{ allow: false }`: a refusal is a decision a
 * person made, while a missing answer must never be reported to a provider as
 * consent or as a refusal.
 */
export type ToolApprovalDecision = AnyRecord | null;

/**
 * A pending approval as the chat transport lists it after a page reload.
 *
 * The transport replays unanswered prompts so a reconnecting tab sees the same
 * form; `sessionId` is the app session id the prompt belongs to.
 */
export type PendingToolApproval = {
  requestId: string;
  toolName: string;
  input: unknown;
  context?: unknown;
  sessionId: string;
  receivedAt: Date;
};

/**
 * One answer to an MCP elicitation, in the shape both provider protocols accept.
 *
 * `accept` carries the submitted form values and nothing else: every MCP
 * elicitation field is a flat primitive or a string list, so an object value
 * would be dropped rather than forwarded.
 */
export type ElicitationAnswer = {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, string | number | boolean | string[]>;
};

// ---------------------------
//----------------- AGENT MCP DELEGATION TYPES ------------
/**
 * Machine-readable execution error codes returned by the `cloudcli-agent` MCP
 * tools. They travel as an `isError: true` tool result for execution failures;
 * transport/auth/method failures stay JSON-RPC errors.
 */
export type AgentMcpErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_NOT_INSTALLED'
  | 'PERMISSION_MODE_NOT_ALLOWED'
  | 'PERMISSION_MODE_REQUIRED'
  | 'PROJECT_NOT_FOUND'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_BUSY'
  | 'CONCURRENCY_LIMIT'
  | 'SPAWN_TOTAL_LIMIT'
  | 'SPAWN_FAILED'
  | 'MODEL_CATALOG_FAILED'
  | 'TOOL_NOT_FOUND';

/**
 * Classification of a delegated run that started but ended in failure. It is
 * carried as `errorCode` on failed `agent_spawn` / `agent_continue` /
 * `agent_wait` results and on `SPAWN_FAILED` payloads. `RUN_FAILED` means the
 * failure matched no more specific class, so callers should inspect `error`
 * instead of retrying blindly.
 */
export type AgentMcpRunErrorCode = 'MODEL_NOT_FOUND' | 'RUN_FAILED';

/**
 * Structured error payload carried by Agent MCP route errors and stdio tool
 * results. Extra fields are code-specific (for example `allowedModes` and
 * `recordedMode` on `PERMISSION_MODE_REQUIRED`, or `errorCode` on
 * `SPAWN_FAILED` when the runtime error was classified).
 */
export type AgentMcpErrorPayload = {
  code: AgentMcpErrorCode | string;
  message: string;
  retryable: boolean;
  hint: string;
  provider?: string;
  requestedMode?: string;
  recordedMode?: string;
  recordedModeSource?: string;
  allowedModes?: string[];
  defaultPermissionMode?: string;
  errorCode?: AgentMcpRunErrorCode;
};

/**
 * Effective permission-mode policy for one provider under an unattended
 * delegated run. This is intentionally independent from the Agent API's
 * `AGENT_PERMISSION_MODES` table because several runtimes downgrade or reject
 * modes when no UI is attached.
 */
export type AgentMcpPermissionPolicy = {
  defaultPermissionMode: string;
  allowedModes: readonly string[];
};

/** One provider entry returned by `agent_list_providers`. */
export type AgentMcpProviderInfo = {
  id: string;
  installed: boolean;
  version: string | null;
  permissionModes: string[];
  defaultPermissionMode: string;
  /**
   * Catalog default model for this provider; null when the catalog has no
   * usable default. Present only when the caller passed `provider`.
   */
  defaultModel?: string | null;
  /**
   * Candidate model ids from this provider's catalog, deduplicated in catalog
   * order. Present only when the caller passed `provider`; the catalog is not
   * proof that the account can run every listed model.
   */
  models?: string[];
};

/** Narrow session row view the Agent MCP service needs. */
export type AgentMcpSessionRow = {
  session_id: string;
  provider: string;
  provider_session_id?: string | null;
  project_path: string | null;
  model?: string | null;
  effort?: string | null;
  permission_mode?: string | null;
};

/** Run snapshot consumed by `agent_wait` status and result classification. */
export type AgentMcpRunSnapshot = {
  status: 'running' | 'completed';
  exitCode: number | null;
  lastError: string | null;
  events: readonly unknown[];
};

/** Detached turn input the Agent MCP service hands to the runtime gateway. */
export type AgentMcpDetachedTurnInput = {
  sessionId: string;
  userId: string | number | null;
  content: string;
  options: {
    model?: string;
    effort?: string;
    permissionMode: string;
  };
  unattended: true;
};

/** Result shape shared by `agent_spawn` and `agent_continue`. */
export type AgentMcpSpawnResult = {
  sessionId: string;
  provider: string;
  projectPath: string | null;
  permissionMode: string;
  model: string | null;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  /** Effective parent session id when the caller supplied one; null when filing failed. */
  parentSessionId?: string | null;
  hint?: string;
  error?: string | null;
  /** Runtime failure class; present only when status is failed. */
  errorCode?: AgentMcpRunErrorCode;
  /** Whether retrying the same call may succeed; false for unknown failures. */
  retryable?: boolean;
};

/** Result returned by `agent_wait`. */
export type AgentMcpWaitResult = {
  sessionId: string;
  provider: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  permissionMode: string | null;
  result: string | null;
  truncated: boolean;
  chars: number;
  error?: string | null;
  /** Runtime failure class; present only when status is failed. */
  errorCode?: AgentMcpRunErrorCode;
  /** Whether retrying the same call may succeed; false for unknown failures. */
  retryable?: boolean;
  hint?: string;
};
