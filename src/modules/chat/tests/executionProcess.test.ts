import { describe, expect, it } from 'vitest';

import {
  deriveExecutionProcessProjection,
  isAssistantTextFocusCandidate,
} from '@/modules/chat/utils/executionProcess';
import type { ChatMessage } from '@/shared/types';

const message = (overrides: Partial<ChatMessage>): ChatMessage => ({
  type: 'assistant',
  content: '',
  timestamp: '2026-09-15T10:00:00.000Z',
  ...overrides,
});

const keyFor = (entry: ChatMessage) => String(entry.id);
const completedHistory = { isProcessing: false };

describe('execution process projection', () => {
  it('projects one process run for all ordinary segments before the final answer', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const thought = message({ id: 'thinking', content: 'checking', isThinking: true });
    const firstTool = message({ id: 'tool-1', isToolUse: true, toolName: 'Read', toolStatus: 'completed' });
    const narration = message({ id: 'narration', content: 'Now I will run the tests.' });
    const secondTool = message({ id: 'tool-2', isToolUse: true, toolName: 'Bash', toolStatus: 'completed' });
    const answer = message({ id: 'answer', content: 'final' });

    const projection = deriveExecutionProcessProjection(
      [user, thought, firstTool, narration, secondTool, answer],
      keyFor,
      { ...completedHistory, showOnlyFinalAnswer: true },
    );

    expect(projection.groups.size).toBe(1);
    const group = projection.groups.get('process:turn:message-user-u1');
    expect(group).toMatchObject({
      memberKeys: new Set(['thinking', 'tool-1', 'narration', 'tool-2']),
      narrationKeys: new Set(['narration']),
      labelKind: 'execution',
      // Settled runs carry no live activity; the label comes from labelKind.
      activity: undefined,
      toolCount: 2,
      thinkingCount: 1,
      failureCount: 0,
      defaultCollapsed: true,
    });
    expect(projection.memberDisclosureKeys.get('narration')).toBe(group?.disclosureKey);
    expect(projection.memberDisclosureKeys.get('answer')).toBeUndefined();
  });

  it('shows every assistant prose segment by default and folds only process rows', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const thought = message({ id: 'thinking', content: 'checking', isThinking: true });
    const firstTool = message({ id: 'tool-1', isToolUse: true, toolName: 'Read', toolStatus: 'completed' });
    const narration = message({ id: 'narration', content: 'Now I will run the tests.' });
    const secondTool = message({ id: 'tool-2', isToolUse: true, toolName: 'Bash', toolStatus: 'completed' });
    const answer = message({ id: 'answer', content: 'final' });

    const projection = deriveExecutionProcessProjection(
      [user, thought, firstTool, narration, secondTool, answer],
      keyFor,
      completedHistory,
    );

    expect(projection.groups.size).toBe(1);
    const group = projection.groups.get('process:turn:message-user-u1');
    expect(group).toMatchObject({
      memberKeys: new Set(['thinking', 'tool-1', 'tool-2']),
      narrationKeys: new Set(),
      labelKind: 'execution',
      toolCount: 2,
      thinkingCount: 1,
    });
    expect(projection.memberDisclosureKeys.get('narration')).toBeUndefined();
    expect(projection.memberDisclosureKeys.get('answer')).toBeUndefined();

    // A turn of prose alone has no process rows to fold, so no run is drawn.
    const proseOnly = deriveExecutionProcessProjection(
      [user, narration, answer],
      keyFor,
      completedHistory,
    );
    expect(proseOnly.groups.size).toBe(0);
  });

  it('labels reasoning-only and narration-only runs without inventing tool activity', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const thought = message({ id: 'thinking', content: 'checking', isThinking: true });
    const answer = message({ id: 'answer', content: 'final' });
    const reasoning = deriveExecutionProcessProjection(
      [user, thought, answer], keyFor, { ...completedHistory, showOnlyFinalAnswer: true },
    );
    expect(reasoning.groups.get('process:turn:message-user-u1')).toMatchObject({
      labelKind: 'reasoning',
      toolCount: 0,
    });

    const progress = message({ id: 'progress', content: 'Checkpoint complete.' });
    const narration = deriveExecutionProcessProjection(
      [user, progress, answer], keyFor, { ...completedHistory, showOnlyFinalAnswer: true },
    );
    expect(narration.groups.get('process:turn:message-user-u1')).toMatchObject({
      labelKind: 'narration',
      toolCount: 0,
    });
  });

  it('keeps a provisional tail answer visible until a newer answer absorbs it', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const provisionalAnswer = message({ id: 'progress', content: 'I will inspect the files.' });

    const provisional = deriveExecutionProcessProjection(
      [user, provisionalAnswer], keyFor, { isProcessing: true },
    );
    expect(provisional.groups.size).toBe(0);

    // Tool activity after the prose does NOT absorb it: the reader keeps
    // seeing what the assistant just said while the tools run.
    const tool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'running' });
    const duringTools = deriveExecutionProcessProjection(
      [user, provisionalAnswer, tool], keyFor, { isProcessing: true },
    );
    const duringGroup = duringTools.groups.get('process:turn:message-user-u1');
    expect(duringGroup).toMatchObject({
      memberKeys: new Set(['tool']),
      narrationKeys: new Set(),
      isActiveRun: true,
      defaultCollapsed: true,
    });
    expect(duringTools.memberDisclosureKeys.get('progress')).toBeUndefined();

    // A newer answer supersedes the prose: only then does it absorb into the
    // run as narration, and the newer answer stays visible in its place.
    const nextAnswer = message({ id: 'answer', content: 'The first file looks fine.' });
    const superseded = deriveExecutionProcessProjection(
      [user, provisionalAnswer, tool, nextAnswer], keyFor,
      { isProcessing: true, showOnlyFinalAnswer: true },
    );
    expect(superseded.groups.get('process:turn:message-user-u1')).toMatchObject({
      memberKeys: new Set(['progress', 'tool']),
      narrationKeys: new Set(['progress']),
    });
    expect(superseded.memberDisclosureKeys.get('answer')).toBeUndefined();
  });

  it('folds a long earlier answer as narration and reports it for unfolding', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const progress = message({ id: 'progress', content: 'Deletion done, compiling now.' });
    // Length no longer decides visibility: a superseded answer of any size is
    // folded, and the summary reports it so the reader knows to unfold.
    const answer = message({ id: 'answer', content: 'A'.repeat(3000) });
    const followUp = message({ id: 'follow-up', content: 'Compile passed. '.repeat(40) });

    const projection = deriveExecutionProcessProjection(
      [user, progress, answer, followUp], keyFor,
      { ...completedHistory, showOnlyFinalAnswer: true },
    );

    const group = projection.groups.get('process:turn:message-user-u1');
    expect(group?.memberKeys).toEqual(new Set(['progress', 'answer']));
    expect(group?.narrationKeys).toEqual(new Set(['progress', 'answer']));
    expect(projection.memberDisclosureKeys.get('answer')).toBe('process:turn:message-user-u1');
    expect(projection.memberDisclosureKeys.get('follow-up')).toBeUndefined();
  });

  it('keeps the last narration visible for a settled turn that ends on tool activity', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const narration = message({ id: 'narration', content: 'Running the tests now.' });
    const failedTool = message({ id: 'failed', isToolUse: true, toolName: 'Bash', toolStatus: 'error' });

    const projection = deriveExecutionProcessProjection(
      [user, narration, failedTool], keyFor, completedHistory,
    );
    expect(projection.groups.get('process:turn:message-user-u1')).toMatchObject({
      memberKeys: new Set(['failed']),
      narrationKeys: new Set(),
      attentionKeys: new Set(['failed']),
    });
    expect(projection.memberDisclosureKeys.get('narration')).toBeUndefined();
  });

  it('labels a live run as thinking while a thought is still streaming', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const narration = message({ id: 'narration', content: 'I will inspect the files.' });
    const tool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'completed' });
    const streamingThought = message({
      id: 'thinking', content: 'weighing the options', isThinking: true, isStreaming: true,
    });

    const projection = deriveExecutionProcessProjection(
      [user, narration, tool, streamingThought], keyFor, { isProcessing: true },
    );
    expect(projection.groups.get('process:turn:message-user-u1')).toMatchObject({
      activity: { kind: 'thinking' },
      isActiveRun: true,
    });
    // The narration stays visible beside the run; only the streaming thought
    // feeds the live label.
    expect(projection.memberDisclosureKeys.get('narration')).toBeUndefined();
  });

  it('labels a live run with the running tool instead of the narration', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const settledThought = message({ id: 'thinking', content: 'settled thought', isThinking: true });
    const narration = message({ id: 'narration', content: 'Now I will run the tests.' });
    const runningTool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'running' });

    const projection = deriveExecutionProcessProjection(
      [user, settledThought, narration, runningTool], keyFor, { isProcessing: true },
    );
    expect(projection.groups.get('process:turn:message-user-u1')?.activity)
      .toEqual({ kind: 'tool', subject: 'Read', detail: undefined });
    expect(projection.memberDisclosureKeys.get('narration')).toBeUndefined();
  });

  it('labels a running command with the command and its description', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const runningBash = message({
      id: 'bash', isToolUse: true, toolName: 'Bash', toolStatus: 'running',
      toolInput: JSON.stringify({ command: 'git status --short', description: 'Check status' }),
    });

    const projection = deriveExecutionProcessProjection(
      [user, runningBash], keyFor, { isProcessing: true },
    );
    expect(projection.groups.get('process:turn:message-user-u1')?.activity).toEqual({
      kind: 'command',
      subject: 'git status --short',
      detail: 'Check status',
    });
  });

  it('labels waiting cards, subagents, replies and compaction', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const tool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'completed' });
    const ask = message({
      id: 'ask', isToolUse: true, toolName: 'AskUserQuestion', toolStatus: 'running',
      toolInput: JSON.stringify({ questions: [{ header: 'Scope', question: 'Which files?' }] }),
    });
    const askProjection = deriveExecutionProcessProjection(
      [user, tool, ask], keyFor, { isProcessing: true },
    );
    expect(askProjection.groups.get('process:turn:message-user-u1')?.activity).toEqual({
      kind: 'waiting-answer',
      detail: 'Scope',
    });

    const plan = message({
      id: 'plan', isToolUse: true, toolName: 'ExitPlanMode', toolStatus: 'running',
    });
    const planProjection = deriveExecutionProcessProjection(
      [user, tool, plan], keyFor, { isProcessing: true },
    );
    expect(planProjection.groups.get('process:turn:message-user-u1')?.activity)
      .toEqual({ kind: 'waiting-confirm' });

    const agent = message({
      id: 'agent', isToolUse: true, toolName: 'Agent', toolStatus: 'running', isSubagentContainer: true,
      toolInput: JSON.stringify({ description: 'Inspect repo', subagent_type: 'Explore' }),
    });
    const agentProjection = deriveExecutionProcessProjection(
      [user, tool, agent], keyFor, { isProcessing: true },
    );
    expect(agentProjection.groups.get('process:turn:message-user-u1')?.activity).toEqual({
      kind: 'subagent',
      subject: 'Inspect repo',
    });

    const streamingAnswer = message({ id: 'answer', content: 'streaming reply', isStreaming: true });
    const replyProjection = deriveExecutionProcessProjection(
      [user, tool, streamingAnswer], keyFor, { isProcessing: true },
    );
    expect(replyProjection.groups.get('process:turn:message-user-u1')?.activity)
      .toEqual({ kind: 'replying' });

    const compacting = message({
      id: 'compact', compact: { phase: 'running' },
    });
    const compactProjection = deriveExecutionProcessProjection(
      [user, tool, compacting], keyFor, { isProcessing: true },
    );
    expect(compactProjection.groups.get('process:turn:message-user-u1')?.activity)
      .toEqual({ kind: 'compacting' });
  });

  it('counts thinking blocks and failures separately', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const firstThought = message({ id: 't1', content: 'one', isThinking: true });
    const secondThought = message({ id: 't2', content: 'two', isThinking: true });
    const failedTool = message({ id: 'failed', isToolUse: true, toolName: 'Bash', toolStatus: 'error' });
    const answer = message({ id: 'answer', content: 'final' });

    const projection = deriveExecutionProcessProjection(
      [user, firstThought, secondThought, failedTool, answer], keyFor, completedHistory,
    );
    expect(projection.groups.get('process:turn:message-user-u1')).toMatchObject({
      thinkingCount: 2,
      failureCount: 1,
      toolCount: 1,
    });
  });

  it('flags a failed tool without keeping it outside the fold', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const tool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'completed' });
    const failedTool = message({ id: 'failed', isToolUse: true, toolName: 'Bash', toolStatus: 'error' });
    const answer = message({ id: 'answer', content: 'final' });

    const projection = deriveExecutionProcessProjection(
      [user, tool, failedTool, answer], keyFor, completedHistory,
    );
    expect(projection.groups.get('process:turn:message-user-u1')).toMatchObject({
      attentionKeys: new Set(['failed']),
      // The summary reports failures, but the row itself folds.
      keepVisibleKeys: new Set(),
      hasAttention: true,
      failureCount: 1,
      defaultCollapsed: true,
    });
  });

  it('keeps a card the turn is waiting on outside a folded run', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const failedTool = message({ id: 'failed', isToolUse: true, toolName: 'Bash', toolStatus: 'error' });
    const question = message({ id: 'question', isToolUse: true, toolName: 'AskUserQuestion' });
    const answer = message({ id: 'answer', content: 'final' });

    const projection = deriveExecutionProcessProjection(
      [user, failedTool, question, answer], keyFor, completedHistory,
    );
    expect(projection.groups.get('process:turn:message-user-u1')).toMatchObject({
      attentionKeys: new Set(['failed', 'question']),
      keepVisibleKeys: new Set(['question']),
    });
  });

  it('uses a partial identity until pagination reveals the user anchor and retains it as an alias', () => {
    const tool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'completed' });
    const answer = message({ id: 'answer', content: 'final' });
    const partial = deriveExecutionProcessProjection([tool, answer], keyFor, completedHistory);
    expect(partial.groups.get('process:before:answer')).toMatchObject({
      isWindowTruncated: true,
      memberKeys: new Set(['tool']),
    });

    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const complete = deriveExecutionProcessProjection([user, tool, answer], keyFor, completedHistory);
    expect(complete.groups.get('process:turn:message-user-u1')).toMatchObject({
      isWindowTruncated: false,
      disclosureAliases: expect.arrayContaining(['process:before:answer']),
    });
  });

  it('retains the partial identity of an absorbed vanguard as an alias', () => {
    const narration = message({ id: 'narration', content: 'I will inspect the files.' });
    const tool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'running' });

    const duringTools = deriveExecutionProcessProjection(
      [narration, tool], keyFor, { isProcessing: true },
    );
    expect(duringTools.groups.get('process:before:narration')).toMatchObject({
      memberKeys: new Set(['tool']),
    });

    // Once a newer answer supersedes the narration, the run re-keys to the
    // new vanguard; the previous key must survive as an alias so an
    // interaction (e.g. user_open) made during the tools is not lost.
    const nextAnswer = message({ id: 'answer', content: 'The first file looks fine.' });
    const superseded = deriveExecutionProcessProjection(
      [narration, tool, nextAnswer], keyFor,
      { isProcessing: true, showOnlyFinalAnswer: true },
    );
    const group = superseded.groups.get('process:before:answer');
    expect(group).toMatchObject({ memberKeys: new Set(['narration', 'tool']) });
    expect(group?.disclosureAliases).toEqual(expect.arrayContaining(['process:before:narration']));
  });

  it('does not let local command stdout or compact summaries become focus', () => {
    expect(isAssistantTextFocusCandidate(message({ content: 'stdout', isLocalCommandStdout: true }))).toBe(false);
    expect(isAssistantTextFocusCandidate(message({ content: 'summary', isCompactSummary: true }))).toBe(false);
  });

  it('does not let a local command echo split the surrounding user turn', () => {
    const user = message({ id: 'u1', type: 'user', content: 'question' });
    const narration = message({ id: 'narration', content: 'checking' });
    const commandEcho = message({ id: 'command', type: 'user', content: '/model', isLocalCommand: true });
    const answer = message({ id: 'answer', content: 'final' });

    const projection = deriveExecutionProcessProjection(
      [user, narration, commandEcho, answer], keyFor,
      { ...completedHistory, showOnlyFinalAnswer: true },
    );
    expect(projection.groups.get('process:turn:message-user-u1')?.memberKeys).toEqual(
      new Set(['narration', 'command']),
    );
  });

  it('promotes a leading local command to the visible turn anchor instead of folding it away', () => {
    const command = message({ id: 'command', type: 'user', content: '/model', isLocalCommand: true });
    const thought = message({ id: 'thinking', content: 'checking', isThinking: true });
    const tool = message({ id: 'tool', isToolUse: true, toolName: 'Read', toolStatus: 'completed' });
    const answer = message({ id: 'answer', content: 'final' });

    const projection = deriveExecutionProcessProjection(
      [command, thought, tool, answer], keyFor, completedHistory,
    );
    const group = projection.groups.get('process:turn:message-user-command');
    expect(group).toBeDefined();
    // The command is the turn anchor (rendered as the user's own bubble), the
    // tool work folds into the collapsed run beneath it — the command must NOT
    // hide alongside the process members.
    expect(group?.memberKeys).toEqual(new Set(['thinking', 'tool']));
    expect(projection.memberDisclosureKeys.get('command')).toBeUndefined();
  });
});
