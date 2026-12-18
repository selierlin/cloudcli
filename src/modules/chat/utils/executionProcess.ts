import type { ChatMessage, TranscriptSegment } from '@/shared/types';
import { formatToolDisplayName } from '@/modules/chat/tools/configs/toolConfigs';
import { readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import {
  isAssistantTextFocusCandidate,
  isVisibleUserTurnStart,
  keepsVisibleWhenFolded,
  projectTranscriptTurns,
} from '@/modules/chat/utils/transcriptProjection';
import { getToolInputPreview } from '@/modules/chat/utils/toolGrouping';

export type ExecutionProcessActivityKind =
  | 'thinking'
  | 'command'
  | 'tool'
  | 'subagent'
  | 'waiting-answer'
  | 'waiting-confirm'
  | 'replying'
  | 'compacting'
  | 'running';

/** What the active process run is doing right now. */
export type ExecutionProcessActivity = {
  kind: ExecutionProcessActivityKind;
  /** Main subject: the command line, tool name, subagent description... */
  subject?: string;
  /** Secondary description: Bash's description or a tool input preview. */
  detail?: string;
};

export type ExecutionProcessGroup = {
  /** The user-message anchor, absent while the visible window starts mid-turn. */
  turnKey?: string;
  /** Stable UI identity for the turn's one ordinary process run. */
  disclosureKey: string;
  /** Earlier partial identities absorbed when pagination reveals more of the turn. */
  disclosureAliases: string[];
  isWindowTruncated: boolean;
  memberKeys: Set<string>;
  /** Attention members, kept visible or summarized as failures. */
  attentionKeys: Set<string>;
  /** The subset of attention members that still render while the run is folded. */
  keepVisibleKeys: Set<string>;
  firstMemberKey: string;
  hasAttention: boolean;
  hasActiveSegments: boolean;
  isActiveRun: boolean;
  /** The summary distinguishes thinking, tool-backed execution and prose-only process records. */
  labelKind: 'reasoning' | 'execution' | 'narration';
  /** Stable assistant prose rows absorbed once a newer answer supersedes them. */
  narrationKeys: Set<string>;
  /** What the live run is doing now; undefined once the turn settles. */
  activity?: ExecutionProcessActivity;
  toolCount: number;
  /** Reasoning segments hidden in the run. */
  thinkingCount: number;
  /** Failed tool / error / failed-subagent segments in the run. */
  failureCount: number;
  /** Ordinary process runs start folded; user and search ownership may reveal them. */
  defaultCollapsed: boolean;
};

export type ExecutionProcessProjection = {
  groups: Map<string, ExecutionProcessGroup>;
  memberDisclosureKeys: Map<string, string>;
};

/**
 * Counts what a reader would call a message: the user's turns plus each turn's
 * visible answer.
 *
 * Counting raw rows made a single question report as a dozen messages, because
 * one turn expands into reasoning, tool calls and tool results. Those rows are
 * execution detail for the same answer, and the export already folds them into
 * a Process Run, so they do not belong in the header's tally either.
 */
export function countVisibleTranscriptMessages(
  messages: ChatMessage[],
  getMessageKey: (message: ChatMessage) => string,
): number {
  const { memberDisclosureKeys } = deriveExecutionProcessProjection(messages, getMessageKey, {
    isProcessing: false,
    showOnlyFinalAnswer: true,
  });

  return messages.filter((message) => {
    if (message.type === 'user') return true;
    return isAssistantTextFocusCandidate(message)
      && !memberDisclosureKeys.has(getMessageKey(message));
  }).length;
}

export type ExecutionProcessOptions = {
  isProcessing: boolean;
  /**
   * Fold every answer but the newest into the run as narration. Off by
   * default: all assistant prose stays visible and only reasoning/tool rows
   * fold, which keeps the reader from losing mid-turn replies behind the fold.
   */
  showOnlyFinalAnswer?: boolean;
};

export { isAssistantTextFocusCandidate, isVisibleUserTurnStart };

function uniqueAliases(disclosureKey: string, aliases: Array<string | undefined>): string[] {
  return [...new Set(aliases.filter((alias): alias is string => Boolean(alias && alias !== disclosureKey)))];
}

function registerGroup(
  groups: Map<string, ExecutionProcessGroup>,
  memberDisclosureKeys: Map<string, string>,
  group: ExecutionProcessGroup,
): void {
  groups.set(group.disclosureKey, group);
  group.memberKeys.forEach((memberKey) => memberDisclosureKeys.set(memberKey, group.disclosureKey));
}

const COMMAND_TOOL_NAMES = new Set(['Bash', 'PowerShell']);
const SUBAGENT_TOOL_NAMES = new Set(['Task', 'Agent', 'Workflow']);
const WAITING_ANSWER_TOOL_NAMES = new Set(['AskUserQuestion']);
const WAITING_CONFIRM_TOOL_NAMES = new Set(['exit_plan_mode', 'ExitPlanMode']);

function readInputString(message: ChatMessage, key: string): string | undefined {
  const parsed = parseToolPayload(message.toolInput);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const value = (parsed as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isWaitingTool(message: ChatMessage): boolean {
  if (!message.isToolUse) return false;
  if (message.toolResult) return false;
  return message.toolStatus === 'running'
    || !['completed', 'error', 'denied', 'stopped'].includes(String(message.toolStatus || ''));
}

function isRunningTool(message: ChatMessage): boolean {
  if (!message.isToolUse) return false;
  if (readBackgroundTaskStatus(message) === 'running') return true;
  if (message.toolResult) return false;
  return message.toolStatus === 'running'
    || !['completed', 'error', 'denied', 'stopped'].includes(String(message.toolStatus || ''));
}

function isSubagentMessage(message: ChatMessage): boolean {
  return Boolean(message.isSubagentContainer
    || message.subagent
    || message.workflow
    || SUBAGENT_TOOL_NAMES.has(message.toolName || ''));
}

function isFailureMessage(message: ChatMessage): boolean {
  return message.type === 'error'
    || message.toolResult?.isError === true
    || ['error', 'denied', 'stopped'].includes(String(message.toolStatus || ''))
    || message.subagent?.status === 'failed'
    || message.workflow?.status === 'failed';
}

function questionDetail(message: ChatMessage): string | undefined {
  const parsed = parseToolPayload(message.toolInput);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const questions = (parsed as Record<string, unknown>).questions;
  if (!Array.isArray(questions)) return undefined;
  const first = questions[0];
  if (!first || typeof first !== 'object') return undefined;
  const header = (first as Record<string, unknown>).header;
  return typeof header === 'string' && header.trim() ? header.trim() : undefined;
}

function deriveLiveActivity(segments: TranscriptSegment[]): ExecutionProcessActivity | undefined {
  // Read the tail first: the last active segment is what the run is doing now.
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]!;
    const message = segment.message;
    if (message.compact?.phase === 'running') {
      return { kind: 'compacting' };
    }
    if (segment.kind === 'reasoning' && message.isStreaming) {
      return { kind: 'thinking' };
    }
    if (WAITING_ANSWER_TOOL_NAMES.has(message.toolName || '') && isWaitingTool(message)) {
      return { kind: 'waiting-answer', detail: questionDetail(message) };
    }
    if (WAITING_CONFIRM_TOOL_NAMES.has(message.toolName || '') && isWaitingTool(message)) {
      return { kind: 'waiting-confirm' };
    }
    if (isSubagentMessage(message) && isRunningTool(message)) {
      const subject = message.subagent?.description
        ?? message.taskStatus?.description
        ?? readInputString(message, 'description')
        ?? readInputString(message, 'subagent_type')
        ?? message.workflow?.name
        ?? getToolInputPreview(message)
        ?? message.toolName;
      return { kind: 'subagent', subject };
    }
    if (isRunningTool(message)) {
      if (COMMAND_TOOL_NAMES.has(message.toolName || '')) {
        return {
          kind: 'command',
          subject: readInputString(message, 'command') ?? getToolInputPreview(message),
          detail: readInputString(message, 'description'),
        };
      }
      return {
        kind: 'tool',
        subject: formatToolDisplayName(message.toolName || 'Tool'),
        detail: getToolInputPreview(message) || undefined,
      };
    }
    if (segment.kind === 'answer' && message.isStreaming) {
      return { kind: 'replying' };
    }
  }
  return undefined;
}

/**
 * Projects each visible Turn into at most one ordinary Process Run. The
 * vanguard — the newest answer segment, found by scanning from the tail —
 * remains outside as the visible prose, even while tool activity streams
 * after it; earlier segments keep their original order inside the run
 * instead of becoming a separate stage. Only a newer answer absorbs the
 * vanguard into the run as narration; the summary reports how many prose rows
 * it hides so the reader knows there is something to unfold.
 */
export function deriveExecutionProcessProjection(
  messages: ChatMessage[],
  getMessageKey: (message: ChatMessage) => string,
  options: ExecutionProcessOptions,
): ExecutionProcessProjection {
  const groups = new Map<string, ExecutionProcessGroup>();
  const memberDisclosureKeys = new Map<string, string>();
  const turns = projectTranscriptTurns(messages, getMessageKey).turns;

  turns.forEach((turn, turnIndex) => {
    let vanguardIndex = -1;
    for (let index = turn.segments.length - 1; index >= 0; index -= 1) {
      if (turn.segments[index]!.kind === 'answer') {
        vanguardIndex = index;
        break;
      }
    }
    const vanguard = vanguardIndex >= 0 ? turn.segments[vanguardIndex] : undefined;
    const members = options.showOnlyFinalAnswer
      ? (vanguard
          ? turn.segments.filter((_, index) => index !== vanguardIndex)
          : turn.segments)
      : turn.segments.filter((segment) => segment.kind !== 'answer');
    if (members.length === 0) return;

    const turnKey = turn.userMessage
      ? getIntrinsicMessageKey(turn.userMessage) ?? undefined
      : undefined;
    const firstMemberKey = members[0].id;
    const lastAnswerMember = [...members].reverse().find((segment) => segment.kind === 'answer');
    const partialKey = vanguard
      ? `process:before:${vanguard.id}`
      : `process:tail:${firstMemberKey}`;
    const disclosureKey = turnKey ? `process:turn:${turnKey}` : partialKey;
    const narrationSegments = members.filter((segment) => segment.kind === 'answer');
    const isActiveRun = turnIndex === turns.length - 1 && options.isProcessing;
    const activity = isActiveRun ? deriveLiveActivity(turn.segments) : undefined;
    const attentionSegments = members.filter((segment) => segment.lifecycle === 'attention');
    const attentionKeys = new Set(attentionSegments.map((segment) => segment.id));
    const keepVisibleKeys = new Set(
      attentionSegments
        .filter((segment) => keepsVisibleWhenFolded(segment.message))
        .map((segment) => segment.id),
    );
    const toolCount = members.filter((segment) => segment.kind === 'tool').length;
    const thinkingCount = members.filter((segment) => segment.kind === 'reasoning').length;
    const failureCount = members.filter((segment) => isFailureMessage(segment.message)).length;

    registerGroup(groups, memberDisclosureKeys, {
      turnKey,
      disclosureKey,
      disclosureAliases: uniqueAliases(disclosureKey, [
        partialKey,
        `process:tail:${firstMemberKey}`,
        vanguard ? `process:before:${vanguard.id}` : undefined,
        // The superseded vanguard's key survives pagination-style re-keys so a
        // disclosure made while it was visible is not lost.
        lastAnswerMember ? `process:before:${lastAnswerMember.id}` : undefined,
      ]),
      isWindowTruncated: turn.boundary === 'partial',
      memberKeys: new Set(members.map((segment) => segment.id)),
      attentionKeys,
      keepVisibleKeys,
      firstMemberKey,
      hasAttention: attentionKeys.size > 0,
      hasActiveSegments: members.some((segment) => segment.lifecycle === 'active'),
      isActiveRun,
      labelKind: toolCount > 0
        ? 'execution'
        : members.every((segment) => segment.kind === 'reasoning')
          ? 'reasoning'
          : members.every((segment) => segment.kind === 'answer')
            ? 'narration'
            : 'execution',
      narrationKeys: new Set(narrationSegments.map((segment) => segment.id)),
      activity,
      toolCount,
      thinkingCount,
      failureCount,
      defaultCollapsed: true,
    });
  });

  return { groups, memberDisclosureKeys };
}
