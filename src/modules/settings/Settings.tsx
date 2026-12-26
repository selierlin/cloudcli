import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Settings2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ProviderLoginModal } from '@/modules/provider-auth';
import { useAutoHideScrollbar } from '@/shared/hooks/useAutoHideScrollbar';
import { Button } from '@/shared/ui';
import { isImeKeyEvent } from '@/shared/utils';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';
import AgentsSettingsTab from '@/modules/settings/tabs/agents-settings/AgentsSettingsTab';
import AppearanceSettingsTab from '@/modules/settings/tabs/AppearanceSettingsTab';
import ChatSettingsTab from '@/modules/settings/tabs/ChatSettingsTab';
import CredentialsSettingsTab from '@/modules/settings/tabs/api-settings/CredentialsSettingsTab';
import VoiceSettingsTab from '@/modules/settings/tabs/VoiceSettingsTab';
import QuickRepliesSettingsTab from '@/modules/settings/tabs/QuickRepliesSettingsTab';
import NetworkSettingsTab from '@/modules/settings/tabs/NetworkSettingsTab';
import GitSettingsTab from '@/modules/settings/tabs/git-settings/GitSettingsTab';
import BrowserUseSettingsTab from '@/modules/settings/tabs/browser-use-settings/BrowserUseSettingsTab';
import { McpMatrix } from '@/modules/mcp';
import NotificationsSettingsTab from '@/modules/settings/tabs/NotificationsSettingsTab';
import TasksSettingsTab from '@/modules/settings/tabs/tasks-settings/TasksSettingsTab';
import { PluginSettingsTab } from '@/modules/plugins';
import AboutTab from '@/modules/settings/tabs/AboutTab';
import DiagnosticsTab from '@/modules/settings/tabs/DiagnosticsTab';
import LoginLogSettingsTab from '@/modules/settings/tabs/LoginLogSettingsTab';
import SharedTranscriptsSettingsTab from '@/modules/settings/tabs/SharedTranscriptsSettingsTab';
import { useSettingsController } from '@/modules/settings/hooks/useSettingsController';
import { useWebPush } from '@/modules/settings/hooks/useWebPush';
import type { AgentSettingsProject, McpProvider, SettingsMainTab } from '@/shared/types';

type SettingsProps = {
  isOpen: boolean;
  onClose: () => void;
  projects?: AgentSettingsProject[];
  /** The section to open on; null resumes whichever section the user last had open. */
  initialTab?: SettingsMainTab | null;
};

type DesktopNotificationsState = {
  enabled: boolean;
  supported: boolean;
  connectedCount?: number;
  targetCount?: number;
  lastError?: string | null;
};

