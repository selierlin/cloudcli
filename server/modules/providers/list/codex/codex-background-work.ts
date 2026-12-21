import type { BackgroundTaskSummary } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/**
 * Tracks the background work a Codex app-server thread leaves running after
 * its turn ends: subagents (child threads) and command executions that are
 * still `inProgress` when their turn completes.
 *
 * Codex's app-server does not publish Claude-style `task_started` /
 * `task_notification` frames. The work is observable from ordinary turn and
 * item lifecycles instead:
 * - a child thread's `turn/started` … `turn/completed` is one subagent run;
 * - `collabAgentToolCall` and `subAgentActivity` items name and label child
 *   threads (the spawn call's id is the tool card the client can scroll to);
 * - a `commandExecution` item that is still `inProgress` at `turn/completed`
 *   survives the turn as background shell work, carrying `processId` when the
 *   build reports one;
 * - `thread/closed` settles both for a thread that went away without a final
 *   turn verdict.
 *
 * `observe()` must be fed every notification on the connection, including
 * child-thread frames the transcript renderer filters out. It returns
 * `task_status`-shaped changes the runtime publishes to the client.
 *
 * Consumed by `codex-runtime.provider.ts` and the Codex background-work tests.
 */

const MAX_AGENT_META = 128;
const MAX_SETTLED_COMMANDS = 256;
const MAX_LIVE_COMMANDS = 256;
const MAX_DESCRIPTION_CHARS = 120;

/** One `task_status` update for a background task. */
export type CodexBackgroundWorkChange = {
  event: 'started' | 'updated' | 'notification';
  status: 'running' | 'completed' | 'failed' | 'stopped';
  task: BackgroundTaskSummary;
};

/** Where a stop request goes: a child turn interrupt or a background command. */
export type CodexBackgroundStopTarget =
  | { kind: 'agent'; taskId: string; threadId: string; turnId: string | null }
  | { kind: 'command'; taskId: string; threadId: string; itemId: string; processId: string | null };

type AgentMeta = {
  toolUseId: string;
  description: string;
  spawnerThreadId: string | null;
  nested: boolean;
};

type ActiveAgent = {
  task: BackgroundTaskSummary;
  turnId: string | null;
};

type LiveCommand = {
  key: string;
  threadId: string;
  itemId: string;
  turnId: string | null;
  task: BackgroundTaskSummary;
  processId: string | null;
  backgrounded: boolean;
};

/** `processId` is a string on some builds and a number on others. */
const readProcessId = (value: unknown): string | null => {
  const text = readOptionalString(value);
  if (text) {
    return text;
  }
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? String(value) : null;
};

const readTurnIdFrom = (params: Record<string, unknown>): string | null => {
  const direct = readOptionalString(params.turnId);
  if (direct) {
    return direct;
  }
  const turn = readObjectRecord(params.turn);
  return readOptionalString(turn?.id) ?? null;
};

const readTurnStatus = (params: Record<string, unknown>): string | null => {
  const turn = readObjectRecord(params.turn);
  return readOptionalString(turn?.status) ?? null;
};

/** One line of a command/prompt, bounded for the task strip. */
function clipDescription(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim().split('\n')[0]?.trim() : '';
  if (!text) {
    return fallback;
  }
  return text.length > MAX_DESCRIPTION_CHARS ? `${text.slice(0, MAX_DESCRIPTION_CHARS - 1)}…` : text;
}

function commandExitFailed(item: Record<string, unknown>): boolean {
  return item.status === 'failed'
    || item.status === 'declined'
    || (typeof item.exitCode === 'number' && item.exitCode !== 0);
}

/** Tracks one connection's background work; one instance per run. */
export class CodexBackgroundWorkTracker {
  private readonly agentMeta = new Map<string, AgentMeta>();
  private readonly activeAgents = new Map<string, ActiveAgent>();
  private readonly commands = new Map<string, LiveCommand>();
  private readonly settledCommands = new Set<string>();

