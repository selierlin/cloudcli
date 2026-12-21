/**
 * Codex runtime over `codex app-server`
 * =====================================
 *
 * Codex conversations run through the same binary's `app-server` subcommand
 * rather than the SDK's `codex exec` wrapper. The exec JSONL channel reports an
 * assistant message once, complete, on `item.completed`; only app-server emits
 * token-level deltas (`item/agentMessage/delta`, `item/reasoning/summaryTextDelta`),
 * which is what lets Codex stream like every other provider.
 *
 * ## Usage
 *
 * - codexRuntime.run(command, options, writer, context) - Execute a streamed prompt
 * - codexRuntime.abort(sessionId) - Cancel an active session
 */

import { randomUUID } from 'node:crypto';

import {
  AGENT_MCP_ORCHESTRATION_INSTRUCTIONS,
  AGENT_MCP_PARENT_SESSION_ID_ENV,
  AGENT_MCP_SERVER_NAME,
  appendFilesInputTag,
  buildCodexInputItems,
  normalizeImageDescriptors,
  createCompleteMessage,
  createNormalizedMessage,
} from '@/shared/index.js';
import type { CodexConfigOverrides } from '@/shared/codex-config.js';
import { codexConfigDefinesMcpServer, resolveCodexConfigOverrides } from '@/shared/codex-config.js';
import { createToolApprovalRegistry, MCP_ELICITATION_TOOL_NAME, toElicitationAnswer } from '@/shared/tool-approval.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import { reportUnknownProviderEvent } from '@/modules/providers/services/unknown-provider-events.service.js';
import type {
  AnyRecord,
  BackgroundTaskSummary,
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import { createDeltaBatcher, readObjectRecord, readOptionalString } from '@/shared/utils.js';
import {
  CodexAppServerConnection,
  codexAppServer,
  isCodexNotificationForActiveTurn,
  isRetryableCodexStartupError,
} from '@/modules/providers/list/codex/codex-app-server.client.js';
import type { CodexAppServerLease } from '@/modules/providers/list/codex/codex-app-server.pool.js';
import { codexAppServerPool } from '@/modules/providers/list/codex/codex-app-server.pool.js';
import type { CodexBackgroundWorkChange } from '@/modules/providers/list/codex/codex-background-work.js';
import { CodexBackgroundWorkTracker } from '@/modules/providers/list/codex/codex-background-work.js';
import {
  codexCapabilityCache,
  isCodexUnsupportedMethodError,
} from '@/modules/providers/list/codex/codex-capability-cache.js';
import {
  clearCodexActiveRun,
  recordCodexActiveRun,
} from '@/modules/providers/list/codex/codex-active-runs.js';

type ActiveCodexSession = {
  connection: CodexAppServerConnection;
  status: 'running' | 'aborted' | 'completed';
  startedAt: string;
  /** Provider-native thread id, known once `thread/start` or `thread/resume` answers. */
  threadId: string | null;
  /** Id of the turn this connection is driving, known once `turn/start` answers. */
  turnId: string | null;
  /** Background agents/commands this connection still owns. */
  tracker: CodexBackgroundWorkTracker;
  /** Releases the primary run loop; called by abort, supersede and process exit. */
  finish: () => void;
  /** Ends a background-work hold once its tasks settle, abort, or supersede. */
  releaseHold: () => void;
  /** Publishes task_status changes on the held run's writer. */
  publishTaskChanges: (changes: CodexBackgroundWorkChange[]) => void;
  /** Set when a newer turn for the same session took the connection over. */
  superseded?: boolean;
};

const activeCodexSessions = new Map<string, ActiveCodexSession>();

/**
 * The app-server's reverse request for an MCP server's form.
 *
 * Codex keeps the MCP request id on its side and forwards the form as a
 * JSON-RPC request to this client; answering it is what lets the MCP server's
 * tool call continue instead of failing.
 */
const CODEX_MCP_ELICITATION_METHOD = 'mcpServer/elicitation/request';

/**
 * Notifications a real turn emits that this server deliberately does not
 * render (observed against 0.156.1; see the app-server plan's appendix A.1).
 * Absorbing them is the contract, so they must not be reported as unknown.
 */
const IGNORED_CODEX_NOTIFICATIONS = new Set([
  'item/reasoning/summaryPartAdded',
  // Patch deltas arrive before the completed `fileChange` item, which is the
  // row that renders them; absorbing them is deliberate, not a gap.
  'item/fileChange/outputDelta',
  'thread/status/changed',
  'remoteControl/status/changed',
  'account/rateLimits/updated',
  'mcpServer/startupStatus/updated',
  'warning',
  'configWarning',
]);

/**
 * How many times a `thread/start` / `thread/resume` declared temporary by Codex
 * is replayed before the failure is surfaced. Each attempt gets a fresh
 * app-server because `serverShuttingDown` ends the process that answered.
 */
const CODEX_STARTUP_MAX_ATTEMPTS = 3;
/** Delay before replay attempt N (300ms, 600ms) to let a workspace change finish. */
const CODEX_STARTUP_RETRY_DELAY_MS = 300;

/**
 * Backstop for background work kept alive after its turn reported complete.
 * Normal work releases the connection as soon as its last task settles; this
 * catches work that never reports so an abandoned session cannot pin a child
 * forever (same 30-minute silence ceiling Claude uses).
 */
const BACKGROUND_HOLD_CEILING_MS = 30 * 60_000;

/** How long a stop waits for the stopped task to leave the tracker. */
const BACKGROUND_TASK_STOP_CONFIRM_MS = 5_000;

/** Bound on optional background-terminal RPCs (same ceiling Orca uses). */
const BACKGROUND_TERMINAL_RPC_TIMEOUT_MS = 10_000;

/**
 * Outstanding permission questions for Codex runs, answered by the chat
 * transport. A Codex form waits indefinitely (MCP keeps its own timeout), so
 * the default only covers a future caller that forgets to pass one.
 */
const codexApprovals = createToolApprovalRegistry(55_000);

// The notifications module still infers its defaults too narrowly for a loosely
// typed event; this states the shape callers really pass.
const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;

// Codex CLI requires non-whitespace stdin even when --image arguments are
// present, so attachment-only turns need a small text instruction.
const CODEX_IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

/**
 * How long `turn/interrupt` may take before the child is killed instead.
 *
 * Abort has to feel immediate: waiting on the same 30s request timeout as every
 * other call is indistinguishable from a hang when a turn is stuck in a tool.
 */
const TURN_INTERRUPT_TIMEOUT_MS = 2_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function readUsageNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Reads the protocol's `ThreadTokenUsage` into the token-budget status row.
 *
 * The app-server reports flat camelCase counters under `total`; the shape this
 * returns is the one the client has always consumed.
 */
export function extractCodexTokenBudget(threadUsage: AnyRecord | null | undefined) {
  const usage = readObjectRecord(threadUsage);
  if (!usage) {
    return null;
  }
  const total = readObjectRecord(usage.total) ?? usage;

  const inputTokens = readUsageNumber(total.inputTokens);
  const outputTokens = readUsageNumber(total.outputTokens);
  const reasoningTokens = readUsageNumber(total.reasoningOutputTokens);
  const used = readUsageNumber(total.totalTokens) || inputTokens + outputTokens + reasoningTokens;

  return {
    used,
    total: readUsageNumber(usage.modelContextWindow) || 200000,
    inputTokens,
    outputTokens,
    reasoningTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
      reasoning: reasoningTokens,
    },
  };
}

/**
 * Translates `codex app-server` notifications into the event shapes
 * `CodexSessionsProvider.normalizeMessage` already consumes, so the same
 * renderer, store and history readers serve both the exec and the app-server
 * channels (see the "Codex 改用 app-server 协议流式化实施方案" document).
 *
 * The app-server reports item lifecycle in camelCase (`inProgress`,
 * `kind: {type:'add'}`) and reports progress as *deltas* rather than snapshots.
 * Both differences are normalized here, because this is the only layer that can
 * still see them.
 *
 * Stateful: one instance per run. Deltas name only an item id, so a snapshot of
 * each open item and the output assembled from its deltas have to be kept for
 * the row to render as a whole.
 *
 * Consumed by `queryCodex` only.
 */
