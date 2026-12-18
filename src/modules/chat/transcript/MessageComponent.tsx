import { memo, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, CheckIcon, BrainIcon, ChevronDownIcon, CopyIcon, GitBranchIcon, ListChecksIcon, MessageSquareDashed, MoreHorizontal, PencilIcon, Share2Icon, Timer, XIcon } from 'lucide-react';

import type { ChatMessage, ClaudePermissionSuggestion, PermissionGrantResult, LLMProvider,DiffLine,Project,ReasoningDisclosureState,ReasoningPresentation,QuoteReference } from '@/shared/types';
import { cn } from '@/shared/utils';
import { formatUsageLimitText, stripProposedPlanEnvelope } from '@/modules/chat/utils/chatFormatting';
import { copyMessageContent } from '@/modules/chat/utils/messageCopy';
import { isSelectableExportRow } from '@/modules/chat/utils/transcriptSelection';
import { formatTaskDuration } from '@/modules/chat/utils/backgroundTasks';
import { ToolRenderer, ToolErrorDisplay, SubagentPanel, WorkflowPanel, shouldHideToolResult } from '@/modules/chat/tools';
import { ActionMenu, LLMProviderLogo, Shimmer, type ActionMenuItem } from '@/shared/ui';
import { Reasoning, ReasoningContent, ReasoningTrigger } from '@/modules/chat/transcript/Reasoning';
import ChatMessageImages from '@/modules/chat/transcript/ChatMessageImages';
import ChatMessageFiles from '@/modules/chat/transcript/ChatMessageFiles';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { CollapsibleUserMessage } from '@/modules/chat/transcript/CollapsibleUserMessage';
import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';
import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';
import MessageModelLabel from '@/modules/chat/transcript/MessageModelLabel';
import MessageSpeakControl from '@/modules/chat/transcript/MessageSpeakControl';
import ExportCopyButton from '@/modules/chat/transcript/ExportCopyButton';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { MemoryCitations } from '@/modules/chat/transcript/MemoryCitations';
import { useDismissSideQuestion } from '@/modules/chat/hooks/useSideQuestions';

type MessageComponentProps = {
  message: ChatMessage;
  prevMessage: ChatMessage | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission?: (suggestion: ClaudePermissionSuggestion) => PermissionGrantResult | null | undefined;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
  reasoningPresentation?: ReasoningPresentation;
  reasoningDisclosureState?: ReasoningDisclosureState;
  /** The message belongs to a Process Run, where reasoning stays folded beneath the visible narration spine. */
  isProcessRunMember?: boolean;
  /** The containing process renders the harness header once for all of its assistant messages. */
  hidesProcessIdentity?: boolean;
  suppressReasoningAutoCollapse?: boolean;
  onReasoningUserOpenChange?: (key: string, open: boolean) => void;
  onReasoningProgramOpen?: (key: string) => void;
  onReasoningProgramCollapse?: (key: string) => void;
  /**
   * Loads this message back into the composer to be replaced. Absent when the
   * provider cannot re-run a conversation from a chosen point, which is what
   * hides the affordance rather than showing one that would fail.
   */
  onEditMessage?: (message: ChatMessage) => void;
  /**
   * Branches the conversation into a new session ending at this message.
   * Absent when the provider cannot copy a transcript prefix.
   */
  onForkFromMessage?: (message: ChatMessage) => void;
  /**
   * Opens the side-question drawer with this message as the cut point.
   * Absent when the provider cannot fork at all.
   */
  onAskAsideFromMessage?: (message: ChatMessage) => void;
  /** True while the reader is picking rows for a partial export. */
  isExportSelecting?: boolean;
  /** This row is picked for the partial export. */
  isExportSelected?: boolean;
  /**
   * Starts selection (when idle) or toggles this row (while selecting).
   * `wholeTurn` is the turn entry: it picks the question with its answers.
   * The footer's share button also starts a whole-turn selection through it.
   * Absent in the exported document, which has no reader interaction.
   */
  onSelectExportRow?: (message: ChatMessage, wholeTurn: boolean) => void;
  /**
   * Wall-clock time the reply's turn took, as this client measured it while the
   * run streamed. Absent on rows with no measurement — every historical turn,
   * and any turn a reload or another device ran.
   */
  turnDurationMs?: number;
  /**
   * Goes to the reply a quote in this turn was taken from. The message comes
   * along because the source is looked for among the replies before it.
   */
  onOpenQuoteSource?: (reference: QuoteReference, message: ChatMessage) => void;
};

const COPY_HIDDEN_TOOL_NAMES = new Set(['Bash', 'Edit', 'Write', 'ApplyPatch']);

