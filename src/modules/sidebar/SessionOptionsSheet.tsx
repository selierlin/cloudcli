import { useEffect, useId } from 'react';
import { Check, Loader2, X } from 'lucide-react';

import { Dialog, DialogContent, DialogTitle, LLMProviderLogo } from '@/shared/ui';
import { cn, isImeKeyEvent } from '@/shared/utils';
import type { SessionOptionInput } from '@/modules/sidebar/hooks/useSessionOptionActions';
import { useSessionOptionActions } from '@/modules/sidebar/hooks/useSessionOptionActions';

type SessionOptionsSheetProps = SessionOptionInput & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

// Actions that leave the sheet open so their own feedback stays visible: the
// pin label flips, rename swaps in the input, and copy reports its result.
const KEEP_SHEET_OPEN = new Set(['pin', 'rename', 'copy', 'copy-file-path']);

const SHEET_ROW_CLASS = 'flex min-h-12 w-full items-center gap-3 rounded-xl px-4 py-3 text-left transition-colors';

/**
 * The touch-layout session options, shared by the Projects list's session row
 * and the Conversations feed's row. Rows come from `useSessionOptionActions`,
 * the same source as the desktop `SessionOptions` menu, so the two layouts stay
 * in step. The owning row keeps its trigger button and only controls `open`.
 */
export default function SessionOptionsSheet({
  open,
  onOpenChange,
  ...input
}: SessionOptionsSheetProps) {
  const {
    sessionId,
    sessionName,
    provider,
    projectId,
    isEditing,
    renameDraft,
    onRenameDraftChange,
    onCancelEditingSession,
    onSaveEditingSession,
    t,
  } = input;
  const { actions, providerLabel, copyState, filePathCopyState, canRename, setOptionsOpen } =
    useSessionOptionActions(input);
  const descriptionId = useId();

  // The trigger lives in the row, so a controlled open never reaches the
  // Dialog's onOpenChange; drive the lazy copy-id fetch from the prop instead.
  useEffect(() => {
    setOptionsOpen(open);
  }, [open, setOptionsOpen]);

  const saveRename = () => {
    if (!canRename) {
      onCancelEditingSession();
      return;
    }
    onSaveEditingSession(projectId ?? '', sessionId, renameDraft, provider);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={descriptionId}
        wrapperClassName="md:hidden"
        style={{ bottom: 'var(--keyboard-height, 0px)' }}
        animationClassName="animate-bottom-sheet-content-show motion-reduce:animate-none"
        className="bottom-0 left-0 top-auto max-w-none translate-x-0 translate-y-0 rounded-b-none rounded-t-2xl border-x-0 border-b-0 px-4 pb-safe-area-inset-bottom pt-3"
      >
        <DialogTitle>{t('sessions.sessionOptions')}</DialogTitle>
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden="true" />

        <div className="mb-4 flex items-center gap-3 px-1">
          <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-muted">
            <LLMProviderLogo provider={provider} className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground" title={sessionName}>
              {sessionName}
            </p>
            <p id={descriptionId} className="text-xs text-muted-foreground">
              {t('sessions.providerSession', { provider: providerLabel })}
            </p>
          </div>
        </div>

        {isEditing ? (
          <div className="mb-3 space-y-2">
            <label htmlFor={`mobile-session-rename-${sessionId}`} className="block px-1 text-xs font-medium text-muted-foreground">
              {t('sessions.sessionName')}
            </label>
            <input
              id={`mobile-session-rename-${sessionId}`}
              type="text"
              value={renameDraft}
              onChange={(event) => onRenameDraftChange(event.target.value)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Enter' && !isImeKeyEvent(event)) {
                  saveRename();
                }
              }}
              className="w-full rounded-xl border-2 border-primary/40 bg-background px-3 py-3 text-foreground shadow-sm focus:border-primary focus:outline-none"
              autoFocus
              autoComplete="off"
              // 16px keeps iOS Safari from zooming the viewport on focus.
              style={{ fontSize: '16px' }}
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={saveRename}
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
            {actions.map((action) => {
              const Icon = action.icon;
              // Copy rows reflect their own async state (copied / failed),
              // matching the desktop menu's inline feedback.
              const copyActionState = action.key === 'copy'
                ? copyState
                : action.key === 'copy-file-path'
                  ? filePathCopyState
                  : null;
              const tone = copyActionState
                ? copyActionState === 'copied'
                  ? 'success'
                  : copyActionState === 'error'
                    ? 'error'
                    : 'default'
                : action.isDanger
                  ? 'danger'
                  : 'default';

              return (
                <button
                  key={action.key}
                  type="button"
                  disabled={action.loading}
                  onClick={() => {
                    if (!KEEP_SHEET_OPEN.has(action.key)) {
                      onOpenChange(false);
                    }
                    action.onSelect();
                  }}
                  className={cn(
                    SHEET_ROW_CLASS,
                    tone === 'danger'
                      ? 'text-red-600 active:bg-red-500/10 dark:text-red-400'
                      : tone === 'success'
                        ? 'border border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-300'
                        : tone === 'error'
                          ? 'border border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                          : 'border border-border bg-muted/35 text-foreground active:bg-muted',
                  )}
                >
                  {action.loading
                    ? <Loader2 className="h-5 w-5 flex-shrink-0 animate-spin" />
                    : Icon && <Icon className="h-5 w-5 flex-shrink-0" />}
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{action.label}</span>
                    {action.sheetDescription && (
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        {action.sheetDescription}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {!isEditing && (
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="mb-3 mt-2 min-h-11 w-full rounded-xl text-sm font-medium text-muted-foreground transition-colors active:bg-muted"
          >
            {t('actions.cancel')}
          </button>
        )}
      </DialogContent>
    </Dialog>
  );
}