/** Exported as the settings module's public entry point and rendered by the sidebar module as its settings dialog. */
function Settings({ isOpen, onClose, projects = [], initialTab = null }: SettingsProps) {
  const { t } = useTranslation('settings');
  const desktopNotificationsBridge = useMemo(() => (
    typeof window === 'undefined'
      ? null
      : ((window as any).cloudcliDesktopNotifications || null)
  ), []);
  const [desktopNotificationsState, setDesktopNotificationsState] = useState<DesktopNotificationsState | null>(null);
  const {
    activeTab,
    setActiveTab,
    saveStatus,
    codeEditorSettings,
    updateCodeEditorSetting,
    claudePermissions,
    setClaudePermissions,
    notificationPreferences,
    setNotificationPreferences,
    cursorPermissions,
    setCursorPermissions,
    codexPermissionMode,
    setCodexPermissionMode,
    workbuddyPermissionMode,
    setWorkbuddyPermissionMode,
    zcodePermissionMode,
    setZcodePermissionMode,
    piPermissionMode,
    setPiPermissionMode,
    dshPermissionMode,
    setDshPermissionMode,
    ompPermissionMode,
    setOmpPermissionMode,
    openclawPermissionMode,
    setOpenclawPermissionMode,
    traecliPermissionMode,
    setTraecliPermissionMode,
    opencodePermissionMode,
    setOpenCodePermissionMode,
    antigravityPermissionMode,
    setAntigravityPermissionMode,
    providerAuthStatus,
    checkProviderAuthStatus,
    openLoginForProvider,
    showLoginModal,
    setShowLoginModal,
    loginProvider,
    handleLoginComplete,
  } = useSettingsController({
    isOpen,
    initialTab
  });

  // The harnesses the MCP matrix may show a column for. Null until every install
  // probe has answered, so the matrix keeps its columns instead of collapsing
  // them and then re-adding the ones that turn out to be installed.
  const installedMcpProviders = useMemo<ReadonlySet<McpProvider> | null>(() => {
    const statuses = Object.values(providerAuthStatus);
    if (statuses.some((status) => status.loading)) {
      return null;
    }
    return new Set(
      statuses.filter((status) => status.installed).map((status) => status.provider),
    );
  }, [providerAuthStatus]);

  const {
    permission: pushPermission,
    isSubscribed: isPushSubscribed,
    isLoading: isPushLoading,
    error: pushError,
    subscribe: pushSubscribe,
    unsubscribe: pushUnsubscribe,
  } = useWebPush();
  // The dialog's content column is long and read in bursts; its bar only shows
  // while it moves.
  const autoHideScrollbarRef = useAutoHideScrollbar();

  const handleEnablePush = async () => {
    await pushSubscribe();
    // Server sets webPush: true in preferences on subscribe; sync local state
    setNotificationPreferences({
      ...notificationPreferences,
      channels: { ...notificationPreferences.channels, webPush: true },
    });
  };

  const handleDisablePush = async () => {
    await pushUnsubscribe();
    // Server sets webPush: false in preferences on unsubscribe; sync local state
    setNotificationPreferences({
      ...notificationPreferences,
      channels: { ...notificationPreferences.channels, webPush: false },
    });
  };

  useEffect(() => {
    if (!desktopNotificationsBridge) return undefined;
    let mounted = true;
    desktopNotificationsBridge.getState().then((state: any) => {
      if (mounted) {
        setDesktopNotificationsState(state?.desktopNotifications || null);
      }
    }).catch(() => {});
    const unsubscribe = desktopNotificationsBridge.onStateUpdated?.((state: any) => {
      if (mounted) {
        setDesktopNotificationsState(state?.desktopNotifications || null);
      }
    });
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [desktopNotificationsBridge]);

  const handleEnableDesktopNotifications = async () => {
    if (!desktopNotificationsBridge) return;
    const state = await desktopNotificationsBridge.update({ enabled: true });
    setDesktopNotificationsState(state?.desktopNotifications || null);
    setNotificationPreferences({
      ...notificationPreferences,
      channels: { ...notificationPreferences.channels, desktop: true },
    });
  };

  const handleDisableDesktopNotifications = async () => {
    if (!desktopNotificationsBridge) return;
    const state = await desktopNotificationsBridge.update({ enabled: false });
    setDesktopNotificationsState(state?.desktopNotifications || null);
    setNotificationPreferences({
      ...notificationPreferences,
      channels: { ...notificationPreferences.channels, desktop: false },
    });
  };

  // The MCP matrix owns user-scope MCP servers, so the agents tab's read-only
  // user rows link here instead of editing them in place.
  const handleOpenMcpMatrix = useCallback(() => {
    setActiveTab('mcp');
  }, [setActiveTab]);

  // Escape closes Settings, matching the other modals in the app. Layers that open
  // on top of it — nested modals, dropdown menus — mark themselves with
  // `data-escape-layer` and get the Escape first, so dismissing a menu never also
  // pulls Settings out from under the user.
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape'
        || isImeKeyEvent(event)
        || document.querySelector('[data-escape-layer]')
      ) {
        return;
      }
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  // A click only counts as "outside" when it both started and ended on the backdrop:
  // releasing on the backdrop after selecting text inside the panel must not close it.
  const backdropMouseDownRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Move focus into the dialog when it opens and give it back on close so
  // keyboard users land inside the panel instead of on the trigger behind it.
  useEffect(() => {
    if (!isOpen) return undefined;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => {
      previouslyFocused?.focus?.();
    };
  }, [isOpen]);

  const handleBackdropMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    backdropMouseDownRef.current = event.target === event.currentTarget;
  }, []);

  const handleBackdropClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const startedOnBackdrop = backdropMouseDownRef.current;
      backdropMouseDownRef.current = false;
      if (startedOnBackdrop && event.target === event.currentTarget) {
        onClose();
      }
    },
    [onClose]
  );

  if (!isOpen) {
    return null;
  }

  const isAuthenticated = Boolean(loginProvider && providerAuthStatus[loginProvider].authenticated);

  return (
    // Lift the whole modal above the on-screen keyboard. Mirrors how the
    // workspace shell / bottom sheets stay above it (--keyboard-height is
    // driven by useVisualViewportKeyboardOffset on the workspace route).
    <div
      className="modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-background/80 backdrop-blur-sm md:p-4"
      style={{ bottom: 'var(--keyboard-height, 0px)' }}
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      {/* Marked as a modal dialog so layers underneath, like the code editor, leave its Escape alone. */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('title')}
        tabIndex={-1}
        className="flex h-full w-full flex-col overflow-hidden border border-border bg-background shadow-2xl outline-none md:h-[90vh] md:max-w-4xl md:rounded-xl"
      >
        {/* Header */}
        <div className="flex flex-shrink-0 items-center justify-between border-b border-border px-4 py-3 md:px-5">
          <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold text-foreground">
            <Settings2 aria-hidden className="h-4 w-4 shrink-0 text-primary" />
            <span className="truncate">{t('title')}</span>
          </h2>
          <div className="flex items-center gap-2">
            {saveStatus === 'success' && (
              <span className="animate-in fade-in text-xs text-muted-foreground">{t('saveStatus.success')}</span>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              aria-label={t('buttons.close', { ns: 'common' })}
              title={t('buttons.close', { ns: 'common' })}
              className="h-10 w-10 touch-manipulation p-0 text-muted-foreground hover:text-foreground active:bg-accent/50"
            >
              <X aria-hidden className="h-5 w-5" />
            </Button>
          </div>
        </div>

        {/* Body: sidebar + content */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
          <SettingsSidebar activeTab={activeTab} onChange={setActiveTab} />

          {/* Content */}
          <main ref={autoHideScrollbarRef} className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
            <div
              key={activeTab}
              className={
                // The agents tab draws a full-height panel that scrolls on its
                // own, so it must not sit inside this page's padding: with the
                // padding it ended 24px above the panel's last row, and that
                // row ("Technical details") was clipped by the page's edge.
                activeTab === 'agents'
                  ? 'settings-content-enter flex h-full min-h-0 min-w-0 flex-col overflow-x-hidden pt-4'
                  // Bottom padding includes the base spacing on top of the
                  // keyboard/safe-area reserve, so the last card never sits flush
                  // against the dialog edge once that reserve is zero.
                  : 'settings-content-enter min-w-0 space-y-6 overflow-x-hidden p-4 pb-[calc(1rem_+_env(safe-area-inset-bottom,0px)_+_var(--keyboard-height,0px))] md:space-y-8 md:p-6 md:pb-[calc(1.5rem_+_env(safe-area-inset-bottom,0px)_+_var(--keyboard-height,0px))]'
              }
              style={
                // The agents tab keeps its own layout, so its bottom reserve stays inline.
                activeTab === 'agents'
                  ? { paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + var(--keyboard-height, 0px))' }
                  : undefined
              }
            >
              {activeTab === 'appearance' && (
                <AppearanceSettingsTab
                  codeEditorSettings={codeEditorSettings}
                  onCodeEditorWordWrapChange={(value) => updateCodeEditorSetting('wordWrap', value)}
                  onCodeEditorShowMinimapChange={(value) => updateCodeEditorSetting('showMinimap', value)}
                  onCodeEditorLineNumbersChange={(value) => updateCodeEditorSetting('lineNumbers', value)}
                  onCodeEditorFontSizeChange={(value) => updateCodeEditorSetting('fontSize', value)}
                />
              )}

              {activeTab === 'chat' && <ChatSettingsTab />}

              {activeTab === 'git' && <GitSettingsTab />}

              {activeTab === 'agents' && (
                <AgentsSettingsTab
                  providerAuthStatus={providerAuthStatus}
                  onProviderLogin={openLoginForProvider}
                  onProviderAuthRecheck={checkProviderAuthStatus}
                  claudePermissions={claudePermissions}
                  onClaudePermissionsChange={setClaudePermissions}
                  cursorPermissions={cursorPermissions}
                  onCursorPermissionsChange={setCursorPermissions}
                  codexPermissionMode={codexPermissionMode}
                  onCodexPermissionModeChange={setCodexPermissionMode}
                  workbuddyPermissionMode={workbuddyPermissionMode}
                  onWorkbuddyPermissionModeChange={setWorkbuddyPermissionMode}
                  zcodePermissionMode={zcodePermissionMode}
                  onZcodePermissionModeChange={setZcodePermissionMode}
                  piPermissionMode={piPermissionMode}
                  onPiPermissionModeChange={setPiPermissionMode}
                  dshPermissionMode={dshPermissionMode}
                  onDshPermissionModeChange={setDshPermissionMode}
                  ompPermissionMode={ompPermissionMode}
                  onOmpPermissionModeChange={setOmpPermissionMode}
                  openclawPermissionMode={openclawPermissionMode}
                  onOpenclawPermissionModeChange={setOpenclawPermissionMode}
                  traecliPermissionMode={traecliPermissionMode}
                  onTraecliPermissionModeChange={setTraecliPermissionMode}
                  opencodePermissionMode={opencodePermissionMode}
                  onOpenCodePermissionModeChange={setOpenCodePermissionMode}
                  antigravityPermissionMode={antigravityPermissionMode}
                  onAntigravityPermissionModeChange={setAntigravityPermissionMode}
                  projects={projects}
                  onOpenMcpMatrix={handleOpenMcpMatrix}
                />
              )}

              {activeTab === 'tasks' && <TasksSettingsTab />}

              {activeTab === 'browser' && <BrowserUseSettingsTab />}

              {activeTab === 'mcp' && <McpMatrix installedProviders={installedMcpProviders} />}

              {activeTab === 'notifications' && (
                <NotificationsSettingsTab
                  notificationPreferences={notificationPreferences}
                  onNotificationPreferencesChange={setNotificationPreferences}
                  pushPermission={pushPermission}
                  isPushSubscribed={isPushSubscribed}
                  isPushLoading={isPushLoading}
                  pushError={pushError}
                  onEnablePush={handleEnablePush}
                  onDisablePush={handleDisablePush}
                  isDesktop={Boolean(desktopNotificationsBridge)}
                  desktopNotifications={desktopNotificationsState}
                  onEnableDesktopNotifications={handleEnableDesktopNotifications}
                  onDisableDesktopNotifications={handleDisableDesktopNotifications}
                />
              )}

              {activeTab === 'api' && <CredentialsSettingsTab />}

              {activeTab === 'loginLog' && <LoginLogSettingsTab />}
              {activeTab === 'shares' && <SharedTranscriptsSettingsTab />}

              {activeTab === 'voice' && <VoiceSettingsTab />}

              {activeTab === 'quickReplies' && <QuickRepliesSettingsTab />}

              {activeTab === 'plugins' && <PluginSettingsTab />}

              {activeTab === 'network' && <NetworkSettingsTab />}

              {activeTab === 'diagnostics' && <DiagnosticsTab />}

              {activeTab === 'about' && <AboutTab />}
            </div>
          </main>
        </div>
      </div>

      <ProviderLoginModal
        key={loginProvider || 'claude'}
        isOpen={showLoginModal}
        onClose={() => setShowLoginModal(false)}
        provider={loginProvider || 'claude'}
        onComplete={handleLoginComplete}
        isAuthenticated={isAuthenticated}
      />

    </div>
  );
}

export default Settings;