/** Used by MessageComponent's side-question header, to dismiss the whole question/answer pair. */
function SideQuestionDismissButton({ label, onDismiss }: { label: string; onDismiss: () => void }) {
  return (
    <button
      type="button"
      onClick={onDismiss}
      title={label}
      aria-label={label}
      className="rounded p-1 text-muted-foreground opacity-70 transition-opacity hover:bg-muted hover:opacity-100"
    >
      <XIcon className="h-3.5 w-3.5" />
    </button>
  );
}

/**
 * Rendered by chat's ChatMessagesPane and ToolGroupContainer to draw one
 * transcript entry — user turn, assistant turn, or a tool call and its result.
 */
const MessageComponent = memo(({ message, prevMessage, createDiff, onFileOpen, selectedProject, provider, reasoningPresentation, reasoningDisclosureState, isProcessRunMember, hidesProcessIdentity, suppressReasoningAutoCollapse, onReasoningUserOpenChange, onReasoningProgramOpen, onReasoningProgramCollapse, onEditMessage, onForkFromMessage, onAskAsideFromMessage, isExportSelecting, isExportSelected, onSelectExportRow, turnDurationMs, onOpenQuoteSource }: MessageComponentProps) => {
  const { t } = useTranslation('chat');
  // A side question never groups with its neighbours: it is drawn as its own
  // tinted aside regardless of what came before or after it.
  const isGrouped = Boolean(prevMessage) && !message.sideQuestion && !prevMessage?.sideQuestion && prevMessage?.type === message.type &&
    ((prevMessage?.type === 'assistant') ||
      (prevMessage?.type === 'user') ||
      (prevMessage?.type === 'tool') ||
      (prevMessage?.type === 'error'));
  const messageRef = useRef<HTMLDivElement | null>(null);
  const dismissSideQuestion = useDismissSideQuestion();
  const handleDismissSideQuestion = useCallback(() => {
    if (!message.sideQuestion) {
      return;
    }
    dismissSideQuestion(message.sideQuestion.sessionId, message.sideQuestion.sideQuestionId).catch((error: unknown) => {
      console.error('Failed to dismiss side question:', error);
    });
  }, [dismissSideQuestion, message.sideQuestion]);
  const userCopyContent = String(message.content || '');
  const formattedMessageContent = useMemo(
    () => {
      const content = formatUsageLimitText(String(message.content || ''));
      return provider === 'codex' && message.type === 'assistant' && !message.isThinking
        ? stripProposedPlanEnvelope(content)
        : content;
    },
    [message.content, message.isThinking, message.type, provider]
  );
  const assistantCopyContent = message.isToolUse
    ? String(message.displayText || message.content || '')
    : formattedMessageContent;
  const isCommandOrFileEditToolResponse = Boolean(
    message.isToolUse && COPY_HIDDEN_TOOL_NAMES.has(String(message.toolName || ''))
  );
  // Share, speak and the copy menu are affordances for a live conversation.
  // In an exported document there is nothing to click, and rendering them
  // statically would also pull in browser-only voice state that a document
  // render has no provider for.
  const isExporting = useIsExportingTranscript();
  // Stable across stream ticks, since it is part of what the memoized markdown
  // render is keyed on. An exported document has no transcript to scroll.
  const handleQuoteClick = useMemo(
    () => (onOpenQuoteSource && !isExporting
      ? (reference: QuoteReference) => onOpenQuoteSource(reference, message)
      : undefined),
    [isExporting, message, onOpenQuoteSource],
  );
  const shouldShowUserCopyControl = !isExporting && message.type === 'user' && userCopyContent.trim().length > 0;
  // A question is as copyable in a document as an answer: the exported footer
  // keeps the control, only without the hover gate the chat uses.
  const isExportUserCopy = isExporting && message.type === 'user' && userCopyContent.trim().length > 0;
  const shouldShowAssistantActions = !isExporting &&
    message.type === 'assistant' &&
    assistantCopyContent.trim().length > 0 &&
    !isCommandOrFileEditToolResponse &&
    !message.isThinking;
  // The final answer of a turn keeps the same footer in a document as it has
  // on screen — copy, answering model, time. Grouping is a chat-only notion
  // here: the row is still preceded by process narration, which would hide it.
  const isExportAnswer = isExporting
    && message.type === 'assistant'
    && !message.isThinking
    && !message.isToolUse
    && !isProcessRunMember;
  // A question or an answer can be picked on its own; both carry a mark so the
  // reader can see exactly which rows will land in the file.
  const isSelectableRow = Boolean(onSelectExportRow)
    && !isExporting
    && isSelectableExportRow(message, Boolean(isProcessRunMember));
  // Copying formats, picking rows, branching and side questions are folded
  // into one overflow menu instead of each claiming a visible icon in the
  // answer's footer.
  const answerMenuItems: ActionMenuItem[] = [];
  if (shouldShowAssistantActions) {
    answerMenuItems.push(
      {
        key: 'copyMarkdown',
        label: t('copyMessage.copyAsMarkdown'),
        icon: CopyIcon,
        onSelect: () => { void copyMessageContent(assistantCopyContent, 'markdown'); },
      },
      {
        key: 'copyText',
        label: t('copyMessage.copyAsText'),
        icon: CopyIcon,
        onSelect: () => { void copyMessageContent(assistantCopyContent, 'text'); },
      },
    );
  }
  if (isSelectableRow && message.type === 'assistant') {
    answerMenuItems.push({
      key: 'select',
      label: t('transcript.selection.enter'),
      icon: ListChecksIcon,
      // Starting from an answer still takes the question with it: a selected
      // turn is what a reader exports, and the question has no entry any more.
      onSelect: () => onSelectExportRow?.(message, true),
    });
  }
  if (!isExporting && message.type === 'assistant' && !message.isToolUse && message.forkAnchorId) {
    if (onForkFromMessage) {
      answerMenuItems.push({
        key: 'fork',
        label: t('message.forkFromHere'),
        icon: GitBranchIcon,
        onSelect: () => onForkFromMessage(message),
      });
    }
    if (onAskAsideFromMessage) {
      answerMenuItems.push({
        key: 'askAside',
        label: t('message.askAsideFromHere'),
        icon: MessageSquareDashed,
        onSelect: () => onAskAsideFromMessage(message),
      });
    }
  }
  const hasAnswerMenu = answerMenuItems.length > 0;
  // The composer currently restores text only. Withholding edit for messages
  // carrying attachments prevents a resend from silently dropping them.
  const canEditUserMessage = Boolean(
    onEditMessage
    && message.transcriptAnchorId
    && !message.images?.length
    && !message.files?.length,
  );
  // Once the mode is on, the row itself becomes the only target.
  const isRowPickable = isExportSelecting && isSelectableRow;
  // Every left-hand row takes the gutter while picking, not just the pickable
  // ones: the checkbox marks a few rows, but an indent that came and went per
  // row would leave the left edge ragged. Rows that cannot be picked shift
  // with the rest and simply leave the gutter empty.
  const pickingGutterClass = isExportSelecting ? 'sm:pl-7' : '';
  const disclosureKey = reasoningPresentation?.disclosureKey;
  const handleReasoningUserOpenChange = useCallback((open: boolean) => {
    if (disclosureKey) onReasoningUserOpenChange?.(disclosureKey, open);
  }, [disclosureKey, onReasoningUserOpenChange]);
  const handleReasoningProgramOpen = useCallback(() => {
    if (disclosureKey) onReasoningProgramOpen?.(disclosureKey);
  }, [disclosureKey, onReasoningProgramOpen]);
  const handleReasoningProgramCollapse = useCallback(() => {
    if (disclosureKey) onReasoningProgramCollapse?.(disclosureKey);
  }, [disclosureKey, onReasoningProgramCollapse]);


  const formattedTime = useMemo(() => {
    const date = new Date(message.timestamp);
    const now = new Date();
    // 当天消息只显示时分秒；跨天消息补全年月日，便于回看历史会话
    const isToday =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    return isToday ? date.toLocaleTimeString() : date.toLocaleString();
  }, [message.timestamp]);
  const formattedTurnDuration = typeof turnDurationMs === 'number' ? formatTaskDuration(turnDurationMs) : null;
  if (message.sideQuestion) {
    // A side question is one aside drawn as two rows: the question row is its
    // top half, the answer row its bottom half, joined by the subagent rail
    // and tint (the pane drops the gap between them). Who said what is told
    // apart the way the session's own turns are: the asker's bubble on the
    // right, the agent's plain text on the left. It never had edit, fork or
    // grouping affordances, because the session itself never saw it.
    const isAnswerRow = message.type === 'assistant';
    const isPendingAnswer = isAnswerRow && message.sideQuestion.status === 'running' && !String(message.content || '').trim();
    const railClassName = 'border-l-2 border-l-purple-500 bg-purple-500/5 px-3 dark:border-l-purple-400 dark:bg-purple-400/10';
    return (
      <div
        ref={messageRef}
        data-message-timestamp={message.timestamp || undefined}
        className="chat-message side-question w-full px-3 sm:px-0"
      >
        {isAnswerRow ? (
          <div className={`${railClassName} rounded-b-lg pb-2 pt-1.5`}>
            <div dir="auto" className="text-sm">
              {isPendingAnswer ? (
                <Shimmer>{t('sideQuestion.pending')}</Shimmer>
              ) : (
                <Markdown className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert">
                  {formattedMessageContent}
                </Markdown>
              )}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">{formattedTime}</div>
          </div>
        ) : (
          <div className={`${railClassName} rounded-t-lg pb-1.5 pt-2`}>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Bot className="h-3.5 w-3.5 flex-shrink-0 text-purple-500 dark:text-purple-400" />
              <span className="min-w-0 flex-1 truncate">{t('sideQuestion.label')}</span>
              {!isExporting && (
                <SideQuestionDismissButton label={t('sideQuestion.dismiss')} onDismiss={handleDismissSideQuestion} />
              )}
            </div>
            <div className="mt-1.5 flex justify-end">
              <div
                dir="auto"
                className="max-w-[85%] break-words rounded-2xl rounded-br-md border border-border bg-muted px-3 py-2 font-serif text-sm text-foreground shadow-sm"
              >
                <Markdown breaks className="prose prose-sm max-w-none font-serif dark:prose-invert">
                  {message.content}
                </Markdown>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={messageRef}
      data-message-timestamp={message.timestamp || undefined}
      onClick={isRowPickable ? () => onSelectExportRow?.(message, false) : undefined}
      className={`chat-message ${message.type} ${isGrouped ? 'grouped' : ''} ${
        // No row-level gutter: the transcript container already insets to the
        // composer's edge on phones and to the same 16px from `sm` up, so extra
        // padding here made the message column narrower than the input box.
        message.type === 'user' ? 'flex justify-end' : ''
      } ${
        isRowPickable
          // While picking, the row is the only target: every control inside it
          // goes inert, so a click cannot expand a tool card, follow a link,
          // fork the session or re-send an edit — it only picks this row.
          ? 'relative cursor-pointer select-none rounded-lg transition-colors [&_*]:pointer-events-none'
          : ''
      } ${isRowPickable && isExportSelected
        ? 'bg-primary/5 shadow-[inset_2px_0_0_0_hsl(var(--primary))]'
        : ''} ${
        isRowPickable && !isExportSelected ? 'hover:bg-muted/40' : ''
      }`}
    >
      {message.type === 'user' ? (
        /* User turn on the right: claude.ai-style attachment cards above the bubble */
        <div className="flex w-full min-w-0 items-end space-x-0 sm:w-auto sm:max-w-[85%] sm:space-x-3 md:max-w-md lg:max-w-lg xl:max-w-xl">
          {/* The checkbox sits outside the bubble so a selected row reads as a
              picked turn, not as part of the message's own content. */}
          {isRowPickable && (
            <button
              type="button"
              role="checkbox"
              aria-checked={Boolean(isExportSelected)}
              aria-label={t('transcript.selection.selectRow')}
              // A mouse click already lands on the row above; this only fires
              // for the keyboard, so it must not toggle twice.
              onClick={(event) => {
                event.stopPropagation();
                onSelectExportRow?.(message, false);
              }}
              className={cn(
                'mb-2 mr-2 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border transition-colors',
                isExportSelected
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-card text-transparent hover:border-primary',
              )}
            >
              <CheckIcon className="h-3 w-3" strokeWidth={3} aria-hidden="true" />
            </button>
          )}
          <div className="flex min-w-0 flex-1 flex-col items-end gap-2 sm:flex-initial">
            {message.images && message.images.length > 0 && (
              <ChatMessageImages
                images={message.images}
                projectId={selectedProject?.projectId}
              />
            )}
            {message.files && message.files.length > 0 && (
              <ChatMessageFiles files={message.files} />
            )}
            {/* The bubble and the controls are two blocks: the controls sit
                under the bubble like an answer's footer, so edit and copy read
                as actions on the question rather than as part of what was
                sent. An attachment-only turn draws no bubble but keeps the
                footer, so its timestamp still shows. */}
            <div className="flex min-w-0 max-w-full flex-col items-end gap-1">
              {(userCopyContent.trim().length > 0 || (!message.images?.length && !message.files?.length)) && (
                <div className="group max-w-full rounded-2xl rounded-br-md border border-border/60 bg-muted/60 px-3 py-2 text-foreground shadow-sm sm:px-4">
                  <div
                    dir="auto"
                    className="break-words font-serif text-sm"
                    // The footer's export copy button reads this subtree.
                    data-export-copy-source={isExportUserCopy ? 'message' : undefined}
                  >
                    <CollapsibleUserMessage enabled={!isExporting}>
                      <Markdown
                        breaks
                        className="prose prose-sm max-w-none font-serif dark:prose-invert"
                        onQuoteClick={handleQuoteClick}
                      >
                        {message.content}
                      </Markdown>
                    </CollapsibleUserMessage>
                  </div>
                </div>
              )}
              {/* Inset to the bubble's own padding so the controls line up with
                  the text they act on, and clear the fixed panel toggle that
                  sits over the chat's right edge. Not selectable: a triple
                  click that reached the timestamp would otherwise copy the row
                  as "text" plus three line breaks instead of the text alone. */}
              <div className="flex select-none items-center justify-end gap-1 px-3 text-[11px] text-n-gray-400 dark:text-n-gray-500 sm:px-4">
                {canEditUserMessage && (
                  <button
                    type="button"
                    onClick={() => onEditMessage?.(message)}
                    title={t('message.editAndResend')}
                    aria-label={t('message.editAndResend')}
                    className="rounded px-1 py-0.5 transition-[color,transform] duration-150 hover:text-foreground active:scale-90 active:opacity-60"
                  >
                    <PencilIcon className="h-3.5 w-3.5" />
                  </button>
                )}
                {shouldShowUserCopyControl && (
                  <MessageCopyControl content={userCopyContent} messageType="user" />
                )}
                {isExportUserCopy && (
                  <ExportCopyButton
                    label={t('copyMessage.copy')}
                    className="inline-flex items-center rounded p-1 transition-colors duration-150 hover:text-foreground"
                  />
                )}
                <span>{formattedTime}</span>
              </div>
            </div>
          </div>
        </div>
      ) : message.contextCleared ? (
        /* Where the context was cleared: the model remembers nothing above this line */
        <div className="flex w-full items-center gap-3 py-1" role="separator">
          <span className="h-px flex-1 bg-border" />
          <span className="text-xs text-muted-foreground">
            {t('chat:misc.contextCleared', 'Context cleared')}
          </span>
          <span className="h-px flex-1 bg-border" />
        </div>
      ) : message.compact ? (
        /* A compaction: one row, its numbers, and its summary folded into it */
        <div className={`w-full ${pickingGutterClass}`}>
          <div className="flex items-center gap-2 py-0.5">
            <span
              className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                message.compact.phase === 'running'
                  ? 'animate-pulse bg-amber-400 dark:bg-amber-500'
                  : message.compact.phase === 'failed'
                    ? 'bg-red-400 dark:bg-red-500'
                    : 'bg-n-gray-400 dark:bg-n-gray-500'
              }`}
            />
            <span className="text-xs text-muted-foreground">
              {message.content || t('chat:misc.compacted', 'Compacted')}
            </span>
          </div>
          {message.compactSummary && (
            <details className="ml-3.5 mt-0.5">
              <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground dark:hover:text-foreground">
                {t('chat:misc.compactionSummary', 'full summary')}
              </summary>
              <div className="mt-1">
                <Markdown className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert">
                  {message.compactSummary}
                </Markdown>
              </div>
            </details>
          )}
        </div>
      ) : message.isTaskNotification ? (
        /* Compact task notification on the left */
        <div className={`w-full ${pickingGutterClass}`}>
          <div className="flex items-center gap-2 py-0.5">
            <span className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${message.taskNotificationStatus === 'completed' ? 'bg-green-400 dark:bg-green-500' : 'bg-amber-400 dark:bg-amber-500'}`} />
            <span className="text-xs text-muted-foreground">{message.content}</span>
          </div>
        </div>
      ) : (
        /* Claude/Error/Tool messages on the left */
        <div className={`w-full ${pickingGutterClass}`}>
          {/* The answer's own mark sits in the gutter the row makes for it, so
              a picked question and its picked answer read as two picked rows
              rather than one silently carrying the other. */}
          {isRowPickable && (
            <button
              type="button"
              role="checkbox"
              aria-checked={Boolean(isExportSelected)}
              aria-label={t('transcript.selection.selectRow')}
              onClick={(event) => {
                event.stopPropagation();
                onSelectExportRow?.(message, false);
              }}
              className={cn(
                // A phone has no gutter to give the box, and taking one would
                // rewrap the whole transcript; there the row's inset bar and
                // tint carry the state instead.
                'absolute left-1 top-6 hidden h-5 w-5 items-center justify-center rounded-full border transition-colors sm:flex',
                isExportSelected
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-card text-transparent hover:border-primary',
              )}
            >
              <CheckIcon className="h-3 w-3" strokeWidth={3} aria-hidden="true" />
            </button>
          )}
          {!isGrouped && !hidesProcessIdentity && (
            <div className="mb-2 flex items-center space-x-3">
              {message.type === 'error' ? (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-red-600 text-sm text-n-white">
                  !
                </div>
              ) : message.type === 'tool' ? (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-n-gray-600 text-sm text-n-white dark:bg-n-gray-700">
                  🔧
                </div>
              ) : (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full p-1 text-sm text-foreground">
                  <LLMProviderLogo provider={provider} className="h-full w-full" />
                </div>
              )}
              <div className="text-sm font-medium text-foreground">
                {message.type === 'error'
                  ? t('messageTypes.error')
                  : message.type === 'tool'
                    ? t('messageTypes.tool')
                    : (provider === 'cursor'
                        ? t('messageTypes.cursor')
                        : provider === 'codex'
                          ? t('messageTypes.codex')
                          : provider === 'opencode'
                              ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
                              : provider === 'dsh'
                                  ? t('messageTypes.dsh', { defaultValue: 'DeepSeek Harness' })
                                  : provider === 'workbuddy'
                                      ? t('messageTypes.workbuddy', { defaultValue: 'WorkBuddy' })
                                      : provider === 'pi'
                                          ? t('messageTypes.pi', { defaultValue: 'Pi' })
                                          : provider === 'zcode'
                                              ? t('messageTypes.zcode', { defaultValue: 'ZCode' })
                                              : provider === 'omp'
                                                  ? t('messageTypes.omp', { defaultValue: 'OMP' })
                                                  : provider === 'openclaw'
                                                      ? t('messageTypes.openclaw', { defaultValue: 'OpenClaw' })
                                                      : provider === 'traecli'
                                                          ? t('messageTypes.traecli', { defaultValue: 'TRAE' })
                                                          : provider === 'antigravity'
                                                              ? t('messageTypes.antigravity', { defaultValue: 'Antigravity' })
                                                              : t('messageTypes.claude'))}
              </div>
            </div>
          )}

          <div className="w-full">

            {message.isToolUse && message.toolName === 'Workflow' ? (
              /* A workflow launch owns its whole card too. The anchor is what
                 the background-tasks strip scrolls to. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <WorkflowPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  workflow={message.workflow}
                  taskStatus={message.taskStatus}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isSubagentContainer ? (
              /* A spawned agent owns its whole card — header, timeline and
                 result — so it never goes through the tool input/result pair. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <SubagentPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  subagent={message.subagent}
                  taskStatus={message.taskStatus}
                  activity={message.subagentActivity}
                  startTimestamp={message.timestamp}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isToolUse ? (
              <>
                <div className="flex flex-col">
                  <div className="flex flex-col">
                    <Markdown className="prose prose-sm max-w-none font-serif dark:prose-invert">
                      {String(message.displayText || '')}
                    </Markdown>
                  </div>
                </div>

                {message.toolInput && (
                  // Bash draws its output inside this row rather than in the
                  // result section below, so for a backgrounded command this is
                  // the row the background-tasks strip scrolls to.
                  <div id={message.toolName === 'Bash' ? `tool-result-${message.toolId}` : undefined} className="scroll-mt-4">
                    <ToolRenderer
                      toolName={message.toolName || 'UnknownTool'}
                      toolInput={message.toolInput}
                      toolResult={message.toolResult}
                      toolId={message.toolId}
                      mode="input"
                      onFileOpen={onFileOpen}
                      createDiff={createDiff}
                      selectedProject={selectedProject}
                      toolStatus={message.toolStatus}
                      startTimestamp={message.timestamp}
                    />
                  </div>
                )}

                {/* Tool Result Section — Bash renders its output inside the command row above. */}
                {message.toolResult && message.toolName !== 'Bash' && !shouldHideToolResult(message.toolName || 'UnknownTool', message.toolResult) && (
                  message.toolResult.isError ? (
                    // Error results — collapsed red row that expands to the content
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolErrorDisplay
                        label={t('messageTypes.error')}
                        content={String(message.toolResult.content || '')}
                      />
                    </div>
                  ) : (
                    // Non-error results - route through ToolRenderer (single source of truth)
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolRenderer
                        toolName={message.toolName || 'UnknownTool'}
                        toolInput={message.toolInput}
                        toolResult={message.toolResult}
                        toolId={message.toolId}
                        mode="result"
                        onFileOpen={onFileOpen}
                        createDiff={createDiff}
                        selectedProject={selectedProject}
                        startTimestamp={message.timestamp}
                      />
                    </div>
                  )
                )}
              </>
            ) : message.isThinking && isExporting ? (
              /* Exported files carry no JavaScript, so `Reasoning`'s state
                 toggle cannot work there: an `open` block can never close and
                 a closed one can never open. A native `<details>` collapses by
                 default and expands on click with no script, which is what the
                 document needs — the record stays complete but quiet. */
              <details className="chat-export-disclosure">
                <summary className="chat-export-disclosure-summary">
                  {/* The same icon pair ReasoningTrigger uses, so a thinking
                      block reads the same in the document as in the app. */}
                  <BrainIcon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                  {t('transcript.executionProcess.reasoning', {
                    defaultValue: 'Thinking process',
                  })}
                  <ChevronDownIcon
                    className="chat-export-thinking-chevron h-4 w-4"
                    aria-hidden="true"
                  />
                </summary>
                <div className="chat-export-disclosure-body">
                  <StreamingMarkdown
                    content={String(message.content || '')}
                    isStreaming={Boolean(message.isStreaming)}
                    className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert"
                  />
                </div>
              </details>
            ) : message.isThinking ? (
              /* Thinking messages — Reasoning component (ai-elements pattern).
                 Standalone streaming reasoning opens itself; reasoning inside
                 a Process Run stays folded except while it is the live
                 stream, so narration remains the visible spine. A reveal
                 opens it by writing user ownership into the disclosure state.
                 The body keeps one element type across streaming completion. */
              <Reasoning
                open={
                  isProcessRunMember
                    ? Boolean(
                        reasoningDisclosureState?.ownership === 'user_open'
                        // A still-streaming block reveals itself while its run
                        // is open — the reader expanded the process to watch it
                        // work. Completion drops the term, so the block folds
                        // back; a user who closed it (user_closed) stays closed.
                        || (
                          Boolean(message.isStreaming)
                          && reasoningDisclosureState?.ownership !== 'user_closed'
                        ),
                      )
                    : undefined
                }
                isStreaming={Boolean(message.isStreaming)}
                handoffSequence={isProcessRunMember ? 0 : reasoningPresentation?.handoffSequence}
                finalAnswerStarted={isProcessRunMember ? false : reasoningPresentation?.finalAnswerStarted}
                isAutoCollapseCandidate={isProcessRunMember ? false : reasoningPresentation?.isAutoCollapseCandidate}
                isSupersededThinking={isProcessRunMember ? false : reasoningPresentation?.isSupersededThinking}
                toolActivityStarted={isProcessRunMember ? false : reasoningPresentation?.toolActivityStarted}
                suppressAutoCollapse={Boolean(suppressReasoningAutoCollapse)}
                disclosureState={reasoningDisclosureState}
                onUserOpenChange={handleReasoningUserOpenChange}
                onProgramOpen={isProcessRunMember ? undefined : handleReasoningProgramOpen}
                onProgramCollapse={isProcessRunMember ? undefined : handleReasoningProgramCollapse}
              >
                <ReasoningTrigger />
                <ReasoningContent lazyMount>
                  <StreamingMarkdown
                    content={String(message.content || '')}
                    isStreaming={Boolean(message.isStreaming)}
                    className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert"
                  />
                  {!isExporting && (
                    <div className="mt-3 flex items-center text-[11px]">
                      <MessageCopyControl content={String(message.content || '')} messageType="assistant" />
                    </div>
                  )}
                </ReasoningContent>
              </Reasoning>
            ) : isProcessRunMember && message.type === 'assistant' ? (
              <div
                dir="auto"
                className="process-run-narration text-xs text-muted-foreground"
              >
                <StreamingMarkdown
                  content={formattedMessageContent}
                  isStreaming={Boolean(message.isStreaming)}
                  className="prose prose-sm prose-gray max-w-none font-serif text-muted-foreground dark:prose-invert [&_h1]:text-base [&_h2]:text-sm [&_h3]:text-sm"
                />
              </div>
            ) : (
              <div
                dir="auto"
                className="text-sm text-n-gray-700 dark:text-n-gray-300"
                // The exported footer's copy button reads this subtree. Hidden
                // reasoning lives in a closed `<details>` here, and `innerText`
                // skips it, so the copied text is what the reader can see.
                data-export-copy-source={isExportAnswer ? 'message' : undefined}
              >
                {/* Reasoning accordion */}
                {message.reasoning && (
                  <Reasoning className="mb-3" defaultOpen={false}>
                    <ReasoningTrigger />
                    <ReasoningContent lazyMount>
                      <div className="whitespace-pre-wrap">
                        {message.reasoning}
                      </div>
                    </ReasoningContent>
                  </Reasoning>
                )}

                {(() => {
                  const content = formattedMessageContent;

                  // Detect if content is pure JSON (starts with { or [)
                  const trimmedContent = content.trim();
                  if ((trimmedContent.startsWith('{') || trimmedContent.startsWith('[')) &&
                    (trimmedContent.endsWith('}') || trimmedContent.endsWith(']'))) {
                    try {
                      const parsed = JSON.parse(trimmedContent);
                      const formatted = JSON.stringify(parsed, null, 2);

                      return (
                        <div className="my-2">
                          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                            <span className="font-medium">{t('json.response')}</span>
                          </div>
                          <div className="overflow-hidden rounded-lg border border-border bg-muted">
                            <pre className="overflow-x-auto p-4">
                              {/* The JSON viewer wants pretty-printed, unwrapped lines that scroll
                                horizontally. `whitespace-pre` cannot express that: the global
                                `.chat-message code { white-space: pre-wrap !important }` outranks
                                the utility, so this marker class is the opt-out. */}
                              <code className="tool-terminal-output block font-mono text-sm text-foreground">
                                {formatted}
                              </code>
                            </pre>
                          </div>
                        </div>
                      );
                    } catch {
                      // Not valid JSON, fall through to normal rendering
                    }
                  }

                  // Normal rendering for non-JSON content
                  // One component for both states on purpose: swapping element
                  // types here remounted the whole reply the instant it finished.
                  return message.type === 'assistant' ? (
                    <StreamingMarkdown
                      content={content}
                      isStreaming={Boolean(message.isStreaming)}
                      className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert"
                    />
                  ) : (
                    <div className="whitespace-pre-wrap">
                      {content}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Outside the branches on purpose: a provider can cite memory on a
                plain reply or on the plan card it turned that reply into. */}
            {Array.isArray(message.memoryCitations) && message.memoryCitations.length > 0 && (
              <MemoryCitations citations={message.memoryCitations} />
            )}

            {!message.isThinking && (shouldShowAssistantActions || isExportAnswer || !isGrouped || hasAnswerMenu) && (
              /* The footer scrolls horizontally (hidden scrollbar) instead of
                 wrapping or squeezing: with speak + model + time + duration it
                 can exceed one line on narrow screens. A constant right-edge
                 fade mask hints at more content; it fades only empty space
                 when nothing overflows. */
              <div
                className="mt-1 w-full min-w-0 overflow-x-auto overscroll-x-contain scrollbar-hide [-webkit-overflow-scrolling:touch]"
                style={{
                  maskImage: 'linear-gradient(to right, black calc(100% - 20px), transparent)',
                  WebkitMaskImage: 'linear-gradient(to right, black calc(100% - 20px), transparent)',
                }}
              >
                <div className="flex w-max max-w-full items-center gap-2 text-[11px] text-n-gray-400 dark:text-n-gray-500">
                {isExportAnswer && (
                  /* The template's click listener reads `data-export-copy`; the
                     two icons are swapped by CSS while the copy is confirmed. */
                  <ExportCopyButton
                    label={t('copyMessage.copy')}
                    className="inline-flex items-center rounded px-1 py-0.5 text-n-gray-400 transition-[color,transform] duration-150 hover:text-foreground dark:text-n-gray-500"
                  />
                )}
                {shouldShowAssistantActions && isSelectableRow && !isExportSelecting && (
                  <button
                    type="button"
                    onClick={() => onSelectExportRow?.(message, true)}
                    title={t('message.share')}
                    aria-label={t('message.share')}
                    className="inline-flex items-center rounded px-1 py-0.5 text-n-gray-400 transition-[color,transform] duration-150 hover:text-foreground active:scale-90 active:opacity-60 dark:text-n-gray-500"
                  >
                    <Share2Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
                {shouldShowAssistantActions && (
                  <MessageSpeakControl content={assistantCopyContent} />
                )}
                {hasAnswerMenu && (
                  // Portalled: the footer scrolls horizontally, so an absolutely
                  // positioned menu would be clipped by its own scroller and the
                  // mask fade. The trigger keeps the footer's bare-icon weight
                  // rather than the shared button chrome, and sits last in the
                  // action group so frequent controls keep their place.
                  <ActionMenu
                    label={t('message.moreActions')}
                    ariaLabel={t('message.moreActions')}
                    items={answerMenuItems}
                    icon={MoreHorizontal}
                    iconOnly
                    portal
                    variant="ghost"
                    size="icon"
                    triggerClassName="h-5 w-5 rounded bg-transparent p-0 text-n-gray-400 hover:bg-transparent hover:text-foreground active:bg-transparent dark:text-n-gray-500 [&_svg]:size-3.5"
                  />
                )}
                {/* Which model actually answered, as the provider recorded it
                    on this row. Provenance rather than an affordance, so unlike
                    the live actions it is not gated on their visibility, and an
                    exported transcript keeps it wherever the footer renders. */}
                <MessageModelLabel model={message.model} />
                {(shouldShowAssistantActions || isExportAnswer || !isGrouped) && <span>{formattedTime}</span>}
                {/* Last on purpose: this entry disappears on a reload (the
                    measurement is in memory only), and sitting at the tail
                    keeps its absence from shifting the controls before it. */}
                {formattedTurnDuration && (
                  <span
                    title={t('message.turnDuration', { duration: formattedTurnDuration, defaultValue: 'Took {{duration}}' })}
                    aria-label={t('message.turnDuration', { duration: formattedTurnDuration, defaultValue: 'Took {{duration}}' })}
                    className="inline-flex items-center gap-0.5 whitespace-nowrap"
                  >
                    <Timer className="h-3 w-3" aria-hidden="true" />
                    {formattedTurnDuration}
                  </span>
                )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export default MessageComponent;
