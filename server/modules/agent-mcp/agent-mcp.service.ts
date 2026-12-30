import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { AGENT_RUN_PROVIDERS } from '@/modules/agent/index.js';
import {
  AGENT_MCP_SERVER_NAME,
  withAgentMcpDelegatedChildPrompt,
} from '@/shared/index.js';
import type {
  AgentMcpDetachedTurnInput,
  AgentMcpErrorCode,
  AgentMcpErrorPayload,
  AgentMcpPermissionPolicy,
  AgentMcpProviderInfo,
  AgentMcpRunErrorCode,
  AgentMcpRunSnapshot,
  AgentMcpSessionRow,
  AgentMcpSpawnResult,
  AgentMcpWaitResult,
  CliVersionProbe,
  LLMProvider,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  AppError,
  errorMessage,
  getAssistantMessagesFromEvents,
  normalizeProjectPath,
} from '@/shared/utils.js';

const AGENT_MCP_TOKEN_KEY = 'agent_mcp_token';

const MAX_MESSAGE_LENGTH = 100_000;
const MAX_NAME_LENGTH = 120;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CHARS = 8_000;
const MIN_MAX_CHARS = 500;
const MAX_MAX_CHARS = 32_000;
const HISTORY_PAGE_SIZE = 50;
const HISTORY_MAX_PAGES = 5;
const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_SPAWN_TOTAL = 100;
const DEFAULT_INSTALLED_CACHE_TTL_MS = 30_000;

/**
 * Effective permission-mode policies for unattended Agent MCP runs.
 *
 * Consumers: the Agent MCP service validates and defaults `permissionMode`
 * against this table instead of the Agent API's `AGENT_PERMISSION_MODES`
 * because several runtimes downgrade or reject modes when no UI is attached.
 * Each provider's default is chosen to stay conservative while being known to
 * finish an unattended turn.
 */
export const AGENT_MCP_PERMISSION_POLICIES: Readonly<Record<string, AgentMcpPermissionPolicy>> = {
  claude: {
    defaultPermissionMode: 'acceptEdits',
    allowedModes: ['acceptEdits', 'bypassPermissions'],
  },
  codex: {
    defaultPermissionMode: 'acceptEdits',
    allowedModes: ['acceptEdits', 'bypassPermissions'],
  },
  cursor: {
    defaultPermissionMode: 'bypassPermissions',
    allowedModes: ['bypassPermissions'],
  },
  opencode: {
    defaultPermissionMode: 'bypassPermissions',
    allowedModes: ['bypassPermissions'],
  },
  dsh: {
    defaultPermissionMode: 'auto',
    allowedModes: ['auto'],
  },
  workbuddy: {
    defaultPermissionMode: 'auto',
    allowedModes: ['auto', 'bypassPermissions'],
  },
  pi: {
    defaultPermissionMode: 'readonly',
    allowedModes: ['readonly', 'bypassPermissions'],
  },
  zcode: {
    defaultPermissionMode: 'acceptEdits',
    allowedModes: ['acceptEdits', 'bypassPermissions'],
  },
  omp: {
    defaultPermissionMode: 'readonly',
    allowedModes: ['readonly', 'bypassPermissions'],
  },
  openclaw: {
    defaultPermissionMode: 'auto',
    allowedModes: ['auto'],
  },
  traecli: {
    defaultPermissionMode: 'auto',
    allowedModes: ['auto', 'bypassPermissions'],
  },
  antigravity: {
    defaultPermissionMode: 'auto',
    allowedModes: ['auto'],
  },
};

const ERROR_HINTS: Readonly<Record<AgentMcpErrorCode, string>> = {
  INVALID_ARGUMENT: 'Check the tool arguments against the input schema.',
  PROVIDER_NOT_FOUND: 'Call agent_list_providers to see valid provider ids.',
  PROVIDER_NOT_INSTALLED: 'Install the provider CLI or choose an installed provider from agent_list_providers.',
  PERMISSION_MODE_NOT_ALLOWED: 'Use one of allowedModes for this provider in unattended runs.',
  PERMISSION_MODE_REQUIRED: 'Retry with an explicit permissionMode from allowedModes.',
  PROJECT_NOT_FOUND: 'Pass an existing project directory; set projectPath explicitly if the bridge cwd is not the project.',
  SESSION_NOT_FOUND: 'Check the sessionId returned by agent_spawn or agent_continue.',
  SESSION_BUSY: 'Call agent_wait for the session to finish, then retry.',
  CONCURRENCY_LIMIT: 'All concurrent slots are busy. A slot opens when a delegated run finishes.',
  SPAWN_TOTAL_LIMIT: 'The daemon lifetime spawn cap is shared across all bridges. Restarting a bridge does not reset it. For follow-ups, agent_continue does not count against this cap.',
  SPAWN_FAILED: 'Do not retry automatically; inspect the session or server logs for the failure cause.',
  MODEL_CATALOG_FAILED: 'Call agent_list_providers without provider to list installed providers, or check the provider model catalog configuration.',
  TOOL_NOT_FOUND: 'Call tools/list to see the available agent tools.',
};