export type CodexStreamedTextState = {
  /** Retained prefix (the whole text unless truncated). */
  text: string;
  /** Total characters published through deltas so far. */
  length: number;
  /** True once the retained prefix was capped; `length` still counts everything. */
  truncated: boolean;
};

export type CodexNotificationMapper = {
  /**
   * Maps one notification to zero or more events in the shape
   * `normalizeMessage` expects. Unknown methods and unrenderable items map to an
   * empty list rather than to a passthrough row.
   */
  transformCodexNotification(method: string, params: AnyRecord): AnyRecord[];
  /**
   * Reply text already published through `item/agentMessage/delta`, or
   * `undefined` when that message never streamed. The runtime compares it with
   * the transformed final row to avoid sending the reply twice (§5.5 方案二).
   */
  streamedText(itemId: string): string | undefined;
  /**
   * Bounded streamed-text state for the final-frame dedup decision: lets the
   * runtime append a missing suffix and distinguish a capped prefix from a
   * full streamed reply.
   */
  streamedState(itemId: string): CodexStreamedTextState | undefined;
};

/** `codex app-server` spells in-flight item status `inProgress`; the normalizer reads `in_progress`. */
function normalizeCodexItemStatus(status: unknown): unknown {
  return status === 'inProgress' ? 'in_progress' : status;
}

/** A patch kind is `{type: 'add'|'delete'|'update'}` in the protocol but a bare string in the SDK shape. */
function normalizeCodexFileChangeKind(kind: unknown): unknown {
  return readObjectRecord(kind)?.type ?? kind;
}

/** `turn/plan/updated` steps are `{step, status}`; the normalizer's todo items are `{text, completed}`. */
function codexPlanStepsToTodoItems(plan: unknown): Array<{ text: string; completed: boolean }> {
  return (Array.isArray(plan) ? plan : []).map((step) => {
    const record = readObjectRecord(step) ?? {};
    return { text: String(record.step ?? ''), completed: record.status === 'completed' };
  });
}

/**
 * Renders one app-server `ThreadItem` as the event `normalizeMessage` consumes.
 *
 * `commandOutputSoFar` is the output assembled from this item's deltas, used
 * for an in-flight command because the server only sends the full
 * `aggregatedOutput` when the item completes.
 */
function mapCodexThreadItem(item: AnyRecord, commandOutputSoFar: string): AnyRecord[] {
  const itemId = readOptionalString(item.id);
  const itemType = readOptionalString(item.type);
  if (!itemId || !itemType) {
    return [];
  }

  switch (itemType) {
    case 'agentMessage':
      return [{
        type: 'item',
        itemType: 'agent_message',
        itemId,
        message: { role: 'assistant', content: String(item.text ?? '') },
      }];
    case 'reasoning': {
      // The protocol carries both the raw chain of thought (`content`) and the
      // model's summary of it. Only the summary is rendered — see the plan's D5.
      const summary = Array.isArray(item.summary)
        ? item.summary.filter((part: unknown): part is string => typeof part === 'string')
        : [];
      return [{
        type: 'item',
        itemType: 'reasoning',
        itemId,
        message: { role: 'assistant', content: summary.join('\n'), isReasoning: true },
      }];
    }
    case 'commandExecution':
      return [{
        type: 'item',
        itemType: 'command_execution',
        itemId,
        command: item.command,
        output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : commandOutputSoFar,
        exitCode: item.exitCode,
        status: normalizeCodexItemStatus(item.status),
      }];
    case 'fileChange':
      return [{
        type: 'item',
        itemType: 'file_change',
        itemId,
        changes: (Array.isArray(item.changes) ? item.changes : []).map((change: unknown) => {
          const record = readObjectRecord(change) ?? {};
          return { path: record.path, kind: normalizeCodexFileChangeKind(record.kind), diff: record.diff };
        }),
        status: normalizeCodexItemStatus(item.status),
      }];
    case 'mcpToolCall':
      return [{
        type: 'item',
        itemType: 'mcp_tool_call',
        itemId,
        server: item.server,
        tool: item.tool,
        arguments: item.arguments,
        result: item.result,
        error: item.error,
        status: normalizeCodexItemStatus(item.status),
      }];
    case 'webSearch':
      return [{ type: 'item', itemType: 'web_search', itemId, query: item.query }];
    default:
      // Types the app has no renderer for (dynamicToolCall, subAgentActivity,
      // imageGeneration, …) keep the normalizer's generic tool-card fallback.
      // Two exceptions: `plan` is a separate capability (see §5.3.1), and
      // `userMessage` is the turn's own input echoed back — the client already
      // has the message the user typed, so rendering it adds a phantom card.
      if (itemType === 'plan' || itemType === 'userMessage') {
        return [];
      }
      return [{ type: 'item', itemType, itemId, item }];
  }
}

/**
 * Bounds on per-run mapper state: a very long turn with hundreds of items or a
 * huge streamed answer must not grow this process's memory without limit
 * (mirrors Orca's bounded item-stream state). The oldest entries are dropped;
 * a dropped state only degrades final-row dedup, never the live deltas.
 */
const MAX_MAPPER_ITEM_STATES = 256;
const MAX_STREAMED_TEXT_CHARS = 64 * 1024;
const MAX_COMMAND_OUTPUT_CHARS = 64 * 1024;

/** Inserts/replaces an entry and evicts the oldest ones beyond `max`. */
function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

/** Keeps the tail of command output, which is what an in-flight row is read for. */
function appendBoundedOutput(previous: string, delta: string): string {
  const next = previous + delta;
  return next.length > MAX_COMMAND_OUTPUT_CHARS
    ? next.slice(next.length - MAX_COMMAND_OUTPUT_CHARS)
    : next;
}

/**
 * Builds a mapper for one run. See `CodexNotificationMapper`.
 */
