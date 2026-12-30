import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronDown, ChevronUp, X } from 'lucide-react';

import type { BackgroundTaskSummary, ChatMessage, Project } from '@/shared/types';
import {
  describeWorkflowAgent,
  findCurrentWorkflowAgent,
  formatTaskDuration,
  listRunningBackgroundLaunches,
  ownBackgroundTasks,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';
import { BackgroundTaskDialog } from '@/modules/chat/modals/BackgroundTaskDialog';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { parseWorkflowMeta } from '@/modules/chat/utils/workflowScriptMeta';

type BackgroundTasksStripProps = {
  /** Every loaded row of the session, not the visible window: a task launched pages ago is still running. */
  messages: ChatMessage[];
  /**
   * The session's running tasks as the activity map has them — from the
   * running-sessions poll after a reload, or the rows themselves once the
   * turn ended. A task whose launch row is on a page not loaded yet has no
   * row to draw from and is listed from here, so it can still be stopped.
   */
  tasks?: BackgroundTaskSummary[];
  selectedProject?: Project | null;
  onFileOpen?: (path: string, diffInfo?: unknown) => void;
  loadingHistory?: boolean;
  /** The session the tasks belong to, which `chat.stop-task` names; null before one exists. */
  sessionId: string | null;
  /** The chat websocket's send, for stopping a task. */
  sendMessage: (message: unknown) => void;
  /**
   * Brings a row into view. Owned by the pane's session state because the
   * row may sit outside the visible window or in an unmounted lazy row, so
   * it takes more than an element lookup to reach it.
   */
  onReveal: (message: ChatMessage) => void;
  /** Loads the rest of the transcript, for a task whose launch row is not loaded yet. */
  onLoadAll: () => void;
};

// How long "Stop all" waits for its second press before it stops asking.
const STOP_ALL_CONFIRM_MS = 4_000;
// How long "Stop all" stays off after it was sent. A stop that worked takes
// its task off the strip within a moment; tasks still listed after this long
// mean the request was dropped (no connection) or refused, and the button has
// to be there to try again.
const STOP_ALL_RETRY_MS = 10_000;

/** The one-line description the launch was given, as the card reads it. */
function readLaunchDescription(message: ChatMessage): string {
  if (message.workflow?.description) {
    return message.workflow.description;
  }
  const input = parseToolPayload(message.toolInput);
  const { description, script } = input && typeof input === 'object'
    ? (input as { description?: unknown; script?: unknown })
    : { description: undefined, script: undefined };
  if (typeof description === 'string' && description) {
    return description;
  }
  // The CLI sets a workflow's description in the script's `meta` header, not
  // in the tool input, and reports it back as the run's first summary.
  return typeof script === 'string' ? parseWorkflowMeta(script).description ?? '' : '';
}

/** What one running task's chip says: its kind, its name, and how far it has got. */
function describeTask(message: ChatMessage, t: TFunction) {
  const live = message.taskStatus;
  const name = message.toolName === 'Workflow'
    ? message.workflow?.name || live?.workflowName || ''
    : message.subagent?.description || live?.description || '';
  const kind = message.toolName === 'Workflow'
    ? t('workflow.title', 'Workflow')
    : message.toolName === 'Bash'
      ? t('workflow.backgroundCommand', 'Command')
      : message.toolName === 'Monitor'
        ? t('workflow.backgroundMonitor', 'Monitor')
        : t('workflow.backgroundAgent', 'Agent');

  // A workflow reports on each agent it spawned — "2/6 agents · audit:sidebar"
  // says how many have finished and the one it is on. Short of that, its own
  // summary, unless it merely restates the launch's description (a workflow's
  // progress opens with it) or the chip's name — that says nothing new and it
  // is long. An agent reports only what it has spent. The history-loaded agent
  // counts stand in for a workflow the live stream has not described yet.
  let agentsProgress = '';
  if (live?.agents?.length) {
    const finished = live.agents.filter((agent) => agent.state === 'done' || agent.state === 'failed').length;
    const current = findCurrentWorkflowAgent(live.agents);
    agentsProgress = t('workflow.agentsProgress', { finished, count: live.agents.length, defaultValue_one: '{{finished}}/{{count}} agent', defaultValue_other: '{{finished}}/{{count}} agents' });
    if (current) {
      agentsProgress += ` · ${describeWorkflowAgent(current)}`;
    }
  }
  const description = readLaunchDescription(message);
  const summary = live?.summary && live.summary !== description && live.summary !== name ? live.summary : '';
  const progress = agentsProgress
    || summary
    || (live?.usage ? `${live.usage.toolUses} ${live.usage.toolUses === 1 ? 'tool' : 'tools'}` : '')
    || (message.workflow && message.workflow.agentCounts.total > 0
      ? `${message.workflow.agentCounts.completed + message.workflow.agentCounts.failed}/${message.workflow.agentCounts.total}`
      : '');

  return { kind, name: name || description, progress };
}

type TaskRow = {
  id: string;
  taskId?: string;
  kind: string;
  name: string;
  progress: string;
  startedAt: number;
  hint?: string;
  open: () => void;
};

function TaskDot() {
  return <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-purple-500 motion-safe:animate-pulse dark:bg-purple-400" />;
}

function TaskLine({ row, stopTask, now }: { row: TaskRow; stopTask?: (id: string) => void; now?: number }) {
  const { t } = useTranslation();
  const { taskId } = row;
  const title = [row.kind, row.name, row.progress, row.hint].filter(Boolean).join(' · ');
  const label = (
    <>
      <TaskDot />
      <span className="shrink-0 font-medium text-foreground">{row.kind}</span>
      {row.name && <span className="min-w-0 truncate">{row.name}</span>}
      {row.progress && <span className="min-w-0 truncate">· {row.progress}</span>}
    </>
  );
  const lineClass = 'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2';
  return (
    <div className="flex h-8 min-w-0 max-w-full items-center">
      <button type="button" aria-haspopup="dialog" title={title} onClick={row.open} className={`${lineClass} hover:bg-muted hover:text-foreground`}>
        {label}
      </button>
      {now !== undefined && row.startedAt > 0 && (
        <span className="shrink-0 px-1 text-[11px] tabular-nums">{formatTaskDuration(Math.max(0, now - row.startedAt))}</span>
      )}
      {stopTask && taskId && (
        <button
          type="button"
          onClick={() => stopTask(taskId)}
          aria-label={t('workflow.stopTask', 'Stop')}
          title={t('workflow.stopTask', 'Stop')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-muted hover:text-destructive"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

type StopAllControl = {
  label: string;
  armed: boolean;
  disabled: boolean;
  onClick: () => void;
  onBlur: () => void;
};

function TaskGroup({ rows, stopTask, stopAll }: { rows: TaskRow[]; stopTask?: (id: string) => void; stopAll?: StopAllControl }) {
  const { t } = useTranslation();
  // Unmounting the group when only one task remains resets disclosure for the next batch.
  const [expanded, setExpanded] = useState(false);
  // Share one clock across all visible rows and pause it while collapsed.
  const [now, setNow] = useState(Date.now);
  // Poll snapshots carry start times only. Remember which task last reported new progress.
  const previous = useRef(new Map<string, string>());
  // Keep the most recently updated task in the collapsed preview.
  const [activeId, setActiveId] = useState<string>();
  const latest = rows.reduce((a, b) => a.startedAt > b.startedAt ? a : b);
  useEffect(() => {
    const changed = rows.filter(row => previous.current.has(row.id) && previous.current.get(row.id) !== row.progress);
    if (changed.length) setActiveId(changed[changed.length - 1].id);
    else if (!previous.current.has(latest.id)) setActiveId(latest.id);
    previous.current = new Map(rows.map(row => [row.id, row.progress]));
  }, [rows, latest]);

  useEffect(() => {
    if (!expanded) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expanded]);

  const active = rows.find(row => row.id === activeId) ?? latest;
  return (
    <>
      <div className="flex h-8 min-w-0 items-center">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            setNow(Date.now());
            setExpanded(!expanded);
          }}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 hover:bg-muted"
        >
          <TaskDot />
          <span className="shrink-0 font-medium text-foreground">{t('workflow.backgroundTasks')} · {rows.length}</span>
          {!expanded && <span className="min-w-0 truncate">{active.name || active.progress || active.kind}</span>}
          {expanded ? <ChevronDown className="ml-auto h-4 w-4 shrink-0" /> : <ChevronUp className="ml-auto h-4 w-4 shrink-0" />}
        </button>
        {stopAll && (
          <button
            type="button"
            onClick={stopAll.onClick}
            onBlur={stopAll.onBlur}
            disabled={stopAll.disabled}
            className={`h-8 shrink-0 rounded-lg px-2 font-medium disabled:cursor-not-allowed disabled:opacity-50 ${stopAll.armed
              ? 'bg-destructive text-destructive-foreground'
              : 'hover:bg-muted hover:text-destructive'}`}
          >
            {stopAll.label}
          </button>
        )}
      </div>
      {expanded && (
        <div className="max-h-24 overflow-y-auto overscroll-contain">
          {rows.map(row => (
            <TaskLine key={row.id} row={row} now={now} stopTask={stopTask} />
          ))}
        </div>
      )}
    </>
  );
}

/** ChatInterface places running commands, workflows and agents in ChatComposer independently of the turn. */
export const BackgroundTasksStrip = memo(({
  messages, tasks, sessionId, sendMessage, onReveal, onLoadAll, selectedProject, onFileOpen, loadingHistory,
}: BackgroundTasksStripProps) => {
  const { t } = useTranslation();
  // Resolve the selected launch against each update so the dialog follows progress and completion.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedMessage = selectedId
    ? messages.find(message => message.isToolUse && message.toolId === selectedId)
    : undefined;
  const selectedTask = selectedId ? tasks?.find(task => task.toolUseId === selectedId) : undefined;
  const running = listRunningBackgroundLaunches(messages);
  // A loaded row that has a word on its task — settled or not — is the word;
  // a task whose row is not loaded, or is loaded without one (a backgrounded
  // command's launch row from history says nothing until the poll does), is
  // drawn from the map.
  const settledToolIds = new Set(
    messages.filter((message) => readBackgroundTaskStatus(message) !== undefined).map((message) => message.toolId),
  );
  const fromMap = ownBackgroundTasks(tasks ?? []).filter((task) => !settledToolIds.has(task.toolUseId));

  // Every task the strip can stop: the ones with a ✕ of their own. Each once,
  // since a resumed agent names its task on more than one running row.
  const stoppableTaskIds = sessionId
    ? [...new Set([
      ...running.map((message) => readBackgroundTaskId(message)).filter((taskId): taskId is string => Boolean(taskId)),
      ...fromMap.map((task) => task.taskId),
    ])]
    : [];
  // Names the set, not the order it is drawn in: loading a task's row moves
  // its chip to the front, and that is still the same set of tasks.
  const stoppableKey = [...stoppableTaskIds].sort().join('|');

  // "Stop all" ends work that cannot be brought back, so its first press only
  // asks. Holds the set of tasks the question was asked about: a set that has
  // changed since is a different question, and the button asks again.
  const [armedFor, setArmedFor] = useState<string | null>(null);
  // The set of tasks "Stop all" was last sent for. Until one of them is gone,
  // or STOP_ALL_RETRY_MS has passed, the button stays off, so a second press
  // cannot stop a task twice and come back as an error for work that is
  // already ending.
  const [stopSentFor, setStopSentFor] = useState<string | null>(null);
  const isArmed = armedFor === stoppableKey;

  // Nothing tells the strip that a stop was dropped or refused; the tasks
  // just stay. The button comes back after a while so it can be tried again.
  useEffect(() => {
    if (stopSentFor === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setStopSentFor(null), STOP_ALL_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [stopSentFor]);

  // A question nobody answers goes away instead of waiting for a stray click.
  useEffect(() => {
    if (armedFor === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setArmedFor(null), STOP_ALL_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [armedFor]);

  if (!selectedMessage && !selectedTask && running.length === 0 && fromMap.length === 0) {
    return null;
  }

  const rows: TaskRow[] = running.map(message => ({
    ...describeTask(message, t),
    id: message.toolId,
    taskId: readBackgroundTaskId(message),
    startedAt: new Date(message.timestamp).getTime(),
    open: () => setSelectedId(message.toolId),
  }));
  for (const task of fromMap) {
    rows.push({
      id: task.toolUseId,
      taskId: task.taskId,
      startedAt: task.startedAt,
      kind: task.taskType === 'local_workflow'
        ? t('workflow.title', 'Workflow')
        : task.taskType === 'local_bash'
          ? t('workflow.backgroundCommand', 'Command')
          : t('workflow.backgroundAgent', 'Agent'),
      name: task.workflowName ?? task.description,
      progress: '',
      hint: task.nested
        ? t('workflow.taskOfAgent', "Launched by one of this session's agents")
        : t('workflow.taskRowNotLoaded', 'Launched earlier in this conversation; click to load it'),
      open: () => {
        setSelectedId(task.toolUseId);
        if (!task.nested && !messages.some(message => message.isToolUse && message.toolId === task.toolUseId)) {
          onLoadAll();
        }
      },
    });
  }

  const stopTask = sessionId ? (taskId: string) => sendMessage({ type: 'chat.stop-task', sessionId, taskId }) : undefined;
  const stopAll = () => {
    if (!isArmed) {
      setArmedFor(stoppableKey);
      return;
    }
    if (sessionId) {
      for (const taskId of stoppableTaskIds) {
        sendMessage({ type: 'chat.stop-task', sessionId, taskId });
      }
    }
    setArmedFor(null);
    setStopSentFor(stoppableKey);
  };
  const stopAllControl: StopAllControl | undefined = stoppableTaskIds.length > 1
    ? {
      label: isArmed
        ? t('workflow.stopAllTasksConfirm', { count: stoppableTaskIds.length, defaultValue: 'Stop all {{count}}?' })
        : t('workflow.stopAllTasks', 'Stop all'),
      armed: isArmed,
      disabled: stopSentFor === stoppableKey,
      onClick: stopAll,
      onBlur: () => setArmedFor(null),
    }
    : undefined;
  return (
    <>
      {rows.length > 0 && (
        <div
          role="group"
          aria-label={t('workflow.backgroundTasks', 'Background tasks')}
          className="mb-1 min-w-0 rounded-xl bg-card text-xs text-muted-foreground"
        >
          {rows.length === 1 ? (
            <TaskLine row={rows[0]} stopTask={stopTask} />
          ) : (
            <TaskGroup rows={rows} stopTask={stopTask} stopAll={stopAllControl} />
          )}
        </div>
      )}
      {(selectedMessage || selectedTask) && (
        <BackgroundTaskDialog
          sessionId={sessionId}
          message={selectedMessage}
          task={selectedTask}
          selectedProject={selectedProject}
          onFileOpen={onFileOpen}
          loadingHistory={loadingHistory}
          onClose={() => setSelectedId(null)}
          onReveal={onReveal}
        />
      )}
    </>
  );
});
BackgroundTasksStrip.displayName = 'BackgroundTasksStrip';
