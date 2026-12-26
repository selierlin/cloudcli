import { Circle, CircleCheck, Info, LockKeyhole } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getMcpCellKey, useMcpCatalog } from '@/modules/mcp/hooks/useMcpCatalog';
import { describeDisabledReason, getCellDisabledReason } from '@/modules/mcp/utils/mcpMatrixRules';
import { MCP_PROVIDER_NAMES, SETTING_GROUP_CLASS, SETTING_ROW_CLASS } from '@/shared/constants';
import { useSelectedProvider } from '@/shared/hooks/useSelectedProvider';
import type { McpProvider } from '@/shared/types';
import { Button, SettingsToggle } from '@/shared/ui';

/** Used by quick-settings-panel to edit only the active client's global MCP switches. */
export function McpQuickSettings({ sessionProvider }: { sessionProvider?: McpProvider }) {
  const { t } = useTranslation('settings');
  const selectedProvider = useSelectedProvider();
  const provider = sessionProvider ?? selectedProvider;
  const catalog = useMcpCatalog();
  const { entries, isLoading, error, reload } = catalog;

  return (
    <div className="flex min-h-0 flex-1 flex-col text-sm">
      <p className="mx-3 mt-3 flex gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs leading-5 text-foreground">
        <Info aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        {t('quickSettings.mcp.scope', { provider: MCP_PROVIDER_NAMES[provider] })}
      </p>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {isLoading ? (
          <p role="status" className="py-3">{t('mcpMatrix.loading')}</p>
        ) : error ? (
          <div role="alert" className="space-y-2 py-3">
            <p className="break-words text-destructive">{error}</p>
            <Button size="sm" variant="outline" onClick={reload}>{t('mcpMatrix.reload')}</Button>
          </div>
        ) : entries.length === 0 ? (
          <p className="py-3 text-muted-foreground">{t('mcpMatrix.empty')}</p>
        ) : (
          <McpGroups key={provider} provider={provider} catalog={catalog} />
        )}
      </div>
    </div>
  );
}

function McpGroups({ provider, catalog }: { provider: McpProvider; catalog: ReturnType<typeof useMcpCatalog> }) {
  const { t } = useTranslation('settings');
  const { entries, cellWrites, toggle } = catalog;
  // Freeze only the grouping until the drawer reopens or the provider changes.
  // Filtering the live rows preserves catalog name order and current switch values.
  const [initialGroup] = useState(() => new Map(entries.map((entry) => [
    entry.id,
    getCellDisabledReason(entry, provider) ? 'locked' : entry.enabled[provider] ? 'enabled' : 'disabled',
  ])));

  return (['enabled', 'disabled', 'locked'] as const).map((group) => {
    const rows = entries.filter((entry) => initialGroup.get(entry.id) === group);
    if (!rows.length) return null;
    const changed = group !== 'locked' && rows.some((entry) => entry.enabled[provider] !== (group === 'enabled'));
    const label = changed ? (group === 'enabled' ? 'initiallyEnabled' : 'initiallyDisabled') : group;
    const StatusIcon = group === 'locked' ? LockKeyhole : group === 'enabled' ? CircleCheck : Circle;
    return (
      <section key={group} className="space-y-2">
        <h3 className="flex items-center gap-1.5 px-1 text-xs font-semibold text-muted-foreground">
          <StatusIcon aria-hidden className={`h-3.5 w-3.5 shrink-0 ${group === 'enabled' ? 'text-primary' : ''}`} />
          {t(`quickSettings.mcp.${label}`)}
          <span className="ml-auto rounded-full bg-muted px-2 py-0.5 tabular-nums">{rows.length}</span>
        </h3>
        <div className={SETTING_GROUP_CLASS}>
          {rows.map((entry) => {
            const reason = getCellDisabledReason(entry, provider);
            const write = cellWrites[getMcpCellKey(entry.id, provider)];
            const failed = write?.status === 'failed' ? write : null;
            return (
              <div key={entry.id} className={SETTING_ROW_CLASS}>
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="font-medium">{entry.name}</span>
                  {reason ? (
                    <p className="text-xs text-muted-foreground">{describeDisabledReason(reason, provider, t)}</p>
                  ) : failed && (
                    <p role="alert" className="text-xs text-destructive">{failed.error || t('mcpMatrix.errors.unknown')}</p>
                  )}
                </div>
                {failed && !reason ? (
                  <Button size="sm" variant="outline" onClick={() => void toggle(entry, provider, failed.desired)}>
                    {t('quickSettings.mcp.retry')}
                  </Button>
                ) : (
                  <SettingsToggle
                    ariaLabel={entry.name}
                    checked={reason?.kind === 'external' || entry.enabled[provider]}
                    disabled={!!reason || write?.status === 'pending'}
                    onChange={(enabled) => void toggle(entry, provider, enabled)}
                  />
                )}
              </div>
            );
          })}
        </div>
      </section>
    );
  });
}
