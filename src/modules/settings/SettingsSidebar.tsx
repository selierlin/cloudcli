import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Bell, Bot, ChevronLeft, ChevronRight, GitBranch, Globe, Info, Key, ListChecks, MessageSquare, Mic, MonitorPlay, Palette, Puzzle, ScrollText, Server, Share2, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';
import { PillBar, Pill } from '@/shared/ui';
import type { SettingsMainTab } from '@/shared/types';

type SettingsSidebarProps = {
  activeTab: SettingsMainTab;
  onChange: (tab: SettingsMainTab) => void;
};

type NavItem = {
  id: SettingsMainTab;
  labelKey: string;
  icon: typeof Bot;
};

const NAV_ITEMS: NavItem[] = [
  { id: 'agents', labelKey: 'mainTabs.agents', icon: Bot },
  { id: 'appearance', labelKey: 'mainTabs.appearance', icon: Palette },
  { id: 'chat', labelKey: 'mainTabs.chat', icon: MessageSquare },
  { id: 'git', labelKey: 'mainTabs.git', icon: GitBranch },
  { id: 'api', labelKey: 'mainTabs.apiTokens', icon: Key },
  { id: 'loginLog', labelKey: 'mainTabs.loginLog', icon: ScrollText },
  { id: 'shares', labelKey: 'mainTabs.shares', icon: Share2 },
  { id: 'voice', labelKey: 'mainTabs.voice', icon: Mic },
  { id: 'quickReplies', labelKey: 'mainTabs.quickReplies', icon: Zap },
  { id: 'tasks', labelKey: 'mainTabs.tasks', icon: ListChecks },
  { id: 'browser', labelKey: 'mainTabs.browser', icon: MonitorPlay },
  { id: 'mcp', labelKey: 'mainTabs.mcp', icon: Server },
  { id: 'plugins', labelKey: 'mainTabs.plugins', icon: Puzzle },
  { id: 'network', labelKey: 'mainTabs.network', icon: Globe },
  { id: 'notifications', labelKey: 'mainTabs.notifications', icon: Bell },
  { id: 'diagnostics', labelKey: 'mainTabs.diagnostics', icon: Activity },
  { id: 'about', labelKey: 'mainTabs.about', icon: Info },
];

/** Rendered by Settings to switch between the settings dialog's main sections. */
export default function SettingsSidebar({ activeTab, onChange }: SettingsSidebarProps) {
  const { t } = useTranslation('settings');
  // Keeps the active pill in view when the section is chosen from outside the
  // strip (e.g. a deep link), since the mobile strip is a single scroll row.
  const mobileNavRef = useRef<HTMLDivElement>(null);
  // Drives the edge fades and arrow buttons: each is only shown while its side
  // still has hidden tabs, so the mobile strip visibly advertises that it scrolls.
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateMobileOverflow = useCallback(() => {
    const el = mobileNavRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 2);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 2);
  }, []);

  useEffect(() => {
    const el = mobileNavRef.current;
    if (!el) return;
    updateMobileOverflow();
    // Label widths change with the language and font loading without moving
    // the scroll position, so watch the strip and its content, not only resize.
    const observer = typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(updateMobileOverflow);
    observer?.observe(el);
    const content = el.firstElementChild;
    if (content) observer?.observe(content);
    window.addEventListener('resize', updateMobileOverflow);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateMobileOverflow);
    };
  }, [updateMobileOverflow]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const active = mobileNavRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
      active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      updateMobileOverflow();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTab, updateMobileOverflow]);

  const scrollMobileNav = (direction: -1 | 1) => {
    const el = mobileNavRef.current;
    if (!el) return;
    const reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({
      left: direction * Math.max(180, Math.round(el.clientWidth * 0.65)),
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
  };

  return (
    <>
      {/* Desktop sidebar — scrolls on its own so the last sections stay reachable in a short dialog */}
      <aside className="hidden w-56 flex-shrink-0 border-r border-border bg-muted/30 md:flex md:min-h-0 md:flex-col md:overflow-y-auto md:overscroll-contain">
        <nav className="flex flex-col gap-0.5 p-2">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChange(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  'flex items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none',
                  isActive
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground active:bg-accent/50',
                )}
              >
                <Icon className="h-4 w-4 flex-shrink-0" />
                {t(item.labelKey)}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* Mobile nav — one horizontally scrolling row; wrapping all 17 pills ate
          most of a phone viewport once the keyboard opened. Edge fades and
          arrow buttons make the remaining off-screen tabs discoverable. */}
      <div className="relative flex-shrink-0 border-b border-border md:hidden">
        {/* 15px scroll padding = container px-3 + PillBar's p-[3px], so snapping
            the first and last pill lands flush instead of offsetting by 3px. */}
        <div
          ref={mobileNavRef}
          onScroll={updateMobileOverflow}
          className="scrollbar-hide flex snap-x snap-proximity scroll-px-[15px] overflow-x-auto overscroll-x-contain px-3 py-2 [-webkit-overflow-scrolling:touch]"
        >
          <PillBar className="w-max min-w-full flex-shrink-0 flex-nowrap">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;

              return (
                <Pill
                  key={item.id}
                  isActive={isActive}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onChange(item.id)}
                  className="flex-shrink-0 snap-start"
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t(item.labelKey)}
                </Pill>
              );
            })}
          </PillBar>
        </div>

        {canScrollLeft && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 z-10 w-10 bg-gradient-to-r from-background via-background/90 to-transparent"
          />
        )}
        {canScrollRight && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 z-10 w-10 bg-gradient-to-l from-background via-background/90 to-transparent"
          />
        )}

        {canScrollLeft && (
          <button
            type="button"
            onClick={() => scrollMobileNav(-1)}
            aria-label={t('navigation.scrollTabsLeft', { ns: 'common', defaultValue: 'Scroll tabs left' })}
            className="absolute left-1 top-1/2 z-20 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft aria-hidden className="h-4 w-4" />
          </button>
        )}
        {canScrollRight && (
          <button
            type="button"
            onClick={() => scrollMobileNav(1)}
            aria-label={t('navigation.scrollTabsRight', { ns: 'common', defaultValue: 'Scroll tabs right' })}
            className="absolute right-1 top-1/2 z-20 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight aria-hidden className="h-4 w-4" />
          </button>
        )}
      </div>
    </>
  );
}
