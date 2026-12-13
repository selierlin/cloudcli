import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, MouseEvent } from 'react';
import { Archive, Check, ChevronRight, Edit2, Folder, Loader2, MessageSquare, MoreHorizontal, Pin, PinOff, Plus, Trash2, X } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu, Button, Dialog, DialogContent, DialogTitle, LLMProviderLogo } from '@/shared/ui';
import { SESSION_OWNERSHIP_DRAG_MIME } from '@/shared/constants';
import { cn, formatCompactAge, isImeKeyEvent } from '@/shared/utils';
import type { LLMProvider, Project, ProjectSession, RecentConversationListItem, SessionAttentionLevel, SessionWithProvider } from '@/shared/types';
import { buildSessionOwnershipMenuItems } from '@/modules/sidebar/utils/sessionOwnershipMenuItems';
import { buildSessionTree } from '@/modules/sidebar/utils/sessionTree';
import { ActivitySlot, AttentionSlot, DraftSlot } from '@/modules/sidebar/SessionStatusIndicators';
import { useCopyProviderSessionId } from '@/modules/sidebar/hooks/useCopyProviderSessionId';
import { useDraftScopes } from '@/modules/sidebar/hooks/useDraftScopes';
import { useSessionParentPicker } from '@/modules/sidebar/context/SessionParentPickerContext';
import SessionOwnershipSheetActions from '@/modules/sidebar/SessionOwnershipSheetActions';
import SidebarBatchSessionActions from '@/modules/sidebar/SidebarBatchSessionActions';
import SidebarSessionTree from '@/modules/sidebar/SidebarSessionTree';

type SidebarRecentConversationsProps = {
  conversations: RecentConversationListItem[];
  total: number;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  hasError: boolean;
  selectedSession: ProjectSession | null;
  activeSessions: ReadonlySet<string>;
  /** Sessions whose turn ended while their background tasks still run. */
  backgroundSessionIds: ReadonlySet<string>;
  /** Sessions the runtime flagged as waiting on the user, mapped to how strongly to flag them. */
  attentionSessions: ReadonlyMap<string, SessionAttentionLevel>;
  currentTime: Date;
  onConversationSelect: (
    projectId: string | null,
    sessionId: string,
    provider: string,
  ) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onRenameSession: (sessionId: string, summary: string, provider: LLMProvider) => void;
  onTogglePinned: (sessionId: string, isPinned: boolean) => void;
  onArchiveSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  onRequestBatchArchive: (sessionIds: string[], onCompleted: (archivedSessionIds: string[]) => void) => void;
  /** Active projects, used by the new-session entry when no project is selected. */
  projects: Project[];
  /** The projects state keeps this synced to the session open in the chat window. */
  selectedProject: Project | null;
  onNewSession: (project: Project) => void;
  t: TFunction;
};

const PROVIDER_LABELS: Record<LLMProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  dsh: 'DeepSeek Harness',
  workbuddy: 'WorkBuddy',
  pi: 'Pi',
  zcode: 'ZCode',
  omp: 'OMP',
  openclaw: 'OpenClaw',
  traecli: 'TRAE CLI',
};

/**
 * Adapts a feed row to the session shape the shared tree builder reads. The
 * feed carries no `forkedFromSessionId`; a fork is already filed under its
 * source in `parentSessionId`, so that chain still nests the loaded families.
 */
const toTreeSession = (conversation: RecentConversationListItem): SessionWithProvider => ({
  id: conversation.sessionId,
  summary: conversation.sessionTitle,
  __provider: conversation.provider,
  __projectId: conversation.projectId ?? undefined,
  parentSessionId: conversation.parentSessionId ?? null,
  isPinned: conversation.isPinned,
  lastActivity: conversation.lastActivity ?? undefined,
});

