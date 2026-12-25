import { useEffect, useRef, useState } from 'react';
import { Check, MoreHorizontal, X } from 'lucide-react';

import { ActionMenu } from '@/shared/ui';
import { cn, isImeKeyEvent } from '@/shared/utils';
import type { SessionOptionInput } from '@/modules/sidebar/hooks/useSessionOptionActions';
import { useSessionOptionActions } from '@/modules/sidebar/hooks/useSessionOptionActions';

type SessionOptionsProps = SessionOptionInput & {
  className?: string;
};

/**
 * A session row's desktop controls: the options menu, and the inline rename
 * that replaces it while a rename is open.
 *
 * Shared by the Projects list and the Conversations list so the two rows cannot
 * drift — the actions themselves come from `useSessionOptionActions`, which the
 * touch sheet reads too. Callers keep only what is genuinely theirs: where the
 * controls sit, and which callbacks the list can supply.
 */
export default function SessionOptions({ className, ...input }: SessionOptionsProps) {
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
  const { actions, providerLabel, canRename, setOptionsOpen } = useSessionOptionActions(input);
  const containerRef = useRef<HTMLDivElement>(null);
  // The menu renders in a body portal, so focus leaves the row while it is
  // open. Keep the trigger visible for that span instead of letting the caller's
  // hover/focus-within reveal hide it from under the open menu.
  const [menuOpen, setMenuOpen] = useState(false);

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
    if (!canRename) {
      onCancelEditingSession();
      return;
    }
    onSaveEditingSession(projectId ?? '', sessionId, renameDraft, provider);
  };

  return (
    <div ref={containerRef} className={cn('flex items-center gap-1', className, menuOpen && 'opacity-100')}>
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
          onOpenChange={(open) => {
            setMenuOpen(open);
            setOptionsOpen(open);
          }}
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
          items={actions}
        />
      )}
    </div>
  );
}
