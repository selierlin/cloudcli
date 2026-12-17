import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { StandaloneShell } from '@/modules/standalone-shell';
import { IS_PLATFORM } from '@/shared/utils';
import type { LLMProvider } from '@/shared/types';

/**
 * For empty shell instances where no project is provided,
 * we use a default project object to ensure the shell can still function.
 * This prevents errors related to missing project data.
 *
 * `projectId` is set to a well-known sentinel ('default') because the empty
 * shell doesn't correspond to any real project row in the database; any API
 * call that routes through this placeholder must tolerate a missing match.
 */
const DEFAULT_PROJECT_FOR_EMPTY_SHELL = {
  projectId: 'default',
  displayName: 'default',
  fullPath: IS_PLATFORM ? '/workspace' : '',
  path: IS_PLATFORM ? '/workspace' : '',
};

type ProviderLoginModalProps = {
  isOpen: boolean;
  onClose: () => void;
  provider?: LLMProvider;
  onComplete?: (exitCode: number) => void;
  customCommand?: string;
  isAuthenticated?: boolean;
};

const getProviderCommand = ({
  provider,
  customCommand,
  isAuthenticated: _isAuthenticated,
}: {
  provider: LLMProvider;
  customCommand?: string;
  isAuthenticated: boolean;
}) => {
  if (customCommand) {
    return customCommand;
  }

  if (provider === 'claude') {
    return 'claude --dangerously-skip-permissions /login';
  }

  if (provider === 'cursor') {
    return 'cursor-agent login';
  }

  if (provider === 'codex') {
    return IS_PLATFORM ? 'codex login --device-auth' : 'codex login';
  }

  if (provider === 'opencode') {
    return 'opencode auth login';
  }

  // dsh, workbuddy, pi, zcode, omp, openclaw, traecli and antigravity have no interactive terminal
  // login (dsh reads the key from the harness .env, workbuddy signs in through
  // the desktop app, pi through `pi auth`, zcode from `~/.zcode/cli/config.json`,
  // omp through its own /login, openclaw from `openclaw.json` or
  // `openclaw models auth`). None of them is in PROVIDERS_WITH_IN_APP_LOGIN, so
  // callers hide their login button and should not open this modal; these echoes
  // are the last-resort explanation if one is opened anyway. Never fall through
  // to `claude /login`, which would mis-authenticate Claude.
  if (provider === 'dsh') {
    return 'echo "DSH authentication is configured via DEEPSEEK_API_KEY in the DSH harness .env file."';
  }

  if (provider === 'workbuddy') {
    return 'echo "WorkBuddy authentication is managed by the WorkBuddy desktop app. Sign in there and try again."';
  }

  if (provider === 'pi') {
    return 'echo "Pi authentication is managed by `pi auth` in a terminal. Run it and try again."';
  }

  if (provider === 'zcode') {
    return 'echo "ZCode authentication is configured via ~/.zcode/cli/config.json. Add a provider with an apiKey, then retry."';
  }

  if (provider === 'omp') {
    return 'echo "OMP authentication is managed inside `omp` itself. Run `omp` in a terminal, use /login, then retry."';
  }

  if (provider === 'openclaw') {
    return 'echo "OpenClaw authentication is configured via ~/.openclaw/openclaw.json (an apiKey provider) or `openclaw models auth`. Configure it, then retry."';
  }

  if (provider === 'traecli') {
    return 'echo "TRAE authentication is managed by `traecli login` (personal accounts: `traecli --enable personal_user_login login --personal`). Log in, then retry."';
  }

  if (provider === 'antigravity') {
    return 'echo "Antigravity authentication comes from ANTIGRAVITY_API_KEY / ANTIGRAVITY_BASE_URL on the server, or from running `agy` once and signing in with Google."';
  }

  return 'claude --dangerously-skip-permissions /login';
};

const getProviderTitle = (provider: LLMProvider) => {
  if (provider === 'claude') return 'Claude CLI Login';
  if (provider === 'cursor') return 'Cursor CLI Login';
  if (provider === 'codex') return 'Codex CLI Login';
  if (provider === 'opencode') return 'OpenCode CLI Login';
  if (provider === 'dsh') return 'DSH Login';
  if (provider === 'workbuddy') return 'WorkBuddy Login';
  if (provider === 'pi') return 'Pi Login';
  if (provider === 'zcode') return 'ZCode Login';
  if (provider === 'omp') return 'OMP Login';
  if (provider === 'openclaw') return 'OpenClaw Login';
  if (provider === 'traecli') return 'TRAE Login';
  if (provider === 'antigravity') return 'Antigravity Login';
  return 'Claude CLI Login';
};

/** Used by the onboarding and settings modules to run a provider's CLI login command in an embedded shell. */
export default function ProviderLoginModal({
  isOpen,
  onClose,
  provider = 'claude',
  onComplete,
  customCommand,
  isAuthenticated = false,
}: ProviderLoginModalProps) {
  const { t } = useTranslation();
  if (!isOpen) {
    return null;
  }

  const command = getProviderCommand({ provider, customCommand, isAuthenticated });
  const title = getProviderTitle(provider);

  const handleComplete = (exitCode: number) => {
    onComplete?.(exitCode);
    // Keep the modal open so users can read terminal output before closing.
  };

  return (
    <div
      data-escape-layer
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-overlay/50 max-md:items-stretch max-md:justify-stretch"
    >
      <div className="flex h-3/4 w-full max-w-4xl flex-col rounded-lg bg-card shadow-xl dark:bg-secondary max-md:m-0 max-md:h-full max-md:max-w-none max-md:rounded-none md:m-4 md:h-3/4 md:max-w-4xl md:rounded-lg">
        <div className="flex items-center justify-between border-b border-border p-4">
          <h3 className="text-lg font-semibold text-foreground">{title}</h3>
          <button
            onClick={onClose}
            className="text-n-gray-400 transition-colors hover:text-foreground"
            aria-label={t('common:misc.closeLoginModal')}
          >
            <X className="h-6 w-6" />
          </button>
        </div>

        <div className="flex-1 overflow-hidden">
          <StandaloneShell project={DEFAULT_PROJECT_FOR_EMPTY_SHELL} command={command} onComplete={handleComplete} minimal={true} />
        </div>
      </div>
    </div>
  );
}
