import { useId, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, X } from 'lucide-react';

import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { SubagentPanel } from '@/modules/chat/tools/SubagentPanel';
import { WorkflowPanel } from '@/modules/chat/tools/WorkflowPanel';
import { readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';
import { createCachedDiffCalculator, parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import type { BackgroundTaskSummary, ChatMessage, Project } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';

type BackgroundTaskDialogProps = {
  sessionId: string | null;
  message?: ChatMessage;
  task?: BackgroundTaskSummary;
  selectedProject?: Project | null;
  onFileOpen?: (path: string, diffInfo?: unknown) => void;
  loadingHistory?: boolean;
  onClose: () => void;
  onReveal: (message: ChatMessage) => void;
};

function displayContent(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(displayContent).join('\n');
  if (typeof value === 'object' && 'text' in value && typeof value.text === 'string') return value.text;
  return JSON.stringify(value, null, 2);
}

/** Used by chat's BackgroundTasksStrip to inspect a task without moving the transcript. */
export function BackgroundTaskDialog({
  sessionId, message, task, selectedProject, onFileOpen, loadingHistory, onClose, onReveal,
}: BackgroundTaskDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const createDiff = useMemo(() => createCachedDiffCalculator(), []);
  const session = useMemo(() => ({ sessionId }), [sessionId]);
  const panelProps = {
    defaultOpen: true,
    toolInput: message?.toolInput,
    toolResult: message?.toolResult,
    taskStatus: message?.taskStatus,
    selectedProject,
    createDiff,
    onFileOpen,
  };
  const input = parseToolPayload(message?.toolInput);
  const command = input && typeof input === 'object' && 'command' in input ? input.command : input;
  const description = message?.taskStatus?.description || task?.description
    || (input && typeof input === 'object' && 'description' in input ? String(input.description) : '');
  const status = message && readBackgroundTaskStatus(message);
  const output = message?.toolName === 'Bash' || message?.toolName === 'Monitor'
    ? displayContent(message.toolResult?.content)
    : '';
  const summary = message?.taskStatus?.summary;

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent aria-labelledby={titleId} className="flex max-h-[80dvh] w-[calc(100%-1.5rem)] max-w-2xl flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b border-border/50 py-2 pl-4 pr-2">
          <DialogTitle id={titleId} className="not-sr-only flex-1 text-sm font-medium">
            {t('workflow.backgroundTasks')}
          </DialogTitle>
          {message && (
            <button
              type="button"
              className="flex items-center gap-1 rounded-lg px-2 py-2 text-xs text-muted-foreground hover:bg-muted"
              onClick={() => {
                onClose();
                onReveal(message);
              }}
            >
              {t('workflow.showInChat')}
              <ArrowUpRight className="h-4 w-4" />
            </button>
          )}
          <button type="button" aria-label={t('buttons.close')} onClick={onClose} className="rounded-lg p-2 hover:bg-muted">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain break-words p-4 text-sm">
          {!message ? (
            <>
              <p>{task?.workflowName || task?.description}</p>
              {task?.workflowName && task.description && <p>{task.description}</p>}
              {task && <p className="text-xs text-muted-foreground">{task.taskId} · {new Date(task.startedAt).toLocaleString()}</p>}
              <p className="text-xs text-muted-foreground">
                {task?.nested ? t('workflow.taskOfAgent') : loadingHistory ? t('status.loading') : t('workflow.agentTimelineEmpty')}
              </p>
            </>
          ) : message.toolName === 'Workflow' ? (
            <TranscriptSessionContext.Provider value={session}>
              <WorkflowPanel {...panelProps} workflow={message.workflow} />
            </TranscriptSessionContext.Provider>
          ) : message.isSubagentContainer || message.toolName === 'Agent' || message.toolName === 'Task' ? (
            <SubagentPanel
              {...panelProps}
              subagent={message.subagent}
              activity={message.subagentActivity}
              startTimestamp={message.timestamp}
            />
          ) : (
            <>
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{message.toolName === 'Monitor' ? t('workflow.backgroundMonitor') : t('workflow.backgroundCommand')}</span>
                <span>{t(`workflow.agentStatus.${status || 'running'}`)}</span>
              </div>
              {description && <p>{description}</p>}
              {command != null && (
                <pre className="whitespace-pre-wrap break-all rounded-lg bg-muted p-3 font-mono text-xs">{displayContent(command)}</pre>
              )}
              {summary && summary !== description && <p>{summary}</p>}
              {output && (
                <>
                  <h3 className="text-xs font-medium text-muted-foreground">{t('workflow.result')}</h3>
                  <pre className="whitespace-pre-wrap break-all font-mono text-xs">{output}</pre>
                </>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