export function createCodexNotificationMapper(): CodexNotificationMapper {
  // Snapshot of the items the mid-flight branches below read: command
  // execution and MCP progress. Other item snapshots are never consulted
  // after `item/started`, so keeping them would only retain their payloads.
  const openItems = new Map<string, AnyRecord>();
  // Command output assembled from `item/commandExecution/outputDelta`.
  const commandOutput = new Map<string, string>();
  // Reply text already published for an item, per §5.5 方案二. The text is a
  // capped prefix; `length` counts every character sent so the final row can
  // still be diffed against what the client actually received.
  const streamed = new Map<string, CodexStreamedTextState>();
  // Last summary block index seen per reasoning item, so a new block starts a
  // new paragraph rather than running into the previous one.
  const reasoningBlockIndex = new Map<string, number>();

  const appendStreamed = (itemId: string, piece: string): void => {
    const previous = streamed.get(itemId) ?? { text: '', length: 0, truncated: false };
    const room = MAX_STREAMED_TEXT_CHARS - previous.text.length;
    const text = room > 0 ? previous.text + piece.slice(0, room) : previous.text;
    const length = previous.length + piece.length;
    setBoundedMap(streamed, itemId, {
      text,
      length,
      truncated: previous.truncated || text.length < length,
    }, MAX_MAPPER_ITEM_STATES);
  };

  const resetTurn = () => {
    openItems.clear();
    commandOutput.clear();
    reasoningBlockIndex.clear();
    streamed.clear();
  };

  return {
    streamedText(itemId) {
      return streamed.get(itemId)?.text;
    },

    streamedState(itemId) {
      return streamed.get(itemId);
    },

    transformCodexNotification(method, params) {
      switch (method) {
        case 'item/started': {
          const item = readObjectRecord(params.item);
          const itemId = readOptionalString(item?.id);
          if (!item || !itemId) {
            return [];
          }
          // Only the two types that report progress over their own channel get a
          // row now; every other item carries no content yet, so it is rendered
          // once, on completion.
          if (item.type === 'commandExecution') {
            setBoundedMap(openItems, itemId, item, MAX_MAPPER_ITEM_STATES);
            setBoundedMap(commandOutput, itemId, '', MAX_MAPPER_ITEM_STATES);
            return mapCodexThreadItem(item, '');
          }
          if (item.type === 'mcpToolCall') {
            setBoundedMap(openItems, itemId, item, MAX_MAPPER_ITEM_STATES);
            return mapCodexThreadItem(item, '');
          }
          return [];
        }

        case 'item/completed': {
          const item = readObjectRecord(params.item);
          const itemId = readOptionalString(item?.id);
          if (!item || !itemId) {
            return [];
          }
          const rows = mapCodexThreadItem(item, commandOutput.get(itemId) ?? '');
          openItems.delete(itemId);
          commandOutput.delete(itemId);
          reasoningBlockIndex.delete(itemId);
          // An agent message ends a reply segment, so prose streamed after the
          // next tool call renders as a fresh block. One `stream_end` per
          // message, not per turn: `delta → tool → delta` must come out as two
          // segments. `streamed` is kept for the runtime's final-frame decision.
          if (item.type === 'agentMessage') {
            rows.push({ type: 'stream_end' });
          }
          return rows;
        }

        case 'item/agentMessage/delta': {
          const itemId = readOptionalString(params.itemId);
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!itemId || !delta) {
            return [];
          }
          appendStreamed(itemId, delta);
          return [{ type: 'stream_delta', streamChannel: 'text', content: delta, sourceItemId: itemId }];
        }

    case 'item/reasoning/summaryTextDelta': {
      const itemId = readOptionalString(params.itemId);
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!itemId || !delta) {
        return [];
      }
      const blockIndex = typeof params.summaryIndex === 'number' ? params.summaryIndex : 0;
      const previousIndex = reasoningBlockIndex.get(itemId);
      setBoundedMap(reasoningBlockIndex, itemId, blockIndex, MAX_MAPPER_ITEM_STATES);
      // The completed row joins the summary blocks with newlines, so a block
      // change has to show up in the streamed text too.
      const separator = previousIndex !== undefined && previousIndex !== blockIndex ? '\n' : '';
      const piece = separator + delta;
      // Recorded like the agent-message deltas: the completed reasoning row
      // carries the same summary text, and sending both would render the
      // thinking trace twice.
      appendStreamed(itemId, piece);
      return [{ type: 'stream_delta', streamChannel: 'thinking', content: piece, sourceItemId: itemId }];
    }

        // Raw chain-of-thought deltas are dropped: the summary channel is what
        // the completed reasoning row renders (plan §5.3.1 / D5).
        case 'item/reasoning/textDelta':
          return [];

        case 'item/commandExecution/outputDelta': {
          const itemId = readOptionalString(params.itemId);
          const open = itemId ? openItems.get(itemId) : undefined;
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!itemId || !open || !delta) {
            return [];
          }
          const accumulated = appendBoundedOutput(commandOutput.get(itemId) ?? '', delta);
          setBoundedMap(commandOutput, itemId, accumulated, MAX_MAPPER_ITEM_STATES);
          return mapCodexThreadItem({ ...open, status: 'inProgress' }, accumulated);
        }

        case 'item/mcpToolCall/progress': {
          const itemId = readOptionalString(params.itemId);
          const open = itemId ? openItems.get(itemId) : undefined;
          if (!itemId || !open) {
            return [];
          }
          const message = readOptionalString(params.message);
          return mapCodexThreadItem({
            ...open,
            status: 'inProgress',
            // The progress line is all the server sends mid-call; carry it in the
            // result slot the tool card already renders.
            result: message ? { content: [{ type: 'text', text: message }] } : open.result,
          }, '');
        }

        case 'turn/plan/updated': {
          const turnId = readOptionalString(params.turnId) ?? '';
          return [{
            type: 'item',
            itemType: 'todo_list',
            // One row per turn, so each plan update replaces the previous one.
            itemId: `plan_${turnId}`,
            items: codexPlanStepsToTodoItems(params.plan),
            eventType: 'turn.plan.updated',
          }];
        }

        case 'thread/tokenUsage/updated':
          // Forwarded as-is; the runtime keeps the last one and reports it once,
          // when the turn ends (plan R6).
          return [{ type: 'token_usage', usage: params.tokenUsage }];

        case 'error': {
          const error = readObjectRecord(params.error);
          // `willRetry: true` means the server is retrying and the turn is still
          // live, so rendering it would show a terminal error over a run that
          // continues — and would swallow the deltas that follow.
          if (params.willRetry === true) {
            return [];
          }
          return [{
            type: 'item',
            itemType: 'error',
            itemId: `error_${readOptionalString(params.turnId) ?? ''}`,
            message: {
              role: 'error',
              content: readOptionalString(error?.message) ?? 'Codex reported an error',
            },
          }];
        }

        case 'turn/started':
          return [{ type: 'turn_started' }];

        case 'thread/started': {
          const thread = readObjectRecord(params.thread);
          return [{ type: 'thread_started', threadId: readOptionalString(thread?.id) }];
        }

        case 'turn/completed': {
          const turn = readObjectRecord(params.turn);
          const status = readOptionalString(turn?.status);
          resetTurn();
          if (status === 'failed') {
            return [{ type: 'turn_failed', error: turn?.error }];
          }
          if (status === 'completed') {
            return [{ type: 'turn_complete' }];
          }
          // `interrupted` ends the turn without a terminal event: the abort path
          // owns that (plan §5.7), and `inProgress` is not a completion.
          return [];
        }

        default:
          if (!IGNORED_CODEX_NOTIFICATIONS.has(method)) {
            reportUnknownProviderEvent('codex', `method:${method}`, params);
          }
          return [];
      }
    },
  };
}

/**
 * Map permission mode to the sandbox/approval pair `thread/start` accepts.
 * @param {string} permissionMode - 'default', 'acceptEdits', or 'bypassPermissions'
 * @returns {object} - { sandboxMode, approvalPolicy }
 */
function mapPermissionModeToCodexOptions(permissionMode: string): {
  sandboxMode: 'workspace-write' | 'danger-full-access';
  approvalPolicy: 'never' | 'on-request';
} {
  switch (permissionMode) {
    case 'acceptEdits':
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never'
      };
    case 'bypassPermissions':
      return {
        sandboxMode: 'danger-full-access',
        // `never` would be the literal translation, but Codex treats it as
        // "do not disturb the client": it answers every MCP elicitation with
        // `decline` itself, so an MCP server's form never reaches this
        // process. `on-request` puts those questions back on the wire, and
        // BYPASS_APPROVAL_ANSWERS accepts the ones a fully-trusted session
        // would have carried out silently anyway.
        approvalPolicy: 'on-request'
      };
    case 'default':
    default:
      return {
        sandboxMode: 'workspace-write',
        // Current Codex CLI versions reject the retired `untrusted` policy.
        // Keep sandboxing enabled; exec cannot grant interactive approval requests.
        approvalPolicy: 'on-request'
      };
  }
}

/**
 * Answers to the approval questions a full-access thread still gets asked.
 *
 * Under `on-request` Codex stops answering for the client: every command, file
 * change, patch and MCP tool call becomes a reverse request. A full-access
 * session has already said yes to all of them — `never` used to run them with
 * no prompt at all — so accepting here reproduces that behaviour while leaving
 * the questions that genuinely need a person (an MCP elicitation) to the panel.
 *
 * `item/permissions/requestApproval` is deliberately absent. It asks to widen
 * the permission profile; under `danger-full-access` there is nothing left to
 * widen, and inventing a grant is not this layer's call, so it falls through
 * to the explicit refusal below.
 */
const BYPASS_APPROVAL_ANSWERS: Record<string, AnyRecord> = {
  'item/commandExecution/requestApproval': { decision: 'accept' },
  'item/fileChange/requestApproval': { decision: 'accept' },
  applyPatchApproval: { decision: 'approved' },
  execCommandApproval: { decision: 'approved' },
};