const MODEL_NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /\bmodel_not_found\b/i,
  /\b(?:unknown|invalid|unsupported|unrecognized)\s+model\b/i,
  /\bmodel\b(?:\s*:?\s*['"`]?[\w./:@-]{1,120}['"`]?)?\s*(?:is\s+)?(?:not\s+found|not\s+supported|not\s+available|does\s+not\s+exist)\b/i,
];

type AgentMcpFileSystem = {
  stat(filePath: string): Promise<{ isDirectory(): boolean }>;
  existsSync(filePath: string): boolean;
};

type AgentMcpRunRegistryView = {
  getRun(appSessionId: string): AgentMcpRunSnapshot | undefined;
  isProcessing(appSessionId: string): boolean;
  hasReplayGap(appSessionId: string, afterSeq: number): boolean;
};

type AgentMcpSessionGateway = {
  getSessionById(sessionId: string): AgentMcpSessionRow | null;
  getSessionByProviderSessionId(providerSessionId: string): AgentMcpSessionRow | null;
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
  ): { sessionId: string };
  renameSessionById(sessionId: string, summary: string): unknown;
  setSessionParent(sessionId: string, parentSessionId: string | null): Promise<unknown>;
  deleteOrArchiveSessionById(
    sessionId: string,
    options: { force?: boolean; deletedFromDisk?: boolean },
  ): Promise<unknown>;
  fetchHistory(
    sessionId: string,
    options: { limit?: number | null; offset?: number },
  ): Promise<{ messages: readonly unknown[]; hasMore: boolean }>;
};

type AgentMcpCatalogGateway = {
  upsertManagedEntry(draft: {
    name: string;
    transport: 'stdio';
    config: {
      command: string;
      args: string[];
      env?: Record<string, string>;
    };
  }): Promise<unknown>;
  resyncCatalogToProviders(): Promise<unknown>;
};

export type AgentMcpServiceDependencies = {
  fileSystem: AgentMcpFileSystem;
  moduleDirectory: string;
  homeDirectory(): string;
  environment?: Record<string, string | undefined>;
  appConfig: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
  providerRegistry: {
    resolveProvider(provider: string): {
      auth: { checkInstalled(): CliVersionProbe };
    };
  };
  models: {
    getProviderModels(provider: LLMProvider): Promise<ProviderModelsDefinition>;
  };
  sessions: AgentMcpSessionGateway;
  runs: AgentMcpRunRegistryView;
  onRunSettled(listener: (appSessionId: string) => void): () => void;
  hasRuntime(provider: string): boolean;
  runDetachedTurn(
    input: AgentMcpDetachedTurnInput,
  ): Promise<{ started: boolean; error: string | null }>;
  broadcastSessionUpserted(
    sessionIdOrProviderSessionId: string,
    change: 'metadata' | 'content',
  ): Promise<void>;
  broadcastSessionRemoved(sessionId: string): void;
  mcpCatalogService: AgentMcpCatalogGateway;
  getDefaultUserId(): string | number | null;
  maxConcurrent?: number;
  maxSpawnTotal?: number;
  installedCacheTtlMs?: number;
  now?: () => number;
};

type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

type RunClassification = {
  status: RunStatus;
  error?: string | null;
  errorCode?: AgentMcpRunErrorCode;
  retryable?: boolean;
  hint?: string;
};

type SlotReservation = {
  commit(started: boolean): void;
  release(): void;
};

/**
 * Creates the business service for the `cloudcli-agent` MCP tool surface.
 *
 * Consumers: the Agent MCP router (tool calls), stdio bridge (via HTTP), and
 * module wiring (catalog sync). All filesystem, runtime, registry, session and
 * catalog effects are injected so the service can be exercised with fakes.
 */
