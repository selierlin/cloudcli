import { memo, useState } from 'react';
import type { DragEvent } from 'react';
import { Check, MoreHorizontal, Pin } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Badge, LLMProviderLogo, Tooltip, buttonVariants } from '@/shared/ui';
import { cn, formatCompactAge } from '@/shared/utils';
import { SESSION_OWNERSHIP_DRAG_MIME } from '@/shared/constants';
import type { LLMProvider, Project, ProjectSession, SessionAttentionLevel, SessionWithProvider } from '@/shared/types';
import { createSessionViewModel } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { ActivitySlot, AttentionSlot, DraftSlot } from '@/modules/sidebar/SessionStatusIndicators';
import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';
import { useDraftScopes } from '@/modules/sidebar/hooks/useDraftScopes';
import { useSessionParentPicker } from '@/modules/sidebar/context/SessionParentPickerContext';
import SessionOptions from '@/modules/sidebar/SessionOptions';
import SessionOptionsSheet from '@/modules/sidebar/SessionOptionsSheet';

type SidebarSessionItemProps = {
  project: Project;
  session: SessionWithProvider;
  selectedSession: ProjectSession | null;
  isProcessing: boolean;
  /** True while the parent list is in manage (batch-select) mode. */
  isManaging: boolean;
  /** True when this row is selected in manage mode. */
  isBatchSelected: boolean;
  /** The session's turn has ended but the agents, workflows or commands it launched still run. */
  hasBackgroundWork: boolean;
  /** The unread level to flag beside the title, or undefined when nothing awaits the user. */
  attentionLevel?: SessionAttentionLevel;
  currentTime: Date;
  /** Resolved for this row, so a keystroke elsewhere does not invalidate it. */
  isEditing: boolean;
  renameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onTogglePinned: (sessionId: string, isPinned: boolean) => void;
  onToggleBatchSelection: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  /** Branches this session into an independent one; absent when its provider cannot. */
  onForkSession?: (session: SessionWithProvider) => void;
  /**
   * The session currently being dragged within this project, or null. Supplied
   * by the owning list so a row can tell a drag of its own row apart from one of
   * a sibling, and can refuse a foreign drag.
   */
  draggingSessionId: string | null;
  /** True while this row is the drop target the pointer is over. */
  isDropHighlighted: boolean;
  /** Starts a drag of this row; the list owns the drag state. */
  onSessionDragStart: (sessionId: string) => void;
  /** Ends the drag without a drop (Escape, or a drop outside any target). */
  onSessionDragEnd: () => void;
  /** Reports that the pointer is over this row, so the list can highlight it. */
  onSessionDragOver: (targetSessionId: string) => void;
  /** Files the dragged session under this row. */
  onSessionDropOnRow: (targetSessionId: string) => void;
  onArchiveSession: (sessionId: string) => void;
  t: TFunction;
};