/**
 * Reads the tool name out of Codex's MCP approval message.
 *
 * The reverse request carries the name nowhere else — `_meta` has the tool's
 * description and arguments but not the name — so the message is the only
 * source. It is also the one part whose wording may change, hence the null
 * fallback: the panel then asks about "this tool" instead of inventing a name.
 */
function readToolNameFromApproval(message: string): string | null {
  return /tool "([^"]+)"/.exec(message)?.[1] ?? null;
}

/**
 * Tells Codex's two uses of the elicitation channel apart.
 *
 * Codex sends an MCP server's form there — a schema with fields — and it also
 * sends its own "may I run this tool?" confirmation, which is the same method
 * with an empty schema and `_meta.codex_approval_kind = 'mcp_tool_call'`. A
 * full-access session has already consented to its MCP tools, so only the bare
 * confirmation is answered here; a form with fields is always a question for a
 * person. `mode: 'url'` is excluded because that is a one-click consent for an
 * external link, not a tool approval.
 */
function isBareToolApproval(params: unknown): boolean {
  const request = readObjectRecord(params);
  if (!request || request['mode'] === 'url') {
    return false;
  }
  if (readObjectRecord(request['_meta'])?.['codex_approval_kind'] === 'mcp_tool_call') {
    return true;
  }
  const schema = readObjectRecord(request['requestedSchema']);
  const properties = readObjectRecord(schema?.['properties']);
  return !properties || Object.keys(properties).length === 0;
}

/**
 * Reads `<key>.id` out of a response body, where the body is one of the
 * protocol's envelopes (`{ thread: {...} }`, `{ turn: {...} }`).
 */
function readNestedId(value: unknown, key: string): string | null {
  return readOptionalString(readObjectRecord(readObjectRecord(value)?.[key])?.id) ?? null;
}

/** The `model` a `thread/start`/`thread/resume` response reports on its thread. */
function readNestedThreadModel(value: unknown): string | null {
  return readOptionalString(readObjectRecord(readObjectRecord(value)?.['thread'])?.model) ?? null;
}

/**
 * Converts the shared Codex input list into the protocol's `UserInput` shape.
 *
 * Two differences matter: the protocol spells the image variant `localImage`
 * (the SDK spells it `local_image`), and a text item carries a required
 * `text_elements` array. Converted here rather than in `buildCodexInputItems` so
 * the shared helper keeps serving the shape its own callers expect.
 */
function toAppServerInput(prompt: string, images: unknown, cwd: string): AnyRecord[] {
  return buildCodexInputItems(prompt, images, cwd).map((item) => (
    item.type === 'text'
      ? { type: 'text', text: item.text, text_elements: [] }
      : { type: 'localImage', path: item.path }
  ));
}

type CodexFinalRowDecision =
  | { action: 'send' }
  | { action: 'suppress'; suffix?: string; channel?: 'text' | 'thinking' };

/**
 * Decides how to combine a completed assistant/reasoning row with text that
 * already streamed through deltas.
 *
 * The protocol publishes an assistant message and a reasoning trace twice:
 * once as deltas and once, whole, when the item completes. Only one copy may
 * become a row, or the reply renders twice. Beyond exact equality:
 * - a final text that extends the streamed text (a trailing suffix the deltas
 *   missed, or the model's final punctuation/citation) publishes only the
 *   missing suffix as one more delta and suppresses the final row;
 * - a capped local prefix uses the recorded total streamed length to compute
 *   the missing suffix without keeping the whole text in memory;
 * - a final text that is itself a prefix of the streamed text is suppressed
 *   (the client already shows the fuller text);
 * - a genuinely divergent final text falls back to sending the final row, the
 *   only copy of content the stream did not deliver.
 */
function decideCodexFinalStreamedRow(
  event: AnyRecord,
  mapper: CodexNotificationMapper,
): CodexFinalRowDecision {
  if (event.type !== 'item') {
    return { action: 'send' };
  }
  const itemType = readOptionalString(event.itemType);
  if (itemType !== 'agent_message' && itemType !== 'reasoning') {
    return { action: 'send' };
  }
  const itemId = readOptionalString(event.itemId);
  if (!itemId) {
    return { action: 'send' };
  }
  const state = mapper.streamedState(itemId);
  if (state === undefined) {
    return { action: 'send' };
  }
  const message = readObjectRecord(event.message);
  const content = typeof message?.content === 'string' ? message.content : '';
  const channel = itemType === 'reasoning' ? 'thinking' : 'text';

  if (!state.truncated) {
    if (state.text === content) {
      return { action: 'suppress' };
    }
    if (content.startsWith(state.text)) {
      const suffix = content.slice(state.text.length);
      return suffix
        ? { action: 'suppress', suffix, channel }
        : { action: 'suppress' };
    }
    if (state.text.startsWith(content)) {
      return { action: 'suppress' };
    }
    return { action: 'send' };
  }

  // The retained prefix is capped, but the total streamed length is exact.
  // The client therefore already has `state.length` characters; anything the
  // final row has beyond that is the missing suffix.
  if (content.startsWith(state.text)) {
    if (content.length > state.length) {
      const suffix = content.slice(state.length);
      return suffix
        ? { action: 'suppress', suffix, channel }
        : { action: 'suppress' };
    }
    return { action: 'suppress' };
  }
  return { action: 'send' };
}

/**
 * Execute a Codex query with streaming over `codex app-server`.
 *
 * One process per run: the turn is driven as JSON-RPC and every notification it
 * publishes is compiled by `createCodexNotificationMapper` into the same
 * normalized vocabulary the renderer already consumes.
 *
 * @param {string} command - The prompt to send
 * @param {object} options - Options including cwd, sessionId, model, permissionMode
 * @param {WebSocket|object} ws - WebSocket connection or response writer
 */
