import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';

import type { LLMProvider } from '@/shared/types';
import { LLMProviderLogo } from '@/shared/ui';
import { getChatProviderLabel } from '@/modules/chat/utils/chatProviderLabel';
import type { ExecutionProcessActivity, ExecutionProcessActivityKind } from '@/modules/chat/utils/executionProcess';

type ExecutionProcessSummaryProps = {
  collapsed: boolean;
  activity?: ExecutionProcessActivity;
  isActiveRun: boolean;
  isWindowTruncated: boolean;
  labelKind: 'reasoning' | 'execution' | 'narration';
  /** Prose rows the folded run hides, surfaced so the reader knows to unfold. */
  narrationCount?: number;
  /** The process belongs to this harness even after its member rows unmount. */
  provider: LLMProvider;
  /** Matches the inert marker immediately after this process's final member. */
  processEndKey: string;
  toolCount: number;
  /** Reasoning segments hidden in the run. */
  thinkingCount?: number;
  /** Failed tool calls, provider errors and failed subagents in the run. */
  failureCount?: number;
  onToggle: () => void;
};

const ACTIVITY_LABELS: Record<ExecutionProcessActivityKind, { key: string; defaultValue: string }> = {
  thinking: { key: 'transcript.executionProcess.activity.thinking', defaultValue: 'Thinking' },
  command: { key: 'transcript.executionProcess.activity.command', defaultValue: 'Running command' },
  tool: { key: 'transcript.executionProcess.activity.tool', defaultValue: 'Calling tool' },
  subagent: { key: 'transcript.executionProcess.activity.subagent', defaultValue: 'Subagent running' },
  'waiting-answer': { key: 'transcript.executionProcess.activity.waitingAnswer', defaultValue: 'Waiting for your answer' },
  'waiting-confirm': { key: 'transcript.executionProcess.activity.waitingConfirm', defaultValue: 'Waiting for confirmation' },
  replying: { key: 'transcript.executionProcess.activity.replying', defaultValue: 'Generating reply' },
  compacting: { key: 'transcript.executionProcess.activity.compacting', defaultValue: 'Compacting conversation' },
  running: { key: 'transcript.executionProcess.activity.running', defaultValue: 'Running' },
};

const ACTIVITY_LABEL_MAX_LENGTH = 48;
// Deadzone for re-engaging sticky: once the tail has passed the pinned title we
// only re-stick after the user scrolls back past this margin, so tiny scroll
// jitter at the boundary can't pop the pinned title in and out (flicker).
const STICKY_REENGAGE_MARGIN = 24;

