import { useEffect, useRef } from 'react';
import { Archive, Check, Edit2, GitBranch, MoreHorizontal, Pin, PinOff, Sparkles, Trash2, X } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu } from '@/shared/ui';
import { cn, isImeKeyEvent } from '@/shared/utils';
import type { LLMProvider } from '@/shared/types';
import { useSessionForkingProviders } from '@/shared/hooks/useProviderCapabilities';
import { useProviderSessionIdCopy } from '@/modules/sidebar/hooks/useProviderSessionIdCopy';
import { useRegenerateSessionTitle } from '@/modules/sidebar/hooks/useRegenerateSessionTitle';
import { PROVIDER_LABELS } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { buildSessionOwnershipMenuItems } from '@/modules/sidebar/utils/sessionOwnershipMenuItems';

type SessionOptionsProps = {
  sessionId: string;
  sessionName: string;
  provider: LLMProvider;
  /**
   * The project that owns the session. Null where the row does not know it, in
   * which case rename is withheld rather than guessed — it is keyed by project.
   */
  projectId: string | null;
  /** A running session cannot be archived, deleted or forked, matching the Projects row. */
  isProcessing: boolean;
  isEditing: boolean;
  renameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectId: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onArchiveSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  /** Bound by the caller, which owns the session object the fork needs. */
  onFork?: () => void;
  /** Whether this session is currently pinned; rows surface pin/unpin in the menu. */
  isPinned?: boolean;
  /** Pins or unpins this session; absent where the row does not offer pinning. */
  onTogglePinned?: (sessionId: string, isPinned: boolean) => void;
  /**
   * The session's current parent, or null when it is top-level. `undefined`
   * hides the ownership items, which is what a call site without a mounted
   * parent picker wants.
   */
  parentSessionId?: string | null;
  /** Offers "file under…"; withheld when the session owns children or no picker is mounted. */
  canAssignParent?: boolean;
  /** Opens the parent picker for this session. */
  onRequestAssignParent?: () => void;
  /** Moves this session back to the top level; offered only when it has a parent. */
  onClearParent?: () => void;
  /** Withheld where the row has nowhere to send an archive or delete. */
  canDelete?: boolean;
  className?: string;
  t: TFunction;
};

/**
 * A session row's controls: the options menu, and the inline rename that
 * replaces it while a rename is open.
 *
 * Shared by the Projects list and the Conversations list so the two rows cannot
 * drift — the first cut of the Conversations row copied this markup, which is
 * how two rows end up diverging one fix at a time. Callers keep only what is
 * genuinely theirs: where the controls sit, and whether archiving and deleting
 * are offered.
 */
export default function SessionOptions({
  sessionId,
  sessionName,
  provider,
  projectId,
  isProcessing,
  isEditing,
  renameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onArchiveSession,
  onDeleteSession,
  onFork,
  isPinned = false,
  onTogglePinned,
  parentSessionId,
  canAssignParent = false,
  onRequestAssignParent,
  onClearParent,
  canDelete = true,
  className,
  t,
}: SessionOptionsProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const providerLabel = PROVIDER_LABELS[provider];
  const { copyState, copyLabel, setOptionsOpen, handleCopyAction, isCopyPending, CopyStateIcon } =
    useProviderSessionIdCopy(sessionId, providerLabel, t);
  const { isRegenerating, regenerate } = useRegenerateSessionTitle(sessionId, t);

  // Read from the backend capability matrix rather than branching on the
  // provider id here; the request is cached module-side, so every row shares one.
  const forkableProviders = useSessionForkingProviders();
  const canFork = Boolean(onFork) && forkableProviders.has(provider) && !isProcessing;

  // While editing, dismiss only when the click lands outside the rename panel,
  // matching Escape and the cancel button.
  useEffect(() => {
    if (!isEditing) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      const container = containerRef.current;
      if (container && !container.contains(event.target as Node)) {
        onCancelEditingSession();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [isEditing, onCancelEditingSession]);

  const saveRename = () => {
    if (projectId === null) {
      onCancelEditingSession();
      return;
    }
    onSaveEditingSession(projectId, sessionId, renameDraft, provider);
  };

  return (
    <div ref={containerRef} className={cn('flex items-center gap-1', className)}>
      {isEditing ? (
        <>
          <input
            type="text"
            value={renameDraft}
            onChange={(event) => onRenameDraftChange(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter' && !isImeKeyEvent(event)) {
                saveRename();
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
              saveRename();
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
          ariaLabel={t('sessions.sessionOptionsFor', { name: sessionName })}
          icon={MoreHorizontal}
          iconOnly
          portal
          variant="ghost"
          size="icon"
          onOpenChange={setOptionsOpen}
          triggerClassName="h-7 w-7 text-muted-foreground opacity-70 hover:bg-muted hover:opacity-100"
          menuClassName="w-[260px] rounded-xl p-1.5 shadow-xl"
          header={(
            <div className="mb-1 border-b border-border px-3 py-2">
              <p className="truncate text-xs font-medium text-foreground" title={sessionName}>
                {sessionName}
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">{t('sessions.providerSession', { provider: providerLabel })}</p>
            </div>
          )}
          items={[
            // Pinned-first, matching the mobile bottom sheets and the
            // SidebarContent rows; keep every session menu in this order.
            ...(onTogglePinned ? [{
              key: 'pin',
              label: isPinned ? t('sessions.unpinSession') : t('sessions.pinSession'),
              icon: isPinned ? PinOff : Pin,
              onSelect: () => onTogglePinned(sessionId, !isPinned),
            }] : []),
            ...(projectId !== null ? [{
              key: 'rename',
              label: t('sessions.renameSession'),
              icon: Edit2,
              onSelect: () => onStartEditingSession(projectId, sessionId, sessionName),
            }] : []),
            {
              key: 'regenerate-title',
              label: t('sessions.regenerateTitle'),
              description: t('sessions.regenerateTitleDescription'),
              icon: Sparkles,
              loading: isRegenerating,
              onSelect: () => {
                void regenerate();
              },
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
            ...(canFork && onFork ? [{
              key: 'fork',
              label: t('sessions.forkSession'),
              description: t('sessions.forkSessionDescription'),
              icon: GitBranch,
              onSelect: onFork,
            }] : []),
            ...buildSessionOwnershipMenuItems({
              parentSessionId: parentSessionId ?? null,
              canAssignParent,
              onRequestAssignParent,
              onClearParent,
              t,
            }),
            ...(canDelete && !isProcessing ? [{
              key: 'archive',
              label: t('sessions.archiveSession'),
              icon: Archive,
              showDividerBefore: true,
              onSelect: () => onArchiveSession(sessionId),
            }, {
              key: 'delete',
              label: t('sessions.deleteSession'),
              icon: Trash2,
              isDanger: true,
              onSelect: () => onDeleteSession(sessionId, sessionName),
            }] : []),
          ]}
        />
      )}
    </div>
  );
}
