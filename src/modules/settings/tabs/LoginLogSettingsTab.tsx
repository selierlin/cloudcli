import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button, Input } from '@/shared/ui';
import { IS_PLATFORM } from '@/shared/utils';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsSection from '@/modules/settings/SettingsSection';
import { useAuthDevices } from '@/modules/settings/hooks/useAuthDevices';
import { useLoginLogSettings } from '@/modules/settings/hooks/useLoginLogSettings';
import type { AuthEventType } from '@/shared/types';

const EVENT_TYPES: AuthEventType[] = ['login_success', 'login_failure', 'logout', 'register', 'agent_auth_failure'];

/**
 * Formats a UTC timestamp in the viewer's local time. Accepts both ISO instants
 * (`...Z`) and legacy SQLite `CURRENT_TIMESTAMP` strings (`YYYY-MM-DD HH:MM:SS`,
 * UTC); a raw string would otherwise be parsed as local time.
 */
const formatLocalTime = (utc: string): string => {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(utc);
  const parsed = new Date(hasZone ? utc : `${utc.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed.getTime()) ? utc : parsed.toLocaleString();
};

/** Used by the Settings dialog's Login Log tab to render the login audit trail. */
export default function LoginLogSettingsTab() {
  const { t } = useTranslation('settings');
  const { events, total, offset, limit, filters, loading, initialLoading, setOffset, updateFilters, refresh } =
    useLoginLogSettings();
  const { devices, loading: devicesLoading, error: devicesError, refresh: refreshDevices, revokeDevice, signOutAll } =
    useAuthDevices();

  // Platform deployments have no login flow, so no audit rows can exist; show a
  // placeholder and skip the query entirely.
  if (IS_PLATFORM) {
    return (
      <SettingsSection title={t('mainTabs.loginLog')}>
        <SettingsCard>
          <p className="p-4 text-sm text-muted-foreground">
            {t('loginLog.platformUnavailable', { defaultValue: 'No login log exists in this deployment mode.' })}
          </p>
        </SettingsCard>
      </SettingsSection>
    );
  }

  const currentPage = Math.floor(offset / limit) + 1;
  const pageCount = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="space-y-6 md:space-y-8">
      <SettingsSection
        title={t('loginLog.devices.title', { defaultValue: 'Signed-in devices' })}
        description={t('loginLog.devices.description', {
          defaultValue: 'Each device keeps its own session. Revoking one signs it out immediately.',
        })}
      >
        <SettingsCard divided>
          {devicesLoading && devices.length === 0 ? (
            <div className="p-6 text-center text-muted-foreground">
              <Loader2 className="mx-auto h-4 w-4 animate-spin" />
            </div>
          ) : devices.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              {t('loginLog.devices.empty', { defaultValue: 'No signed-in devices.' })}
            </p>
          ) : (
            <ul className="divide-y divide-border/40">
              {devices.map((device) => (
                <li key={device.id} className="flex flex-wrap items-center gap-3 p-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{device.name}</span>
                      {device.current && (
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                          {t('loginLog.devices.thisDevice', { defaultValue: 'This device' })}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {t('loginLog.devices.meta', {
                        defaultValue: 'Last seen {{time}} · {{ip}}',
                        time: formatLocalTime(device.lastSeenAt),
                        ip: device.ipLast ?? '—',
                      })}
                    </p>
                  </div>
                  {!device.current && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={devicesLoading}
                      onClick={() => void revokeDevice(device.id)}
                    >
                      {t('loginLog.devices.revoke', { defaultValue: 'Sign out' })}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}

          <div className="flex items-center justify-between gap-3 border-t border-border/60 p-4">
            <div className="text-xs text-muted-foreground">
              {devicesError
                ? t('loginLog.devices.loadFailed', { defaultValue: 'Could not load devices.' })
                : null}
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={devicesLoading} onClick={() => void refreshDevices()}>
                {t('loginLog.devices.refresh', { defaultValue: 'Refresh' })}
              </Button>
              <Button variant="outline" size="sm" disabled={devicesLoading} onClick={signOutAll}>
                {t('loginLog.devices.signOutAll', { defaultValue: 'Sign out all devices' })}
              </Button>
            </div>
          </div>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t('mainTabs.loginLog')}
        description={t('loginLog.description', {
          defaultValue: 'Recent sign-in, sign-out and registration events for this account.',
        })}
      >
        <SettingsCard divided>
          <div className="flex flex-wrap items-end gap-3 p-4">
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">
                {t('loginLog.eventType', { defaultValue: 'Event' })}
              </span>
              <select
                value={filters.eventType}
                onChange={(event) => updateFilters({ eventType: event.target.value as AuthEventType | '' })}
                className="touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary"
              >
                <option value="">{t('loginLog.allEvents', { defaultValue: 'All events' })}</option>
                {EVENT_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {t(`loginLog.event.${type}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">
                {t('loginLog.username', { defaultValue: 'Username' })}
              </span>
              <Input
                value={filters.username}
                maxLength={128}
                onChange={(event) => updateFilters({ username: event.target.value })}
                className="w-40"
              />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">
                {t('loginLog.ip', { defaultValue: 'IP address' })}
              </span>
              <Input
                value={filters.ip}
                onChange={(event) => updateFilters({ ip: event.target.value })}
                className="w-40"
              />
            </label>
            <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>
              {loading && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {t('loginLog.refresh', { defaultValue: 'Refresh' })}
            </Button>
          </div>

          <div className="overflow-x-auto border-t border-border/60">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="whitespace-nowrap px-4 py-2 font-medium">{t('loginLog.column.time', { defaultValue: 'Time' })}</th>
                  <th className="whitespace-nowrap px-4 py-2 font-medium">{t('loginLog.column.event', { defaultValue: 'Event' })}</th>
                  <th className="whitespace-nowrap px-4 py-2 font-medium">{t('loginLog.column.username', { defaultValue: 'Username' })}</th>
                  <th className="whitespace-nowrap px-4 py-2 font-medium">{t('loginLog.column.ip', { defaultValue: 'IP' })}</th>
                  <th className="w-full px-4 py-2 font-medium">{t('loginLog.column.userAgent', { defaultValue: 'User agent' })}</th>
                </tr>
              </thead>
              <tbody>
                {initialLoading ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">
                      <Loader2 className="mx-auto h-4 w-4 animate-spin" />
                    </td>
                  </tr>
                ) : events.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">
                      {t('loginLog.empty', { defaultValue: 'No events match these filters.' })}
                    </td>
                  </tr>
                ) : (
                  events.map((row) => (
                    <tr key={row.id} className="border-t border-border/40">
                      <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{formatLocalTime(row.created_at)}</td>
                      <td className="whitespace-nowrap px-4 py-2">{t(`loginLog.event.${row.event_type}`)}</td>
                      <td className="whitespace-nowrap px-4 py-2">{row.username ?? '—'}</td>
                      <td className="whitespace-nowrap px-4 py-2">{row.ip ?? '—'}</td>
                      <td className="w-full max-w-96 truncate px-4 py-2 text-muted-foreground" title={row.user_agent ?? undefined}>
                        {row.user_agent ?? '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between border-t border-border/60 p-4 text-sm text-muted-foreground">
            <span>{t('loginLog.pageInfo', { defaultValue: 'Page {{page}} of {{pages}} · {{total}} events', page: currentPage, pages: pageCount, total })}</span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - limit))}>
                {t('loginLog.previous', { defaultValue: 'Previous' })}
              </Button>
              <Button variant="outline" size="sm" disabled={offset + limit >= total || loading} onClick={() => setOffset(offset + limit)}>
                {t('loginLog.next', { defaultValue: 'Next' })}
              </Button>
            </div>
          </div>
        </SettingsCard>

        <p className="px-1 text-xs text-muted-foreground">
          {t('loginLog.logoutNote', {
            defaultValue:
              'Signing out revokes that device, so its session stops working right away. Closing the tab or letting a token expire records nothing here.',
          })}
        </p>
      </SettingsSection>
    </div>
  );
}