function compactActivityLabel(value: string | undefined): string {
  const firstLine = String(value || '').split(/\r?\n/, 1)[0] ?? '';
  const plainText = firstLine
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[\s#>*_`~-]+|[\s*_`~]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plainText.length <= ACTIVITY_LABEL_MAX_LENGTH) return plainText;
  return `${plainText.slice(0, ACTIVITY_LABEL_MAX_LENGTH - 1).trimEnd()}…`;
}

/** Used by ChatMessagesPane to disclose a turn's earlier execution rows. */
export default function ExecutionProcessSummary({
  collapsed,
  activity,
  isActiveRun,
  isWindowTruncated,
  labelKind,
  narrationCount = 0,
  provider,
  processEndKey,
  toolCount,
  thinkingCount = 0,
  failureCount = 0,
  onToggle,
}: ExecutionProcessSummaryProps) {
  const { t } = useTranslation('chat');
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  // The summary remains a transcript sibling, so member rows retain their DOM
  // identity as a live run grows. This state turns sticky positioning off once
  // the inert end marker reaches the panel top, limiting it to the process.
  const [isSticky, setIsSticky] = useState(!collapsed);
  // Inline `top` while the stuck title must sit below a higher sticky band
  // (the user-message section header, the background-tasks strip) instead of
  // hiding underneath it. Null leaves the shared pin class in charge, which is
  // exactly the pre-band pin, so the no-band case keeps its current behavior.
  const [bandOffsetTop, setBandOffsetTop] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (collapsed) {
      return;
    }

    const button = buttonRef.current;
    const scrollContainer = button?.closest<HTMLElement>('.chat-messages-pane');
    if (!button || !scrollContainer) {
      return;
    }

    const endMarker = [...scrollContainer.querySelectorAll<HTMLElement>('[data-execution-process-end]')]
      .find((marker) => marker.dataset.executionProcessEnd === processEndKey);
    if (!endMarker) {
      return;
    }

    // Sticky bands pinned above the transcript that a stuck title must stack
    // below instead of hiding underneath. The user-message header only counts
    // while actually visible (`data-pinned` drops while it bridges out for an
    // arriving message); the tasks strip keeps zero height while nothing runs,
    // which self-guards it.
    const readBandRects = () => {
      const rects: { top: number; bottom: number }[] = [];
      for (const selector of ['[data-user-sticky-header][data-pinned]', '[data-background-tasks-band]']) {
        const band = scrollContainer.querySelector<HTMLElement>(selector);
        if (!band) continue;
        const bandRect = band.getBoundingClientRect();
        if (bandRect.height > 0) rects.push({ top: bandRect.top, bottom: bandRect.bottom });
      }
      // Ascending order: a band only pushes the title below itself, so a lower
      // band must be judged against the already-pushed position.
      return rects.sort((a, b) => a.top - b.top);
    };

    const updateSticky = () => {
      const panelRect = scrollContainer.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      const endRect = endMarker.getBoundingClientRect();

      // Where the title's top pins: the panel top, pushed below every band that
      // overlaps the title's candidate zone. A band the panel-top title cannot
      // reach (the tasks strip without the section header) leaves the pin
      // exactly where it sits today.
      let pinTop = panelRect.top;
      for (const band of readBandRects()) {
        if (band.top < pinTop + buttonRect.height && band.bottom > pinTop) {
          pinTop = band.bottom;
        }
      }

      const buttonAtOrAbovePanel = buttonRect.top <= panelRect.top;
      const tailClearsPin = endRect.top > pinTop + buttonRect.height;
      const tailClearsPlusMargin = endRect.top > pinTop + buttonRect.height + STICKY_REENGAGE_MARGIN;

      // The class pin (-top-3/sm:-top-4) cancels the pane's pt-3/sm:pt-4
      // padding; re-derive that cancellation from the live padding so the
      // stacked top lands flush under the band at either breakpoint. jsdom
      // resolves no stylesheet padding, so fall back to the mobile value there.
      const panePaddingTop = parseFloat(getComputedStyle(scrollContainer).paddingTop);
      const nextBandOffsetTop = pinTop > panelRect.top
        ? pinTop - panelRect.top - (Number.isFinite(panePaddingTop) ? panePaddingTop : 12)
        : null;

      setBandOffsetTop((current) => (current === nextBandOffsetTop ? current : nextBandOffsetTop));
      setIsSticky((current) => {
        if (current) {
          // Stuck: stay pinned until the process tail reaches the pinned title.
          return tailClearsPin;
        }
        // Free: only re-stick once the tail has clearly cleared the pin zone by
        // the margin, so boundary jitter can't make the title pop in and out.
        return buttonAtOrAbovePanel && tailClearsPlusMargin;
      });
    };

    scrollContainer.addEventListener('scroll', updateSticky, { passive: true });
    window.addEventListener('resize', updateSticky);
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(updateSticky);
    resizeObserver?.observe(button);
    resizeObserver?.observe(endMarker);
    // A band can appear or leave without any scroll: a background task starts
    // or finishes and the strip slot grows from zero, so watch its size too.
    const tasksBand = scrollContainer.querySelector<HTMLElement>('[data-background-tasks-band]');
    if (tasksBand) {
      resizeObserver?.observe(tasksBand);
    }
    // The section header's visibility flips from React state while its slot
    // and size deliberately stay put, so only its `data-pinned` attribute
    // changes — watch that and re-run the pin computation without a scroll.
    const headerPinnedObserver = typeof MutationObserver === 'undefined'
      ? undefined
      : new MutationObserver(updateSticky);
    headerPinnedObserver?.observe(scrollContainer, { subtree: true, attributeFilter: ['data-pinned'] });
    updateSticky();

    return () => {
      scrollContainer.removeEventListener('scroll', updateSticky);
      window.removeEventListener('resize', updateSticky);
      resizeObserver?.disconnect();
      headerPinnedObserver?.disconnect();
    };
  }, [collapsed, processEndKey]);
  const providerLabel = getChatProviderLabel(provider, t);
  const settledLabel = labelKind === 'reasoning'
    ? t('transcript.executionProcess.reasoning', { defaultValue: 'Thinking process' })
    : labelKind === 'narration'
      ? t('transcript.executionProcess.narration', { defaultValue: 'Process record' })
      : t('transcript.executionProcess.execution', { defaultValue: 'Execution process' });
  const activityLabel = activity
    ? [
        t(ACTIVITY_LABELS[activity.kind].key, { defaultValue: ACTIVITY_LABELS[activity.kind].defaultValue }),
        compactActivityLabel(activity.subject),
        compactActivityLabel(activity.detail),
      ].filter(Boolean).join(' · ')
    : '';
  const label = isActiveRun
    ? activityLabel || t('transcript.executionProcess.inProgress', { defaultValue: 'Running' })
    : settledLabel;
  const details = [
    collapsed && narrationCount > 0
      ? t('transcript.executionProcess.narrationCount', {
          count: narrationCount,
          defaultValue: '{{count}} text replies',
        })
      : null,
    toolCount > 0
      ? t(isWindowTruncated
        ? 'transcript.executionProcess.loadedToolCount'
        : 'transcript.executionProcess.toolCount', {
          count: toolCount,
          defaultValue: isWindowTruncated ? '{{count}} loaded tool calls' : '{{count}} tool calls',
        })
      : null,
    thinkingCount > 0
      ? t('transcript.executionProcess.thinkingCount', {
          count: thinkingCount,
          defaultValue: '{{count}} thinking blocks',
        })
      : null,
    failureCount > 0
      ? t('transcript.executionProcess.failureCount', {
          count: failureCount,
          defaultValue: '{{count}} failures',
        })
      : null,
    isWindowTruncated
      ? t('transcript.executionProcess.truncated', { defaultValue: 'earlier history not loaded' })
      : null,
  ].filter(Boolean);

  return (
    <>
      <div className="mb-2 flex items-center space-x-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full p-1 text-sm text-foreground">
          <LLMProviderLogo provider={provider} className="h-full w-full" />
        </div>
        <div className="text-sm font-medium text-foreground">{providerLabel}</div>
      </div>
      <button
        ref={buttonRef}
        type="button"
        style={bandOffsetTop != null ? { top: `${bandOffsetTop}px` } : undefined}
        className={`group flex min-h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground dark:hover:text-foreground ${!collapsed && isSticky ? 'sticky -top-3 sm:-top-4 z-10 bg-card/50 shadow-[0_1px_0_0_rgba(0,0,0,0.06)] backdrop-blur-[20px] backdrop-saturate-150 dark:shadow-[0_1px_0_0_rgba(255,255,255,0.06)]' : ''}`}
        aria-expanded={!collapsed}
        onClick={onToggle}
      >
        <ChevronRight
          aria-hidden="true"
          className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${collapsed ? '' : 'rotate-90'}`}
        />
        <span className="min-w-0 truncate">{[label, ...details].join(' · ')}</span>
      </button>
    </>
  );
}
