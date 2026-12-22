import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { readChatFontFamily, writeChatFontFamily } from '@/shared/chatFont';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import { cn } from '@/shared/utils';

type ChatFontFieldProps = {
  className?: string;
};

/**
 * The free-form font name input for the Custom font family, used by the settings
 * appearance tab and the quick-settings panel.
 */
export function ChatFontNameField({ className }: ChatFontFieldProps) {
  const { t } = useTranslation('settings');
  // Keep the preference exactly as typed so the field does not rewrite itself
  // under the cursor, and follow the store so late preferences fill it in.
  const typedFont = useSyncExternalStore(subscribeToUserPreferences, readChatFontFamily);
  const label = t('appearanceSettings.chatFont.label', { defaultValue: 'Custom font name' });

  return (
    <input
      type="text"
      value={typedFont}
      onChange={(event) => writeChatFontFamily(event.target.value)}
      aria-label={label}
      placeholder={t('appearanceSettings.chatFont.placeholder', { defaultValue: 'Default' })}
      maxLength={200}
      spellCheck={false}
      autoComplete="off"
      className={cn(
        'w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary',
        className,
      )}
    />
  );
}

/**
 * The collapsed help for finding installed font names, used by the settings
 * appearance tab and the quick-settings panel.
 */
export function ChatFontHelp({ className }: ChatFontFieldProps) {
  const { t } = useTranslation('settings');

  return (
    <details className={cn('px-4 py-3 text-xs text-muted-foreground', className)}>
      <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
        {t('appearanceSettings.chatFont.help.summary', {
          defaultValue: 'How to find installed font names (macOS / Windows / Linux)',
        })}
      </summary>
      <p className="mt-2">
        {t('appearanceSettings.chatFont.help.hint', {
          defaultValue: 'Look on the device displaying the chat. A font name printed by a command can be pasted above as-is; separate fallbacks with commas.',
        })}
      </p>
      <ul className="mt-2 space-y-2">
        <li>
          <div>
            {t('appearanceSettings.chatFont.help.macosHint', {
              defaultValue: 'macOS: open Font Book, or look in ~/Library/Fonts, /Library/Fonts and /System/Library/Fonts. In Terminal:',
            })}
          </div>
          <code className="mt-1 block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
            system_profiler SPFontsDataType | grep "Full Name:"
          </code>
        </li>
        <li>
          <div>
            {t('appearanceSettings.chatFont.help.windowsHint', {
              defaultValue: 'Windows: open Settings → Personalization → Fonts, or C:\\Windows\\Fonts. In PowerShell:',
            })}
          </div>
          <code className="mt-1 block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
            Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families.Name
          </code>
        </li>
        <li>
          <div>
            {t('appearanceSettings.chatFont.help.linuxHint', {
              defaultValue: 'Linux: look in ~/.local/share/fonts and /usr/share/fonts. In a terminal:',
            })}
          </div>
          <code className="mt-1 block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
            fc-list : family | sort -u
          </code>
        </li>
      </ul>
    </details>
  );
}