type RecentConversationRowProps = {
  conversation: RecentConversationListItem;
  isSelected: boolean;
  isProcessing: boolean;
  /** The session's turn has ended but the agents, workflows or commands it launched still run. */
  hasBackgroundWork: boolean;
  /** The unread level to flag beside the title, or undefined when nothing awaits the user. */
  attentionLevel?: SessionAttentionLevel;
  /** True when this session owns children, which withholds "file under…" (one-level rule). */
  sessionOwnsChildren: boolean;
  /**
   * True when the session this one is filed under is drawn in the same tree, so
   * the indent already says it and the "derived from" line would repeat it.
   */
  parentRendered: boolean;
  isManaging: boolean;
  isBatchSelected: boolean;
  currentTime: Date;
  editingSessionId: string | null;
  editingSessionName: string;
  onEditingSessionNameChange: (value: string) => void;
  onStartEditingSession: (sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (sessionId: string, summary: string, provider: LLMProvider) => void;
  onTogglePinned: (sessionId: string, isPinned: boolean) => void;
  onConversationSelect: (
    projectId: string | null,
    sessionId: string,
    provider: string,
  ) => void;
  /**
   * Opens the session this one is filed under. The row cannot resolve the
   * parent's own project/provider, so the list passes its best-known values.
   */
  onOpenParentSession: (
    parentSessionId: string,
    fallbackProjectId: string | null,
    fallbackProvider: string,
  ) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  onArchiveSession: (sessionId: string) => void;
  onToggleBatchSelection: (sessionId: string) => void;
  /**
   * The session the list is currently dragging, or null. Owned by the list so
   * exactly one row at a time renders as the drag source.
   */
  draggingSessionId: string | null;
  /** True when this row is the highlighted drop target. Also the list's state; see the list's drag comment. */
  isDropHighlighted: boolean;
  /**
   * Project of the session being dragged, or null. A row only takes a drop from
   * its own project, which is how the server's same-project rule reaches the UI.
   */
  draggingProjectId: string | null;
  onSessionDragStart: () => void;
  onSessionDragEnd: () => void;
  /** Highlights this row as the drop target, or null to clear the highlight. */
  onSessionDragOver: (sessionId: string | null) => void;
  onSessionDropOnRow: (targetSessionId: string) => void;
  t: TFunction;
};

function RecentConversationRow({
  conversation,
  isSelected,
  isProcessing,
  hasBackgroundWork,
  attentionLevel,
  sessionOwnsChildren,
  parentRendered,
  isManaging,
  isBatchSelected,
  currentTime,
  editingSessionId,
  editingSessionName,
  onEditingSessionNameChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onTogglePinned,
  onConversationSelect,
  onOpenParentSession,
  onDeleteSession,
  onArchiveSession,
  onToggleBatchSelection,
  draggingSessionId,
  isDropHighlighted,
  draggingProjectId,
  onSessionDragStart,
  onSessionDragEnd,
  onSessionDragOver,
  onSessionDropOnRow,
  t,
}: RecentConversationRowProps) {
  const [isMobileOptionsOpen, setIsMobileOptionsOpen] = useState(false);
  const isEditing = editingSessionId === conversation.sessionId;
  const providerLabel = PROVIDER_LABELS[conversation.provider];
  const age = formatCompactAge(conversation.lastActivity, currentTime);
  // Unread is a channel of its own, drawn on the right edge while the row's
  // own activity stays on the left and its age inline below.
  const isUnread = Boolean(attentionLevel) && !isSelected;
  // A pen beside the unread dot: input the user wrote but never sent. Survives
  // opening the session, unlike the dot.
  const hasDraft = useDraftScopes().has(conversation.sessionId);
  const {
    copyState,
    copyLabel,
    isCopyPending,
    CopyStateIcon,
    handleCopyAction,
    onOptionsOpen,
  } = useCopyProviderSessionId({ sessionId: conversation.sessionId, providerLabel, t });

  const selectConversation = () => {
    if (isManaging) {
      if (!isProcessing) {
        onToggleBatchSelection(conversation.sessionId);
      }
      return;
    }

    onConversationSelect(conversation.projectId, conversation.sessionId, conversation.provider);
  };

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (isManaging) {
      event.preventDefault();
      selectConversation();
      return;
    }

    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    selectConversation();
  };

  const saveEditedSession = () => {
    onSaveEditingSession(conversation.sessionId, editingSessionName, conversation.provider);
  };

  const requestDeleteSession = () => {
    onDeleteSession(conversation.sessionId, conversation.sessionTitle);
  };

  const startMobileRename = () => {
    onStartEditingSession(conversation.sessionId, conversation.sessionTitle);
  };

  const saveMobileRename = () => {
    saveEditedSession();
    setIsMobileOptionsOpen(false);
  };

  const setMobileOptionsOpen = (open: boolean) => {
    setIsMobileOptionsOpen(open);
    onOptionsOpen(open);
    if (!open && isEditing) {
      onCancelEditingSession();
    }
  };

  // Ownership controls come from the sidebar's picker provider, exactly as the
  // project rows use them. The conversations feed is cross-project, so whether
  // this session owns children is resolved by the list above (from the full
  // project payloads) rather than from a single project's session array.
  const parentPicker = useSessionParentPicker();
  const parentSessionId = conversation.parentSessionId ?? null;
  const canAssignParent = Boolean(parentPicker) && !sessionOwnsChildren;
  const requestAssignParent = parentPicker
    ? () => parentPicker.requestAssignParent({
        sessionId: conversation.sessionId,
        projectId: conversation.projectId,
        name: conversation.sessionTitle,
        parentSessionId,
      })
    : undefined;
  const clearParent = parentPicker && parentSessionId
    ? () => parentPicker.setSessionParent(conversation.sessionId, null)
    : undefined;
  // The reference line jumps to the session this one is filed under. The row
  // only knows the id, so the list above supplies the fallback project/provider
  // it should hand the workspace when the parent is off the current page.
  const openParentSession = parentSessionId
    ? () => onOpenParentSession(parentSessionId, conversation.projectId, conversation.provider)
    : undefined;

  // Desktop drag is the mouse shortcut for the same move the row menu offers,
  // so it is offered in exactly the same cases — minus manage mode, where a
  // drag would fight the batch selection. The compact layout renders no <a> at
  // all, so touch never reaches these handlers.
  const canDragSession = canAssignParent && !isManaging;
  // Only a top-level row of the dragged session's own project can adopt it: the
  // tree is one level deep and the server refuses a cross-project filing. A
  // project-less source is deliberately not a match — two sessions without a
  // project would otherwise look like siblings, which the server refuses.
  const canAcceptSessionDrop = draggingSessionId !== null
    && draggingSessionId !== conversation.sessionId
    && draggingProjectId !== null
    && draggingProjectId === conversation.projectId;
  const isSessionDropTarget = canAcceptSessionDrop && !parentSessionId;
  // Fading the source row is the only visual that says which row is in flight.
  const isDragging = draggingSessionId === conversation.sessionId;

  const startSessionDrag = (event: DragEvent<HTMLAnchorElement>) => {
    // Firefox only starts a drag once a payload is set. The id is never read
    // back out of the payload (the list holds the source row), so the value
    // only has to exist.
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(SESSION_OWNERSHIP_DRAG_MIME, conversation.sessionId);
    onSessionDragStart();
  };

  const acceptSessionDrag = (event: DragEvent<HTMLAnchorElement>) => {
    const dataTransfer = event.dataTransfer;
    // Ignore anything that is not one of our own drags (a desktop file, a link).
    if (!draggingSessionId || !dataTransfer?.types.includes(SESSION_OWNERSHIP_DRAG_MIME)) {
      return;
    }
    // Claim the event so the list's "drop here to move out" zone does not also
    // handle it: this row, not the blank space around it, is under the pointer.
    event.stopPropagation();
    if (!isSessionDropTarget || draggingSessionId === conversation.sessionId) {
      // A row that cannot take this drag still claims the event, so the list's
      // move-out zone stays out of it — but it also has to drop whatever row
      // was highlighted before, or the ring sticks to a row the pointer left
      // (a cross-project row, say).
      onSessionDragOver(null);
      return;
    }
    event.preventDefault();
    dataTransfer.dropEffect = 'move';
    onSessionDragOver(conversation.sessionId);
  };

  const completeSessionDrop = (event: DragEvent<HTMLAnchorElement>) => {
    const dataTransfer = event.dataTransfer;
    if (!draggingSessionId || !dataTransfer?.types.includes(SESSION_OWNERSHIP_DRAG_MIME)) {
      return;
    }
    event.stopPropagation();
    if (!isSessionDropTarget || draggingSessionId === conversation.sessionId) {
      return;
    }
    event.preventDefault();
    onSessionDropOnRow(conversation.sessionId);
  };

  const rowBody = (
    <>
      {isManaging && (
        <span
          role="checkbox"
          aria-checked={isBatchSelected}
          aria-label={isProcessing
            ? t('sessions.runningSessionCannotBeArchived')
            : t('sessions.selectSession', { name: conversation.sessionTitle })}
          className={cn(
            'flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border transition-colors',
            isBatchSelected
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-muted-foreground/40 bg-background',
            isProcessing && 'opacity-40',
          )}
        >
          {isBatchSelected && <Check className="h-3 w-3" />}
        </span>
      )}
      <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md">
        <LLMProviderLogo provider={conversation.provider} className="h-5 w-5" />
      </span>

      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn('block truncate text-[13px] leading-4', isUnread ? 'font-bold' : 'font-normal')}>
            {conversation.sessionTitle}
          </span>
          <span className="ml-auto flex flex-shrink-0 items-center gap-1.5">
            <DraftSlot hasDraft={hasDraft} isSelected={isSelected} t={t} />
            <AttentionSlot level={attentionLevel} isSelected={isSelected} t={t} />
            {conversation.isPinned && (
              <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center text-muted-foreground">
                <Pin className="h-3 w-3 fill-current" aria-hidden="true" />
              </span>
            )}
          </span>
        </span>
        {parentSessionId && !parentRendered && (
          <span
            className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] leading-3"
            data-testid="conversation-parent-reference"
          >
            <span aria-hidden="true" className="flex-shrink-0 text-muted-foreground/50">↳</span>
            {conversation.parentTitle && openParentSession ? (
              // The parent is off the page or archived but still exists, so the
              // line opens it. A deleted parent (no title) degrades to plain text.
              <span
                role="button"
                tabIndex={0}
                className="truncate text-primary/80 transition-colors hover:text-primary hover:underline"
                title={t('sessions.derivedFrom', { title: conversation.parentTitle })}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openParentSession();
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    event.stopPropagation();
                    openParentSession();
                  }
                }}
              >
                {t('sessions.derivedFrom', { title: conversation.parentTitle })}
              </span>
            ) : (
              <span className="truncate text-muted-foreground/60">
                {t('sessions.derivedSessionFallback')}
              </span>
            )}
          </span>
        )}
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] leading-3 text-muted-foreground">
          <span className="truncate">{conversation.projectDisplayName}</span>
          {/* The background dot moved to the row's left edge, leaving this
              inline slot to the age alone. */}
          {age && (
            <>
              <span className="flex-shrink-0 text-muted-foreground/40">·</span>
              <time className="flex-shrink-0 tabular-nums" dateTime={conversation.lastActivity ?? undefined}>
                {age}
              </time>
            </>
          )}
        </span>
      </span>
    </>
  );

  return (
    <div className="group relative">
      <ActivitySlot
        isProcessing={isProcessing}
        hasBackgroundWork={hasBackgroundWork}
        className="left-2.5 -translate-x-1"
        t={t}
      />
      <div className="md:hidden">
        <div
          className={cn(
            'ml-2.5 flex items-center gap-2 rounded-lg px-2 py-2',
            isSelected
              ? 'bg-primary/10 shadow-[inset_3px_0_0_0_hsl(var(--primary))]'
              : 'bg-card border border-border/30',
          )}
        >
          <div className="flex min-w-0 flex-1 cursor-pointer items-center gap-2" onClick={selectConversation}>
            {rowBody}
          </div>
          {!isManaging && <button
            type="button"
            aria-label={t('sessions.sessionOptionsFor', { name: conversation.sessionTitle })}
            aria-haspopup="dialog"
            aria-expanded={isMobileOptionsOpen}
            className="ml-1 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted active:scale-95"
            onClick={(event) => {
              event.stopPropagation();
              setMobileOptionsOpen(true);
            }}
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>}
        </div>

        <Dialog open={isMobileOptionsOpen} onOpenChange={setMobileOptionsOpen}>
          <DialogContent
            aria-describedby="mobile-recent-session-options-description"
            wrapperClassName="md:hidden"
            style={{ bottom: 'var(--keyboard-height, 0px)' }}
            animationClassName="animate-bottom-sheet-content-show motion-reduce:animate-none"
            className="bottom-0 left-0 top-auto max-w-none translate-x-0 translate-y-0 rounded-b-none rounded-t-2xl border-x-0 border-b-0 px-4 pb-safe-area-inset-bottom pt-3"
          >
            <DialogTitle>{t('sessions.sessionOptions')}</DialogTitle>
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden="true" />

            <div className="mb-4 flex items-center gap-3 px-1">
              <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-muted">
                <LLMProviderLogo provider={conversation.provider} className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground" title={conversation.sessionTitle}>
                  {conversation.sessionTitle}
                </p>
                <p id="mobile-recent-session-options-description" className="text-xs text-muted-foreground">
                  {t('sessions.providerSession', { provider: providerLabel })}
                </p>
              </div>
            </div>

            {isEditing ? (
              <div className="mb-3 space-y-2">
                <label htmlFor={`mobile-recent-session-rename-${conversation.sessionId}`} className="block px-1 text-xs font-medium text-muted-foreground">
                  {t('sessions.sessionName')}
                </label>
                <input
                  id={`mobile-recent-session-rename-${conversation.sessionId}`}
                  type="text"
                  value={editingSessionName}
                  onChange={(event) => onEditingSessionNameChange(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === 'Enter' && !isImeKeyEvent(event)) {
                      saveMobileRename();
                    }
                  }}
                  className="w-full rounded-xl border-2 border-primary/40 bg-background px-3 py-3 text-foreground shadow-sm focus:border-primary focus:outline-none"
                  autoFocus
                  autoComplete="off"
                  style={{ fontSize: '16px' }}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={saveMobileRename}
                    className="flex min-h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-medium text-primary-foreground transition-transform active:scale-95"
                  >
                    <Check className="h-5 w-5 flex-shrink-0" />
                    {t('actions.save')}
                  </button>
                  <button
                    type="button"
                    onClick={onCancelEditingSession}
                    className="flex min-h-12 flex-1 items-center justify-center gap-2 rounded-xl border border-border bg-muted/35 px-4 py-3 text-sm font-medium text-foreground transition-colors active:bg-muted"
                  >
                    <X className="h-5 w-5 flex-shrink-0" />
                    {t('actions.cancel')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => onTogglePinned(conversation.sessionId, !conversation.isPinned)}
                  className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-muted/35 px-4 py-3 text-left text-foreground transition-colors active:bg-muted"
                >
                  {conversation.isPinned ? <PinOff className="h-5 w-5 flex-shrink-0" /> : <Pin className="h-5 w-5 flex-shrink-0" />}
                  <span className="text-sm font-medium">
                    {conversation.isPinned ? t('sessions.unpinSession') : t('sessions.pinSession')}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={startMobileRename}
                  className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-muted/35 px-4 py-3 text-left text-foreground transition-colors active:bg-muted"
                >
                  <Edit2 className="h-5 w-5 flex-shrink-0" />
                  <span className="text-sm font-medium">{t('sessions.renameSession')}</span>
                </button>

                <button
                  type="button"
                  onClick={handleCopyAction}
                  disabled={isCopyPending}
                  className={cn(
                    'flex min-h-12 w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition-colors',
                    copyState === 'copied'
                      ? 'border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-300'
                      : copyState === 'error'
                        ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                        : 'border-border bg-muted/35 text-foreground active:bg-muted',
                  )}
                >
                  {isCopyPending ? (
                    <Loader2 className="h-5 w-5 flex-shrink-0 animate-spin" />
                  ) : (
                    <CopyStateIcon className="h-5 w-5 flex-shrink-0" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{copyLabel}</span>
                    {copyState === 'error' && (
                      <span className="mt-0.5 block text-xs">{t('sessions.tapToTryAgain')}</span>
                    )}
                  </span>
                </button>

                <SessionOwnershipSheetActions
                  parentSessionId={parentSessionId}
                  canAssignParent={canAssignParent}
                  onRequestAssignParent={requestAssignParent}
                  onClearParent={clearParent}
                  onBeforeAction={() => setMobileOptionsOpen(false)}
                  t={t}
                />

                {!isProcessing && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOptionsOpen(false);
                      onArchiveSession(conversation.sessionId);
                    }}
                    className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-muted/35 px-4 py-3 text-left text-foreground transition-colors active:bg-muted"
                  >
                    <Archive className="h-5 w-5 flex-shrink-0" />
                    <span className="text-sm font-medium">{t('sessions.archiveSession')}</span>
                  </button>
                )}

                {!isProcessing && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOptionsOpen(false);
                      requestDeleteSession();
                    }}
                    className="flex min-h-12 w-full items-center gap-3 rounded-xl px-4 py-3 text-left text-red-600 transition-colors active:bg-red-500/10 dark:text-red-400"
                  >
                    <Trash2 className="h-5 w-5 flex-shrink-0" />
                    <span className="text-sm font-medium">{t('sessions.deleteSession')}</span>
                  </button>
                )}
              </div>
            )}

            {!isEditing && (
              <button
                type="button"
                onClick={() => setMobileOptionsOpen(false)}
                className="mb-3 mt-2 min-h-11 w-full rounded-xl text-sm font-medium text-muted-foreground transition-colors active:bg-muted"
              >
                {t('actions.cancel')}
              </button>
            )}
          </DialogContent>
        </Dialog>
      </div>

      <div className="hidden md:block">
        <a
          href={`/session/${conversation.sessionId}`}
          onClick={handleClick}
          data-testid="recent-conversation-row"
          draggable={canDragSession}
          onDragStart={startSessionDrag}
          onDragEnd={onSessionDragEnd}
          onDragOver={acceptSessionDrag}
          onDrop={completeSessionDrop}
          className={cn(
            'group ml-2.5 flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 pr-10 text-left transition-colors',
            isSelected
              ? 'bg-primary/10 text-foreground shadow-[inset_3px_0_0_0_hsl(var(--primary))]'
              : 'text-foreground hover:bg-accent/60',
            isManaging && isProcessing && 'cursor-not-allowed opacity-60',
            isDragging && 'opacity-50',
            isDropHighlighted && 'ring-2 ring-inset ring-primary/60',
          )}
        >
          {rowBody}

          {!isManaging && <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground/40 transition-transform group-hover:translate-x-0.5 group-hover:text-muted-foreground" />}
        </a>

        {!isManaging && <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 transform items-center gap-1">
          {isEditing ? (
            <>
              <input
                type="text"
                value={editingSessionName}
                onChange={(event) => onEditingSessionNameChange(event.target.value)}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === 'Enter' && !isImeKeyEvent(event)) {
                    saveEditedSession();
                  } else if (event.key === 'Escape' && !isImeKeyEvent(event)) {
                    onCancelEditingSession();
                  }
                }}
                onClick={(event) => event.stopPropagation()}
                className="w-32 rounded border border-border bg-background px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-primary"
                autoFocus
              />
              <button
                className="flex h-6 w-6 items-center justify-center rounded bg-green-50 hover:bg-green-100 dark:bg-green-900/20 dark:hover:bg-green-900/40"
                onClick={(event) => {
                  event.stopPropagation();
                  saveEditedSession();
                }}
                title={t('tooltips.save')}
              >
                <Check className="h-3 w-3 text-green-600 dark:text-green-400" />
              </button>
              <button
                className="flex h-6 w-6 items-center justify-center rounded bg-muted/50 hover:bg-muted"
                onClick={(event) => {
                  event.stopPropagation();
                  onCancelEditingSession();
                }}
                title={t('tooltips.cancel')}
              >
                <X className="h-3 w-3 text-muted-foreground" />
              </button>
            </>
          ) : (
            <ActionMenu
              label={t('sessions.sessionOptions')}
              ariaLabel={t('sessions.sessionOptionsFor', { name: conversation.sessionTitle })}
              icon={MoreHorizontal}
              iconOnly
              portal
              variant="ghost"
              size="icon"
              onOpenChange={onOptionsOpen}
              triggerClassName="h-7 w-7 text-muted-foreground opacity-70 hover:bg-muted hover:opacity-100"
              menuClassName="w-[260px] rounded-xl p-1.5 shadow-xl"
              header={(
                <div className="mb-1 border-b border-border px-3 py-2">
                  <p className="truncate text-xs font-medium text-foreground" title={conversation.sessionTitle}>
                    {conversation.sessionTitle}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t('sessions.providerSession', { provider: providerLabel })}
                  </p>
                </div>
              )}
              items={[
                // Pinned-first, matching the mobile bottom sheets and SessionOptions.
                {
                  key: 'pin',
                  label: conversation.isPinned ? t('sessions.unpinSession') : t('sessions.pinSession'),
                  icon: conversation.isPinned ? PinOff : Pin,
                  onSelect: () => onTogglePinned(conversation.sessionId, !conversation.isPinned),
                },
                {
                  key: 'rename',
                  label: t('sessions.renameSession'),
                  icon: Edit2,
                  onSelect: () => onStartEditingSession(conversation.sessionId, conversation.sessionTitle),
                },
                {
                  key: 'copy',
                  label: copyLabel,
                  description: copyState === 'error' ? t('sessions.clickToTryAgain') : undefined,
                  icon: CopyStateIcon,
                  loading: isCopyPending,
                  closeOnSelect: false,
                  onSelect: handleCopyAction,
                },
                ...buildSessionOwnershipMenuItems({
                  parentSessionId,
                  canAssignParent,
                  onRequestAssignParent: requestAssignParent,
                  onClearParent: clearParent,
                  t,
                }),
                {
                  key: 'archive',
                  label: t('sessions.archiveSession'),
                  icon: Archive,
                  onSelect: () => onArchiveSession(conversation.sessionId),
                },
                {
                  key: 'delete',
                  label: t('sessions.deleteSession'),
                  icon: Trash2,
                  isDanger: true,
                  showDividerBefore: true,
                  onSelect: requestDeleteSession,
                },
              ]}
            />
          )}
        </div>}
      </div>
    </div>
  );
}

