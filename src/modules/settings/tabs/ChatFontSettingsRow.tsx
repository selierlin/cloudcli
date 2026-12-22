import { useTranslation } from 'react-i18next';

import SettingsRow from '@/modules/settings/SettingsRow';
import { ChatFontHelp, ChatFontNameField } from '@/shared/ui';

/**
 * Rendered by AppearanceSettingsTab when the font family is set to Custom: the
 * font name used for chat messages and the composer.
 *
 * Any font installed on the device can be named, with fallbacks after commas.
 * Code blocks and the terminal keep their monospace font.
 */
export default function ChatFontSettingsRow() {
  const { t } = useTranslation('settings');
  const label = t('appearanceSettings.chatFont.label', { defaultValue: 'Custom font name' });

  return (
    <div>
      <SettingsRow
        label={label}
        description={t('appearanceSettings.chatFont.description', {
          defaultValue: 'A font installed on this device, for example "Microsoft YaHei". Add fallbacks after commas. Leave empty for the default. Code keeps its monospace font.',
        })}
      >
        <ChatFontNameField className="sm:w-56" />
      </SettingsRow>
      <ChatFontHelp className="border-t border-border/60" />
    </div>
  );
}
