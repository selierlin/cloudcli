import { useEffect, useRef, useState } from 'react';
import { Check, FolderOpen, Globe, X, XCircle } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { Button, Input } from '@/shared/ui';
import { isImeKeyEvent } from '@/shared/utils';
import { ESCAPE_LAYER_SELECTOR, MCP_PROVIDER_NAMES, MCP_SUPPORTED_SCOPES, MCP_SUPPORTED_TRANSPORTS, MCP_SUPPORTS_WORKING_DIRECTORY } from '@/shared/constants';
import { useMcpServerForm } from '@/modules/mcp/hooks/useMcpServerForm';
import { getGlobalMcpImpact } from '@/modules/mcp/utils/mcpGlobalImpact';
import type { McpFormState, McpGlobalImpactEntry, McpGlobalImpactReason, McpProject, McpProvider, McpScope, McpTransport, ProviderMcpServer } from '@/shared/types';

type McpFormMode = 'provider' | 'global';

type McpServerFormModalProps = {
  provider: McpProvider;
  mode?: McpFormMode;
  editingServer: ProviderMcpServer | null;
  currentProjects: McpProject[];
  title?: string;
  description?: string;
  submitLabel?: string;
  supportedScopes?: McpScope[];
  supportedTransports?: McpTransport[];
  /** Id of the catalog entry being edited, when opened from the MCP matrix; lets "test connection" restore redacted values from the catalog row. */
  catalogEntryId?: string;
  onClose: () => void;
  onSubmit: (formData: McpFormState, editingServer: ProviderMcpServer | null) => Promise<void>;
};

const getScopeLabel = (
  scope: McpScope,
  mode: McpFormMode,
  provider: McpProvider,
  t: (key: string) => string,
): string => {
  if (scope === 'user') {
    return mode === 'global' ? t('mcpForm.scope.userAllProviders') : t('mcpForm.scope.userGlobal');
  }

  if (scope === 'local') {
    if (mode === 'global') {
      return t('mcpForm.scope.localAllProviders');
    }

    return provider === 'claude'
      ? t('mcpForm.scope.claudeLocal')
      : t('mcpForm.scope.localProvider');
  }

  return mode === 'global' ? t('mcpForm.scope.projectAllProviders') : t('mcpForm.scope.projectProvider');
};

const getScopeDescription = (
  scope: McpScope,
  mode: McpFormMode,
  provider: McpProvider,
  t: (key: string, options?: Record<string, unknown>) => string,
): string => {
  if (scope === 'user') {
    return mode === 'global'
      ? t('mcpForm.scope.userAllProvidersDescription')
      : t('mcpForm.scope.userProviderDescription');
  }

  if (scope === 'local') {
    if (mode === 'global') {
      return t('mcpForm.scope.localAllProvidersDescription');
    }

    return provider === 'claude'
      ? t('mcpForm.scope.localDescription')
      : t('mcpForm.scope.localProviderDescription', {
        provider: MCP_PROVIDER_NAMES[provider],
      });
  }

  return mode === 'global'
    ? t('mcpForm.scope.projectAllProvidersDescription')
    : t('mcpForm.scope.projectProviderDescription');
};

