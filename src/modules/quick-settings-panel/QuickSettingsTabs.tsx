import type { KeyboardEvent } from 'react';
import { ListTree, Plug, Settings2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Pill, PillBar } from '@/shared/ui';
import type { QuickSettingsTab } from '@/shared/types';
import { getQuickSettingsTabId, getQuickSettingsTabPanelId } from '@/shared/utils';

type TabDefinition = {
  id: QuickSettingsTab;
  labelKey: string;
  icon: LucideIcon;
};

const TABS: TabDefinition[] = [
  { id: 'settings', labelKey: 'quickSettings.tabs.settings', icon: Settings2 },
  { id: 'outline', labelKey: 'quickSettings.tabs.outline', icon: ListTree },
  { id: 'mcp', labelKey: 'quickSettings.tabs.mcp', icon: Plug },
];

type QuickSettingsTabsProps = {
  activeTab: QuickSettingsTab;
  onSelectTab: (tab: QuickSettingsTab) => void;
};

/** Rendered by QuickSettingsPanelView under the header to switch between preferences, outline and MCP. */
export default function QuickSettingsTabs({ activeTab, onSelectTab }: QuickSettingsTabsProps) {
  const { t } = useTranslation('settings');

  // Arrow keys move between tabs as a tablist expects; the active tab is the
  // only one in the tab order, so focus follows the selection.
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const currentIndex = TABS.findIndex((tab) => tab.id === activeTab);
    let nextIndex: number;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    else return;

    event.preventDefault();
    const nextTab = TABS[nextIndex].id;
    onSelectTab(nextTab);
    document.getElementById(getQuickSettingsTabId(nextTab))?.focus();
  };

  return (
    <PillBar role="tablist" aria-label={t('quickSettings.title')} className="mx-3 mb-1 shrink-0 [container-type:inline-size]">
      {TABS.map(({ id, labelKey, icon: Icon }) => {
        const isActive = id === activeTab;
        return (
          <Pill
            key={id}
            isActive={isActive}
            title={t(labelKey)}
            aria-label={t(labelKey)}
            role="tab"
            id={getQuickSettingsTabId(id)}
            aria-selected={isActive}
            // Only the active tab's panel is in the DOM.
            aria-controls={isActive ? getQuickSettingsTabPanelId(id) : undefined}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onSelectTab(id)}
            onKeyDown={handleKeyDown}
            className="min-w-0 flex-auto shrink justify-center px-1 text-xs motion-reduce:transition-none"
          >
            <Icon aria-hidden className={`h-4 w-4 shrink-0 ${isActive ? 'text-primary' : ''}`} />
            <span className="hidden truncate [@container(min-width:260px)]:block">{t(labelKey)}</span>
          </Pill>
        );
      })}
    </PillBar>
  );
}
