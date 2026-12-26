import { useEffect, useRef } from 'react';
import { Activity, Bell, Bot, GitBranch, Globe, Info, Key, ListChecks, MessageSquare, Mic, MonitorPlay, Palette, Puzzle, ScrollText, Server, Share2, Zap } from 'lucide-react';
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

  useEffect(() => {
    const active = mobileNavRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTab]);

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
          most of a phone viewport once the keyboard opened. */}
      <div
        ref={mobileNavRef}
        className="flex-shrink-0 overflow-x-auto overscroll-x-contain border-b border-border px-3 py-2 [scrollbar-width:none] md:hidden [&::-webkit-scrollbar]:hidden"
      >
        <PillBar className="w-max min-w-full flex-nowrap">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;

            return (
              <Pill
                key={item.id}
                isActive={isActive}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onChange(item.id)}
                className="flex-shrink-0"
              >
                <Icon className="h-3.5 w-3.5" />
                {t(item.labelKey)}
              </Pill>
            );
          })}
        </PillBar>
      </div>
    </>
  );
}