/** Rendered by McpServers to add or edit an MCP server, in both provider and global (all providers) mode. */
export default function McpServerFormModal({
  provider,
  mode = 'provider',
  editingServer,
  currentProjects,
  title,
  description,
  submitLabel,
  supportedScopes,
  supportedTransports,
  catalogEntryId,
  onClose,
  onSubmit,
}: McpServerFormModalProps) {
  const { t } = useTranslation('settings');
  const isGlobalMode = mode === 'global';
  const availableScopes = supportedScopes ?? MCP_SUPPORTED_SCOPES[provider];
  const availableTransports = supportedTransports ?? MCP_SUPPORTED_TRANSPORTS[provider];
  // A global add rewrites the config file of every provider at once, so the
  // first submit only predicts each provider's outcome. Holding the prediction
  // here means the same modal renders either the form or the confirmation step.
  const [globalImpact, setGlobalImpact] = useState<McpGlobalImpactEntry[] | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);

  // The Settings dialog ignores Escape while any escape layer is open (so it
  // never closes out from under a modal), which leaves this overlay to close
  // itself. A menu opened above it becomes the last layer, so it keeps the key.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeKeyEvent(event)) {
        return;
      }

      const layers = Array.from(document.querySelectorAll<HTMLElement>(ESCAPE_LAYER_SELECTOR));
      if (layers[layers.length - 1] !== modalRef.current) {
        return;
      }

      event.stopPropagation();
      onClose();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  const handleFormSubmit = async (formData: McpFormState, server: ProviderMcpServer | null) => {
    if (isGlobalMode && globalImpact === null) {
      setGlobalImpact(getGlobalMcpImpact(formData.scope, formData.transport));
      return;
    }

    await onSubmit(formData, server);
  };

  const {
    formData,
    multilineText,
    projectOptions,
    isEditing,
    isSubmitting,
    isTesting,
    testResult,
    canTest,
    jsonValidationError,
    canSubmit,
    nameFromJson,
    updateForm,
    updateScope,
    updateTransport,
    updateJsonInput,
    updateMultilineText,
    handleSubmit,
    handleTest,
  } = useMcpServerForm({
    provider,
    editingServer,
    currentProjects,
    supportedScopes: availableScopes,
    supportedTransports: availableTransports,
    unsupportedTransportMessage: isGlobalMode
      ? (transport) => t('mcpServers.errors.globalTransportUnsupported', { transport })
      : undefined,
    catalogEntryId,
    onSubmit: handleFormSubmit,
  });

  const providerName = MCP_PROVIDER_NAMES[provider];
  const modalTitle = title ?? (isEditing ? t('mcpForm.title.edit') : t('mcpForm.title.add'));
  const addButtonLabel = submitLabel ?? t('mcpForm.actions.addServerTo', { provider: providerName });
  const showProjectSelector = formData.scope !== 'user';
  // A wrapped JSON document names the server with its `mcpServers` key, so the
  // name field only stays required when neither source has one.
  const serverNameRequired = formData.importMode === 'form' || (!formData.name.trim() && !nameFromJson);
  const supportsHttpHeaders = formData.transport === 'http' || formData.transport === 'sse';
  const supportsWorkingDirectory = !isGlobalMode && MCP_SUPPORTS_WORKING_DIRECTORY[provider];
  const showCodexOnlyFields = provider === 'codex' && !isGlobalMode;
  // JSON mode hides the transport selector, so the endpoint shape is only known
  // once the payload is parsed; show the test action there too and let the
  // handler decide whether the current input is testable.
  const showTestButton = formData.importMode === 'json' || formData.transport !== 'stdio';

  if (isGlobalMode && globalImpact) {
    const supportedCount = globalImpact.filter((entry) => entry.supported).length;
    const describeSkipReason = (reason: McpGlobalImpactReason): string => {
      if (reason === 'scopeUnsupported') {
        return t('mcpServers.globalPreview.reason.scopeUnsupported', {
          scope: t(`mcpServers.scope.${formData.scope}`),
        });
      }

      if (reason === 'transportUnsupported') {
        return t('mcpServers.globalPreview.reason.transportUnsupported', { transport: formData.transport });
      }

      return t(`mcpServers.globalPreview.reason.${reason}`);
    };

    return createPortal(
      <div ref={modalRef} data-escape-layer className="fixed inset-0 z-[10000] flex items-center justify-center bg-overlay/50 p-4">
        <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background">
          <div className="flex items-center justify-between border-b border-border p-4">
            <h3 className="text-lg font-medium text-foreground">{t('mcpServers.globalPreview.title')}</h3>
            <Button variant="ghost" size="sm" onClick={onClose}>
              <X className="h-4 w-4" />
            </Button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4 p-4">
            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
              {t('mcpServers.globalPreview.description', { count: supportedCount, total: globalImpact.length })}
            </div>

            <ul className="space-y-2">
              {globalImpact.map((entry) => (
                <li
                  key={entry.provider}
                  className="flex items-start gap-3 rounded-lg border border-border bg-card/50 px-3 py-2"
                >
                  {entry.supported
                    ? <Check className="mt-0.5 h-4 w-4 flex-shrink-0 text-green-600" />
                    : <XCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-muted-foreground" />}
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">{MCP_PROVIDER_NAMES[entry.provider]}</div>
                    <div className="text-xs text-muted-foreground">
                      {entry.supported
                        ? t('mcpServers.globalPreview.willWrite')
                        : describeSkipReason(entry.reason)}
                    </div>
                  </div>
                </li>
              ))}
            </ul>

            <div className="flex justify-end gap-2 pt-4">
              <Button type="button" variant="outline" onClick={() => setGlobalImpact(null)}>
                {t('mcpServers.globalPreview.back')}
              </Button>
              <Button
                type="submit"
                disabled={isSubmitting}
                className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {isSubmitting
                  ? t('mcpForm.actions.saving')
                  : t('mcpServers.globalPreview.confirm', { count: supportedCount })}
              </Button>
            </div>
          </form>
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div ref={modalRef} data-escape-layer className="fixed inset-0 z-[10000] flex items-center justify-center bg-overlay/50 p-4">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background">
        <div className="flex items-center justify-between border-b border-border p-4">
          <h3 className="text-lg font-medium text-foreground">{modalTitle}</h3>
          <Button variant="ghost" size="sm" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-4">
          {description && (
            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
              {description}
            </div>
          )}

          {isEditing && (
            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {t('mcpForm.redactionHint')}
            </div>
          )}

          <div className="mb-4 flex gap-2">
            <button
              type="button"
              onClick={() => updateForm('importMode', 'form')}
              className={`rounded-lg px-4 py-2 font-medium transition-colors ${
                formData.importMode === 'form'
                  ? 'bg-blue-600 text-n-white'
                  : 'bg-secondary text-n-gray-700 hover:bg-secondary/80 dark:text-n-gray-300'
              }`}
            >
              {t('mcpForm.importMode.form')}
            </button>
            <button
              type="button"
              onClick={() => updateForm('importMode', 'json')}
              className={`rounded-lg px-4 py-2 font-medium transition-colors ${
                formData.importMode === 'json'
                  ? 'bg-blue-600 text-n-white'
                  : 'bg-secondary text-n-gray-700 hover:bg-secondary/80 dark:text-n-gray-300'
              }`}
            >
              {t('mcpForm.importMode.json')}
            </button>
          </div>

          {isEditing && (
            <div className="rounded-lg border border-border bg-card p-3 dark:bg-card/50">
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.scope.label')}
              </label>
              <div className="flex items-center gap-2">
                {formData.scope === 'user' ? <Globe className="h-4 w-4" /> : <FolderOpen className="h-4 w-4" />}
                <span className="text-sm">{getScopeLabel(formData.scope, mode, provider, t)}</span>
                {formData.workspacePath && (
                  <span className="truncate text-xs text-muted-foreground">- {formData.workspacePath}</span>
                )}
              </div>
              <p className="mt-2 text-xs text-muted-foreground">{t('mcpForm.scope.cannotChange')}</p>
            </div>
          )}

          {!isEditing && (
            <div className="space-y-4">
              <div>
                <label className="mb-2 block text-sm font-medium text-foreground">
                  {t('mcpForm.scope.label')} *
                </label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {availableScopes.map((scope) => (
                    <button
                      key={scope}
                      type="button"
                      onClick={() => updateScope(scope)}
                      className={`rounded-lg px-4 py-2 font-medium transition-colors ${
                        formData.scope === scope
                          ? 'bg-blue-600 text-n-white'
                          : 'bg-secondary text-n-gray-700 hover:bg-secondary/80 dark:text-n-gray-300'
                      }`}
                    >
                      <div className="flex items-center justify-center gap-2">
                        {scope === 'user' ? <Globe className="h-4 w-4" /> : <FolderOpen className="h-4 w-4" />}
                        <span>{getScopeLabel(scope, mode, provider, t)}</span>
                      </div>
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-xs text-muted-foreground">{getScopeDescription(formData.scope, mode, provider, t)}</p>
              </div>

              {showProjectSelector && (
                <div>
                  <label className="mb-2 block text-sm font-medium text-foreground">
                    {t('mcpForm.fields.selectProject')} *
                  </label>
                  <select
                    value={formData.workspacePath}
                    onChange={(event) => updateForm('workspacePath', event.target.value)}
                    className="w-full rounded-lg border border-input bg-muted px-3 py-2 text-foreground focus:border-blue-500 focus:ring-blue-500"
                    required
                  >
                    <option value="">{t('mcpForm.fields.selectProject')}</option>
                    {projectOptions.map((project) => (
                      <option key={project.value} value={project.value}>
                        {project.label}
                      </option>
                    ))}
                  </select>
                  {formData.workspacePath && (
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      {t('mcpForm.projectPath', { path: formData.workspacePath })}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className={formData.importMode === 'json' ? 'md:col-span-2' : ''}>
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.fields.serverName')} {serverNameRequired && '*'}
              </label>
              <Input
                value={formData.name}
                onChange={(event) => updateForm('name', event.target.value)}
                placeholder={t('mcpForm.placeholders.serverName')}
                required={serverNameRequired}
              />
            </div>

            {formData.importMode === 'form' && (
              <div>
                <label className="mb-2 block text-sm font-medium text-foreground">
                  {t('mcpForm.fields.transportType')} *
                </label>
                <select
                  value={formData.transport}
                  onChange={(event) => updateTransport(event.target.value as McpFormState['transport'])}
                  className="w-full rounded-lg border border-input bg-muted px-3 py-2 text-foreground focus:border-blue-500 focus:ring-blue-500"
                >
                  {availableTransports.map((transport) => (
                    <option key={transport} value={transport}>
                      {transport === 'sse' ? 'SSE' : transport.toUpperCase()}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {formData.importMode === 'json' && (
            <div>
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.fields.jsonConfig')} *
              </label>
              <textarea
                value={formData.jsonInput}
                onChange={(event) => updateJsonInput(event.target.value)}
                className={`w-full border px-3 py-2 ${
                  jsonValidationError ? 'border-red-500' : 'border-input'
                } rounded-lg bg-muted font-mono text-sm text-foreground focus:border-blue-500 focus:ring-blue-500`}
                rows={8}
                placeholder={'{\n  "type": "stdio",\n  "command": "npx",\n  "args": ["@upstash/context7-mcp"]\n}'}
                required
              />
              {jsonValidationError && (
                <p className="mt-1 text-xs text-red-500">{jsonValidationError}</p>
              )}
              <p className="mt-2 text-xs text-muted-foreground">
                {t('mcpForm.validation.jsonHelp')}
                <br />
                - stdio: {`{"type":"stdio","command":"npx","args":["@upstash/context7-mcp"]}`}
                <br />
                - http/sse: {`{"type":"http","url":"https://api.example.com/mcp"}`}
                <br />
                - Claude Desktop: {`{"mcpServers":{"my-server":{"command":"npx","args":["@upstash/context7-mcp"]}}}`}
              </p>
            </div>
          )}

          {formData.importMode === 'form' && formData.transport === 'stdio' && (
            <div className="space-y-4">
              <div>
                <label className="mb-2 block text-sm font-medium text-foreground">
                  {t('mcpForm.fields.command')} *
                </label>
                <Input
                  value={formData.command}
                  onChange={(event) => updateForm('command', event.target.value)}
                  placeholder="npx @my-org/mcp-server"
                  required
                />
              </div>

              <div>
                <label className="mb-2 block text-sm font-medium text-foreground">
                  {t('mcpForm.fields.arguments')}
                </label>
                <textarea
                  value={multilineText.args}
                  onChange={(event) => updateMultilineText('args', event.target.value)}
                  className="w-full rounded-lg border border-input bg-muted px-3 py-2 text-foreground focus:border-blue-500 focus:ring-blue-500"
                  rows={3}
                  placeholder="--port&#10;3000"
                />
              </div>

              {supportsWorkingDirectory && (
                <div>
                  <label className="mb-2 block text-sm font-medium text-foreground">
                    {t('mcpForm.fields.workingDirectory')}
                  </label>
                  <Input
                    value={formData.cwd}
                    onChange={(event) => updateForm('cwd', event.target.value)}
                    placeholder="."
                  />
                </div>
              )}
            </div>
          )}

          {formData.importMode === 'form' && formData.transport !== 'stdio' && (
            <div>
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.fields.url')} *
              </label>
              <Input
                value={formData.url}
                onChange={(event) => updateForm('url', event.target.value)}
                placeholder="https://api.example.com/mcp"
                type="url"
                required
              />
            </div>
          )}

          {formData.importMode === 'form' && (
            <div>
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.fields.envVars')}
              </label>
              <textarea
                value={multilineText.env}
                onChange={(event) => updateMultilineText('env', event.target.value)}
                className="w-full rounded-lg border border-input bg-muted px-3 py-2 text-foreground focus:border-blue-500 focus:ring-blue-500"
                rows={3}
                placeholder="API_KEY=your-key&#10;DEBUG=true"
              />
            </div>
          )}

          {formData.importMode === 'form' && supportsHttpHeaders && (
            <div>
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.fields.headers')}
              </label>
              <textarea
                value={multilineText.headers}
                onChange={(event) => updateMultilineText('headers', event.target.value)}
                className="w-full rounded-lg border border-input bg-muted px-3 py-2 text-foreground focus:border-blue-500 focus:ring-blue-500"
                rows={3}
                placeholder="Authorization=Bearer token&#10;X-API-Key=your-key"
              />
            </div>
          )}

          {showCodexOnlyFields && formData.importMode === 'form' && formData.transport === 'stdio' && (
            <div>
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.fields.envVarNames')}
              </label>
              <textarea
                value={multilineText.envVars}
                onChange={(event) => updateMultilineText('envVars', event.target.value)}
                className="w-full rounded-lg border border-input bg-muted px-3 py-2 text-foreground focus:border-blue-500 focus:ring-blue-500"
                rows={3}
                placeholder="GITHUB_TOKEN&#10;API_KEY"
              />
            </div>
          )}

          {showCodexOnlyFields && formData.importMode === 'form' && formData.transport === 'http' && (
            <div>
              <label className="mb-2 block text-sm font-medium text-foreground">
                {t('mcpForm.fields.bearerTokenEnvVar')}
              </label>
              <Input
                value={formData.bearerTokenEnvVar}
                onChange={(event) => updateForm('bearerTokenEnvVar', event.target.value)}
                placeholder="MCP_TOKEN"
              />
            </div>
          )}

          {testResult && (
            <p className={`break-words text-xs ${testResult.ok ? 'text-green-600' : 'text-red-500'}`}>
              {testResult.ok
                ? t('mcpForm.test.success', { server: testResult.serverName ?? 'MCP' })
                : t('mcpForm.test.failure', { message: testResult.error ?? '' })}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-4">
            {showTestButton && (
              <Button
                type="button"
                variant="outline"
                onClick={handleTest}
                disabled={!canTest}
              >
                {isTesting ? t('mcpForm.actions.testing') : t('mcpForm.actions.testConnection')}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onClose}>
              {t('mcpForm.actions.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={isSubmitting || !canSubmit}
              className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {isSubmitting
                ? t('mcpForm.actions.saving')
                : isEditing
                ? t('mcpForm.actions.updateServer')
                : addButtonLabel}
            </Button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
