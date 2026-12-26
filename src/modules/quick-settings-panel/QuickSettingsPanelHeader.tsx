import { Pin, PinOff, Settings2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

type QuickSettingsPanelHeaderProps = {
  isPinned: boolean;
  // False on mobile, where the panel is always an overlay and the pin is hidden.
  canPin: boolean;
  onTogglePin: () => void;
  onClose: () => void;
};

/** Rendered by QuickSettingsPanelView as the drawer's title bar with the pin toggle and, while it is an overlay, a close button. */
export default function QuickSettingsPanelHeader({
  isPinned,
  canPin,
  onTogglePin,
  onClose,
}: QuickSettingsPanelHeaderProps) {
  const { t } = useTranslation('settings');
  const pinLabel = isPinned ? t('quickSettings.unpin') : t('quickSettings.pin');

  return (
    <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-3">
      <h3 className="flex min-w-0 items-center gap-2 pl-1 text-base font-semibold text-foreground">
        <Settings2 className="h-4 w-4 shrink-0 text-primary" />
        <span className="truncate">{t('quickSettings.title')}</span>
      </h3>
      <div className="flex shrink-0 items-center gap-1">
        {canPin && (
          <button
            type="button"
            onClick={onTogglePin}
            aria-pressed={isPinned}
            aria-label={pinLabel}
            title={pinLabel}
            className={`rounded-lg p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:transition-colors ${isPinned ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}
          >
            {isPinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
          </button>
        )}
        {/* A docked panel is collapsed with the edge handle or unpinned, so the close button is overlay-only. */}
        {!isPinned && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t('quickSettings.close')}
            title={t('quickSettings.close')}
            className="rounded-lg p-2 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}