export function createAgentMcpService(deps: AgentMcpServiceDependencies) {
  const maxConcurrent = deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const maxSpawnTotal = deps.maxSpawnTotal ?? DEFAULT_MAX_SPAWN_TOTAL;
  const installedCacheTtlMs = deps.installedCacheTtlMs ?? DEFAULT_INSTALLED_CACHE_TTL_MS;
  const currentTime = deps.now ?? (() => Date.now());
  const environment = deps.environment ?? process.env;

  const installedCache = new Map<string, { probe: CliVersionProbe; checkedAt: number }>();
  const activeSessionIds = new Set<string>();
  const waiters = new Map<string, Set<() => void>>();
  let pendingSlots = 0;
  let spawnTotal = 0;

  const unsubscribeSettled = deps.onRunSettled((appSessionId) => {
    activeSessionIds.delete(appSessionId);
    const listeners = waiters.get(appSessionId);
    if (!listeners) {
      return;
    }
    waiters.delete(appSessionId);
    for (const listener of [...listeners]) {
      listener();
    }
  });

  function createError(
    code: AgentMcpErrorCode,
    message: string,
    details: {
      retryable?: boolean;
      hint?: string;
      [key: string]: unknown;
    } = {},
  ): AppError {
    const { retryable = false, hint = ERROR_HINTS[code], ...extra } = details;
    return new AppError(message, {
      code,
      statusCode: 200,
      details: {
        retryable,
        hint,
        ...extra,
      },
    });
  }

  function fail(
    code: AgentMcpErrorCode,
    message: string,
    details: {
      retryable?: boolean;
      hint?: string;
      [key: string]: unknown;
    } = {},
  ): never {
    throw createError(code, message, details);
  }

  function getPolicy(provider: string): AgentMcpPermissionPolicy {
    const policy = AGENT_MCP_PERMISSION_POLICIES[provider];
    if (!policy) {
      fail('PROVIDER_NOT_FOUND', `Provider "${provider}" is not supported by the Agent MCP tools.`);
    }
    return policy;
  }

  function readOptionalString(value: unknown, name: string): string | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== 'string') {
      fail('INVALID_ARGUMENT', `${name} must be a string.`);
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  function readRequiredSessionId(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) {
      fail('INVALID_ARGUMENT', 'sessionId is required.');
    }
    return value.trim();
  }

  function readMessage(value: unknown): string {
    if (typeof value !== 'string') {
      fail('INVALID_ARGUMENT', 'message must be a non-empty string.');
    }
    const message = value.trim();
    if (!message) {
      fail('INVALID_ARGUMENT', 'message is required.');
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      fail('INVALID_ARGUMENT', `message must be at most ${MAX_MESSAGE_LENGTH} characters.`);
    }
    return message;
  }

  function readName(value: unknown): string | undefined {
    const name = readOptionalString(value, 'name');
    if (name && name.length > MAX_NAME_LENGTH) {
      fail('INVALID_ARGUMENT', `name must be at most ${MAX_NAME_LENGTH} characters.`);
    }
    return name;
  }

  function readTimeoutMs(value: unknown): number {
    if (value === undefined || value === null) {
      return DEFAULT_WAIT_TIMEOUT_MS;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail('INVALID_ARGUMENT', 'timeoutMs must be a finite number.');
    }
    return Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(0, Math.round(value)));
  }

  function readMaxChars(value: unknown): number {
    if (value === undefined || value === null) {
      return DEFAULT_MAX_CHARS;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail('INVALID_ARGUMENT', 'maxChars must be a finite number.');
    }
    return Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, Math.round(value)));
  }

  function ensureKnownProvider(provider: string): void {
    if (!AGENT_RUN_PROVIDERS.includes(provider)) {
      fail('PROVIDER_NOT_FOUND', `Provider "${provider}" is not supported by the Agent MCP tools.`);
    }
  }

  function validatePermissionMode(
    provider: string,
    policy: AgentMcpPermissionPolicy,
    permissionMode: string,
  ): string {
    if (!policy.allowedModes.includes(permissionMode)) {
      fail(
        'PERMISSION_MODE_NOT_ALLOWED',
        `permissionMode "${permissionMode}" is not allowed for provider "${provider}" in unattended runs.`,
        {
          provider,
          requestedMode: permissionMode,
          allowedModes: [...policy.allowedModes],
          defaultPermissionMode: policy.defaultPermissionMode,
        },
      );
    }
    return permissionMode;
  }

  function resolveNewRunPermissionMode(provider: string, value: unknown): string {
    const policy = getPolicy(provider);
    const explicit = readOptionalString(value, 'permissionMode');
    if (explicit === undefined) {
      return policy.defaultPermissionMode;
    }
    return validatePermissionMode(provider, policy, explicit);
  }

  function resolveContinuePermissionMode(
    provider: string,
    value: unknown,
    session: AgentMcpSessionRow,
  ): string {
    const policy = getPolicy(provider);
    const explicit = readOptionalString(value, 'permissionMode');
    if (explicit !== undefined) {
      return validatePermissionMode(provider, policy, explicit);
    }

    const recordedMode = typeof session.permission_mode === 'string'
      ? session.permission_mode.trim()
      : '';
    if (!recordedMode) {
      return policy.defaultPermissionMode;
    }
    if (policy.allowedModes.includes(recordedMode)) {
      return recordedMode;
    }
    fail(
      'PERMISSION_MODE_REQUIRED',
      `Session "${session.session_id}" is recorded with permission mode "${recordedMode}", which is not allowed for unattended provider "${provider}" runs. Retry with an explicit permissionMode.`,
      {
        provider,
        recordedMode,
        recordedModeSource: 'session',
        allowedModes: [...policy.allowedModes],
        defaultPermissionMode: policy.defaultPermissionMode,
      },
    );
  }

  async function probeInstalled(provider: string, fresh: boolean): Promise<CliVersionProbe> {
    const cached = installedCache.get(provider);
    const now = currentTime();
    if (!fresh && cached && now - cached.checkedAt < installedCacheTtlMs) {
      return cached.probe;
    }

    let probe: CliVersionProbe;
    try {
      probe = deps.providerRegistry.resolveProvider(provider).auth.checkInstalled();
    } catch {
      probe = { installed: false, exitCode: null, version: null };
    }
    installedCache.set(provider, { probe, checkedAt: now });
    return probe;
  }

  async function ensureInstalled(provider: string): Promise<void> {
    const probe = await probeInstalled(provider, true);
    if (!probe.installed) {
      fail('PROVIDER_NOT_INSTALLED', `Provider "${provider}" CLI is not installed.`, { provider });
    }
  }

  async function resolveDefaultModel(provider: string): Promise<string | null> {
    try {
      const models = await deps.models.getProviderModels(provider as LLMProvider);
      const defaultModel = typeof models?.DEFAULT === 'string' ? models.DEFAULT.trim() : '';
      return defaultModel || null;
    } catch (error) {
      fail(
        'SPAWN_FAILED',
        `Could not resolve the default model for provider "${provider}": ${errorMessage(error)}`,
        { provider },
      );
    }
  }

  async function readProviderModelCatalog(
    provider: string,
  ): Promise<{ defaultModel: string | null; models: string[] }> {
    let definition: ProviderModelsDefinition;
    try {
      definition = await deps.models.getProviderModels(provider as LLMProvider);
    } catch (error) {
      fail(
        'MODEL_CATALOG_FAILED',
        `Could not resolve the model catalog for provider "${provider}": ${errorMessage(error)}`,
        { provider },
      );
    }
    const defaultModel = typeof definition?.DEFAULT === 'string' ? definition.DEFAULT.trim() : '';
    const models: string[] = [];
    const seen = new Set<string>();
    for (const option of Array.isArray(definition?.OPTIONS) ? definition.OPTIONS : []) {
      const value = typeof option?.value === 'string' ? option.value.trim() : '';
      if (!value || seen.has(value)) {
        continue;
      }
      seen.add(value);
      models.push(value);
    }
    return { defaultModel: defaultModel || null, models };
  }

  async function resolveProjectPath(value: unknown): Promise<string> {
    if (typeof value !== 'string' || !value.trim()) {
      fail('PROJECT_NOT_FOUND', 'projectPath is required when not supplied by the MCP bridge.');
    }
    const trimmed = value.trim();
    const normalized = normalizeProjectPath(trimmed);
    const root = normalized ? path.parse(normalized).root : '';
    const home = normalizeProjectPath(deps.homeDirectory());

    if (
      !normalized
      || trimmed === '~'
      || normalized === '~'
      || normalized === '/'
      || (root && normalized === root)
      || (home && normalized === home)
    ) {
      fail('PROJECT_NOT_FOUND', `projectPath is not a usable project directory: "${trimmed}".`);
    }

    try {
      const stats = await deps.fileSystem.stat(normalized);
      if (!stats.isDirectory()) {
        fail('PROJECT_NOT_FOUND', `projectPath is not a directory: "${normalized}".`);
      }
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      fail('PROJECT_NOT_FOUND', `projectPath does not exist: "${normalized}".`);
    }
    return normalized;
  }

  function resolveSession(sessionId: string): AgentMcpSessionRow | null {
    return deps.sessions.getSessionById(sessionId)
      ?? deps.sessions.getSessionByProviderSessionId(sessionId)
      ?? null;
  }

  function reserveSlot(includeSpawnTotal: boolean): SlotReservation {
    if (activeSessionIds.size + pendingSlots >= maxConcurrent) {
      fail(
        'CONCURRENCY_LIMIT',
        `Agent MCP concurrency limit reached (${maxConcurrent} active delegated runs).`,
        { maxConcurrent },
      );
    }
    if (includeSpawnTotal && spawnTotal + pendingSlots >= maxSpawnTotal) {
      fail(
        'SPAWN_TOTAL_LIMIT',
        `Agent MCP spawn limit reached for this server process (${maxSpawnTotal}).`,
        { maxSpawnTotal },
      );
    }

    pendingSlots += 1;
    let released = false;
    return {
      commit(started: boolean) {
        if (released) {
          return;
        }
        released = true;
        pendingSlots -= 1;
        if (started && includeSpawnTotal) {
          spawnTotal += 1;
        }
      },
      release() {
        if (released) {
          return;
        }
        released = true;
        pendingSlots -= 1;
      },
    };
  }

  async function announceSessionUpserted(sessionId: string): Promise<void> {
    try {
      await deps.broadcastSessionUpserted(sessionId, 'metadata');
    } catch (error) {
      console.warn('[AgentMcp] Could not broadcast session_upserted:', errorMessage(error));
    }
  }

  async function cleanupNeverStartedSession(sessionId: string): Promise<void> {
    let deleted = false;
    try {
      await deps.sessions.deleteOrArchiveSessionById(sessionId, {
        force: true,
        deletedFromDisk: false,
      });
      deleted = true;
    } catch (error) {
      console.warn('[AgentMcp] Could not delete a session whose run never started:', errorMessage(error));
    }
    if (deleted) {
      try {
        deps.broadcastSessionRemoved(sessionId);
      } catch (error) {
        console.warn('[AgentMcp] Could not broadcast session_removed:', errorMessage(error));
      }
    }
  }

  function runWasAborted(run: AgentMcpRunSnapshot): boolean {
    for (let index = run.events.length - 1; index >= 0; index -= 1) {
      const event = run.events[index];
      if (event && typeof event === 'object' && (event as Record<string, unknown>).kind === 'complete') {
        return (event as Record<string, unknown>).aborted === true;
      }
    }
    return false;
  }

  function classifyRunFailure(error: string | null | undefined): {
    errorCode: AgentMcpRunErrorCode;
    retryable: boolean;
    hint: string;
  } {
    const text = typeof error === 'string' ? error : '';
    if (MODEL_NOT_FOUND_PATTERNS.some((pattern) => pattern.test(text))) {
      return {
        errorCode: 'MODEL_NOT_FOUND',
        retryable: false,
        hint: 'The provider rejected the model id. Call agent_list_providers with this provider to see its defaultModel and candidate model ids, verify the account can access that model, or omit model to use the provider default. Do not retry the same model id.',
      };
    }
    return {
      errorCode: 'RUN_FAILED',
      retryable: false,
      hint: 'Do not retry automatically; inspect the child session or server logs for the failure cause.',
    };
  }

  function classifyRun(run: AgentMcpRunSnapshot, processing: boolean): RunClassification {
    if (processing || run.status === 'running') {
      return { status: 'running' };
    }
    if (runWasAborted(run)) {
      return { status: 'cancelled' };
    }
    if (run.exitCode !== 0) {
      return {
        status: 'failed',
        error: run.lastError,
        ...classifyRunFailure(run.lastError),
      };
    }
    return { status: 'completed' };
  }

  function getStatusHint(status: RunStatus): string {
    if (status === 'running') {
      return 'Call agent_wait with this sessionId before agent_continue.';
    }
    if (status === 'failed') {
      return 'Do not retry automatically; inspect the child session or server logs for the failure cause.';
    }
    if (status === 'cancelled') {
      return 'The delegated run was cancelled.';
    }
    return 'Call agent_wait with this sessionId to read the result, or agent_continue to ask a follow-up.';
  }

  async function startConfirmedRun(options: {
    sessionId: string;
    provider: string;
    projectPath: string | null;
    message: string;
    model: string | null;
    effort?: string;
    permissionMode: string;
    reservation: SlotReservation;
    allowBusyError: boolean;
    parentSessionId?: string | null;
  }): Promise<AgentMcpSpawnResult> {
    const {
      sessionId,
      provider,
      projectPath,
      message,
      model,
      effort,
      permissionMode,
      reservation,
      parentSessionId,
    } = options;

    if (!deps.hasRuntime(provider)) {
      fail('SPAWN_FAILED', `Provider "${provider}" runtime is not available.`, { provider });
    }
    if (deps.runs.isProcessing(sessionId)) {
      fail(
        'SESSION_BUSY',
        `Session "${sessionId}" already has a run in progress.`,
        { retryable: true },
      );
    }

    // Hard rule: never hand `permissionMode: undefined` to the detached runtime.
    if (!permissionMode) {
      throw new Error('Internal error: permissionMode must be resolved before starting a run.');
    }
    const clientOptions: AgentMcpDetachedTurnInput['options'] = { permissionMode };
    if (model) {
      clientOptions.model = model;
    }
    if (effort) {
      clientOptions.effort = effort;
    }

    const turnState: {
      settled: boolean;
      outcome: { started: boolean; error: string | null } | null;
      error: unknown;
    } = { settled: false, outcome: null, error: null };
    let confirmedStarted = false;

    let turnPromise: Promise<{ started: boolean; error: string | null }>;
    try {
      turnPromise = Promise.resolve(deps.runDetachedTurn({
        sessionId,
        userId: deps.getDefaultUserId(),
        content: message,
        options: clientOptions,
        unattended: true,
      }));
    } catch (error) {
      reservation.release();
      const failureMessage = errorMessage(error) || 'The delegated run failed to start.';
      fail('SPAWN_FAILED', failureMessage, {
        provider,
        ...classifyRunFailure(failureMessage),
      });
    }

    turnPromise.then(
      (result) => {
        turnState.settled = true;
        turnState.outcome = result;
        if (confirmedStarted) {
          activeSessionIds.delete(sessionId);
        }
      },
      (error) => {
        turnState.settled = true;
        turnState.error = error;
        if (confirmedStarted) {
          activeSessionIds.delete(sessionId);
        }
      },
    );

    // dispatchRun registers the run synchronously before its first await; yield
    // long enough to observe an immediate settlement without a fixed delay.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const run = deps.runs.getRun(sessionId);
    const outcomeExplicitlyFailed = turnState.settled && turnState.outcome?.started === false;
    const started = Boolean(run) && !outcomeExplicitlyFailed;
    if (!started) {
      reservation.release();
      if (options.allowBusyError && deps.runs.isProcessing(sessionId)) {
        fail(
          'SESSION_BUSY',
          `Session "${sessionId}" already has a run in progress.`,
          { retryable: true },
        );
      }
      const messageText = turnState.outcome?.error
        || (turnState.error ? errorMessage(turnState.error) : '')
        || 'The delegated run did not start.';
      fail('SPAWN_FAILED', messageText, {
        provider,
        ...classifyRunFailure(messageText),
      });
    }

    confirmedStarted = true;
    reservation.commit(true);

    const processing = deps.runs.isProcessing(sessionId);
    if (processing || run?.status === 'running') {
      activeSessionIds.add(sessionId);
    }

    const classification = run ? classifyRun(run, processing) : { status: 'running' as const };
    return {
      sessionId,
      provider,
      projectPath,
      permissionMode,
      model,
      status: classification.status,
      hint: classification.hint ?? getStatusHint(classification.status),
      ...(classification.status === 'failed'
        ? {
          error: classification.error ?? null,
          errorCode: classification.errorCode ?? 'RUN_FAILED',
          retryable: classification.retryable ?? false,
        }
        : {}),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    };
  }

  function extractLastAssistantText(events: readonly unknown[]): string | null {
    const replies = getAssistantMessagesFromEvents(events);
    for (let index = replies.length - 1; index >= 0; index -= 1) {
      const content = replies[index]?.content;
      if (typeof content === 'string' && content.trim()) {
        return content;
      }
    }
    return null;
  }

  async function fetchLastAssistantTextFromHistory(sessionId: string): Promise<string | null> {
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      let history: { messages: readonly unknown[]; hasMore: boolean };
      try {
        history = await deps.sessions.fetchHistory(sessionId, {
          limit: HISTORY_PAGE_SIZE,
          offset: page * HISTORY_PAGE_SIZE,
        });
      } catch {
        return null;
      }
      const messages = Array.isArray(history?.messages) ? history.messages : [];
      if (messages.length === 0) {
        return null;
      }
      const text = extractLastAssistantText(messages);
      if (text !== null) {
        return text;
      }
      if (!history.hasMore) {
        return null;
      }
    }
    return null;
  }

  function waitForIdleOrTimeout(appSessionId: string, deadline: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      let finished = false;

      const finish = () => {
        if (finished) {
          return;
        }
        finished = true;
        if (timer) {
          clearTimeout(timer);
        }
        if (poll) {
          clearInterval(poll);
        }
        const listeners = waiters.get(appSessionId);
        if (listeners) {
          listeners.delete(finish);
          if (listeners.size === 0) {
            waiters.delete(appSessionId);
          }
        }
        resolve();
      };

      let listeners = waiters.get(appSessionId);
      if (!listeners) {
        listeners = new Set();
        waiters.set(appSessionId, listeners);
      }
      listeners.add(finish);

      const remainingMs = Math.max(0, deadline - currentTime());
      timer = setTimeout(finish, remainingMs);
      timer.unref?.();
      poll = setInterval(() => {
        if (!deps.runs.isProcessing(appSessionId)) {
          finish();
        }
      }, 1_000);
      poll.unref?.();

      if (!deps.runs.isProcessing(appSessionId)) {
        finish();
      }
    });
  }

  function getOrCreateMcpToken(): string {
    const existing = deps.appConfig.get(AGENT_MCP_TOKEN_KEY);
    if (existing && existing.trim()) {
      return existing;
    }
    const token = randomBytes(32).toString('hex');
    deps.appConfig.set(AGENT_MCP_TOKEN_KEY, token);
    return token;
  }

  function getMcpApiUrl(): string {
    const port = environment.SERVER_PORT || environment.PORT || '3001';
    return `http://127.0.0.1:${port}/api/agent-mcp`;
  }

  function getMcpCommand(): {
    command: string;
    args: string[];
    env: Record<string, string>;
  } {
    const scriptPath = path.join(deps.moduleDirectory, 'agent-mcp.js');
    const isElectronRuntime = environment.ELECTRON_RUN_AS_NODE === '1'
      || Boolean(process.versions.electron);

    if (deps.fileSystem.existsSync(scriptPath) || isElectronRuntime) {
      return {
        command: process.execPath,
        args: [scriptPath],
        env: isElectronRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      };
    }

    return {
      command: 'cloudcli',
      args: ['agent-mcp'],
      env: {},
    };
  }

  return {
    async listProviders(
      input: Record<string, unknown> = {},
    ): Promise<{ providers: AgentMcpProviderInfo[] }> {
      const requestedProvider = readOptionalString(input.provider, 'provider');
      if (requestedProvider !== undefined) {
        ensureKnownProvider(requestedProvider);
      }
      const providerIds = requestedProvider === undefined ? AGENT_RUN_PROVIDERS : [requestedProvider];
      const providers: AgentMcpProviderInfo[] = [];
      for (const provider of providerIds) {
        const policy = getPolicy(provider);
        const probe = await probeInstalled(provider, false);
        const entry: AgentMcpProviderInfo = {
          id: provider,
          installed: probe.installed,
          version: probe.installed ? probe.version ?? null : null,
          permissionModes: [...policy.allowedModes],
          defaultPermissionMode: policy.defaultPermissionMode,
        };
        if (requestedProvider !== undefined) {
          const catalog = await readProviderModelCatalog(provider);
          entry.defaultModel = catalog.defaultModel;
          entry.models = catalog.models;
        }
        providers.push(entry);
      }
      return { providers };
    },

    async spawn(
      input: Record<string, unknown>,
      context?: { parentSessionId?: string | null },
    ): Promise<AgentMcpSpawnResult> {
      const message = readMessage(input.message);
      const provider = readOptionalString(input.provider, 'provider') ?? 'claude';
      ensureKnownProvider(provider);
      const permissionMode = resolveNewRunPermissionMode(provider, input.permissionMode);
      const name = readName(input.name);
      const requestedModel = readOptionalString(input.model, 'model');
      const effort = readOptionalString(input.effort, 'effort');
      const projectPath = await resolveProjectPath(input.projectPath);
      await ensureInstalled(provider);

      const providerModels = await deps.models.getProviderModels(provider as LLMProvider)
        .then((models) => models)
        .catch((error: unknown) => fail(
          'SPAWN_FAILED',
          `Could not resolve the default model for provider "${provider}": ${errorMessage(error)}`,
          { provider },
        ));
      const model = requestedModel || providerModels?.DEFAULT?.trim() || null;

      const reservation = reserveSlot(true);
      let createdSessionId: string | null = null;
      try {
        const created = deps.sessions.createAppSession(
          provider as LLMProvider,
          projectPath,
          message,
        );
        createdSessionId = created.sessionId;
        if (name) {
          deps.sessions.renameSessionById(createdSessionId, name);
        }
        await announceSessionUpserted(createdSessionId);

        const requestedParentSessionId = typeof context?.parentSessionId === 'string'
          ? context.parentSessionId.trim()
          : '';
        let linkedParentSessionId: string | null = null;
        if (requestedParentSessionId && requestedParentSessionId !== createdSessionId) {
          try {
            await deps.sessions.setSessionParent(createdSessionId, requestedParentSessionId);
            linkedParentSessionId = requestedParentSessionId;
          } catch (error) {
            // Parent filing supports cross-project sessions. Nested or missing
            // parent sessions leave the new child top-level without failing spawn.
            console.warn(
              `[Agent MCP] Could not file session ${createdSessionId} under ${requestedParentSessionId}: ${errorMessage(error)}`,
            );
          }
        }

        const result = await startConfirmedRun({
          sessionId: createdSessionId,
          provider,
          projectPath,
          message: withAgentMcpDelegatedChildPrompt(message),
          model,
          effort,
          permissionMode,
          reservation,
          allowBusyError: false,
          ...(context?.parentSessionId !== undefined ? { parentSessionId: linkedParentSessionId } : {}),
        });
        if (requestedParentSessionId && !linkedParentSessionId) {
          result.hint = [result.hint, 'Parent filing failed. The child remains a top-level session. Keep using this sessionId; do not spawn a replacement.'].filter(Boolean).join(' ');
        }
        return result;
      } catch (error) {
        reservation.release();
        if (createdSessionId && !activeSessionIds.has(createdSessionId)) {
          // Only a session whose run never started is removed. A failed run that
          // started remains visible so its failure can be inspected.
          const run = deps.runs.getRun(createdSessionId);
          if (!run) {
            await cleanupNeverStartedSession(createdSessionId);
          }
        }
        throw error;
      }
    },

    async wait(input: Record<string, unknown>): Promise<AgentMcpWaitResult> {
      const requestedSessionId = readRequiredSessionId(input.sessionId);
      const timeoutMs = readTimeoutMs(input.timeoutMs);
      const maxChars = readMaxChars(input.maxChars);
      const session = resolveSession(requestedSessionId);
      if (!session) {
        fail('SESSION_NOT_FOUND', `Session "${requestedSessionId}" was not found.`);
      }
      const appSessionId = session.session_id;
      const provider = session.provider;

      if (timeoutMs > 0 && deps.runs.isProcessing(appSessionId)) {
        await waitForIdleOrTimeout(appSessionId, currentTime() + timeoutMs);
      }

      const processing = deps.runs.isProcessing(appSessionId);
      if (processing) {
        return {
          sessionId: appSessionId,
          provider,
          status: 'running',
          permissionMode: session.permission_mode ?? null,
          result: null,
          truncated: false,
          chars: 0,
          hint: 'The run is still running; call agent_wait again.',
        };
      }

      const run = deps.runs.getRun(appSessionId);
      if (!run) {
        return {
          sessionId: appSessionId,
          provider,
          status: 'unknown',
          permissionMode: session.permission_mode ?? null,
          result: null,
          truncated: false,
          chars: 0,
          hint: 'No in-memory run record is available (it may have expired, been interrupted by a server restart, or was not started by agent-mcp). Check session history before reporting an outcome. Do not respawn automatically.',
        };
      }

      const classification = classifyRun(run, false);
      let fullResult: string | null;
      if (deps.runs.hasReplayGap(appSessionId, 0)) {
        fullResult = await fetchLastAssistantTextFromHistory(appSessionId);
      } else {
        fullResult = extractLastAssistantText(run.events);
      }
      const chars = fullResult ? fullResult.length : 0;
      const truncated = chars > maxChars;
      const result = fullResult === null ? null : (truncated ? fullResult.slice(0, maxChars) : fullResult);

      return {
        sessionId: appSessionId,
        provider,
        status: classification.status,
        permissionMode: session.permission_mode ?? null,
        result,
        truncated,
        chars,
        ...(classification.status === 'failed'
          ? {
            error: classification.error ?? null,
            errorCode: classification.errorCode ?? 'RUN_FAILED',
            retryable: classification.retryable ?? false,
          }
          : {}),
        ...(classification.status === 'completed'
          ? {}
          : { hint: classification.hint ?? getStatusHint(classification.status) }),
      };
    },

    async continue(input: Record<string, unknown>): Promise<AgentMcpSpawnResult> {
      const requestedSessionId = readRequiredSessionId(input.sessionId);
      const session = resolveSession(requestedSessionId);
      if (!session) {
        fail('SESSION_NOT_FOUND', `Session "${requestedSessionId}" was not found.`);
      }
      const appSessionId = session.session_id;
      const provider = session.provider;
      ensureKnownProvider(provider);
      if (deps.runs.isProcessing(appSessionId)) {
        fail(
          'SESSION_BUSY',
          `Session "${appSessionId}" already has a run in progress.`,
          { retryable: true },
        );
      }

      const message = readMessage(input.message);
      const permissionMode = resolveContinuePermissionMode(provider, input.permissionMode, session);
      const requestedModel = readOptionalString(input.model, 'model');
      const effort = readOptionalString(input.effort, 'effort');
      await ensureInstalled(provider);

      let model: string | null;
      if (requestedModel) {
        model = requestedModel;
      } else {
        const recordedModel = typeof session.model === 'string' ? session.model.trim() : '';
        model = recordedModel || await resolveDefaultModel(provider);
      }

      const reservation = reserveSlot(false);
      try {
        return await startConfirmedRun({
          sessionId: appSessionId,
          provider,
          projectPath: session.project_path ?? null,
          message,
          model,
          effort,
          permissionMode,
          reservation,
          allowBusyError: true,
        });
      } catch (error) {
        reservation.release();
        throw error;
      }
    },

    getMcpToken(): string {
      return getOrCreateMcpToken();
    },

    getCatalogDraft() {
      const mcpCommand = getMcpCommand();
      return {
        name: AGENT_MCP_SERVER_NAME,
        transport: 'stdio' as const,
        config: {
          command: mcpCommand.command,
          args: mcpCommand.args,
          env: {
            ...mcpCommand.env,
            CLOUDCLI_AGENT_MCP_TOKEN: getOrCreateMcpToken(),
            CLOUDCLI_AGENT_MCP_API_URL: getMcpApiUrl(),
          },
        },
      };
    },

    async syncCatalogEntry(): Promise<void> {
      await deps.mcpCatalogService.upsertManagedEntry(this.getCatalogDraft());
      await deps.mcpCatalogService.resyncCatalogToProviders();
    },

    dispose(): void {
      unsubscribeSettled();
      for (const listeners of waiters.values()) {
        for (const listener of [...listeners]) {
          listener();
        }
      }
      waiters.clear();
      activeSessionIds.clear();
      pendingSlots = 0;
    },
  };
}

/** Public contract of the Agent MCP service consumed by its router and module. */
export type AgentMcpService = ReturnType<typeof createAgentMcpService>;

export type { AgentMcpErrorPayload };
