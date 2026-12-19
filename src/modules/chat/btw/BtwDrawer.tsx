import { useTranslation } from 'react-i18next';
import { Maximize2, MessageSquareDashed, Minimize2, PanelRightClose, X } from 'lucide-react';

import type {
  ChatMessage,
  DiffLine,
  LLMProvider,
  PendingPermissionRequest,
  Project,
  SessionActivity,
} from '@/shared/types';
import { Button } from '@/shared/ui';
import { isImeKeyEvent } from '@/shared/utils';
import type { BtwController } from '@/modules/chat/hooks/useBtwSession';
import type { SideAskPlacement } from '@/modules/chat/hooks/useSideAskPlacement';
import { SIDE_ASK_DOCKED_WIDTH } from '@/modules/chat/hooks/useSideAskPlacement';
import { btwFailureMessageKey } from '@/modules/chat/utils/btwFailureMessage';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import BtwComposer from '@/modules/chat/btw/BtwComposer';
import BtwMessageList from '@/modules/chat/btw/BtwMessageList';

type BtwDrawerProps = {
  open: boolean;
  btw: BtwController;
  /** Whether the drawer sits beside the transcript, floats over it, or fills it. */
  placement: SideAskPlacement;
  /** True when the reader widened the docked panel to read long answers. */
  expanded: boolean;
  /** Width of the docked panel, resolved from the chat column by the host. */
  dockedWidth: number;
  /** Flips `expanded`; the sheet layout is already full width and hides it. */
  onToggleExpanded: () => void;
  /** True while the reader has tucked the panel away to use the main conversation. */
  minimized: boolean;
  /** Collapses the panel into the edge tab, whichever layout it is in. */
  onMinimize: () => void;
  /** Brings a collapsed panel back. */
  onRestore: () => void;
  /** Title of the conversation this branch came from, for the header. */
  sourceTitle: string;
  /**
   * The harness every row in this branch is labelled with.
   *
   * The copy's own, not the composer's: the reader can open a conversation on
   * another harness while the drawer stays open, and the branch's rows must
   * keep naming the one that actually answered them.
   */
  provider: LLMProvider;
  selectedProject: Project | null;
  messages: ChatMessage[];
  isProcessing: boolean;
  canAbort: boolean;
  /**
   * The copy's own activity entry: status text, elapsed clock and whether the
   * turn can be interrupted.
   *
   * The drawer has no composer of its own, so without this the wait between a
   * question and its reply is silent — no "thinking", no elapsed time, and no
   * way to stop short of leaving the panel.
   */
  activity: SessionActivity | null;
  /** Stops the copy's turn. Called from the drawer's indicator. */
  onAbort: () => void;
  /** True while the conversation being asked about is mid-turn. */
  sourceIsProcessing: boolean;
  /** Human-readable cut point, e.g. "Context up to message 3". */
  anchorLabel: string | null;
  /**
   * Set when the branch came back from a reload that could not keep every
   * turn, so the list starts partway through instead of looking complete.
   */
  restoredPartial?: boolean;
  /** Provider-specific clarification for a degraded anchor, if any. */
  anchorNotice: string | null;
  permissionModeLabel: string;
  /**
   * The model the branch runs with, frozen when it forked.
   *
   * Shown because it is the one thing here that does not follow the composer:
   * switching to another conversation changes what the main composer reports
   * while this branch keeps answering on the model it was forked from.
   */
  modelLabel: string | null;
  permissionRequests: PendingPermissionRequest[];
  onPermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  onGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  onSend: (text: string) => Promise<boolean>;
  onClose: () => void;
  onRefork: () => void;
  onPromote: () => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showOnlyFinalAnswer?: boolean;
};

/**
 * The side-question drawer: a hidden branch of the open conversation, shown on
 * its own so a question asked here never enters the main transcript.
 *
 * Rendered by ChatInterface. On a wide enough chat column it is docked beside
 * the transcript and the transcript shrinks, so neither side covers the other;
 * on a narrower one it floats over the transcript; on a phone it takes the
 * whole column. The shell lifts all three with the virtual keyboard.
 *
 * A docked drawer can also be expanded into a wider column (the host resolves
 * the width); an expanded overlay fills the column, and a sheet is already
 * full width.
 *
 * Any of the three can be collapsed into an edge tab. That matters most on a
 * phone, where the sheet would otherwise put the main composer out of reach for
 * as long as the branch lives, and on a laptop where the reader wants the
 * transcript at full width without discarding the branch.
 *
 * The floating and sheet layouts are positioned inside the chat column rather
 * than against the viewport: the column already carries the shell's safe-area
 * padding, and anchoring to the viewport would let the panel slide over the
 * editor sidebar when that is open.
 */
