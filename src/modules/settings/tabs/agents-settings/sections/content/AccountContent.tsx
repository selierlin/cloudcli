import { useRef } from 'react';

import { AlertTriangle, LogIn, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import ProviderCliVersion from '@/modules/settings/tabs/agents-settings/sections/content/ProviderCliVersion';
import { PROVIDERS_WITH_IN_APP_LOGIN } from '@/shared/constants';
import { Badge, Button, LLMProviderLogo } from '@/shared/ui';
import type { AgentProvider, ProviderAuthStatus, ProviderAuthSubscriptionOverride } from '@/shared/types';

type AccountContentProps = {
  agent: AgentProvider;
  authStatus: ProviderAuthStatus;
  onLogin: () => void;
  /** Re-reads this provider's auth status, so the not-installed state can pick up a CLI installed while the dialog is open. */
  onRecheck: () => void;
};

type AgentVisualConfig = {
  name: string;
  bgClass: string;
  borderClass: string;
  textClass: string;
  subtextClass: string;
  buttonClass: string;
  description?: string;
};

const agentConfig: Record<AgentProvider, AgentVisualConfig> = {
  claude: {
    name: 'Claude',
    bgClass: 'bg-blue-50 dark:bg-blue-900/20',
    borderClass: 'border-blue-200 dark:border-blue-800',
    textClass: 'text-blue-900 dark:text-blue-100',
    subtextClass: 'text-blue-700 dark:text-blue-300',
    buttonClass: 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800',
  },
  cursor: {
    name: 'Cursor',
    bgClass: 'bg-purple-50 dark:bg-purple-900/20',
    borderClass: 'border-purple-200 dark:border-purple-800',
    textClass: 'text-purple-900 dark:text-purple-100',
    subtextClass: 'text-purple-700 dark:text-purple-300',
    buttonClass: 'bg-purple-600 hover:bg-purple-700 active:bg-purple-800',
  },
  codex: {
    name: 'Codex',
    bgClass: 'bg-muted/50',
    borderClass: 'border-input',
    textClass: 'text-foreground',
    subtextClass: 'text-n-gray-700 dark:text-n-gray-300',
    buttonClass: 'bg-n-gray-800 hover:bg-n-gray-900 active:bg-n-gray-950 dark:bg-n-gray-700 dark:hover:bg-n-gray-600 dark:active:bg-n-gray-500',
  },
  opencode: {
    name: 'OpenCode',
    description: 'OpenCode CLI assistant',
    bgClass: 'bg-n-zinc-50 dark:bg-n-zinc-900/20',
    borderClass: 'border-n-zinc-200 dark:border-n-zinc-700',
    textClass: 'text-n-zinc-900 dark:text-n-zinc-100',
    subtextClass: 'text-n-zinc-700 dark:text-n-zinc-300',
    buttonClass: 'bg-n-zinc-900 hover:bg-n-zinc-800 active:bg-n-zinc-950 dark:bg-n-zinc-700 dark:hover:bg-n-zinc-600',
  },
  dsh: {
    name: 'DeepSeek Harness',
    bgClass: 'bg-cyan-50 dark:bg-cyan-900/20',
    borderClass: 'border-cyan-200 dark:border-cyan-800',
    textClass: 'text-cyan-900 dark:text-cyan-100',
    subtextClass: 'text-cyan-700 dark:text-cyan-300',
    buttonClass: 'bg-cyan-700 hover:bg-cyan-800 active:bg-cyan-900',
  },
  workbuddy: {
    name: 'WorkBuddy',
    bgClass: 'bg-orange-50 dark:bg-orange-900/20',
    borderClass: 'border-orange-200 dark:border-orange-800',
    textClass: 'text-orange-900 dark:text-orange-100',
    subtextClass: 'text-orange-700 dark:text-orange-300',
    buttonClass: 'bg-orange-600 hover:bg-orange-700 active:bg-orange-800',
  },
  pi: {
    name: 'Pi',
    bgClass: 'bg-emerald-50 dark:bg-emerald-900/20',
    borderClass: 'border-emerald-200 dark:border-emerald-800',
    textClass: 'text-emerald-900 dark:text-emerald-100',
    subtextClass: 'text-emerald-700 dark:text-emerald-300',
    buttonClass: 'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800',
  },
  zcode: {
    name: 'ZCode',
    bgClass: 'bg-n-neutral-50 dark:bg-n-neutral-900/20',
    borderClass: 'border-n-neutral-300 dark:border-n-neutral-700',
    textClass: 'text-n-neutral-900 dark:text-n-neutral-100',
    subtextClass: 'text-n-neutral-700 dark:text-n-neutral-300',
    buttonClass: 'bg-n-neutral-700 hover:bg-n-neutral-800 active:bg-n-neutral-900',
  },
  omp: {
    name: 'OMP',
    description: 'OMP CLI assistant',
    bgClass: 'bg-indigo-50 dark:bg-indigo-900/20',
    borderClass: 'border-indigo-200 dark:border-indigo-800',
    textClass: 'text-indigo-900 dark:text-indigo-100',
    subtextClass: 'text-indigo-700 dark:text-indigo-300',
    buttonClass: 'bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800',
  },
  openclaw: {
    name: 'OpenClaw',
    description: 'OpenClaw multi-channel gateway',
    bgClass: 'bg-sky-50 dark:bg-sky-900/20',
    borderClass: 'border-sky-200 dark:border-sky-800',
    textClass: 'text-sky-900 dark:text-sky-100',
    subtextClass: 'text-sky-700 dark:text-sky-300',
    buttonClass: 'bg-sky-600 hover:bg-sky-700 active:bg-sky-800',
  },
  traecli: {
    name: 'TRAE',
    description: 'TRAE coding agent',
    bgClass: 'bg-violet-50 dark:bg-violet-900/20',
    borderClass: 'border-violet-200 dark:border-violet-800',
    textClass: 'text-violet-900 dark:text-violet-100',
    subtextClass: 'text-violet-700 dark:text-violet-300',
    buttonClass: 'bg-violet-600 hover:bg-violet-700 active:bg-violet-800',
  },
  antigravity: {
    name: 'Antigravity',
    description: 'Antigravity coding agent',
    bgClass: 'bg-teal-50 dark:bg-teal-900/20',
    borderClass: 'border-teal-200 dark:border-teal-800',
    textClass: 'text-teal-900 dark:text-teal-100',
    subtextClass: 'text-teal-700 dark:text-teal-300',
    buttonClass: 'bg-teal-600 hover:bg-teal-700 active:bg-teal-800',
  },
};

type SubscriptionOverrideNoticeProps = {
  override: ProviderAuthSubscriptionOverride;
};

// Issue #568: Claude Code prefers ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN over
// the `claude /login` subscription and says nothing about it, so a subscriber
// who also has a key in the server env is billed pay-as-you-go without knowing.
// The server only reports the override while a usable login is really being
// bypassed, so this stays out of the way for key-only and login-only setups.
function SubscriptionOverrideNotice({ override }: SubscriptionOverrideNoticeProps) {
  const { t } = useTranslation('settings');
  const source = t(`agents.subscriptionOverride.source.${override.source}`);
  const description = override.subscriptionEmail
    ? t('agents.subscriptionOverride.descriptionWithEmail', {
      variable: override.variable,
      source,
      email: override.subscriptionEmail,
    })
    : t('agents.subscriptionOverride.description', { variable: override.variable, source });

  return (
    <div
      role="alert"
      data-testid="provider-auth-subscription-override"
      className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-900/30"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="space-y-1 text-sm text-amber-900 dark:text-amber-100">
          <div className="font-medium">{t('agents.subscriptionOverride.title')}</div>
          <p>{description}</p>
          <p>{t(`agents.subscriptionOverride.fix.${override.source}`, { variable: override.variable })}</p>
        </div>
      </div>
    </div>
  );
}

/** Rendered by AgentCategoryContentSection for the "account" category to show sign-in state for one provider. */
export default function AccountContent({ agent, authStatus, onLogin, onRecheck }: AccountContentProps) {
  const { t } = useTranslation('settings');
  const config = agentConfig[agent];
  const hasInAppLogin = PROVIDERS_WITH_IN_APP_LOGIN.includes(agent);
  // A CLI that is not on the server has never been signed into, so the panel
  // reports the install gap: no login button, and none of the server's
  // install-path diagnostics, which are noise rather than something to act on.
  //
  // A recheck sets `loading` on the existing entry instead of clearing it, and
  // opening the dialog re-checks everything from a `loading: true, installed:
  // false` initial map. So `loading` alone cannot mean "missing": the first
  // check must stay silent, while a recheck must keep the install card (and its
  // button) on screen instead of flashing the login / external-auth sections
  // over it. The last settled answer tells the two apart.
  const lastSettledInstalled = useRef<boolean | null>(null);
  if (!authStatus.loading) {
    lastSettledInstalled.current = authStatus.installed;
  }
  const installed = authStatus.loading
    ? lastSettledInstalled.current ?? true
    : authStatus.installed;
  const missingCli = !installed;
  // Keyed on the provider rather than on the reported auth method: WorkBuddy
  // Desktop owns the sign-in for its CLI, so CloudCLI can neither drive it nor
  // verify the account behind it. A running engine therefore only proves the
  // CLI is installed, and the button below would open a shell that prints
  // where to sign in instead of signing in.
  const desktopManaged = agent === 'workbuddy';
  const externallyManaged = desktopManaged && authStatus.installed;
  // On Amazon Bedrock the CLI authenticates with AWS. The server's label names
  // the provider and its credential source. A CLI login changes nothing there.
  const usesBedrock = authStatus.method === 'bedrock';
  const showLogin = !missingCli && hasInAppLogin && authStatus.method !== 'api_key' && !usesBedrock;
  // Providers without an interactive login explain where their credentials do
  // live instead of offering a button that only prints the same instructions.
  // A desktop-managed provider already says so in the detail line, and the
  // generic copy would send the user to a terminal that cannot sign it in.
  const showExternalAuthHint =
    !missingCli && !desktopManaged && !hasInAppLogin && !authStatus.authenticated;

  // The badge carries the state, so the line under the label only says what the
  // badge cannot: the account it belongs to, or that the check is still running.
  // Repeating the badge word here read as two statuses stacked on each other.
  let statusDetail: string | null = null;
  if (authStatus.loading) {
    statusDetail = t('agents.authStatus.checkingAuth');
  } else if (externallyManaged) {
    statusDetail = `${t('agents.externalAuth.available')} (${t('agents.externalAuth.managedByDesktop')})`;
  } else if (authStatus.authenticated && usesBedrock) {
    // The server's Bedrock label already names the provider and credential
    // source; wrapping it in "logged in as" would misdescribe AWS auth.
    statusDetail = authStatus.email ?? null;
  } else if (authStatus.authenticated && authStatus.email) {
    statusDetail = t('agents.authStatus.loggedInAs', { email: authStatus.email });
  } else if (authStatus.authenticated) {
    // Providers wired up through local files (OpenCode's opencode.json,
    // ZCode's cli/config.json) have no account to name, so "logged in as
    // <something>" would read as a user that does not exist.
    statusDetail = t('agents.authStatus.connectedViaLocalConfig');
  }

  // "Disconnected" implies a sign-in that dropped; before the CLI exists there
  // was nothing to drop, and after it exists without credentials the honest
  // word is the same one the login section below asks the user to resolve.
  const badgeClassName = authStatus.loading
    ? 'bg-muted'
    : authStatus.authenticated
      ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300'
      : 'bg-muted text-n-gray-800 dark:text-n-gray-300';
  const badgeText = authStatus.loading
    ? t('agents.authStatus.checking')
    : missingCli
      ? t('agents.authStatus.notInstalled')
      : externallyManaged
        ? t('agents.externalAuth.title')
        : authStatus.authenticated
          ? t('agents.authStatus.connected')
          : t('agents.authStatus.notConnected');
  return (
    <div className="space-y-6">
      <div className="mb-4 flex items-center gap-3">
        <LLMProviderLogo provider={agent} className="h-6 w-6" />
        <div>
          <h3 className="text-lg font-medium text-foreground">{config.name}</h3>
          <p className="text-sm text-muted-foreground">
            {t(`agents.account.${agent}.description`, {
              defaultValue: config.description || `${config.name} CLI assistant`,
            })}
          </p>
        </div>
      </div>

      <div className={`${config.bgClass} border ${config.borderClass} rounded-lg p-4`}>
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <div className="flex-1">
              <div className={`font-medium ${config.textClass}`}>
                {t('agents.connectionStatus')}
              </div>
              {statusDetail && (
                <div className={`text-sm ${config.subtextClass}`}>
                  {statusDetail}
                </div>
              )}
            </div>
            <div>
              <Badge variant="secondary" className={badgeClassName}>
                {badgeText}
              </Badge>
            </div>
          </div>

          {missingCli ? (
            <div className="border-t border-border/50 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className={`min-w-48 flex-1 text-sm ${config.subtextClass}`}>
                  {t('agents.install.description', { agent: config.name })}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onRecheck}
                  disabled={authStatus.loading}
                >
                  <RefreshCw />
                  {t('agents.install.recheck')}
                </Button>
              </div>
            </div>
          ) : (
            <>
              {!authStatus.loading && authStatus.subscriptionOverride && (
                <SubscriptionOverrideNotice override={authStatus.subscriptionOverride} />
              )}
              <ProviderCliVersion
                key={agent}
                agent={agent}
                installedVersion={authStatus.installedVersion ?? null}
                textClass={config.textClass}
                subtextClass={config.subtextClass}
              />

              {showLogin && (
                <div className="border-t border-border/50 pt-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className={`font-medium ${config.textClass}`}>
                        {authStatus.authenticated ? t('agents.login.reAuthenticate') : t('agents.login.title')}
                      </div>
                      <div className={`text-sm ${config.subtextClass}`}>
                        {authStatus.authenticated
                          ? t('agents.login.reAuthDescription')
                          : t('agents.login.description', { agent: config.name })}
                      </div>
                    </div>
                    <Button
                      onClick={onLogin}
                      className={`${config.buttonClass} text-n-white`}
                      size="sm"
                    >
                      <LogIn className="mr-2 h-4 w-4" />
                      {authStatus.authenticated ? t('agents.login.reLoginButton') : t('agents.login.button')}
                    </Button>
                  </div>
                </div>
              )}

              {showExternalAuthHint && (
                <div className="border-t border-border/50 pt-4">
                  <div className={`font-medium ${config.textClass}`}>
                    {t('agents.externalAuth.title')}
                  </div>
                  <div className={`text-sm ${config.subtextClass}`}>
                    {t('agents.externalAuth.description', { agent: config.name })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
