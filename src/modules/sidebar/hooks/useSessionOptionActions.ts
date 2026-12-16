import { useCallback } from 'react';
import { Archive, Edit2, GitBranch, Pin, PinOff, Sparkles, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import type { ActionMenuItem } from '@/shared/ui';
import type { LLMProvider } from '@/shared/types';
import { useSessionForkingProviders } from '@/shared/hooks/useProviderCapabilities';
import { useProviderSessionIdCopy } from '@/modules/sidebar/hooks/useProviderSessionIdCopy';
import { useTranscriptPathCopy } from '@/modules/sidebar/hooks/useTranscriptPathCopy';
import { useRegenerateSessionTitle } from '@/modules/sidebar/hooks/useRegenerateSessionTitle';
import { PROVIDER_LABELS } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { buildSessionOwnershipMenuItems } from '@/modules/sidebar/utils/sessionOwnershipMenuItems';

/**
 * Inputs for one session row's options. The row's desktop menu
 * (`SessionOptions`) and touch sheet (`SessionOptionsSheet`) both feed this
 * object to `useSessionOptionActions`, so the two renderings share one list of
 * actions instead of drifting apart one fix at a time.
 *
 * Callbacks are those of the owning list: the Projects list passes a project
 * id and a rename keyed by it, while the Conversations feed passes its own
 * `projectId` (possibly null) and drops the id when saving.
 */
export type SessionOptionInput = {
  sessionId: string;
  sessionName: string;
  provider: LLMProvider;
  /** The project that owns the session, or null where the row does not know it. */
  projectId: string | null;
  /** A running session cannot be archived, deleted or forked. */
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
  isPinned?: boolean;
  /** Pins or unpins this session; absent where the row does not offer pinning. */
  onTogglePinned?: (sessionId: string, isPinned: boolean) => void;
  /** The session's current parent, or null when it is top-level. `undefined` hides the ownership items. */
  parentSessionId?: string | null;
  /** Offers "file under…"; withheld when the session owns children or no picker is mounted. */
  canAssignParent?: boolean;
  onRequestAssignParent?: () => void;
  onClearParent?: () => void;
  /** Withheld where the row has nowhere to send an archive or delete. */
  canDelete?: boolean;
  /**
   * Whether rename is offered. Defaults to "the row knows its project"; the
   * Conversations feed overrides it because its rename is keyed by session only.
   */
  canRename?: boolean;
  /** The explicit AI title rewrite; both lists currently offer it. */
  canRegenerateTitle?: boolean;
  t: TFunction;
};

/**
 * A menu row plus the sheet-only second line. The sheet's wording for a failed
 * copy is "tap to try again" while the menu says "click", so the two hint lines
 * travel separately rather than being re-derived by each renderer.
 */
type SessionOptionAction = ActionMenuItem & {
  sheetDescription?: string;
};

/**
 * Builds the session options shared by `SessionOptions` (desktop menu) and
 * `SessionOptionsSheet` (touch sheet). Keeping the ordering and availability
 * rules here is what stops the two lists' menus from diverging.
 */
export function useSessionOptionActions({
  sessionId,
  sessionName,
  provider,
  projectId,
  isProcessing,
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
  canRename = projectId !== null,
  canRegenerateTitle = true,
  onStartEditingSession,
  t,
}: SessionOptionInput) {
  const providerLabel = PROVIDER_LABELS[provider];
  const {
    copyState,
    copyLabel,
    setOptionsOpen: setProviderIdOptionsOpen,
    handleCopyAction,
    isCopyPending,
    CopyStateIcon,
  } = useProviderSessionIdCopy(sessionId, providerLabel, t);
  const {
    copyState: filePathCopyState,
    copyLabel: filePathCopyLabel,
    setOptionsOpen: setTranscriptPathOptionsOpen,
    handleCopyAction: handleCopyFilePathAction,
    isCopyPending: isFilePathCopyPending,
    CopyStateIcon: FilePathCopyStateIcon,
  } = useTranscriptPathCopy(sessionId, providerLabel, t);
  // Both copy actions load lazily when the menu opens; keep one stable callback
  // so ActionMenu does not rebuild its document listeners on every render.
  const setOptionsOpen = useCallback((open: boolean) => {
    setProviderIdOptionsOpen(open);
    setTranscriptPathOptionsOpen(open);
  }, [setProviderIdOptionsOpen, setTranscriptPathOptionsOpen]);
  const { isRegenerating, regenerate } = useRegenerateSessionTitle(sessionId, t);

  // Read from the backend capability matrix rather than branching on the
  // provider id here; the request is cached module-side, so every row shares one.
  const forkableProviders = useSessionForkingProviders();
  const canFork = Boolean(onFork) && forkableProviders.has(provider) && !isProcessing;

  const actions: SessionOptionAction[] = [
    // Pinned-first, matching the mobile bottom sheet and every other session
    // menu; keep every session menu in this order.
    ...(onTogglePinned ? [{
      key: 'pin',
      label: isPinned ? t('sessions.unpinSession') : t('sessions.pinSession'),
      icon: isPinned ? PinOff : Pin,
      onSelect: () => onTogglePinned(sessionId, !isPinned),
    }] : []),
    ...(canRename ? [{
      key: 'rename',
      label: t('sessions.renameSession'),
      icon: Edit2,
      onSelect: () => onStartEditingSession(projectId ?? '', sessionId, sessionName),
    }] : []),
    ...(canRegenerateTitle ? [{
      key: 'regenerate-title',
      label: t('sessions.regenerateTitle'),
      description: t('sessions.regenerateTitleDescription'),
      icon: Sparkles,
      loading: isRegenerating,
      onSelect: () => {
        void regenerate();
      },
    }] : []),
    {
      key: 'copy',
      label: copyLabel,
      description: copyState === 'error' ? t('sessions.clickToTryAgain') : undefined,
      sheetDescription: copyState === 'error' ? t('sessions.tapToTryAgain') : undefined,
      icon: CopyStateIcon,
      loading: isCopyPending,
      closeOnSelect: false,
      onSelect: handleCopyAction,
    },
    {
      key: 'copy-file-path',
      label: filePathCopyLabel,
      description: filePathCopyState === 'error' ? t('sessions.clickToTryAgain') : undefined,
      sheetDescription: filePathCopyState === 'error' ? t('sessions.tapToTryAgain') : undefined,
      icon: FilePathCopyStateIcon,
      loading: isFilePathCopyPending,
      closeOnSelect: false,
      onSelect: handleCopyFilePathAction,
    },
    ...(canFork && onFork ? [{
      key: 'fork',
      label: t('sessions.forkSession'),
      description: t('sessions.forkSessionDescription'),
      sheetDescription: t('sessions.forkSessionDescription'),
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
  ];

  return {
    actions,
    providerLabel,
    copyState,
    filePathCopyState,
    canRename,
    /** Pushes the lazy copy fetches and their resets, bound to the menu/sheet open state. */
    setOptionsOpen,
  };
}