async function queryCodex(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    images,
    files,
    permissionMode = 'default'
  } = options;

  // Callers pass the stable app session id; Codex resumes threads with the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);

  // Provider-level custom config file (the Codex counterpart of
  // `claude --settings`), read once per run. Guarded so unit tests can pass a
  // context without it. The app-server takes it as the thread's `config`
  // overrides, the counterpart of the SDK's `--config` passthrough.
  const profilePath = (typeof context.resolveSettingsFile === 'function')
    ? context.resolveSettingsFile(sessionId)
    : null;
  const configOverrides = profilePath ? await resolveCodexConfigOverrides(profilePath) : null;
  const sessionIdText = typeof sessionId === 'string' ? sessionId.trim() : '';
  // A dotted `-c` override merges into the named server table, so it may only
  // be sent when the managed entry actually exists in Codex's config. Codex
  // rejects the app-server start when the override creates a server table
  // with no transport (the catalog entry is disabled by default).
  const agentMcpServerPresent = sessionIdText
    ? await codexConfigDefinesMcpServer(AGENT_MCP_SERVER_NAME)
    : false;
  const agentMcpRuntimeConfig: CodexConfigOverrides | null = agentMcpServerPresent
    ? {
      mcp_servers: {
        [AGENT_MCP_SERVER_NAME]: {
          env: {
            [AGENT_MCP_PARENT_SESSION_ID_ENV]: sessionIdText,
          },
        },
      },
    }
    : null;

  const resolvedModel = await context.resolveResumeModel(sessionId, model);

  const workingDirectory = cwd || projectPath || process.cwd();
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(permissionMode);
  const catalog = await context.getProviderModels();
  const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  const resolvedEffort = typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;

  const mapper = createCodexNotificationMapper();

  let connection: CodexAppServerConnection | null = null;
  let lease: CodexAppServerLease | null = null;
  let tracker: CodexBackgroundWorkTracker | null = null;
  let ownEntry: ActiveCodexSession | null = null;
  let heldForBackgroundWork = false;
  let holdTimedOut = false;
  let holdTimer: NodeJS.Timeout | null = null;
  let activeRunSessionId: string | null = null;
  let keepConnectionAlive = false;
  // Provider-native thread id: starts as the resume id, or comes back with the
  // `thread/start` response for a brand-new session.
  let threadId: string | null = providerSessionId;
  let turnId: string | null = null;
  // The model the thread reports for this run. Assistant items carry no model
  // of their own, so every reply is stamped with this value instead — the same
  // thing the rollout's `turn_context` records for the history reader.
  let runModel: string | null = null;
  let sessionCreatedSent = false;
  // Message of the error that failed the turn, reported once the run settles.
  let terminalMessage: string | null = null;
  const failureText = () => terminalMessage ?? 'Codex turn failed';
  // A user abort ends the run on one of two paths (the loop breaks, or the SDK
  // throws its AbortError); either way it is reported as a cancellation.
  const notifyCodexRunAborted = () => {
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: 'codex',
      sessionId: threadId || sessionId || null,
      sessionName: sessionSummary,
      stopReason: 'aborted'
    });
  };
  // Codex reports API failures as notifications, and then the child may also die
  // with a raw stderr wrapper. Showing both means the rendered error is followed
  // by unrelated CLI log lines, so the wrapper is dropped once the stream
  // already reported the failure.
  let errorSurfaced = false;
  // `thread/tokenUsage/updated` fires several times a turn; only the last value
  // is reported, once, when the turn ends.
  let latestTokenUsage: AnyRecord | null = null;
  // The turn reached a terminal status (as opposed to the child dying).
  let turnEnded = false;
  let turnFailed = false;
  // Set when the child dies before the turn ends.
  let exitReason: string | null = null;
  let completeSent = false;

  // Deltas arrive one token at a time — hundreds per reasoning pass — so they
  // are coalesced like the other CLI runtimes. `streamHalted` becomes true once
  // this run must publish nothing further, so a late delta cannot resurrect a
  // row the client already finalized.
  let streamHalted = false;
  const deltaBatcher = createDeltaBatcher((message) => {
    if (message.kind === 'complete') {
      streamHalted = true;
    }
    if (message.kind === 'stream_delta' && streamHalted) {
      return;
    }
    sendMessage(ws, message);
  });
  const send = (message: NormalizedMessage) => deltaBatcher.send(message);

  // Released by the turn's terminal notification, by abort, or by the child
  // dying — whichever comes first.
  let releaseRun: () => void = () => {};
  const runSettled = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });

  // A held run waits until its background tasks settle, abort/supersede, or
  // the silence ceiling fires.
  let releaseHold: () => void = () => {};
  const holdSettled = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const finishHold = () => {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    releaseHold();
  };

  const publishTaskChanges = (changes: CodexBackgroundWorkChange[]): void => {
    if (changes.length === 0) {
      return;
    }
    for (const change of changes) {
      send(createNormalizedMessage({
        kind: 'task_status',
        provider: 'codex',
        sessionId: threadId || sessionId || null,
        event: change.event,
        status: change.status,
        taskId: change.task.taskId,
        toolUseId: change.task.toolUseId,
        taskType: change.task.taskType,
        description: change.task.description,
        ...(change.task.workflowName ? { workflowName: change.task.workflowName } : {}),
      }));
    }
    if (heldForBackgroundWork && tracker && !tracker.hasOutstanding()) {
      finishHold();
    }
  };

  // Session-map key: the app session id when the caller supplied one, else the
  // provider-native thread id once known (legacy/direct API callers).
  const sessionKey = () => sessionId || threadId || null;
  const currentSession = () => {
    const key = sessionKey();
    return key ? activeCodexSessions.get(key) : undefined;
  };

  /**
   * Answers the MCP elicitation the app-server forwards mid-turn.
   *
   * The form takes the permission round trip, exactly like Claude's: every
   * attached tab sees it, a refresh replays it, and the person's answer is what
   * the MCP server receives. An unattended run has nobody to show it to, so it
   * declines at once instead of holding the turn open.
   */
  const answerElicitation = async (requestId: number, rawParams: unknown): Promise<void> => {
    const params = readObjectRecord(rawParams) ?? {};
    const mode = readOptionalString(params.mode) ?? 'form';
    const serverName = readOptionalString(params.serverName) ?? 'MCP';
    const message = readOptionalString(params.message) ?? '';
    const messageSessionId = threadId || sessionId || null;

    if (options.unattended) {
      connection?.respond(requestId, { action: 'decline' });
      return;
    }

    const panelRequestId = randomUUID();
    // Codex sends its own tool approval through this channel. Its message is
    // English prose generated inside the Codex binary, so the kind and the tool
    // name travel separately and the panel writes the sentence in the reader's
    // language; the raw message stays as the fallback for a plain server form.
    const approvalKind = readOptionalString(readObjectRecord(params._meta)?.['codex_approval_kind']);
    const input = {
      serverName,
      message,
      mode,
      requestedSchema: params.requestedSchema,
      url: readOptionalString(params.url),
      elicitationId: readOptionalString(params.elicitationId),
      approvalKind,
      toolName: approvalKind === 'mcp_tool_call' ? readToolNameFromApproval(message) : null,
    };
    send(createNormalizedMessage({
      kind: 'permission_request',
      requestId: panelRequestId,
      toolName: MCP_ELICITATION_TOOL_NAME,
      input,
      sessionId: messageSessionId,
      provider: 'codex',
    }));
    notifyUserIfEnabled({
      userId: ws?.userId || null,
      event: notificationEvent({
        provider: 'codex',
        sessionId: messageSessionId,
        kind: 'action_required',
        code: 'agent.notification',
        meta: { message: `${serverName} asks: ${message}`, sessionName: sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `codex:elicitation:${messageSessionId ?? 'none'}:${panelRequestId}`,
      }),
    });

    // The pending entry is keyed by the app session id: that is what the chat
    // transport asks about when a tab reconnects and replays open prompts.
    const decision = await codexApprovals.wait(panelRequestId, {
      timeoutMs: 0,
      metadata: {
        _sessionId: sessionId || threadId || null,
        _toolName: MCP_ELICITATION_TOOL_NAME,
        _input: input,
        _receivedAt: new Date(),
      },
      onCancel: (reason) => {
        send(createNormalizedMessage({
          kind: 'permission_cancelled',
          requestId: panelRequestId,
          reason,
          sessionId: messageSessionId,
          provider: 'codex',
        }));
      },
    });
    if (decision && !decision.cancelled) {
      send(createNormalizedMessage({
        kind: 'permission_resolved',
        requestId: panelRequestId,
        sessionId: messageSessionId,
        provider: 'codex',
      }));
    }
    connection?.respond(requestId, toElicitationAnswer(decision, mode));
  };

  /**
   * Publishes the terminal `complete` exactly once. Aborted runs publish none:
   * the abort handler emits that one on their behalf.
   */
  const publishComplete = (exitCode: number): void => {
    if (completeSent) {
      return;
    }
    completeSent = true;
    const outcomeSessionId = threadId || sessionId || null;
    send(createCompleteMessage({
      provider: 'codex',
      sessionId: outcomeSessionId,
      actualSessionId: outcomeSessionId,
      exitCode,
    }));
  };

  const handleNotification = (method: string, rawParams: unknown): void => {
    const params = readObjectRecord(rawParams) ?? {};
    // Background subagents and commands report on child threads/turns too, so
    // the tracker observes before the active-turn filter drops those frames.
    if (tracker) {
      const changes = tracker.observe(method, params);
      if (changes.length > 0) {
        publishTaskChanges(changes);
      }
    }
    // One connection drives one thread and one turn, but the protocol can still
    // deliver frames that are not that turn's: `thread/started` on the
    // new-session path, and past turns if a resume ever leaked its history.
    if (!isCodexNotificationForActiveTurn(params, { threadId: threadId ?? undefined, turnId: turnId ?? undefined })) {
      return;
    }

    for (const event of mapper.transformCodexNotification(method, params)) {
      // Terminal bookkeeping is the runtime's to do; the mapped turn events are
      // not rows, and normalizing them here would emit a second `complete`.
      if (event.type === 'turn_complete') {
        turnEnded = true;
        releaseRun();
        continue;
      }
      if (event.type === 'turn_failed') {
        turnEnded = true;
        turnFailed = true;
        terminalMessage = readOptionalString(readObjectRecord(event.error)?.message) ?? 'Codex turn failed';
        releaseRun();
        continue;
      }
      if (event.type === 'token_usage') {
        // Held until the turn ends rather than emitted per update.
        latestTokenUsage = readObjectRecord(event.usage) ?? latestTokenUsage;
        continue;
      }
      // An assistant message or reasoning trace that already streamed is
      // closed by `stream_end` alone; a final text longer than the stream gets
      // only its missing suffix as one last delta.
      const finalDecision = decideCodexFinalStreamedRow(event, mapper);
      if (finalDecision.action === 'suppress') {
        if (finalDecision.suffix) {
          send(createNormalizedMessage({
            kind: 'stream_delta',
            streamChannel: finalDecision.channel ?? 'text',
            content: finalDecision.suffix,
            sourceItemId: readOptionalString(event.itemId),
            sessionId: threadId || sessionId || null,
            provider: 'codex',
          }));
        }
        continue;
      }
      for (const message of context.normalizeMessage(event, threadId || sessionId || null)) {
        if (message.kind === 'error') {
          errorSurfaced = true;
        }
        // Assistant items name no model; the thread does. Stamping it here is
        // what puts the label in the footer of a reply that arrived whole.
        if (
          runModel
          && !message.model
          && message.kind === 'text'
          && message.role === 'assistant'
        ) {
          message.model = runModel;
        }
        send(message);
      }
    }
  };

  // A new turn on the same session supersedes whatever the last connection
  // left running (typically background work held after its turn completed):
  // the composer's "Send now stops the background work" contract. Stop it
  // before acquiring, so the new run cannot race the old writer.
  const initialKey = sessionIdText || providerSessionId || null;
  const previous = initialKey ? activeCodexSessions.get(initialKey) : undefined;
  if (previous) {
    previous.superseded = true;
    previous.status = 'completed';
    const stoppedChanges = previous.tracker.settleAll('stopped');
    if (stoppedChanges.length > 0) {
      previous.publishTaskChanges(stoppedChanges);
    }
    previous.finish();
    previous.releaseHold();
    codexApprovals.cancelSession(initialKey!, 'run-ended');
    await previous.connection.stop().catch(() => undefined);
    if (activeCodexSessions.get(initialKey!) === previous) {
      activeCodexSessions.delete(initialKey!);
    }
    clearCodexActiveRun(initialKey!);
  }

  try {
    const threadParams: AnyRecord = {
      cwd: workingDirectory,
      approvalPolicy,
      sandbox: sandboxMode,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(configOverrides ? { config: configOverrides } : {}),
    };

    // Opening the thread is the startup boundary: Codex may declare overload, a
    // server shutdown, or an in-flight workspace/config change there and those
    // are replayed on a fresh app-server. Everything else fails immediately.
    const openThread = async () => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= CODEX_STARTUP_MAX_ATTEMPTS; attempt += 1) {
        let candidateLease: CodexAppServerLease | null = null;
        try {
          candidateLease = await codexAppServerPool.acquire({
            sessionId: initialKey,
            configOverrides,
            runtimeConfigOverrides: agentMcpRuntimeConfig,
          });
          const candidate = candidateLease.connection;
          if (providerSessionId) {
            // `excludeTurns`: a resume response otherwise carries the thread's whole
            // history back, which would be re-rendered as if it had just happened.
            // Only the notification channel feeds the client; the response body is
            // read for the id and nothing else.
            const resumed = await candidate.request('thread/resume', {
              threadId: providerSessionId,
              excludeTurns: true,
              ...threadParams,
            });
            return {
              lease: candidateLease,
              connection: candidate,
              threadId: readNestedId(resumed, 'thread') ?? providerSessionId,
              runModel: readNestedThreadModel(resumed),
            };
          }
          const started = await candidate.request('thread/start', {
            ...threadParams,
            // A resumed thread keeps the instructions it started with, so only a
            // new thread receives the orchestration guidance — and only when the
            // managed MCP entry is present in its config.
            ...(agentMcpServerPresent ? { developerInstructions: AGENT_MCP_ORCHESTRATION_INSTRUCTIONS } : {}),
          });
          return {
            lease: candidateLease,
            connection: candidate,
            threadId: readNestedId(started, 'thread'),
            runModel: readNestedThreadModel(started),
          };
        } catch (error) {
          lastError = error;
          await candidateLease?.release({ keepAlive: false }).catch(() => undefined);
          if (attempt >= CODEX_STARTUP_MAX_ATTEMPTS || !isRetryableCodexStartupError(error)) {
            throw error;
          }
          await sleep(CODEX_STARTUP_RETRY_DELAY_MS * attempt);
        }
      }
      throw lastError;
    };

    const opened = await openThread();
    lease = opened.lease;
    connection = opened.connection;
    threadId = opened.threadId;
    runModel = opened.runModel;
    tracker = new CodexBackgroundWorkTracker(threadId || providerSessionId || '');

    if (threadId && typeof ws.setSessionId === 'function') {
      ws.setSessionId(threadId);
    }

    const key = sessionKey();
    const entry: ActiveCodexSession = {
      connection,
      status: 'running',
      startedAt: new Date().toISOString(),
      threadId,
      turnId: null,
      tracker,
      superseded: false,
      finish: () => releaseRun(),
      releaseHold: () => finishHold(),
      publishTaskChanges,
    };
    ownEntry = entry;
    if (key) {
      activeCodexSessions.set(key, entry);
    }

    if (!providerSessionId && threadId && !sessionCreatedSent) {
      sessionCreatedSent = true;
      send(createNormalizedMessage({ kind: 'session_created', newSessionId: threadId, sessionId: threadId, provider: 'codex' }));
    }

    // Reverse requests are answered here. A full-access thread answers its own
    // approval questions (see BYPASS_APPROVAL_ANSWERS); an MCP server's form is
    // the one request that must reach a person. Everything else is refused
    // explicitly — leaving a request unanswered would hang the turn rather than
    // degrade.
    const activeConnection = connection;
    activeConnection.onServerRequest((requestId, method, params) => {
      if (method === CODEX_MCP_ELICITATION_METHOD) {
        // Codex puts its own MCP tool approval on this channel too, with no
        // form fields. A full-access session already trusts its MCP servers, so
        // it answers that one itself and leaves real forms to the panel.
        if (permissionMode === 'bypassPermissions' && isBareToolApproval(params)) {
          activeConnection.respond(requestId, { action: 'accept' });
          return;
        }
        // A request left unanswered blocks the MCP tool call forever, so a
        // failure here still has to produce an answer.
        void answerElicitation(requestId, params).catch((error) => {
          console.error('[Codex] Failed to handle an MCP elicitation:', error);
          activeConnection.respondError(requestId, -32603, 'CloudCLI failed to handle the elicitation request.');
        });
        return;
      }
      const bypassAnswer = permissionMode === 'bypassPermissions' ? BYPASS_APPROVAL_ANSWERS[method] : undefined;
      if (bypassAnswer) {
        activeConnection.respond(requestId, bypassAnswer);
        return;
      }
      activeConnection.respondError(requestId, -32601, `CloudCLI does not implement ${method}.`);
    });
    activeConnection.onNotification(handleNotification);
    activeConnection.onExit((reason) => {
      exitReason = reason;
      // The child that held the MCP request is gone; a form still on screen can
      // never be answered now.
      if (key) {
        codexApprovals.cancelSession(key, 'run-ended');
      }
      if (tracker) {
        const changes = tracker.settleAll('stopped');
        if (changes.length > 0) {
          publishTaskChanges(changes);
        }
      }
      releaseRun();
      finishHold();
    });

    // Turns with image attachments send structured input items so Codex reads
    // the images from their local asset paths.
    const promptWithFiles = appendFilesInputTag(command, files);
    const normalizedImages = normalizeImageDescriptors(images);
    const promptWithImageFallback = !promptWithFiles.trim() && normalizedImages.length > 0
      ? CODEX_IMAGE_ONLY_PROMPT
      : promptWithFiles;
    const input = toAppServerInput(promptWithImageFallback, normalizedImages, workingDirectory);

    const startedTurn = await connection.request('turn/start', {
      threadId,
      input,
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    });
    turnId = readNestedId(startedTurn, 'turn');
    if (ownEntry) {
      ownEntry.turnId = turnId;
    }
    activeRunSessionId = sessionIdText || threadId || sessionId || null;
    if (activeRunSessionId && connection.pid) {
      recordCodexActiveRun({
        appSessionId: activeRunSessionId,
        threadId,
        turnId,
        pid: connection.pid,
        cwd: workingDirectory,
      });
    }

    await runSettled;

    if (ownEntry?.superseded) {
      return;
    }
    const aborted = ownEntry?.status === 'aborted' || currentSession()?.status === 'aborted';
    if (aborted && !terminalMessage) {
      // A user abort is a cancellation, reported the way Claude reports one,
      // not a failure and not silence.
      notifyCodexRunAborted();
    }
    if (!aborted) {
      const outcomeSessionId = threadId || sessionId || null;
      const userId = ws?.userId || null;

      if (turnFailed) {
        if (!errorSurfaced) {
          send(createNormalizedMessage({
            kind: 'error',
            content: failureText(),
            sessionId: outcomeSessionId,
            provider: 'codex'
          }));
          errorSurfaced = true;
        }
        publishComplete(1);
        notifyRunFailed({
          userId,
          provider: 'codex',
          sessionId: outcomeSessionId,
          sessionName: sessionSummary,
          error: new Error(failureText())
        });
      } else if (!turnEnded) {
        // The child died before the turn reached a terminal status: an
        // interrupted turn, reported like any other failure.
        if (!errorSurfaced) {
          send(createNormalizedMessage({
            kind: 'error',
            content: exitReason || 'Codex app-server exited before the turn finished.',
            sessionId: outcomeSessionId,
            provider: 'codex'
          }));
          errorSurfaced = true;
        }
        publishComplete(1);
        notifyRunFailed({
          userId,
          provider: 'codex',
          sessionId: outcomeSessionId,
          sessionName: sessionSummary,
          error: new Error(exitReason || 'Codex app-server exited before the turn finished.')
        });
      } else {
        // Report the turn's usage once, now that it has ended.
        const tokenBudget = extractCodexTokenBudget(latestTokenUsage);
        if (tokenBudget) {
          send(createNormalizedMessage({
            kind: 'status',
            text: 'token_budget',
            tokenBudget,
            sessionId: outcomeSessionId,
            provider: 'codex'
          }));
        }
        publishComplete(0);
        notifyRunStopped({
          userId,
          provider: 'codex',
          sessionId: outcomeSessionId,
          sessionName: sessionSummary,
          stopReason: 'completed'
        });
        // A clean turn leaves its app-server warm for the next turn of this
        // session, unless background work outlives the turn: then the
        // connection stays leased until the tracker settles, abort or
        // supersede (or the silence ceiling fires).
        keepConnectionAlive = Boolean(connection?.isAlive);
        if (tracker?.hasOutstanding()) {
          heldForBackgroundWork = true;
          holdTimer = setTimeout(() => {
            holdTimer = null;
            holdTimedOut = true;
            releaseHold();
          }, BACKGROUND_HOLD_CEILING_MS);
          holdTimer.unref?.();
          await holdSettled;
          heldForBackgroundWork = false;
          finishHold();
          if (ownEntry?.superseded) {
            return;
          }
          if (ownEntry?.status === 'aborted') {
            if (!terminalMessage) {
              notifyCodexRunAborted();
            }
            keepConnectionAlive = false;
            return;
          }
          if (holdTimedOut) {
            // The ceiling is a backstop for work that never reports: stop the
            // connection instead of parking it (the finally settles reported
            // tasks as stopped).
            keepConnectionAlive = false;
            return;
          }
          notifyBackgroundWorkCompleted({
            userId,
            provider: 'codex',
            sessionId: outcomeSessionId,
            sessionName: sessionSummary,
          });
          keepConnectionAlive = Boolean(connection?.isAlive);
        }
      }
    } else if (!terminalMessage) {
      notifyCodexRunAborted();
    }

  } catch (error) {
    if (ownEntry?.superseded) {
      return;
    }
    const session = ownEntry ?? currentSession();
    const runError = error instanceof Error ? error : new Error(String(error));
    const wasAborted =
      session?.status === 'aborted' ||
      runError.name === 'AbortError' ||
      runError.message.toLowerCase().includes('aborted');

    if (!wasAborted) {
      console.error('[Codex] Error:', error);

      if (!errorSurfaced) {
        // Check if Codex CLI is available for a clearer error message
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Codex CLI is not configured. Please set up authentication first.'
          : runError.message;

        send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: threadId || sessionId || null, provider: 'codex' }));
        errorSurfaced = true;
      }
      publishComplete(1);
      if (!terminalMessage) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: threadId || sessionId || null,
          sessionName: sessionSummary,
          error
        });
      }
    } else if (!terminalMessage && session?.status === 'aborted') {
      // The SDK rethrows the spawn AbortError once the CLI is killed. Only a
      // real user abort counts; an error that merely mentions "aborted" stays
      // silent as before.
      notifyCodexRunAborted();
    }

  } finally {
    finishHold();
    if (tracker) {
      const leftover = tracker.settleAll('stopped');
      if (leftover.length > 0) {
        publishTaskChanges(leftover);
      }
    }
    deltaBatcher.dispose();
    const ownWasAborted = ownEntry?.status === 'aborted';
    if (ownEntry && !ownEntry.superseded) {
      ownEntry.status = ownWasAborted ? 'aborted' : 'completed';
    }
    const key = sessionKey();
    if (ownEntry && key && activeCodexSessions.get(key) === ownEntry) {
      activeCodexSessions.delete(key);
    }
    if (activeRunSessionId && !ownEntry?.superseded) {
      clearCodexActiveRun(activeRunSessionId);
    }
    if (lease) {
      const keep = keepConnectionAlive && !ownWasAborted && !ownEntry?.superseded && Boolean(connection?.isAlive);
      await lease.release({ keepAlive: keep }).catch((error) => {
        console.warn('[Codex] Failed to release app-server connection:', error);
      });
    } else if (connection) {
      await connection.stop().catch(() => undefined);
    }
  }
}

