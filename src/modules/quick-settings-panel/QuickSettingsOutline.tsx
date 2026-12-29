import { useEffect, useMemo, useRef } from 'react';
import { MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAutoHideScrollbar } from '@/shared/hooks/useAutoHideScrollbar';
import type { OutlineJumpTarget, SessionOutlineItem } from '@/shared/types';

type QuickSettingsOutlineProps = {
  items: SessionOutlineItem[];
  isLoading: boolean;
  onJumpToMessage: (timestamp: string, snippet: string) => void;
  /** The message the chat last landed on for a jump; null until one lands. */
  activeTarget?: OutlineJumpTarget | null;
};

/** Normalizes outline snippets the same way jump targets are compared. */
function normalizeOutlineSnippet(snippet: string): string {
  return snippet.replace(/^\.{3}/, '').replace(/\.{3}$/, '').trim().slice(0, 80).toLowerCase().trim();
}

/**
 * The single highlighted row in a newest-first outline list. Without a jump
 * target the newest row is current; a target that matches no row marks none.
 */
function findActiveOutlineIndex(
  rows: SessionOutlineItem[],
  activeTarget: OutlineJumpTarget | null,
): number {
  if (!activeTarget) return rows.length > 0 ? 0 : -1;
  const targetTime = Date.parse(activeTarget.timestamp);
  if (!Number.isFinite(targetTime)) return -1;
  const candidates: number[] = [];
  rows.forEach((row, index) => {
    const rowTime = Date.parse(row.timestamp);
    if (Number.isFinite(rowTime) && rowTime === targetTime) {
      candidates.push(index);
    }
  });
  if (candidates.length === 0) return -1;
  const targetSnippet = normalizeOutlineSnippet(activeTarget.snippet);
  if (targetSnippet) {
    const matched = candidates.find(
      (index) => normalizeOutlineSnippet(rows[index].snippet) === targetSnippet,
    );
    if (matched !== undefined) return matched;
  }
  return candidates[0];
}

function formatTime(date: Date): string {
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(date);
}

/** Used by QuickSettingsPanelView to navigate the session in reverse chronological order. */
export default function QuickSettingsOutline({
  items,
  isLoading,
  onJumpToMessage,
  activeTarget = null,
}: QuickSettingsOutlineProps) {
  const { t } = useTranslation('settings');
  const autoHideScrollbarRef = useAutoHideScrollbar();

  // Newest first, so recent questions are immediately visible.
  const rows = useMemo(() => [...items].reverse(), [items]);
  const activeIndex = useMemo(
    () => findActiveOutlineIndex(rows, activeTarget),
    [rows, activeTarget],
  );
  const activeRowRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    activeRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, activeTarget]);

  if (isLoading) {
    return (
      <div aria-busy="true" className="flex-1 overflow-hidden p-3 motion-safe:animate-pulse">
        {['w-4/5', 'w-full', 'w-2/3', 'w-3/4'].map((width) => (
          <div key={width} aria-hidden className="flex gap-3 px-2 py-2.5">
            <span className="mt-1 h-2 w-2 rounded-full bg-muted" />
            <div className="flex-1 space-y-2">
              <div className="h-2.5 w-14 rounded bg-muted" />
              <div className={`h-3.5 rounded bg-muted ${width}`} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <MessageSquare className="h-11 w-11 rounded-full bg-muted p-3 text-muted-foreground" />
        <p className="text-sm text-muted-foreground">{t('quickSettings.outline.empty')}</p>
      </div>
    );
  }

  return (
    <div ref={autoHideScrollbarRef} className="flex-1 overflow-y-auto overflow-x-hidden p-3">
      {rows.map((item, index) => {
        // Server snippet is already capped at 80 chars; this slice is a
        // defensive safety net preserving the old jump contract exactly.
        const label = item.snippet.length > 80
          ? `${item.snippet.slice(0, 80)}…`
          : item.snippet || t('quickSettings.outline.untitled');
        const snippet = item.snippet.slice(0, 80);
        const date = new Date(item.timestamp);
        const time = formatTime(date);
        const timestamp = Number.isNaN(date.getTime()) ? '' : date.toISOString();
        const isActive = index === activeIndex;
        return (
          <button
            key={index}
            type="button"
            ref={isActive ? activeRowRef : undefined}
            aria-current={isActive ? 'true' : undefined}
            onClick={() => {
              if (timestamp) {
                // A single space keeps the search-target effect firing while
                // forcing it to fall back to the timestamp matcher.
                onJumpToMessage(timestamp, snippet || ' ');
              }
            }}
            title={label}
            className="group relative flex w-full flex-col gap-1 rounded-lg py-2.5 pl-7 pr-2 text-left hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-safe:transition-colors"
          >
            <span aria-hidden className="absolute bottom-0 left-3 top-0 w-px bg-border group-first:top-[18px] group-last:bottom-[calc(100%-18px)]" />
            <span
              aria-hidden
              className={`absolute left-2 top-3.5 h-2 w-2 rounded-full border ${
                isActive
                  ? 'border-primary bg-primary'
                  : 'border-muted-foreground bg-background group-hover:border-primary group-focus-visible:border-primary'
              }`}
            />
            {time && <time dateTime={timestamp} className="font-mono text-xs tabular-nums text-muted-foreground">{time}</time>}
            <span className="line-clamp-3 text-sm text-foreground [overflow-wrap:anywhere]">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