export default function BtwDrawer({
  open,
  btw,
  placement,
  expanded,
  dockedWidth,
  onToggleExpanded,
  minimized,
  onMinimize,
  onRestore,
  sourceTitle,
  provider,
  selectedProject,
  messages,
  isProcessing,
  canAbort,
  activity,
  onAbort,
  sourceIsProcessing,
  anchorLabel,
  anchorNotice,
  restoredPartial,
  permissionModeLabel,
  modelLabel,
  permissionRequests,
  onPermissionDecision,
  onGrantToolPermission,
  onSend,
  onClose,
  onRefork,
  onPromote,
  createDiff,
  onFileOpen,
  showOnlyFinalAnswer,
}: BtwDrawerProps) {
  const { t } = useTranslation('chat');

  if (!open) {
    return null;
  }

  if (minimized) {
    // The branch is still alive — only its panel is gone — so the tab stays in
    // the transcript's own corner and carries the run indicator: a copy left
    // working behind a hidden panel would otherwise be invisible.
    return (
      <button
        type="button"
        onClick={onRestore}
        title={t('sideAsk.restore')}
        aria-label={t('sideAsk.restore')}
        className="absolute right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1 rounded-l-md border border-r-0 border-border bg-background px-1 py-2 text-[11px] text-muted-foreground shadow-sm hover:text-foreground"
      >
        <MessageSquareDashed className="h-3.5 w-3.5" />
        <span style={{ writingMode: 'vertical-rl' }}>{t('sideAsk.title')}</span>
        {isProcessing && (
          <span className="h-1.5 w-1.5 rounded-full bg-primary motion-safe:animate-pulse" />
        )}
      </button>
    );
  }

  const hasSession = Boolean(btw.sessionId);
  const busy = btw.creating || btw.closing;
  const closeFailure = btw.closeFailure;
  const docked = placement === 'docked';
  // An expanded overlay covers the whole column just like the sheet; a docked
  // drawer widens in place instead.
  const fullWidth = placement === 'sheet' || (expanded && placement === 'overlay');
  // The docked and narrow-overlay widths are measured numbers rather than a
  // fixed class: the docked one follows the column when expanded.
  const panelWidth = fullWidth
    ? undefined
    : { width: `${docked ? dockedWidth : SIDE_ASK_DOCKED_WIDTH}px` };

  // Neither the floating nor the sheet layout subtracts `--keyboard-height`:
  // the workspace shell already sits on `bottom: var(--keyboard-height)`, so
  // this panel's column ends above the keyboard. Subtracting again lifted the
  // composer into the middle of the transcript on iOS.
  return (
    // `data-slot` is how ChatInterface's global Escape handler tells a press
    // inside this drawer from one in the conversation behind it; the selector
    // has no other guard, so renaming the slot silently re-arms both handlers.
    <aside
      role="complementary"
      aria-label={t('sideAsk.title')}
      data-slot="btw-drawer"
      onKeyDown={(event) => {
        // A pinyin candidate is cancelled with Escape. Without this check that
        // press closes the drawer and discards the branch the user was writing
        // into.
        if (event.key === 'Escape' && !event.defaultPrevented && !isImeKeyEvent(event)) {
          event.stopPropagation();
          onClose();
        }
      }}
      className={docked
        ? 'relative flex h-full flex-shrink-0 flex-col border-l border-border bg-background'
        : fullWidth
          ? 'absolute right-0 top-0 z-40 flex h-full w-full flex-col border-l border-border bg-background shadow-xl'
          : 'absolute right-0 top-0 z-40 flex h-full flex-col border-l border-border bg-background shadow-xl'}
      style={panelWidth}
    >
      <header className="flex-shrink-0 border-b border-border/70 px-3 py-2">
        <div className="flex items-start gap-2">
          <MessageSquareDashed className="mt-0.5 h-4 w-4 flex-shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold text-foreground">{t('sideAsk.title')}</h2>
              <span className="flex-shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] leading-4 text-muted-foreground">
                {t('sideAsk.badge')}
              </span>
            </div>
            <p className="truncate text-[11px] text-muted-foreground" title={sourceTitle}>
              {anchorLabel ?? t('sideAsk.anchorDefault')}
            </p>
          </div>
          {placement !== 'sheet' && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 flex-shrink-0"
              title={expanded ? t('sideAsk.shrink') : t('sideAsk.expand')}
              aria-label={expanded ? t('sideAsk.shrink') : t('sideAsk.expand')}
              onClick={onToggleExpanded}
            >
              {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </Button>
          )}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7 flex-shrink-0"
            title={t('sideAsk.minimize')}
            aria-label={t('sideAsk.minimize')}
            onClick={onMinimize}
          >
            <PanelRightClose className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7 flex-shrink-0"
            title={t('sideAsk.close')}
            aria-label={t('sideAsk.close')}
            onClick={onClose}
            disabled={btw.closing}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="mt-1 flex flex-wrap items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={onPromote}
            disabled={!hasSession || busy}
          >
            {t('sideAsk.saveAsSession')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={onRefork}
            disabled={busy || isProcessing}
          >
            {t('sideAsk.refork')}
          </Button>
        </div>

        {btw.closing && (
          <p className="mt-1 text-[11px] text-muted-foreground">{t('sideAsk.closing')}</p>
        )}

        {closeFailure && (
          <div className="mt-1 flex items-center gap-2 rounded-md border border-border/70 bg-muted/50 px-2 py-1">
            <p className="min-w-0 flex-1 text-[11px] text-foreground">
              {closeFailure === 'still-running' ? t('sideAsk.stillRunning') : t('sideAsk.closeFailed')}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={onClose}
              disabled={btw.closing}
            >
              {t('sideAsk.retry')}
            </Button>
          </div>
        )}

        {sourceIsProcessing && (
          <p className="mt-1 rounded-md border border-border/70 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
            {t('sideAsk.sourceBusy')}
          </p>
        )}

        {anchorNotice && (
          <p className="mt-1 rounded-md border border-border/70 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
            {anchorNotice}
          </p>
        )}

        {/* A native disclosure: the fact matters, the explanation rarely does. */}
        {restoredPartial && (
          <details className="mt-1 rounded-md border border-border/70 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
            <summary className="cursor-pointer list-none">{t('sideAsk.restoredPartial')}</summary>
            <p className="pt-1">{t('sideAsk.restoredPartialHint')}</p>
          </details>
        )}

        {btw.createError && (
          <p className="mt-1 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-foreground">
            {t(btwFailureMessageKey(btw.createError))}
          </p>
        )}
      </header>

      <BtwMessageList
        messages={messages}
        provider={provider}
        selectedProject={selectedProject}
        createDiff={createDiff}
        onFileOpen={onFileOpen}
        showOnlyFinalAnswer={showOnlyFinalAnswer}
        isProcessing={isProcessing}
        emptyState={(
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            {btw.creating ? (
              <p className="text-sm text-muted-foreground">{t('sideAsk.creating')}</p>
            ) : (
              <>
                <p className="text-sm font-medium text-foreground">{t('sideAsk.emptyTitle')}</p>
                <p className="text-xs text-muted-foreground">{t('sideAsk.emptyBody')}</p>
              </>
            )}
          </div>
        )}
      />

      {/* The same indicator the main composer caps itself with, in the same
          place: a tab riding above the input it belongs to. The drawer has no
          composer of its own to own this state, so the wait used to be silent —
          no activity label, no elapsed time, and no stop short of leaving the
          panel. Tool approvals stay exempt, exactly as they are in the
          conversation: the banner above already says what is being waited on. */}
      {activity && permissionRequests.length === 0 && (
        <div className="relative z-10 flex-none px-3 pt-2">
          <ActivityIndicator activity={activity} onAbort={onAbort} />
        </div>
      )}

      <BtwComposer
        disabled={btw.creating || btw.closing || isProcessing}
        isProcessing={isProcessing}
        canAbort={canAbort}
        permissionModeLabel={permissionModeLabel}
        modelLabel={modelLabel}
        permissionRequests={permissionRequests}
        onPermissionDecision={onPermissionDecision}
        onGrantToolPermission={onGrantToolPermission}
        onSend={onSend}
        onAbort={btw.abort}
      />
    </aside>
  );
}
