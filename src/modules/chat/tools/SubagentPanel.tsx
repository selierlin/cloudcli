import { memo, useEffect, useMemo, useState } from 'react';
import { Bot, Brain, ChevronRight, CircleAlert, CircleCheck, CircleDashed, MessageSquareText } from 'lucide-react';

import type { DiffLine, LiveTaskStatus, Project, SubagentActivity, SubagentInfo, ToolResult } from '@/shared/types';
import { cn } from '@/shared/utils';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { ExportDisclosure } from '@/modules/chat/tools/ExportDisclosure';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';
import { resolveBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';

type SubagentPanelProps = {
  defaultOpen?: boolean;
  /** Raw tool input of the call that spawned the agent, used for the prompt. */
  toolInput: unknown;
  toolResult?: ToolResult | null;
  subagent?: SubagentInfo;
  /** The latest live word on a background agent, from the run's task events. */
  taskStatus?: LiveTaskStatus;
  activity?: SubagentActivity[];
  startTimestamp?: string | number | Date;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
};

function timestampMs(timestamp: string | number | Date | undefined): number | undefined {
  if (timestamp === undefined) return undefined;
  const value = new Date(timestamp).getTime();
  return Number.isFinite(value) ? value : undefined;
}

function summarizeCurrentActivity(activity: SubagentActivity | undefined): string {
  if (!activity) return '';
  if (activity.kind === 'thinking') return 'Thinking';
  if (activity.kind === 'text') return String(activity.content || '').trim().split('\n')[0] || 'Responding';
  const input = parseToolInput(activity.toolInput);
  const detail = String(input.command || input.file_path || input.path || '').trim();
  return detail ? `${activity.toolName || 'Tool'} / ${detail}` : activity.toolName || 'Tool';
}

/**
 * How many timeline entries are drawn before the "show more" step. A single
 * entry can expand into a diff viewer, so an agent with a long run would
 * otherwise mount hundreds of tool renderers the moment it is opened.
 */
const INITIALLY_RENDERED_ACTIVITIES = 25;

function parseToolInput(toolInput: unknown): Record<string, unknown> {
  if (typeof toolInput !== 'string') {
    return (toolInput as Record<string, unknown>) || {};
  }
  try {
    return JSON.parse(toolInput) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Unwraps the block-array shape agent results sometimes arrive in
 * (`[{ type: 'text', text }]`) so the answer renders as markdown rather than
 * as JSON.
 */
function readResultText(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .filter((part) => typeof part === 'object' && part !== null && (part as { type?: string }).type === 'text')
      .map((part) => String((part as { text?: string }).text ?? ''))
      .join('\n\n');
  }

  // Indented like the other result serializers: a structured agent result must
  // not arrive as one unreadable line.
  const text = typeof content === 'string' ? content : content == null ? '' : JSON.stringify(content, null, 2);
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      return readResultText(JSON.parse(trimmed));
    } catch {
      return text;
    }
  }
  return text;
}

const STATUS_STYLES: Record<SubagentInfo['status'], string> = {
  running: 'text-purple-600 dark:text-purple-300',
  completed: 'text-muted-foreground',
  failed: 'text-red-600 dark:text-red-400',
  stopped: 'text-muted-foreground/70',
};

/** One prose or reasoning entry from the agent's own narration. */
const SubagentNote = memo(({ activity }: { activity: SubagentActivity }) => {
  const isThinking = activity.kind === 'thinking';
  const Icon = isThinking ? Brain : MessageSquareText;

  return (
    <div className="flex gap-2 py-1">
      <Icon className={cn('mt-0.5 h-3 w-3 flex-shrink-0', isThinking ? 'text-muted-foreground/50' : 'text-muted-foreground/70')} />
      <div
        className={cn(
          'min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-relaxed',
          isThinking ? 'italic text-muted-foreground/70' : 'text-muted-foreground',
        )}
      >
        {activity.content}
      </div>
    </div>
  );
});
SubagentNote.displayName = 'SubagentNote';

