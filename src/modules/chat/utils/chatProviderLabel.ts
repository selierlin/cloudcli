type ChatProviderTranslator = (key: string, options?: { defaultValue?: string }) => string;

/** Resolves the provider name shown in chat empty states and composer hints. */
export function getChatProviderLabel(provider: string, t: ChatProviderTranslator): string {
  switch (provider) {
    case 'cursor':
      return t('messageTypes.cursor');
    case 'codex':
      return t('messageTypes.codex');
    case 'opencode':
      return t('messageTypes.opencode', { defaultValue: 'OpenCode' });
    case 'dsh':
      return t('messageTypes.dsh', { defaultValue: 'DeepSeek Harness' });
    case 'workbuddy':
      return t('messageTypes.workbuddy', { defaultValue: 'WorkBuddy' });
    case 'pi':
      return t('messageTypes.pi', { defaultValue: 'Pi' });
    case 'zcode':
      return t('messageTypes.zcode', { defaultValue: 'ZCode' });
    case 'omp':
      return t('messageTypes.omp', { defaultValue: 'OMP' });
    case 'openclaw':
      return t('messageTypes.openclaw', { defaultValue: 'OpenClaw' });
    case 'traecli':
      return t('messageTypes.traecli', { defaultValue: 'TRAE' });
    case 'antigravity':
      return t('messageTypes.antigravity', { defaultValue: 'Antigravity' });
    default:
      return t('messageTypes.claude');
  }
}