  constructor(readonly primaryThreadId: string) {}

  /** Feeds one notification (any thread) and returns the task updates it caused. */
  observe(method: string, rawParams: unknown): CodexBackgroundWorkChange[] {
    const params = readObjectRecord(rawParams) ?? {};
    const item = readObjectRecord(params.item);
    const threadId = readOptionalString(params.threadId)
      ?? readOptionalString(item?.threadId)
      ?? this.primaryThreadId;

    switch (method) {
      case 'turn/started': {
        const turnId = readTurnIdFrom(params);
        if (threadId === this.primaryThreadId) {
          return [];
        }
        return this.startAgentTurn(threadId, turnId);
      }

      case 'turn/completed': {
        const turnId = readTurnIdFrom(params);
        const status = readTurnStatus(params);
        const changes: CodexBackgroundWorkChange[] = [];
        this.backgroundCommands(threadId, turnId, changes);
        if (threadId !== this.primaryThreadId) {
          const active = this.activeAgents.get(threadId);
          if (active && (!turnId || !active.turnId || active.turnId === turnId)) {
            this.activeAgents.delete(threadId);
            changes.push({
              event: 'notification',
              status: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'stopped',
              task: active.task,
            });
          }
        }
        return changes;
      }

      case 'thread/closed': {
        if (!threadId || threadId === this.primaryThreadId) {
          return [];
        }
        const changes: CodexBackgroundWorkChange[] = [];
        this.endThreadCommands(threadId, changes);
        const active = this.activeAgents.get(threadId);
        if (active) {
          this.activeAgents.delete(threadId);
          changes.push({ event: 'notification', status: 'stopped', task: active.task });
        }
        return changes;
      }

      case 'item/started':
      case 'item/completed': {
        if (!item) {
          return [];
        }
        if (item.type === 'commandExecution') {
          return this.observeCommandItem(method, threadId, params, item);
        }
        if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
          return this.observeAgentAnnouncement(threadId, item);
        }
        return [];
      }

      default:
        return [];
    }
  }

  /** Outstanding tasks for the running-sessions list and the UI strip. */
  tasks(): BackgroundTaskSummary[] {
    const tasks: BackgroundTaskSummary[] = [];
    for (const active of this.activeAgents.values()) {
      tasks.push(active.task);
    }
    for (const command of this.commands.values()) {
      if (command.backgrounded) {
        tasks.push(command.task);
      }
    }
    return tasks;
  }

  hasOutstanding(): boolean {
    if (this.activeAgents.size > 0) {
      return true;
    }
    for (const command of this.commands.values()) {
      if (command.backgrounded) {
        return true;
      }
    }
    return false;
  }

  has(taskId: string): boolean {
    for (const active of this.activeAgents.values()) {
      if (active.task.taskId === taskId) {
        return true;
      }
    }
    for (const command of this.commands.values()) {
      if (command.backgrounded && command.task.taskId === taskId) {
        return true;
      }
    }
    return false;
  }

  /** Addresses one active task for a stop request, or null when it is not tracked. */
  getStopTarget(taskId: string): CodexBackgroundStopTarget | null {
    for (const [threadId, active] of this.activeAgents) {
      if (active.task.taskId === taskId) {
        return { kind: 'agent', taskId, threadId, turnId: active.turnId };
      }
    }
    for (const command of this.commands.values()) {
      if (command.backgrounded && command.task.taskId === taskId) {
        return {
          kind: 'command',
          taskId,
          threadId: command.threadId,
          itemId: command.itemId,
          processId: command.processId,
        };
      }
    }
    return null;
  }

  /** Settles every outstanding task (connection exited, abort, supersede). */
  settleAll(status: 'completed' | 'failed' | 'stopped'): CodexBackgroundWorkChange[] {
    const changes: CodexBackgroundWorkChange[] = [];
    for (const active of this.activeAgents.values()) {
      changes.push({ event: 'notification', status, task: active.task });
    }
    this.activeAgents.clear();
    for (const [key, command] of this.commands) {
      if (command.backgrounded) {
        changes.push({ event: 'notification', status, task: command.task });
      }
      this.rememberSettledCommand(key);
    }
    this.commands.clear();
    return changes;
  }

  /** Marks a task settled locally when the stop path proved its process gone. */
  settleTask(taskId: string, status: 'completed' | 'failed' | 'stopped'): CodexBackgroundWorkChange | null {
    for (const [threadId, active] of this.activeAgents) {
      if (active.task.taskId === taskId) {
        this.activeAgents.delete(threadId);
        return { event: 'notification', status, task: active.task };
      }
    }
    for (const [key, command] of this.commands) {
      if (command.backgrounded && command.task.taskId === taskId) {
        this.commands.delete(key);
        this.rememberSettledCommand(key);
        return { event: 'notification', status, task: command.task };
      }
    }
    return null;
  }

  private registerAgentMeta(
    threadId: string,
    patch: { toolUseId?: string; description?: string; spawnerThreadId?: string | null },
  ): CodexBackgroundWorkChange[] {
    if (!threadId || threadId === this.primaryThreadId) {
      return [];
    }
    const existing = this.agentMeta.get(threadId);
    const spawner = existing?.spawnerThreadId ?? patch.spawnerThreadId ?? null;
    const meta: AgentMeta = {
      toolUseId: existing?.toolUseId ?? patch.toolUseId ?? threadId,
      description: existing?.description ?? patch.description ?? 'Codex subagent',
      spawnerThreadId: spawner,
      nested: existing?.nested ?? Boolean(spawner && spawner !== this.primaryThreadId),
    };
    if (existing) {
      this.agentMeta.delete(threadId);
    }
    this.agentMeta.set(threadId, meta);
    while (this.agentMeta.size > MAX_AGENT_META) {
      const oldest = this.agentMeta.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.agentMeta.delete(oldest);
    }

    // A label/tool card that arrives after the child's turn started updates
    // the live task so the strip can scroll to the right call.
    const active = this.activeAgents.get(threadId);
    if (active) {
      const changed = active.task.toolUseId !== meta.toolUseId
        || active.task.description !== meta.description
        || Boolean(active.task.nested) !== meta.nested;
      if (changed) {
        active.task = {
          ...active.task,
          toolUseId: meta.toolUseId,
          description: meta.description,
          ...(meta.nested ? { nested: true } : {}),
        };
        return [{ event: 'updated', status: 'running', task: active.task }];
      }
    }
    return [];
  }

  private startAgentTurn(threadId: string, turnId: string | null): CodexBackgroundWorkChange[] {
    const active = this.activeAgents.get(threadId);
    if (active) {
      if (turnId) {
        active.turnId = turnId;
      }
      return [];
    }
    const meta = this.agentMeta.get(threadId) ?? {
      toolUseId: threadId,
      description: 'Codex subagent',
      spawnerThreadId: null,
      nested: false,
    };
    const task: BackgroundTaskSummary = {
      taskId: `codex-agent:${threadId}`,
      toolUseId: meta.toolUseId,
      taskType: 'local_agent',
      description: meta.description,
      startedAt: Date.now(),
      ...(meta.nested ? { nested: true } : {}),
    };
    this.activeAgents.set(threadId, { task, turnId });
    return [{ event: 'started', status: 'running', task }];
  }

  private observeAgentAnnouncement(
    threadId: string,
    item: Record<string, unknown>,
  ): CodexBackgroundWorkChange[] {
    if (item.type === 'collabAgentToolCall') {
      const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
      const spawner = readOptionalString(item.senderThreadId) ?? threadId;
      const toolUseId = readOptionalString(item.id) ?? undefined;
      const description = typeof item.prompt === 'string'
        ? clipDescription(item.prompt, spawner === this.primaryThreadId ? 'Codex subagent' : 'Nested Codex subagent')
        : undefined;
      const changes: CodexBackgroundWorkChange[] = [];
      for (const receiver of receivers) {
        if (typeof receiver !== 'string') {
          continue;
        }
        changes.push(...this.registerAgentMeta(receiver, {
          toolUseId,
          description,
          spawnerThreadId: spawner,
        }));
      }
      return changes;
    }
    if (item.type === 'subAgentActivity') {
      // Announcements travel as items; child turn frames own the execution
      // state. The activity still supplies a label/path for a spawn whose
      // collab call was compacted out.
      const agentThreadId = readOptionalString(item.agentThreadId);
      if (!agentThreadId || agentThreadId === this.primaryThreadId) {
        return [];
      }
      const path = readOptionalString(item.agentPath) ?? '';
      const label = path.split('/').filter(Boolean).at(-1);
      return this.registerAgentMeta(agentThreadId, {
        description: label ? clipDescription(label, 'Codex subagent') : undefined,
      });
    }
    return [];
  }

  private observeCommandItem(
    method: 'item/started' | 'item/completed',
    threadId: string,
    params: Record<string, unknown>,
    item: Record<string, unknown>,
  ): CodexBackgroundWorkChange[] {
    const itemId = readOptionalString(item.id);
    if (!itemId || item.source === 'unifiedExecInteraction') {
      return [];
    }
    const key = `${threadId}\u0000${itemId}`;
    if (method === 'item/started') {
      if (this.commands.has(key) || this.settledCommands.has(key)) {
        return [];
      }
      if (item.status !== undefined && item.status !== 'inProgress') {
        return [];
      }
      const primary = threadId === this.primaryThreadId;
      const taskId = primary
        ? `codex-primary-command:${itemId}`
        : `codex-command:thread:${encodeURIComponent(threadId)}:${encodeURIComponent(itemId)}`;
      const task: BackgroundTaskSummary = {
        taskId,
        toolUseId: itemId,
        taskType: 'local_bash',
        description: clipDescription(item.command, 'Codex command'),
        startedAt: Date.now(),
        ...(primary ? {} : { nested: true }),
      };
      this.commands.set(key, {
        key,
        threadId,
        itemId,
        turnId: readOptionalString(params.turnId) ?? null,
        task,
        processId: readProcessId(item.processId),
        backgrounded: false,
      });
      while (this.commands.size > MAX_LIVE_COMMANDS) {
        const oldest = this.commands.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.commands.delete(oldest);
      }
      return [];
    }

    const command = this.commands.get(key);
    this.rememberSettledCommand(key);
    if (!command) {
      return [];
    }
    this.commands.delete(key);
    if (!command.backgrounded) {
      return [];
    }
    return [{
      event: 'notification',
      status: commandExitFailed(item) ? 'failed' : 'completed',
      task: command.task,
    }];
  }

  private backgroundCommands(threadId: string, turnId: string | null, changes: CodexBackgroundWorkChange[]): void {
    for (const command of this.commands.values()) {
      if (command.threadId !== threadId || command.backgrounded) {
        continue;
      }
      if (turnId && command.turnId && command.turnId !== turnId) {
        continue;
      }
      command.backgrounded = true;
      changes.push({ event: 'started', status: 'running', task: command.task });
    }
  }

  private endThreadCommands(threadId: string, changes: CodexBackgroundWorkChange[]): void {
    for (const [key, command] of this.commands) {
      if (command.threadId !== threadId) {
        continue;
      }
      this.commands.delete(key);
      this.rememberSettledCommand(key);
      if (command.backgrounded) {
        changes.push({ event: 'notification', status: 'stopped', task: command.task });
      }
    }
  }

  private rememberSettledCommand(key: string): void {
    this.settledCommands.add(key);
    while (this.settledCommands.size > MAX_SETTLED_COMMANDS) {
      const oldest = this.settledCommands.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.settledCommands.delete(oldest);
    }
  }
}
