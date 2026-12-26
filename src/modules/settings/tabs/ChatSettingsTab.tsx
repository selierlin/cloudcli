import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import { SettingsToggle } from '@/shared/ui';
import { useSetUiPreference, useUiPreferences } from '@/shared/context/UiPreferencesContext';

/** Rendered by Settings for the "chat" tab, covering the message-display and input preferences that the quick settings panel no longer carries. */
export default function ChatSettingsTab() {
  const { t } = useTranslation('settings');
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();

  return (
    <div className="space-y-6">
      <SettingsSection title={t('quickSettings.sections.toolDisplay')}>
        <SettingsCard divided>
          <SettingsRow
            label={t('quickSettings.showOnlyFinalAnswer')}
            description={t('quickSettings.showOnlyFinalAnswerDescription')}
          >
            <SettingsToggle
              checked={preferences.showOnlyFinalAnswer}
              onChange={(value) => setPreference('showOnlyFinalAnswer', value)}
              ariaLabel={t('quickSettings.showOnlyFinalAnswer')}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('quickSettings.sections.inputSettings')}>
        <SettingsCard>
          <SettingsRow
            label={t('quickSettings.sendByCtrlEnter')}
            description={t('quickSettings.sendByCtrlEnterDescription')}
          >
            <SettingsToggle
              checked={preferences.sendByCtrlEnter}
              onChange={(value) => setPreference('sendByCtrlEnter', value)}
              ariaLabel={t('quickSettings.sendByCtrlEnter')}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('quickSettings.sections.sessionTitles')}>
        <SettingsCard>
          <SettingsRow
            label={t('quickSettings.autoGenerateSessionTitles')}
            description={t('quickSettings.autoGenerateSessionTitlesDescription')}
          >
            <SettingsToggle
              checked={preferences.autoGenerateSessionTitles}
              onChange={(value) => setPreference('autoGenerateSessionTitles', value)}
              ariaLabel={t('quickSettings.autoGenerateSessionTitles')}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