/** Rendered by SidebarProjectSessions for one session row, including its rename, copy, fork, archive and delete controls. */
function SidebarSessionItem({
  project,
  session,
  selectedSession,
  isProcessing,
  isManaging,
  isBatchSelected,
  hasBackgroundWork,
  attentionLevel,
  currentTime,
  isEditing,
  renameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onProjectSelect,
  onSessionSelect,
  onTogglePinned,
  onToggleBatchSelection,
  onDeleteSession,
  onForkSession,
  draggingSessionId,
  isDropHighlighted,
  onSessionDragStart,
  onSessionDragEnd,
  onSessionDragOver,
  onSessionDropOnRow,
  onArchiveSession,
  t,
}: SidebarSessionItemProps) {
  const isCompact = useCompactSidebar();
  const sessionView = createSessionViewModel(session, t);
  const isSelected = selectedSession?.id === session.id;
  const compactSessionAge = formatCompactAge(sessionView.sessionTime, currentTime);
  const [isMobileOptionsOpen, setIsMobileOptionsOpen] = useState(false);
  // Unread is a channel of its own on the row's right edge; bolding the title
  // echoes it there so the left edge stays free for the activity indicator.
  const isUnread = Boolean(attentionLevel) && !isSelected;
  // A pen beside the unread dot: the scope holds input the user wrote but never
  // sent. Survives opening the session, unlike the dot.
  const hasDraft = useDraftScopes().has(session.id);

  // Sessions are owned by a project identified by `projectId` (DB primary key)
  // after the projectName → projectId migration.
  const selectMobileSession = () => {
    if (isManaging) {
      if (!isProcessing) {
        onToggleBatchSelection(session.id);
      }
      return;
    }

    onProjectSelect(project);
    onSessionSelect(session, project.projectId);
  };

  // The desktop menu and the touch sheet both read their actions from
  // SessionOptions / SessionOptionsSheet; the row only owns the sheet's open
  // state, which its trigger toggles.
  const setMobileOptionsOpen = (open: boolean) => {
    setIsMobileOptionsOpen(open);
    if (!open && isEditing) {
      onCancelEditingSession();
    }
  };

  // Ownership controls come from the sidebar's picker provider. A session that
  // already owns children cannot be filed under another (the tree is one level
  // deep), so the picker is withheld for it and the server rule is never hit.
  const parentPicker = useSessionParentPicker();
  const parentSessionId = session.parentSessionId ?? null;
  const ownsChildSessions = (project.sessions ?? []).some(
    (candidate) => candidate.id !== session.id && (candidate.parentSessionId ?? null) === session.id,
  );
  const canAssignParent = Boolean(parentPicker) && !ownsChildSessions;
  const requestAssignParent = parentPicker
    ? () => parentPicker.requestAssignParent({
        sessionId: session.id,
        projectId: project.projectId,
        name: sessionView.sessionName,
        parentSessionId,
      })
    : undefined;
  const clearParent = parentPicker && parentSessionId
    ? () => parentPicker.setSessionParent(session.id, null)
    : undefined;

  // Desktop drag is the mouse shortcut for the same move the menu offers, so it
  // is offered in exactly the same cases — minus manage mode (a drag would fight
  // the batch selection) and the compact layout (touch has no hover or drag).
  const canDragSession = canAssignParent && !isCompact && !isManaging;
  // Only a top-level row can adopt a child: the tree is one level deep, so a row
  // that already has a parent is not a drop target.
  const isSessionDropTarget = Boolean(draggingSessionId) && !parentSessionId;
  // The row the pointer picked up. Fading it is the only visual that tells the
  // user a drag is in flight and which row is moving.
  const isDragging = draggingSessionId === session.id;

  // The row itself is the drag source, not a handle: pressing the left button on
  // the card and moving starts the drag, so there is no affordance to discover
  // and no layout that shifts on hover. Only the built-in drag ghost shows that
  // a drag is live, plus the source row fading (see `isDragging`). A row that
  // cannot be filed never gets here — it is not draggable at all.
  const startSessionDrag = (event: DragEvent<HTMLAnchorElement>) => {
    // Firefox only starts a drag once a payload is set. The id is never read
    // back out of the payload (the owning list holds the source), so the value
    // only has to exist.
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(SESSION_OWNERSHIP_DRAG_MIME, session.id);
    onSessionDragStart(session.id);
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
    if (!isSessionDropTarget || draggingSessionId === session.id) {
      return;
    }
    event.preventDefault();
    dataTransfer.dropEffect = 'move';
    // The highlight is the list's state, not this row's: a drag can end without
    // any dragleave reaching the row (Chromium fires none when Escape cancels a
    // drag), so a row that owned the flag could leave a ring behind for good.
    onSessionDragOver(session.id);
  };

  const completeSessionDrag = (event: DragEvent<HTMLAnchorElement>) => {
    const dataTransfer = event.dataTransfer;
    if (!draggingSessionId || !dataTransfer?.types.includes(SESSION_OWNERSHIP_DRAG_MIME)) {
      return;
    }
    event.stopPropagation();
    if (!isSessionDropTarget || draggingSessionId === session.id) {
      return;
    }
    event.preventDefault();
    onSessionDropOnRow(session.id);
  };

  return (
    <div className="group relative">
      <ActivitySlot
        isProcessing={isProcessing}
        hasBackgroundWork={hasBackgroundWork}
        className="left-0 -translate-x-1"
        t={t}
      />

      {isCompact && (
      <div>
        <div
          className={cn(
            // py-1.5 trims the touch layout to ~52px without going as low as
            // the desktop row's 48px.
            'px-2 py-1.5 mx-3 my-0.5 rounded-md bg-card border active:scale-[0.98] transition-all duration-150 relative',
            isSelected
              ? 'border-primary/40 shadow-[inset_3px_0_0_0_hsl(var(--primary))]'
              : '',
            !isSelected && isProcessing
              ? 'border-border/60 bg-muted/20'
              : 'border-border/30',
          )}
          onClick={selectMobileSession}
        >
          <div className={cn('flex items-center gap-2', isManaging && isProcessing && 'cursor-not-allowed opacity-60')}>
            {isManaging && (
              <span
                role="checkbox"
                aria-checked={isBatchSelected}
                aria-label={isProcessing
                  ? t('sessions.runningSessionCannotBeArchived')
                  : t('sessions.selectSession', { name: sessionView.sessionName })}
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
            <div className="rounded-md flex items-center justify-center flex-shrink-0 w-6 h-6">
              <LLMProviderLogo provider={session.__provider} className="h-5 w-5" />
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <div
                  className={cn('min-w-0 truncate text-sm text-foreground', isUnread ? 'font-bold' : 'font-normal')}
                  title={sessionView.sessionName}
                >
                  {sessionView.sessionName}
                </div>
                {session.isPinned && (
                  <Tooltip content={t('sessions.pinnedSession')} position="top">
                    <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center text-muted-foreground">
                      <Pin className="h-3 w-3 fill-current" aria-hidden="true" />
                    </span>
                  </Tooltip>
                )}
                <span className="ml-auto flex flex-shrink-0 items-center gap-1.5">
                  {compactSessionAge && (
                    <span className="text-[11px] text-muted-foreground">{compactSessionAge}</span>
                  )}
                  {compactSessionAge && (isUnread || hasDraft) && <span className="text-[11px] text-muted-foreground/40">·</span>}
                  <DraftSlot hasDraft={hasDraft} isSelected={isSelected} t={t} />
                  <AttentionSlot level={attentionLevel} isSelected={isSelected} t={t} />
                </span>
              </div>
              <div className="mt-0.5 flex items-center">
                {sessionView.messageCount > 0 && (
                  <Badge variant="secondary" className="px-1 py-0 text-xs">
                    {sessionView.messageCount}
                  </Badge>
                )}
              </div>
            </div>

            {!isManaging && (
              <button
                type="button"
                aria-label={t('sessions.sessionOptionsFor', { name: sessionView.sessionName })}
                aria-haspopup="dialog"
                aria-expanded={isMobileOptionsOpen}
                className="ml-1 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted active:scale-95"
                onClick={(event) => {
                  event.stopPropagation();
                  setMobileOptionsOpen(true);
                }}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        <SessionOptionsSheet
          open={isMobileOptionsOpen}
          onOpenChange={setMobileOptionsOpen}
          sessionId={session.id}
          sessionName={sessionView.sessionName}
          provider={session.__provider}
          projectId={project.projectId}
          isProcessing={isProcessing}
          isEditing={isEditing}
          renameDraft={renameDraft}
          onRenameDraftChange={onRenameDraftChange}
          onStartEditingSession={onStartEditingSession}
          onCancelEditingSession={onCancelEditingSession}
          onSaveEditingSession={onSaveEditingSession}
          onArchiveSession={onArchiveSession}
          onDeleteSession={onDeleteSession}
          onFork={onForkSession ? () => onForkSession(session) : undefined}
          isPinned={session.isPinned}
          onTogglePinned={onTogglePinned}
          parentSessionId={parentPicker ? parentSessionId : undefined}
          canAssignParent={canAssignParent}
          onRequestAssignParent={requestAssignParent}
          onClearParent={clearParent}
          t={t}
        />
      </div>
      )}

      {!isCompact && (
      <div>
        <a
          href={`/session/${session.id}`}
          className={cn(
            buttonVariants({ variant: 'ghost' }),
            // py-1 keeps a row with a message badge at ~48px, matching the
            // Conversations feed's ordinary row; a row without one stays
            // shorter rather than being padded out to the same box.
            'h-auto w-full justify-start rounded-md border bg-card px-2 py-1 text-left font-normal transition-all duration-150',
            isManaging ? 'pr-2' : 'pr-11',
            isSelected
              ? 'border-primary/40 shadow-[inset_3px_0_0_0_hsl(var(--primary))]'
              : 'border-border/30',
            !isSelected && isProcessing
              ? 'border-border/60 bg-muted/20 hover:bg-muted/25'
              : 'hover:bg-accent',
            isManaging && isProcessing && 'cursor-not-allowed opacity-60',
            // The row is the drag source, so the pointer carries the move; the
            // fade is the only affordance, and only while a drag is live.
            isDragging && 'opacity-50',
            // A ring, not a border or a background, so it can mark the row under
            // a drag without colliding with the selected/running border above.
            isDropHighlighted && 'ring-2 ring-inset ring-primary/60',
          )}
          draggable={canDragSession}
          onDragStart={startSessionDrag}
          onDragEnd={onSessionDragEnd}
          onDragOver={acceptSessionDrag}
          onDrop={completeSessionDrag}
          // Left-click keeps in-app navigation; Ctrl/Cmd/middle-click and the
          // native right-click menu use the href to open a new tab/window.
          onClick={(event) => {
            if (isManaging) {
              event.preventDefault();
              if (!isProcessing) {
                onToggleBatchSelection(session.id);
              }
              return;
            }

            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            if (event.detail > 1) return;
            onSessionSelect(session, project.projectId);
          }}
        >
          <div className="flex w-full min-w-0 items-center gap-2">
            {isManaging && (
              <span
                role="checkbox"
                aria-checked={isBatchSelected}
                aria-label={isProcessing
                  ? t('sessions.runningSessionCannotBeArchived')
                  : t('sessions.selectSession', { name: sessionView.sessionName })}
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
            <div className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md">
              <LLMProviderLogo provider={session.__provider} className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <div
                  className={cn('min-w-0 truncate text-sm text-foreground', isUnread ? 'font-bold' : 'font-normal')}
                  title={sessionView.sessionName}
                  onDoubleClick={(event) => {
                    if (isManaging || isEditing || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    event.stopPropagation();
                    onStartEditingSession(project.projectId, session.id, sessionView.sessionName);
                  }}
                >
                  {sessionView.sessionName}
                </div>
                <span className="ml-auto flex flex-shrink-0 items-center gap-1.5">
                  <DraftSlot hasDraft={hasDraft} isSelected={isSelected} t={t} />
                  <AttentionSlot level={attentionLevel} isSelected={isSelected} t={t} />
                  {compactSessionAge && (isUnread || hasDraft) && <span className="text-[11px] text-muted-foreground/40">·</span>}
                  {compactSessionAge && (
                    <span
                      className={cn(
                        'text-[11px] text-muted-foreground transition-opacity duration-200',
                        isEditing ? 'opacity-0' : 'group-hover:opacity-0',
                      )}
                    >
                      {compactSessionAge}
                    </span>
                  )}
                  {session.isPinned ? (
                    <Tooltip content={t('sessions.pinnedSession')} position="top">
                      <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center text-muted-foreground">
                        <Pin className="!h-3 !w-3 fill-current" aria-hidden="true" />
                      </span>
                    </Tooltip>
                  ) : (
                    <span className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                  )}
                </span>
              </div>
              <div className="mt-0.5 flex items-center">
                {sessionView.messageCount > 0 && <Badge variant="secondary" className="px-1 py-0 text-xs">{sessionView.messageCount}</Badge>}
              </div>
            </div>
          </div>
        </a>

        {!isManaging && (
          <SessionOptions
            className="absolute right-2 top-1/2 -translate-y-1/2 transform transition-all duration-200"
            sessionId={session.id}
            sessionName={sessionView.sessionName}
            provider={session.__provider}
            projectId={project.projectId}
            isProcessing={isProcessing}
            isEditing={isEditing}
            renameDraft={renameDraft}
            onRenameDraftChange={onRenameDraftChange}
            onStartEditingSession={onStartEditingSession}
            onCancelEditingSession={onCancelEditingSession}
            onSaveEditingSession={onSaveEditingSession}
            onArchiveSession={onArchiveSession}
            onDeleteSession={onDeleteSession}
            onFork={onForkSession ? () => onForkSession(session) : undefined}
            isPinned={session.isPinned}
            onTogglePinned={onTogglePinned}
            parentSessionId={parentPicker ? parentSessionId : undefined}
            canAssignParent={canAssignParent}
            onRequestAssignParent={requestAssignParent}
            onClearParent={clearParent}
            t={t}
          />
        )}
      </div>
      )}
    </div>
  );
}

/**
 * Memoized: a websocket session delta re-renders the sidebar roughly every
 * 0.5-2s during a run, and a rename keystroke re-renders it per character.
 *
 * SidebarProjectSessions hands every row but the one being renamed a constant
 * draft, and the session objects come from a per-project cache, so the compare
 * succeeds for the rest. See sidebarRowProps.test.tsx.
 */
export default memo(SidebarSessionItem);