/**
 * Abort an active Codex session.
 *
 * `turn/interrupt` is given a short timeout instead of the shared 30s one: a
 * turn stuck in a tool call will not answer, and abort must not look like a
 * hang while it waits. The child is stopped either way, which is what actually
 * ends the run.
 *
 * @param {string} sessionId - Session ID to abort
 * @returns {Promise<boolean>} - Whether abort was successful
 */
async function abortCodexSession(sessionId: string): Promise<boolean> {
  const session = activeCodexSessions.get(sessionId);

  if (!session) {
    return false;
  }

  session.status = 'aborted';
  // Wake a held run (turn completed, background work still tracked) so its
  // loop can end instead of waiting for the tracker to settle on its own.
  session.releaseHold();
  // Answer any form this run left open as cancelled before the process that
  // holds the MCP request is killed, so the prompt is retracted from the UI.
  codexApprovals.cancelSession(sessionId, 'aborted');
  const stopped = session.tracker.settleAll('stopped');
  if (stopped.length > 0) {
    session.publishTaskChanges(stopped);
  }
  try {
    if (session.threadId && session.turnId) {
      await session.connection
        .request('turn/interrupt', { threadId: session.threadId, turnId: session.turnId }, TURN_INTERRUPT_TIMEOUT_MS)
        .catch(() => undefined);
    }
  } catch (error) {
    console.warn(`[Codex] Failed to interrupt session ${sessionId}:`, error);
  }

  try {
    await session.connection.stop();
  } catch (error) {
    console.warn(`[Codex] Failed to stop session ${sessionId}:`, error);
  }
  // The child is gone, so the run loop's terminal notification will never
  // arrive; release it and let the abort handler own the terminal `complete`.
  session.finish();

  return true;
}

function isCodexBackgroundPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Lists the background work every live Codex run still tracks. */
function listCodexBackgroundWork(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> {
  const result: Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> = [];
  for (const [sessionId, session] of activeCodexSessions) {
    if (session.status === 'aborted' || session.superseded) {
      continue;
    }
    const tasks = session.tracker.tasks();
    if (tasks.length > 0) {
      result.push({ sessionId, tasks });
    }
  }
  return result;
}

// A repeated ✕ joins the stop already under way instead of sending a second
// interrupt/terminate.
const pendingCodexTaskStops = new Map<string, Promise<boolean>>();

function stopCodexBackgroundTask(
  sessionId: string,
  taskId: string,
  confirmMs = BACKGROUND_TASK_STOP_CONFIRM_MS,
): Promise<boolean> {
  const key = `${sessionId}\u0000${taskId}`;
  const pending = pendingCodexTaskStops.get(key);
  if (pending) {
    return pending;
  }
  const stop = runCodexBackgroundTaskStop(sessionId, taskId, confirmMs)
    .finally(() => pendingCodexTaskStops.delete(key));
  pendingCodexTaskStops.set(key, stop);
  return stop;
}

/**
 * Stops one tracked background agent or command.
 *
 * Agents are interrupted with `turn/interrupt` on their child thread and
 * count as stopped only once their child turn settles and leaves the tracker.
 * Background commands use `thread/backgroundTerminals/terminate` when the
 * running app-server advertises it (through the capability cache, so a build
 * without it falls back after one refused call), otherwise the tracked
 * `processId` is signalled SIGTERM, then SIGKILL. A task that left the tracker
 * (or whose process is proven gone) is reported stopped; anything else throws
 * so the user hears the stop failed.
 */
async function runCodexBackgroundTaskStop(
  sessionId: string,
  taskId: string,
  confirmMs: number,
): Promise<boolean> {
  const session = activeCodexSessions.get(sessionId);
  const target = session?.tracker.getStopTarget(taskId);
  if (!session || !target) {
    return false;
  }
  const connection = session.connection;
  const settleLocally = (status: 'stopped'): boolean => {
    const change = session.tracker.settleTask(taskId, status);
    if (change) {
      session.publishTaskChanges([change]);
    }
    return true;
  };
  const deadline = Date.now() + confirmMs;

  if (target.kind === 'agent') {
    if (!target.threadId) {
      throw new Error(`Codex did not expose the thread for background task "${taskId}".`);
    }
    try {
      await connection.request(
        'turn/interrupt',
        {
          threadId: target.threadId,
          ...(target.turnId ? { turnId: target.turnId } : {}),
        },
        TURN_INTERRUPT_TIMEOUT_MS,
      );
    } catch (error) {
      if (!connection.isAlive) {
        return settleLocally('stopped');
      }
      throw error;
    }
    while (session.tracker.has(taskId)) {
      if (!connection.isAlive) {
        return settleLocally('stopped');
      }
      if (Date.now() >= deadline) {
        throw new Error(`Codex acknowledged the stop, but background task "${taskId}" is still running.`);
      }
      await sleep(50);
    }
    return true;
  }

  const method = 'thread/backgroundTerminals/terminate';
  let terminatedByRpc = false;
  if (target.processId && codexCapabilityCache.shouldProbe(connection.userAgent, method)) {
    try {
      await connection.request(
        method,
        { threadId: target.threadId, processId: target.processId },
        BACKGROUND_TERMINAL_RPC_TIMEOUT_MS,
      );
      codexCapabilityCache.rememberSupported(connection.userAgent, method);
      terminatedByRpc = true;
    } catch (error) {
      if (isCodexUnsupportedMethodError(error)) {
        codexCapabilityCache.rememberUnsupported(connection.userAgent, method);
      } else if (!connection.isAlive) {
        return settleLocally('stopped');
      } else {
        throw error;
      }
    }
  }
  if (terminatedByRpc) {
    while (session.tracker.has(taskId)) {
      if (!connection.isAlive) {
        return settleLocally('stopped');
      }
      if (Date.now() >= deadline) {
        throw new Error(`Codex acknowledged the stop, but background task "${taskId}" is still running.`);
      }
      await sleep(50);
    }
    return true;
  }

  const pid = target.processId ? Number(target.processId) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Codex did not expose a stop mechanism for background task "${taskId}".`);
  }
  const signalPid = (signal: NodeJS.Signals): void => {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
  };
  const waitForStop = async (until: number): Promise<boolean> => {
    while (session.tracker.has(taskId)) {
      if (!connection.isAlive || !isCodexBackgroundPidAlive(pid)) {
        return settleLocally('stopped');
      }
      if (Date.now() >= until) {
        return false;
      }
      await sleep(50);
    }
    return true;
  };

  signalPid('SIGTERM');
  const termDeadline = Math.min(deadline, Date.now() + Math.max(200, Math.floor(confirmMs / 2)));
  if (await waitForStop(termDeadline)) {
    return true;
  }
  signalPid('SIGKILL');
  if (await waitForStop(deadline)) {
    return true;
  }
  throw new Error(`Codex background task "${taskId}" is still running after stop.`);
}

/** Ends one session's run, background work and pooled connection. */
async function disposeCodexSession(sessionId: string): Promise<void> {
  const session = activeCodexSessions.get(sessionId);
  if (session) {
    session.superseded = true;
    session.status = 'completed';
    const stopped = session.tracker.settleAll('stopped');
    if (stopped.length > 0) {
      session.publishTaskChanges(stopped);
    }
    session.finish();
    session.releaseHold();
    codexApprovals.cancelSession(sessionId, 'run-ended');
    if (activeCodexSessions.get(sessionId) === session) {
      activeCodexSessions.delete(sessionId);
    }
    await session.connection.stop().catch(() => undefined);
    clearCodexActiveRun(sessionId);
  }
  await codexAppServerPool.disposeSession(sessionId);
}

/**
 * Answers one side question on `request.providerSessionId` through
 * `codexAppServer.askSideQuestion` (an ephemeral, read-only fork — see its
 * doc comment), without touching the parent thread or `activeCodexSessions`.
 *
 * Never throws: a missing provider session (no prior turn to fork from, or a
 * resume id not yet captured) and any rejection from the app-server both
 * resolve as an error outcome, as `SideQuestionRuntime` requires.
 */
async function askCodexSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  _context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId) {
    return { status: 'error', error: 'This Codex session has no provider thread to ask a side question on yet.', answer: '' };
  }

  let answer = '';
  try {
    const text = await codexAppServer.askSideQuestion({
      threadId: request.providerSessionId,
      cwd: request.projectPath || '',
      model: request.model || '',
      question: request.question,
      signal: request.signal,
    }, (delta) => {
      answer += delta;
      sink.delta(delta);
    });
    return { status: 'done', answer: text };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error), answer };
  }
}

/** Used by the providers module's CodexProvider to run and abort app-server turns. */
export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
  listBackgroundWork: listCodexBackgroundWork,
  stopBackgroundTask: stopCodexBackgroundTask,
  disposeSession: disposeCodexSession,
  permissions: {
    resolve: codexApprovals.resolve,
    listPending: codexApprovals.listPending,
  },
  askSideQuestion: askCodexSideQuestion,
};

/**
 * Helper to send message via WebSocket or writer
 * @param {WebSocket|object} ws - WebSocket or response writer
 * @param {object} data - Data to send
 */
function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isWebSocketWriter) {
      // The gateway writer handles stringification
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      // Raw WebSocket - stringify here
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}

// Clean up old completed sessions periodically
const completedSessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000; // 30 minutes

  for (const [id, session] of activeCodexSessions.entries()) {
    if (session.status !== 'running') {
      const startedAt = new Date(session.startedAt).getTime();
      if (now - startedAt > maxAge) {
        activeCodexSessions.delete(id);
      }
    }
  }
}, 5 * 60 * 1000); // Every 5 minutes

// Runtime cleanup should not keep focused tests or one-off scripts alive after
// their provider work has completed.
completedSessionCleanupTimer.unref?.();