/**
 * Rendered by chat's MessageComponent and BackgroundTaskDialog for any tool call that spawned a
 * subagent — Claude's `Agent`/`Task` and Codex's `spawn_agent` both normalize
 * to the same shape, so both render through this one panel.
 *
 * The timeline is mounted only while the panel is open. The shared Collapsible
 * keeps its children mounted when closed, which for an agent that ran a
 * hundred tools would mean a hundred tool renderers on a collapsed row.
 */
export const SubagentPanel = memo(({
  defaultOpen = false,
  toolInput,
  toolResult,
  subagent,
  taskStatus,
  activity,
  startTimestamp,
  onFileOpen,
  createDiff,
  selectedProject,
}: SubagentPanelProps) => {
  // Collapsed by default: an agent is a summary of work, and its detail is
  // only wanted on demand.
  const isExporting = useIsExportingTranscript();
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const showTimeline = isOpen || isExporting;
  // Raised by the "show more" step so a long run can be inspected in full
  // without paying for it up front.
  const [renderLimit, setRenderLimit] = useState(INITIALLY_RENDERED_ACTIVITIES);
  const effectiveRenderLimit = isExporting ? Number.POSITIVE_INFINITY : renderLimit;

  const parsedInput = useMemo(() => parseToolInput(toolInput), [toolInput]);
  const resultText = useMemo(() => readResultText(toolResult?.content), [toolResult?.content]);

  const entries = activity ?? [];
  // A background agent's tool result is only its launch acknowledgement — the
  // real answer arrives later as a task notification — so its arrival says
  // nothing about whether the agent finished. Treating it as an outcome marked
  // every background agent `completed` a second after it launched, which is
  // where the spinner went. Until the server reports one on `subagent` or the
  // live stream's task events say otherwise, an async launch is still
  // outstanding.
  const isAsyncAgentLaunch = Boolean(
    (toolResult?.toolUseResult as { isAsync?: boolean } | undefined)?.isAsync,
  );
  const status = resolveBackgroundTaskStatus(subagent?.status, taskStatus?.status)
    ?? (toolResult && !isAsyncAgentLaunch ? 'completed' : 'running');
  const toolCount = entries.filter((entry) => entry.kind === 'tool').length;
  const stepCount = subagent?.activityCount ?? entries.length;
  const currentActivity = summarizeCurrentActivity(entries.at(-1));
  const startedAtMs = timestampMs(startTimestamp);
  // Updates only the mounted running subagent's compact elapsed label.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (status !== 'running' || startedAtMs === undefined) return undefined;
    const interval = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [startedAtMs, status]);
  const runningSeconds = startedAtMs === undefined
    ? undefined
    : Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const untransmittedCount = Math.max(0, (subagent?.activityCount ?? entries.length) - entries.length);
  const visibleEntries = entries.slice(0, effectiveRenderLimit);
  const hiddenCount = entries.length - visibleEntries.length;
  // Claude names its agent presets (Explore, Plan); Codex has none, so the
  // neutral label carries and the assigned nickname shows alongside it.
  const label = subagent?.type ?? String(parsedInput.subagent_type ?? '');
  const nickname = subagent?.name && subagent.name !== subagent.type ? subagent.name : '';
  const description = subagent?.description ?? String(parsedInput.description ?? '');
  const prompt = String(parsedInput.prompt ?? '');

  const summaryContent = (
    <>
      <ChevronRight className={cn('h-3 w-3 flex-shrink-0 transition-transform duration-150', isExporting ? 'chat-export-details-chevron' : isOpen && 'rotate-90')} />
      <Bot className="h-3.5 w-3.5 flex-shrink-0 text-purple-500 dark:text-purple-400" />
      <span className="flex-shrink-0 font-medium text-foreground">{label || 'Agent'}</span>
      {description && (
        <>
          <span className="flex-shrink-0 text-[10px] text-muted-foreground/40">/</span>
          <span className="min-w-0 flex-1 truncate">{description}</span>
        </>
      )}
      {nickname && (
        <span className="flex-shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground/70">{nickname}</span>
      )}
      <span className={cn('ml-auto flex flex-shrink-0 items-center gap-1 text-[11px]', STATUS_STYLES[status])}>
        {status === 'running' ? (
          <>
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
            Running{runningSeconds !== undefined ? ` · ${runningSeconds}s` : ''}{stepCount > 0 ? ` · ${stepCount} steps` : ''}
          </>
        ) : status === 'failed' ? (
          <>
            <CircleAlert className="h-3 w-3" />
            failed
          </>
        ) : status === 'stopped' ? (
          // Neither a spinner nor a check mark: the agent never reported and
          // the process it ran in is gone, so there is no outcome to draw.
          <span title="The run ended before this agent reported back" className="flex items-center gap-1">
            <CircleDashed className="h-3 w-3" />
            no result
          </span>
        ) : (
          <>
            <CircleCheck className="h-3 w-3" />
            {stepCount > 0
              ? `Completed · ${stepCount} steps${toolCount > 0 ? ` · ${toolCount} tools` : ''}`
              : 'done'}
          </>
        )}
      </span>
    </>
  );
  const bodyContent = (
    <div className="mt-1.5 space-y-2 pl-[18px]">
      {subagent?.model && (
        <div className="text-[10px] uppercase tracking-wide text-muted-foreground/50">{subagent.model}</div>
      )}

      {prompt && (
        <div className="rounded border border-border/40 bg-muted/40 p-2 text-xs text-muted-foreground">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">Task</div>
          <div className={cn('whitespace-pre-wrap break-words', !defaultOpen && 'line-clamp-6')}>{prompt}</div>
        </div>
      )}

      {visibleEntries.length > 0 && (
        <div className="border-l border-border/60 pl-2">
          {visibleEntries.map((entry, index) => (
            entry.kind === 'tool' ? (
              // Rendered through the same router the main thread uses, so a
              // subagent's shell command or diff looks exactly like one the
              // top-level agent ran.
              <ToolRenderer
                key={entry.toolId ?? `activity-${index}`}
                toolName={entry.toolName || 'UnknownTool'}
                toolInput={entry.toolInput}
                toolResult={entry.toolResult}
                toolId={entry.toolId}
                mode="input"
                onFileOpen={onFileOpen}
                createDiff={createDiff}
                selectedProject={selectedProject}
                startTimestamp={entry.timestamp}
              />
            ) : (
              <SubagentNote key={`activity-${index}`} activity={entry} />
            )
          ))}
        </div>
      )}

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setRenderLimit((previous) => previous + INITIALLY_RENDERED_ACTIVITIES * 4)}
          className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          Show {hiddenCount} more {hiddenCount === 1 ? 'step' : 'steps'}
        </button>
      )}

      {untransmittedCount > 0 && hiddenCount === 0 && (
        <div className="text-[11px] text-muted-foreground/60">
          {untransmittedCount} earlier {untransmittedCount === 1 ? 'step is' : 'steps are'} not included
        </div>
      )}

      {resultText && (
        <div className="rounded border border-border/40 bg-muted/30 p-2">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">Result</div>
          <MarkdownContent content={resultText} breaks className="prose prose-sm max-w-none dark:prose-invert" />
        </div>
      )}
    </div>
  );

  // A static render cannot run the toggle above, so the export wraps the same
  // header and body in a native disclosure. It starts folded like every other
  // process surface: the reader expands the run, then this panel.
  if (isExporting) {
    return (
      <div className="my-1 border-l-2 border-l-purple-500 py-0.5 pl-3 dark:border-l-purple-400">
        <ExportDisclosure
          summaryClassName="flex w-full select-none items-center gap-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
          summary={summaryContent}
        >
          {bodyContent}
        </ExportDisclosure>
      </div>
    );
  }

  return (
    <div className="my-1 border-l-2 border-l-purple-500 py-0.5 pl-3 dark:border-l-purple-400">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((previous) => !previous)}
        className="flex w-full select-none items-center gap-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        {summaryContent}
      </button>

      {!showTimeline && currentActivity && (
        <div className="truncate pl-[18px] pr-2 text-[11px] text-muted-foreground/70">
          {currentActivity}
        </div>
      )}

      {!showTimeline && status === 'failed' && resultText && (
        <div className="mt-1 line-clamp-2 whitespace-pre-wrap break-words pl-[18px] pr-2 text-[11px] text-red-600 dark:text-red-400">
          {resultText}
        </div>
      )}

      {showTimeline && bodyContent}
    </div>
  );
});
SubagentPanel.displayName = 'SubagentPanel';
