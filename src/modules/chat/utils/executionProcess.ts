import type { ChatMessage, TranscriptSegment } from '@/shared/types';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import {
  isAssistantTextFocusCandidate,
  isVisibleUserTurnStart,
  keepsVisibleWhenFolded,
  projectTranscriptTurns,
} from '@/modules/chat/utils/transcriptProjection';

export type ExecutionProcessGroup = {
  /** The user-message anchor, absent while the visible window starts mid-turn. */
  turnKey?: string;
  /** Stable UI identity for the turn's one ordinary process run. */
  disclosureKey: string;
  /** Earlier partial identities absorbed when pagination reveals more of the turn. */
  disclosureAliases: string[];
  isWindowTruncated: boolean;
  memberKeys: Set<string>;
  /** Attention members, used for the summary's "needs attention" detail. */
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
  /** Streaming reasoning after the visible vanguard prose, shown as the live run's compact activity label. */
  activityLabel?: string;
  toolCount: number;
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
  });

  return messages.filter((message) => {
    if (message.type === 'user') return true;
    return isAssistantTextFocusCandidate(message)
      && !memberDisclosureKeys.has(getMessageKey(message));
  }).length;
}

export type ExecutionProcessOptions = {
  isProcessing: boolean;
};

export { isAssistantTextFocusCandidate, isVisibleUserTurnStart };

/**
 * Superseded prose longer than this reads as an answer the reader still needs,
 * so it stays visible even when a later follow-up supersedes it. Only short
 * transition notes ("now I will run the tests") fold into the run as narration.
 */
const MAX_SUPERSEDED_ANSWER_LENGTH = 200;

function isSubstantiveAnswer(segment: TranscriptSegment): boolean {
  return segment.kind === 'answer'
    && String(segment.message.content ?? '').trim().length > MAX_SUPERSEDED_ANSWER_LENGTH;
}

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

/**
 * Projects each visible Turn into at most one ordinary Process Run. The
 * vanguard — the newest answer segment, found by scanning from the tail —
 * remains outside as the visible prose, even while tool activity streams
 * after it; earlier segments keep their original order inside the run
 * instead of becoming a separate stage. A newer answer absorbs the vanguard
 * into the run as narration only while it is a short transition note; a
 * substantive answer stays visible.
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
    const members = vanguard
      ? turn.segments.filter((segment, index) => (
          index !== vanguardIndex && !isSubstantiveAnswer(segment)
        ))
      : turn.segments;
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
    // The live label tracks the tail: reasoning that still streams after the
    // visible vanguard prose. The vanguard renders in the transcript, so the
    // summary must not repeat it, and absorbed narration is stale and stays
    // hidden.
    const liveActivitySegment = [...members].reverse().find((segment) => (
      segment.kind === 'reasoning' && Boolean(segment.message.isStreaming)
    ));
    const attentionSegments = members.filter((segment) => segment.lifecycle === 'attention');
    const attentionKeys = new Set(attentionSegments.map((segment) => segment.id));
    const keepVisibleKeys = new Set(
      attentionSegments
        .filter((segment) => keepsVisibleWhenFolded(segment.message))
        .map((segment) => segment.id),
    );
    const toolCount = members.filter((segment) => segment.kind === 'tool').length;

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
      isActiveRun: turnIndex === turns.length - 1 && options.isProcessing,
      labelKind: toolCount > 0
        ? 'execution'
        : members.every((segment) => segment.kind === 'reasoning')
          ? 'reasoning'
          : members.every((segment) => segment.kind === 'answer')
            ? 'narration'
            : 'execution',
      narrationKeys: new Set(narrationSegments.map((segment) => segment.id)),
      activityLabel: liveActivitySegment?.message.content
        ? String(liveActivitySegment.message.content)
        : undefined,
      toolCount,
      defaultCollapsed: true,
    });
  });

  return { groups, memberDisclosureKeys };
}