function RecentConversationSkeleton() {
  return (
    <div className="space-y-1 px-1" aria-label="Loading recent conversations">
      {Array.from({ length: 8 }).map((_, index) => (
        <div key={index} className="flex items-center gap-2 rounded-lg px-2 py-2.5">
          <div className="h-7 w-7 animate-pulse rounded-md bg-muted" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="h-3 animate-pulse rounded bg-muted" style={{ width: `${72 - index * 3}%` }} />
            <div className="h-2.5 w-1/2 animate-pulse rounded bg-muted/70" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Rendered by SidebarContent in the recents search mode to list recently active sessions across all projects. */
export default function SidebarRecentConversations({
  conversations,
  total,
  hasMore,
  isLoading,
  isLoadingMore,
  hasError,
  selectedSession,
  activeSessions,
  backgroundSessionIds,
  attentionSessions,
  currentTime,
  onConversationSelect,
  onLoadMore,
  onRetry,
  onRenameSession,
  onTogglePinned,
  onArchiveSession,
  onDeleteSession,
  onRequestBatchArchive,
  projects,
  selectedProject,
  onNewSession,
  t,
}: SidebarRecentConversationsProps) {
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionName, setEditingSessionName] = useState('');
  const [isManaging, setIsManaging] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());

  // Ownership writes go through the same provider the rows' menus use, so a
  // drop lands on the existing optimistic overlay and its error rollback.
  const setSessionParent = useSessionParentPicker()?.setSessionParent;

  // The drag's source row as the whole list item rather than only its id: a
  // drop target has to know whether the two sessions share a project before
  // offering itself, since the server refuses a cross-project filing.
  const [draggingConversation, setDraggingConversation] = useState<RecentConversationListItem | null>(null);
  // The row under the pointer, highlighted as the drop target. Owned by the list
  // rather than by the row: pressing Escape cancels a drag without firing any
  // dragleave, so a row that held this flag would keep its ring forever.
  const [dropTargetSessionId, setDropTargetSessionId] = useState<string | null>(null);

  const beginConversationDrag = useCallback((conversation: RecentConversationListItem) => {
    setDraggingConversation(conversation);
    setDropTargetSessionId(null);
  }, []);

  const endConversationDrag = useCallback(() => {
    setDraggingConversation(null);
    setDropTargetSessionId(null);
  }, []);

  const dropConversationOnRow = useCallback((targetSessionId: string) => {
    if (draggingConversation && draggingConversation.sessionId !== targetSessionId) {
      setSessionParent?.(draggingConversation.sessionId, targetSessionId);
    }
    setDraggingConversation(null);
    setDropTargetSessionId(null);
  }, [draggingConversation, setSessionParent]);

  // Blank space between the rows is the "move out" drop zone: a row stops the
  // event on its way down (it is either a target itself or deliberately inert),
  // so whatever reaches here is not over a session — which also means no row
  // should be highlighted.
  const handleListDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!draggingConversation || !event.dataTransfer?.types.includes(SESSION_OWNERSHIP_DRAG_MIME)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTargetSessionId(null);
  };

  // Leaving the list entirely stops the dragover stream, so this is what drops
  // the highlight. Moves inside the list reach this too and are ignored, so the
  // highlight does not flicker.
  const handleListDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    setDropTargetSessionId(null);
  };

  const handleListDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!draggingConversation || !event.dataTransfer?.types.includes(SESSION_OWNERSHIP_DRAG_MIME)) {
      return;
    }
    event.preventDefault();
    setSessionParent?.(draggingConversation.sessionId, null);
    setDraggingConversation(null);
    setDropTargetSessionId(null);
  };

  // Sessions that already own a child, so their row withholds "file under…"
  // (the tree is one level deep). Both sources are consulted: the feed is what
  // this list nests rows from, so a child drawn here always protects its
  // parent; the project payloads cover children that fell off their page. The
  // project pages alone are not enough — a child on a later page would leave
  // its parent looking childless while the tree below still nests it.
  const sessionsOwningChildren = useMemo(() => {
    const ids = new Set<string>();
    for (const conversation of conversations) {
      if (conversation.parentSessionId) {
        ids.add(conversation.parentSessionId);
      }
    }
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        if (session.parentSessionId) {
          ids.add(session.parentSessionId);
        }
      }
    }
    return ids;
  }, [conversations, projects]);

  // Running sessions can never be archived in bulk, so prune the selection as
  // sessions come and go (e.g. a session starts while manage mode is open).
  useEffect(() => {
    setSelectedSessionIds((current) => {
      const availableSessionIds = new Set(
        conversations
          .filter((conversation) => !activeSessions.has(conversation.sessionId))
          .map((conversation) => conversation.sessionId),
      );
      return new Set([...current].filter((sessionId) => availableSessionIds.has(sessionId)));
    });
  }, [activeSessions, conversations]);

  const startEditingSession = (sessionId: string, initialName: string) => {
    setEditingSessionId(sessionId);
    setEditingSessionName(initialName);
  };

  const cancelEditingSession = () => {
    setEditingSessionId(null);
    setEditingSessionName('');
  };

  const saveEditingSession = (sessionId: string, summary: string, provider: LLMProvider) => {
    onRenameSession(sessionId, summary, provider);
    setEditingSessionId(null);
    setEditingSessionName('');
  };

  const pinnedConversations = useMemo(
    () => conversations.filter((conversation) => conversation.isPinned),
    [conversations],
  );
  const unpinnedConversations = useMemo(
    () => conversations.filter((conversation) => !conversation.isPinned),
    [conversations],
  );
  const conversationById = useMemo(
    () => new Map(conversations.map((conversation) => [conversation.sessionId, conversation])),
    [conversations],
  );
  // The pinned and unpinned sections are separate forests on purpose: a parent
  // in the other section is not drawn, so the child stays top-level there and
  // keeps its "derived from" line instead of hanging under an invisible row.
  const pinnedTreeRows = useMemo(
    () => buildSessionTree(pinnedConversations.map(toTreeSession)),
    [pinnedConversations],
  );
  const unpinnedTreeRows = useMemo(
    () => buildSessionTree(unpinnedConversations.map(toTreeSession)),
    [unpinnedConversations],
  );
  // One collapse column for both sections, so their rows share a left edge even
  // when only one of them happens to contain a parent.
  const treeHasForks = useMemo(
    () => pinnedTreeRows.some((row) => row.hasChildren)
      || unpinnedTreeRows.some((row) => row.hasChildren),
    [pinnedTreeRows, unpinnedTreeRows],
  );
  const selectedSessionId = selectedSession?.id ?? null;
  const selectableSessionIds = conversations
    .filter((conversation) => !activeSessions.has(conversation.sessionId))
    .map((conversation) => conversation.sessionId);
  const areAllSelectableSessionsSelected = selectableSessionIds.length > 0
    && selectableSessionIds.every((sessionId) => selectedSessionIds.has(sessionId));

  const toggleBatchSelection = (sessionId: string) => {
    setSelectedSessionIds((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedSessionIds(
      areAllSelectableSessionsSelected ? new Set() : new Set(selectableSessionIds),
    );
  };

  const exitManaging = () => {
    setIsManaging(false);
    setSelectedSessionIds(new Set());
  };

  // New-session entry for the conversations tab. The projects state keeps
  // `selectedProject` synced to the session open in the chat window, so it is
  // the session's owning project whenever one is open; without one, fall back
  // to picking a project from the menu.
  const renderNewSessionControl = () => {
    if (selectedProject) {
      return (
        <button
          type="button"
          title={t('sessions.newSession')}
          aria-label={t('sessions.newSession')}
          className="flex h-7 w-7 flex-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          onClick={() => onNewSession(selectedProject)}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      );
    }

    return (
      <ActionMenu
        label={t('sessions.newSession')}
        ariaLabel={t('sessions.newSession')}
        icon={Plus}
        iconOnly
        portal
        variant="ghost"
        size="sm"
        disabled={projects.length === 0}
        triggerClassName="h-7 w-7 text-muted-foreground hover:bg-muted hover:text-foreground [&_svg]:size-3.5"
        items={projects.map((project) => ({
          key: project.projectId,
          label: project.displayName || project.fullPath || project.path || project.projectId,
          icon: Folder,
          onSelect: () => onNewSession(project),
        }))}
      />
    );
  };

  const requestBatchArchive = () => {
    onRequestBatchArchive([...selectedSessionIds], (archivedSessionIds) => {
      const archivedSessionIdSet = new Set(archivedSessionIds);
      setSelectedSessionIds((current) => new Set(
        [...current].filter((sessionId) => !archivedSessionIdSet.has(sessionId)),
      ));
      if (archivedSessionIds.length === selectedSessionIds.size) {
        setIsManaging(false);
      }
    });
  };

  // Opens the session a row is filed under. When the parent is on the current
  // page its own row wins, so its real project/provider travel with the open;
  // otherwise the workspace resolves the metadata from the server by id.
  const openParentSession = useCallback(
    (parentSessionId: string, fallbackProjectId: string | null, fallbackProvider: string) => {
      const parent = conversations.find(
        (candidate) => candidate.sessionId === parentSessionId,
      );
      if (parent) {
        onConversationSelect(parent.projectId, parent.sessionId, parent.provider);
        return;
      }
      onConversationSelect(fallbackProjectId, parentSessionId, fallbackProvider);
    },
    [conversations, onConversationSelect],
  );

  const renderConversationRow = (
    conversation: RecentConversationListItem,
    parentRendered: boolean,
  ) => {
    const isSelected = String(selectedSession?.id ?? '') === conversation.sessionId;
    const hasBackgroundWork = backgroundSessionIds.has(conversation.sessionId);
    return (
      <RecentConversationRow
        conversation={conversation}
        isSelected={isSelected}
        isProcessing={activeSessions.has(conversation.sessionId) && !hasBackgroundWork}
        hasBackgroundWork={hasBackgroundWork}
        attentionLevel={attentionSessions.get(conversation.sessionId)}
        sessionOwnsChildren={sessionsOwningChildren.has(conversation.sessionId)}
        parentRendered={parentRendered}
        isManaging={isManaging}
        isBatchSelected={selectedSessionIds.has(conversation.sessionId)}
        currentTime={currentTime}
        editingSessionId={editingSessionId}
        editingSessionName={editingSessionName}
        onEditingSessionNameChange={setEditingSessionName}
        onStartEditingSession={startEditingSession}
        onCancelEditingSession={cancelEditingSession}
        onSaveEditingSession={saveEditingSession}
        onTogglePinned={onTogglePinned}
        onConversationSelect={onConversationSelect}
        onOpenParentSession={openParentSession}
        onArchiveSession={onArchiveSession}
        onDeleteSession={onDeleteSession}
        onToggleBatchSelection={toggleBatchSelection}
        draggingSessionId={draggingConversation?.sessionId ?? null}
        isDropHighlighted={dropTargetSessionId === conversation.sessionId}
        draggingProjectId={draggingConversation?.projectId ?? null}
        onSessionDragStart={() => beginConversationDrag(conversation)}
        onSessionDragEnd={endConversationDrag}
        onSessionDragOver={setDropTargetSessionId}
        onSessionDropOnRow={dropConversationOnRow}
        t={t}
      />
    );
  };

  // The row after the last conversation: once it scrolls into view, the next
  // page loads, so older conversations arrive without clicking the button.
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  // Latest onLoadMore, so a new callback identity does not rebuild the observer.
  const onLoadMoreRef = useRef(onLoadMore);
  // The list length when a page was last requested by scrolling. A page that
  // added nothing (e.g. all duplicates) leaves it unchanged, which stops the
  // automatic loading instead of requesting the same page in a loop.
  const autoLoadedAtLengthRef = useRef<number | null>(null);
  // A full reload replaces the list, so a page requested during it would be
  // dropped; the observer comes back once the reload finishes.
  const canAutoLoadMore = hasMore && !isLoading && !isLoadingMore && !hasError;
  const conversationCount = conversations.length;

  useEffect(() => {
    onLoadMoreRef.current = onLoadMore;
  }, [onLoadMore]);

  // A full reload starts a new list, which may again have the stopped length.
  useEffect(() => {
    if (isLoading) {
      autoLoadedAtLengthRef.current = null;
    }
  }, [isLoading]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (
      !canAutoLoadMore
      || !sentinel
      || autoLoadedAtLengthRef.current === conversationCount
      || typeof IntersectionObserver === 'undefined'
    ) {
      return undefined;
    }

    // Re-created after each page (the loading flag and length change), so a
    // sentinel that is still visible after a short page loads the next one.
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) {
        return;
      }
      observer.disconnect();
      autoLoadedAtLengthRef.current = conversationCount;
      onLoadMoreRef.current();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canAutoLoadMore, conversationCount]);

  if (isLoading && conversations.length === 0) {
    return <RecentConversationSkeleton />;
  }

  if (hasError && conversations.length === 0) {
    return (
      <div className="px-4 py-10 text-center">
        <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">
          {t('recent.loadFailed', 'Could not load recent conversations')}
        </p>
        <Button variant="ghost" size="sm" className="mt-2" onClick={onRetry}>
          {t('buttons.retry', { ns: 'common', defaultValue: 'Try again' })}
        </Button>
      </div>
    );
  }

  if (conversations.length === 0) {
    return (
      <div className="px-4 py-10 text-center">
        <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">
          {t('recent.emptyTitle', 'No conversations yet')}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('recent.emptyDescription', 'Your most recently updated conversations will appear here.')}
        </p>
        <div className="mt-3 flex justify-center">{renderNewSessionControl()}</div>
      </div>
    );
  }

  return (
    <div
      className="px-1"
      data-testid="recent-conversations-list"
      onDragOver={handleListDragOver}
      onDragLeave={handleListDragLeave}
      onDrop={handleListDrop}
    >
      {/* Sticky so the new-session and manage controls stay reachable while the
          list scrolls. The opaque background keeps rows from showing through;
          the negative margin cancels the list's `px-1` so the stuck header
          covers the full width, with `px-3` restoring the original inset. */}
      <div className="sticky top-0 z-10 -mx-1 flex items-center justify-between border-b border-border/30 bg-background px-3 pb-1.5 pt-0.5">
        <span className="text-[11px] font-medium text-muted-foreground">
          {t('recent.title', 'Recent conversations')}
        </span>
        <div className="flex items-center gap-2">
          <span className="text-[10px] tabular-nums text-muted-foreground/70">{total}</span>
          {renderNewSessionControl()}
          {!isManaging && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-[11px]"
              onClick={() => setIsManaging(true)}
            >
              {t('sessions.manageSessions')}
            </Button>
          )}
        </div>
      </div>

      {pinnedConversations.length > 0 && (
        <div className="mb-2">
          <div className="flex items-center gap-1.5 px-2 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/80">
            <Pin className="h-3 w-3" />
            {t('recent.pinnedTitle', 'Pinned conversations')}
          </div>
          <SidebarSessionTree
            rows={pinnedTreeRows}
            revealSessionIds={[selectedSessionId, editingSessionId]}
            renderRow={(session, { parentRendered }) => {
              const conversation = conversationById.get(session.id);
              return conversation ? renderConversationRow(conversation, parentRendered) : null;
            }}
            reserveForkColumn={treeHasForks}
            t={t}
            testId="pinned-conversation-tree"
          />
        </div>
      )}

      {unpinnedConversations.length > 0 && (
        <div>
          {pinnedConversations.length > 0 && (
            <div className="px-2 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/80">
              {t('recent.unpinnedTitle', 'Recent conversations')}
            </div>
          )}
          <SidebarSessionTree
            rows={unpinnedTreeRows}
            revealSessionIds={[selectedSessionId, editingSessionId]}
            renderRow={(session, { parentRendered }) => {
              const conversation = conversationById.get(session.id);
              return conversation ? renderConversationRow(conversation, parentRendered) : null;
            }}
            reserveForkColumn={treeHasForks}
            t={t}
            testId="recent-conversation-tree"
          />
        </div>
      )}

      {hasMore && (
        // Kept as a button: a fallback where scrolling cannot trigger the load
        // (no IntersectionObserver, a failed page) and for keyboard users.
        <div ref={loadMoreSentinelRef} data-testid="recent-conversations-load-more">
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 h-8 w-full text-xs text-muted-foreground"
            onClick={onLoadMore}
            disabled={isLoadingMore}
          >
            {isLoadingMore ? (
              <>
                <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                {t('recent.loadingMore', 'Loading more...')}
              </>
            ) : t('recent.loadMore', 'Load older conversations')}
          </Button>
        </div>
      )}

      {isManaging && (
        <SidebarBatchSessionActions
          selectedCount={selectedSessionIds.size}
          selectableCount={selectableSessionIds.length}
          areAllSelected={areAllSelectableSessionsSelected}
          onToggleSelectAll={toggleSelectAll}
          onArchive={requestBatchArchive}
          onCancel={exitManaging}
          t={t}
        />
      )}
    </div>
  );
}
