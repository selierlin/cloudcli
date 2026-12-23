import {
  AlertCircle,
  ArrowUpDown,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  Inbox,
  Link2,
  Loader2,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsSection from '@/modules/settings/SettingsSection';
import { useSharedTranscripts, type SharedTranscriptSummary } from '@/modules/settings/hooks/useSharedTranscripts';
import { formatFileSize } from '@/modules/file-tree';
import { Button, Input } from '@/shared/ui';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui/Dialog';
import { cn, copyTextToClipboard } from '@/shared/utils';

/** How long the copy button stays on its check icon after a successful copy. */
const COPIED_FEEDBACK_MS = 2000;

const SHARE_CATEGORIES = ['all', 'active', 'expired', 'revoked'] as const;
type ShareCategory = (typeof SHARE_CATEGORIES)[number];
type ShareSortOrder = 'newest' | 'soonest' | 'latest';

const CATEGORY_LABEL_KEYS: Record<ShareCategory, string> = {
  all: 'shares.filterAll',
  active: 'shares.filterActive',
  expired: 'shares.filterExpired',
  revoked: 'shares.filterRevoked',
};

function shareUrl(share: SharedTranscriptSummary): string | null {
  return share.urlPath ? `${window.location.origin}${share.urlPath}` : null;
}

/**
 * Used by the Settings dialog's Shared Links tab.
 *
 * Every link published from the export panel or the selection bar lands here,
 * with the URL it was published under, its expiry, and the way to take it down.
 * Revoking is the only destructive action, so it asks first.
 */
export default function SharedTranscriptsSettingsTab() {
  const { t, i18n } = useTranslation('settings');
  const { shares, loading, revokingId, renewingId, error, revoke, renew, reload } = useSharedTranscripts();
  // Share id whose copy just succeeded; drives the check icon.
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // Status category the list is narrowed to; `all` keeps every link visible.
  const [category, setCategory] = useState<ShareCategory>('all');
  // Ordering applied to the visible links; newest published first by default.
  const [sortOrder, setSortOrder] = useState<ShareSortOrder>('newest');
  const [renewTarget, setRenewTarget] = useState<SharedTranscriptSummary | null>(null);
  const [renewDays, setRenewDays] = useState('7');

  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(null), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  const handleCopy = useCallback(async (share: SharedTranscriptSummary) => {
    const url = shareUrl(share);
    if (!url) return;
    const didCopy = await copyTextToClipboard(url);
    if (didCopy) {
      setCopiedId(share.shareId);
      return;
    }
    // The link is printed in the row, so a clipboard failure is not fatal.
    console.error('[Settings] Failed to copy a shared transcript link');
  }, []);

  const handleRevoke = useCallback(
    (share: SharedTranscriptSummary) => {
      if (!window.confirm(t('shares.confirmRevoke'))) return;
      void revoke(share.shareId);
    },
    [revoke, t],
  );

  const openRenew = useCallback((share: SharedTranscriptSummary) => {
    setRenewTarget(share);
    setRenewDays('7');
  }, []);

  const parsedRenewDays = Number(renewDays);
  const renewDaysValid = renewDays.trim() !== ''
    && Number.isInteger(parsedRenewDays)
    && parsedRenewDays >= 1
    && parsedRenewDays <= 365;

  const handleRenew = useCallback(async () => {
    if (!renewTarget || !renewDaysValid || renewingId) return;
    await renew(renewTarget.shareId, parsedRenewDays);
    setRenewTarget(null);
  }, [parsedRenewDays, renew, renewDaysValid, renewingId, renewTarget]);

  const categoryCounts = SHARE_CATEGORIES.reduce<Record<ShareCategory, number>>(
    (counts, key) => {
      counts[key] = key === 'all'
        ? shares.length
        : shares.filter((share) => share.status === key).length;
      return counts;
    },
    { all: 0, active: 0, expired: 0, revoked: 0 },
  );

  const visibleShares = shares
    .filter((share) => category === 'all' || share.status === category)
    .sort((left, right) => {
      if (sortOrder === 'newest') {
        return new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime();
      }
      const byExpiry = new Date(left.expiresAt).getTime() - new Date(right.expiresAt).getTime();
      return sortOrder === 'soonest' ? byExpiry : -byExpiry;
    });

  return (
    <>
    <SettingsSection title={t('mainTabs.shares')} description={t('shares.description')}>
      <SettingsCard divided className="overflow-hidden">
        {loading && (
          <div
            role="status"
            className="flex items-center justify-center gap-2 px-4 py-10 text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {t('shares.loading')}
          </div>
        )}

        {!loading && error && (
          <div role="alert" className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
              <AlertCircle className="h-5 w-5" aria-hidden="true" />
            </div>
            <p className="text-sm text-destructive">{t('shares.loadFailed')}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => { void reload(); }}
              className="h-8 px-3 text-xs"
            >
              {t('shares.retry')}
            </Button>
          </div>
        )}

        {!loading && !error && shares.length === 0 && (
          <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full border border-border/70 bg-muted/50 text-muted-foreground">
              <Inbox className="h-5 w-5" aria-hidden="true" />
            </div>
            <p className="max-w-sm text-sm text-muted-foreground">{t('shares.empty')}</p>
          </div>
        )}

        {!loading && !error && shares.length > 0 && (
          <div className="flex flex-col gap-3 bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div
              role="group"
              aria-label={t('shares.filterLabel')}
              className="flex flex-wrap items-center gap-1.5"
            >
              {SHARE_CATEGORIES.map((key) => {
                const selected = category === key;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setCategory(key)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                      selected
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-transparent bg-background/60 text-muted-foreground hover:bg-background hover:text-foreground',
                    )}
                  >
                    {t(CATEGORY_LABEL_KEYS[key])}
                    <span
                      className={cn(
                        'rounded-full px-1.5 text-[10px] leading-4',
                        selected ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {categoryCounts[key]}
                    </span>
                  </button>
                );
              })}
            </div>
            <label className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <ArrowUpDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <select
                aria-label={t('shares.sortLabel')}
                value={sortOrder}
                onChange={(event) => setSortOrder(event.target.value as ShareSortOrder)}
                className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="newest">{t('shares.sortNewest')}</option>
                <option value="soonest">{t('shares.sortSoonest')}</option>
                <option value="latest">{t('shares.sortLatest')}</option>
              </select>
            </label>
          </div>
        )}

        {!loading && !error && shares.length > 0 && visibleShares.length === 0 && (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            {t('shares.emptyFiltered')}
          </div>
        )}

        {!loading && !error && visibleShares.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border/70 bg-muted/20 text-[11px] text-muted-foreground">
                  <th className="px-2 py-2 font-medium">{t('shares.colTitle')}</th>
                  <th className="px-2 py-2 font-medium">{t('shares.colStatus')}</th>
                  <th className="hidden px-2 py-2 font-medium sm:table-cell">{t('shares.colMeta')}</th>
                  <th className="hidden px-2 py-2 font-medium sm:table-cell">{t('shares.colTime')}</th>
                  <th className="px-2 py-2 text-right font-medium whitespace-nowrap">{t('shares.colActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {visibleShares.map((share) => {
                  const url = shareUrl(share);
                  const revoked = share.status === 'revoked';
                  const expired = share.status === 'expired';
                  const muted = revoked || expired;
                  const expiryText = revoked
                    ? t('shares.revokedAt', { time: new Date(share.revokedAt as string).toLocaleString(i18n.language) })
                    : expired
                      ? t('shares.expiredAt', { time: new Date(share.expiresAt).toLocaleString(i18n.language) })
                      : t('shares.expiresAt', { time: new Date(share.expiresAt).toLocaleString(i18n.language) });
                  const dateTimeText = new Date(revoked ? share.revokedAt as string : share.expiresAt)
                    .toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' });
                  const statusLabel = revoked
                    ? t('shares.statusRevoked')
                    : expired
                      ? t('shares.statusExpired')
                      : t('shares.statusActive');
                  const copied = copiedId === share.shareId;

                  return (
                    <tr
                      key={share.shareId}
                      className={cn('transition-colors', !muted && 'hover:bg-muted/20')}
                    >
                      <td className="px-2 py-2">
                        <div className="min-w-0 max-w-[150px] sm:max-w-[185px]">
                          <span
                            title={share.title || t('shares.untitled')}
                            className={cn(
                              'block truncate text-[13px] font-medium',
                              muted ? 'text-muted-foreground' : 'text-foreground',
                            )}
                          >
                            {share.title || t('shares.untitled')}
                          </span>
                          {url && (
                            <span
                              title={url}
                              className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground"
                            >
                              {url}
                            </span>
                          )}
                          {!url && !revoked && (
                            <span className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
                              <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                              {t('shares.linkUnavailable')}
                            </span>
                          )}
                          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground sm:hidden">
                            <span>{t('shares.messageCount', { count: share.messageCount })}</span>
                            {' · '}
                            <span>{formatFileSize(share.byteSize)}</span>
                            {' · '}
                            <span className={cn(expired && 'text-amber-700 dark:text-amber-400')}>{dateTimeText}</span>
                          </span>
                        </div>
                      </td>
                      <td className="px-2 py-2">
                        <span
                          className={cn(
                            'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-0 text-[10px] font-medium ring-1 ring-inset',
                            revoked && 'bg-muted text-muted-foreground ring-border',
                            expired && 'bg-amber-500/10 text-amber-700 ring-amber-500/20 dark:text-amber-400',
                            !muted && 'bg-primary/10 text-primary ring-primary/20',
                          )}
                        >
                          <span
                            className={cn(
                              'h-1 w-1 rounded-full',
                              revoked ? 'bg-muted-foreground/60' : expired ? 'bg-amber-500' : 'bg-primary',
                            )}
                            aria-hidden="true"
                          />
                          {statusLabel}
                        </span>
                      </td>
                      <td className="hidden whitespace-nowrap px-2 py-2 text-[11px] text-muted-foreground sm:table-cell">
                        {t('shares.messageCount', { count: share.messageCount })} · {formatFileSize(share.byteSize)}
                      </td>
                      <td
                        title={expiryText}
                        className={cn(
                          'hidden whitespace-nowrap px-2 py-2 text-[11px] sm:table-cell',
                          expired ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground',
                        )}
                      >
                        {dateTimeText}
                      </td>
                      <td className="px-2 py-2">
                        <div className="flex items-center justify-end">
                          {url && !expired && (
                            <a
                              href={url}
                              target="_blank"
                              rel="noreferrer noopener"
                              title={t('shares.open')}
                              aria-label={t('shares.open')}
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            >
                              <ExternalLinkIcon className="h-3.5 w-3.5" aria-hidden="true" />
                            </a>
                          )}
                          {url && (
                            <button
                              type="button"
                              onClick={() => { void handleCopy(share); }}
                              title={t('shares.copy')}
                              aria-label={t('shares.copy')}
                              className={cn(
                                'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors',
                                copied
                                  ? 'bg-primary/10 text-primary'
                                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                              )}
                            >
                              {copied ? (
                                <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                            </button>
                          )}
                          {!revoked && url && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => openRenew(share)}
                              disabled={renewingId === share.shareId}
                              title={t('shares.renew')}
                              aria-label={renewingId === share.shareId ? t('shares.renewing') : t('shares.renew')}
                              className="h-6 w-6 rounded-md p-0 text-muted-foreground hover:text-foreground"
                            >
                              {renewingId === share.shareId ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              <span className="sr-only">
                                {renewingId === share.shareId ? t('shares.renewing') : t('shares.renew')}
                              </span>
                            </Button>
                          )}
                          {!revoked && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => handleRevoke(share)}
                              disabled={revokingId === share.shareId}
                              title={t('shares.revoke')}
                              aria-label={revokingId === share.shareId ? t('shares.revoking') : t('shares.revoke')}
                              className="h-6 w-6 rounded-md p-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            >
                              {revokingId === share.shareId ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              <span className="sr-only">
                                {revokingId === share.shareId ? t('shares.revoking') : t('shares.revoke')}
                              </span>
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SettingsCard>
    </SettingsSection>

    {renewTarget && (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next && renewingId !== renewTarget.shareId) setRenewTarget(null);
        }}
      >
        {/* Settings itself is a `z-[9999]` modal, so this nested dialog has to
            outrank it; at the shared default (`z-50`) it renders behind the
            settings panel and cannot be seen or clicked. */}
        <DialogContent className="max-w-sm p-5" wrapperClassName="z-[10000]">
          <DialogTitle className="not-sr-only flex items-center gap-2.5 text-base font-semibold">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
            </span>
            {t('shares.renewTitle')}
          </DialogTitle>
          <div className="mt-3 flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
            <Link2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <p className="min-w-0 truncate text-xs text-muted-foreground">
              {renewTarget.title || t('shares.untitled')}
            </p>
          </div>

          <label htmlFor="share-renew-days" className="mt-4 block text-xs font-medium text-muted-foreground">
            {t('shares.renewDaysLabel')}
          </label>
          <Input
            id="share-renew-days"
            type="number"
            min={1}
            max={365}
            step={1}
            value={renewDays}
            aria-invalid={!renewDaysValid}
            onChange={(event) => setRenewDays(event.target.value)}
            className={cn('mt-1.5', !renewDaysValid && 'border-destructive focus-visible:ring-destructive')}
          />
          {!renewDaysValid && (
            <p role="alert" className="mt-1.5 text-xs text-destructive">{t('shares.renewInvalid')}</p>
          )}
          <p className="mt-2 text-xs text-muted-foreground">{t('shares.renewHint')}</p>

          <div className="mt-5 flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setRenewTarget(null)}
              disabled={renewingId === renewTarget.shareId}
              className="h-8 px-3 text-xs"
            >
              {t('shares.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => { void handleRenew(); }}
              disabled={!renewDaysValid || renewingId === renewTarget.shareId}
              className="h-8 px-3 text-xs"
            >
              {renewingId === renewTarget.shareId ? t('shares.renewing') : t('shares.renewConfirm')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    )}
    </>
  );
}
