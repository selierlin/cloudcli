import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Loader2, RefreshCw } from 'lucide-react';

import { useMagpieUsage } from '@/modules/chat/hooks/useMagpieUsage';
import type { MagpieAccountQuota, MagpieProviderUsage, MagpieQuotaWindow, MagpieUsagePeriod } from '@/shared/types';
import { Button } from '@/shared/ui';

function dateTime(value: string | number, language: string): string {
  return new Date(value).toLocaleString(language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function compactNumber(value: number): string {
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

function supplierColor(id: string): string {
  const colors: Record<string, string> = { codex: 'bg-violet-500', workbuddy: 'bg-indigo-400', wuan: 'bg-sky-500', 'trae-cn': 'bg-emerald-500', qwenwork: 'bg-amber-500' };
  return colors[id] ?? 'bg-primary';
}

function QuotaWindow({ window, compact = false }: { window: MagpieQuotaWindow; compact?: boolean }) {
  const { t, i18n } = useTranslation();
  const format = (value: number) => value.toLocaleString(i18n.language, { maximumFractionDigits: 2 });
  const unit = window.unit === 'credits' ? t('chat:magpieUsage.creditUnit') : window.unit ?? '';
  const names: Record<string, string> = { '5 hours': 'fiveHours', '7 days': 'weekly', Weekly: 'weekly', Credits: 'credits', 'Total credits': 'totalCredits', 'Extra credits': 'extraCredits' };
  const name = names[window.name] ? t('chat:magpieUsage.windowNames.' + names[window.name]) : window.name;
  const amount = window.amount;
  const limit = window.limit;
  const hasAmount = amount !== null && limit !== null && limit > 0 && !window.notReadSince;
  const balance = window.balance ?? (hasAmount ? Math.max(0, limit - amount) : null);
  const percentage = window.remainingPercent;

  return (
    <div className="min-w-0 space-y-1" data-testid="magpie-quota-window">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
        <span className="text-muted-foreground">{name}</span>
        <span className="font-medium tabular-nums text-foreground">
          {window.unlimited ? t('chat:magpieUsage.unlimited')
            : balance !== null ? t('chat:magpieUsage.remainingAmount', { amount: format(balance), unit })
            : percentage !== null ? t('chat:magpieUsage.remainingPercent', { percent: format(percentage) })
            : t('chat:magpieUsage.unknown')}
        </span>
      </div>
      {percentage !== null && !window.unlimited && (
        <div className="h-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}>
          <div className={'h-full rounded-full ' + (percentage <= 10 ? 'bg-red-500' : percentage <= 30 ? 'bg-amber-500' : 'bg-emerald-500')} style={{ width: percentage + '%' }} />
        </div>
      )}
      {hasAmount && <p className="text-[11px] tabular-nums text-muted-foreground">{t('chat:magpieUsage.usedAmount', { used: format(amount), total: format(limit), unit })}</p>}
      {!compact && !hasAmount && window.usedPercent !== null && <p className="text-[11px] text-muted-foreground">{t('chat:magpieUsage.usedPercent', { percent: format(window.usedPercent) })}</p>}
      {!compact && !hasAmount && window.display && window.balance === null && <p className="break-words text-[11px] text-muted-foreground">{window.display}</p>}
      {window.notReadSince ? <p className="text-[11px] text-amber-600 dark:text-amber-400">{t('chat:magpieUsage.resetUnread')}</p>
        : !compact && window.resetsAt && <p className="text-[11px] text-muted-foreground">{t('chat:magpieUsage.resetsAt', { time: dateTime(window.resetsAt, i18n.language) })}</p>}
    </div>
  );
}

function AccountQuota({ account, index }: { account: MagpieAccountQuota; index: number }) {
  const { t, i18n } = useTranslation();
  const mainWindows = account.windows.filter(window => !window.aside);
  const breakdown = account.windows.filter(window => window.aside);
  return (
    <div className="space-y-2.5 rounded-lg bg-muted/30 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{account.label ?? t('chat:magpieUsage.account', { number: index + 1 })}{account.last && <span className="ml-2 text-primary">{t('chat:magpieUsage.lastUsed')}</span>}</span>
        {account.plan && <span className="text-muted-foreground">{account.plan}</span>}
      </div>
      {(account.stale || account.error) && <p className="text-xs text-amber-600 dark:text-amber-400">{t(account.stale ? 'chat:magpieUsage.stale' : 'chat:magpieUsage.accountError')}</p>}
      {mainWindows.map((window, index) => <QuotaWindow key={window.name + '/' + index} window={window} />)}
      {breakdown.length > 0 && <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">{t('chat:magpieUsage.quotaBreakdown')}</summary><div className="mt-2 space-y-2">{breakdown.map((window, index) => <QuotaWindow key={window.name + '/' + index} window={window} />)}</div></details>}
      {account.balance && !account.windows.some(window => window.balance !== null) && <p className="break-words text-xs text-foreground">{t('chat:magpieUsage.balance', { balance: account.balance })}</p>}
      {!account.error && mainWindows.length === 0 && !account.balance && <p className="text-xs text-muted-foreground">{t('chat:magpieUsage.noQuota')}</p>}
      {account.readAt && <p className="text-[10px] text-muted-foreground">{t('chat:magpieUsage.readAt', { time: dateTime(account.readAt, i18n.language) })}</p>}
    </div>
  );
}

function SupplierRow({ provider }: { provider: MagpieProviderUsage }) {
  const { t, i18n } = useTranslation();
  const format = (value: number) => value.toLocaleString(i18n.language, { maximumFractionDigits: 2 });
  const usage = provider.usage;
  const singleAccount = provider.accounts.length === 1 ? provider.accounts[0] : null;
  const previewWindows = provider.creditTotals.length === 0 && singleAccount ? singleAccount.windows.filter(window => !window.aside).slice(0, 2) : [];
  const cost = usage && (usage.unpriced === 0 || usage.costUsd > 0)
    ? '$' + usage.costUsd.toLocaleString(i18n.language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : usage ? t('chat:magpieUsage.unknown') : '—';

  return (
    <article className="min-w-0 px-3 py-2.5 sm:px-4" data-testid="magpie-supplier">
      <div className="flex items-center justify-between gap-3">
        <h4 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground"><span className={'h-2 w-2 shrink-0 rounded-sm ' + supplierColor(provider.id)} aria-hidden="true" /><span className="truncate">{provider.name}</span></h4>
        <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground" title={t('chat:magpieUsage.cost')}>{cost}</span>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
        {usage ? <>
          <span>{t('chat:magpieUsage.requestCount', { count: usage.calls, value: format(usage.calls) })}</span>
          <span>{compactNumber(usage.tokens)} Token</span>
          {usage.credits !== null && <span>{format(usage.credits)} {t('chat:magpieUsage.creditUnit')}</span>}
          {usage.unpriced > 0 && <span className="text-amber-600 dark:text-amber-400">{t('chat:magpieUsage.unpriced', { count: usage.unpriced })}</span>}
        </> : <span>{t('chat:magpieUsage.noRecordedUsage')}</span>}
      </div>
      {provider.creditTotals.map(total => {
        const remainingPercent = Math.min(100, Math.max(0, total.remaining / total.limit * 100));
        const unit = total.unit === 'credits' ? t('chat:magpieUsage.creditUnit') : total.unit;
        return (
          <div key={total.name + '/' + total.unit} className="mt-2 space-y-1">
            <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-xs tabular-nums">
              <span className="text-muted-foreground">{t('chat:magpieUsage.usedAmount', { used: format(total.used), total: format(total.limit), unit })}</span>
              <span className="font-medium text-foreground">{t('chat:magpieUsage.remainingAmount', { amount: format(total.remaining), unit })}</span>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={t('chat:magpieUsage.providerRemaining', { provider: provider.name })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remainingPercent}>
              <div className={'h-full rounded-full ' + (remainingPercent <= 10 ? 'bg-red-500' : remainingPercent <= 30 ? 'bg-amber-500' : 'bg-emerald-500')} style={{ width: remainingPercent + '%' }} />
            </div>
            {total.accountCount < provider.accounts.length && <p className="text-[10px] text-amber-600 dark:text-amber-400">{t('chat:magpieUsage.summedAccounts', { count: total.accountCount })}</p>}
          </div>
        );
      })}
      {previewWindows.length > 0 && <div className="mt-2 grid grid-cols-2 gap-2">{previewWindows.map((window, index) => <QuotaWindow key={window.name + '/' + index} window={window} compact />)}</div>}
      {singleAccount?.balance && previewWindows.length === 0 && provider.creditTotals.length === 0 && <p className="mt-2 text-xs font-medium text-foreground">{t('chat:magpieUsage.balance', { balance: singleAccount.balance })}</p>}
      {singleAccount && (singleAccount.error || singleAccount.stale) && <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{t(singleAccount.stale ? 'chat:magpieUsage.stale' : 'chat:magpieUsage.accountError')}</p>}
      {provider.accounts.length > 0 ? (
        <details className="group/accounts mt-2">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            {t('chat:magpieUsage.accounts', { count: provider.accounts.length })}<ChevronDown className="h-3 w-3 transition-transform group-open/accounts:rotate-180" />
          </summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">{provider.accounts.map((account, index) => <AccountQuota key={account.id} account={account} index={index} />)}</div>
        </details>
      ) : <p className="mt-1 text-[11px] text-muted-foreground">{t('chat:magpieUsage.noQuota')}</p>}
    </article>
  );
}

/** Used by CommandResultModal's token dialog to compare Magpie suppliers' consumption and remaining quota before opening account details; `onRefresh` lets that dialog refresh its Codex subscription quota alongside this panel. */
export function MagpieUsagePanel({ onRefresh }: { onRefresh?: () => void }) {
  const { t, i18n } = useTranslation();
  // The selected calendar period controls the request ledger, while quota remains a current account snapshot.
  const [period, setPeriod] = useState<MagpieUsagePeriod>('today');
  const { snapshot, loading, error, refresh } = useMagpieUsage(period);
  const usage = snapshot?.providers.flatMap(provider => provider.usage ? [provider.usage] : []) ?? [];
  const totals = usage.reduce((sum, entry) => ({ cost: sum.cost + entry.costUsd, tokens: sum.tokens + entry.tokens, calls: sum.calls + entry.calls, unpriced: sum.unpriced + entry.unpriced }), { cost: 0, tokens: 0, calls: 0, unpriced: 0 });

  return (
    <section className="space-y-2.5" aria-label={t('chat:magpieUsage.title')} aria-busy={loading}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">Magpie</h3>
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg bg-muted/60 p-0.5" role="group" aria-label={t('chat:magpieUsage.period')}>
            {(['today', '7d', '30d'] as const).map(value => <Button key={value} size="sm" className="h-7 px-2.5 text-xs" variant={period === value ? 'secondary' : 'ghost'} aria-pressed={period === value} onClick={() => setPeriod(value)}>{t('chat:magpieUsage.periods.' + value)}</Button>)}
          </div>
          <Button size="icon" className="h-7 w-7" variant="ghost" disabled={loading} onClick={() => { refresh(); onRefresh?.(); }} aria-label={t('chat:magpieUsage.refresh')}>
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">{t('chat:magpieUsage.scope')}</p>
      {loading && !snapshot && <p className="py-3 text-xs text-muted-foreground" role="status">{t('chat:magpieUsage.loading')}</p>}
      {error && <p className="text-xs text-amber-600 dark:text-amber-400" role="status">{t('chat:magpieUsage.readFailed')}</p>}
      {!loading && snapshot && !snapshot.available && <p className="text-xs text-muted-foreground" role="status">{t('chat:magpieUsage.unavailable')}</p>}
      {snapshot?.available && <>
        {snapshot.usageError && <p className="text-xs text-amber-600 dark:text-amber-400" role="status">{t(snapshot.usageError === 'incomplete' ? 'chat:magpieUsage.incomplete' : 'chat:magpieUsage.usageFailed')}</p>}
        {snapshot.quotaError && <p className="text-xs text-amber-600 dark:text-amber-400" role="status">{t('chat:magpieUsage.quotaFailed')}</p>}
        {usage.length > 0 && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-1 py-1 tabular-nums">
          <span className="text-lg font-semibold text-foreground">{totals.unpriced > 0 && totals.cost === 0 ? t('chat:magpieUsage.unknown') : '$' + totals.cost.toLocaleString(i18n.language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}<span className="ml-1.5 text-[11px] font-normal text-muted-foreground">{t('chat:magpieUsage.estimatedTotal')}</span></span>
          <span className="text-xs text-muted-foreground">{compactNumber(totals.tokens)} Token</span>
          <span className="text-xs text-muted-foreground">{t('chat:magpieUsage.requestCount', { count: totals.calls, value: totals.calls.toLocaleString(i18n.language) })}</span>
        </div>}
        <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70">{snapshot.providers.map(provider => <SupplierRow key={provider.id} provider={provider} />)}</div>
        {snapshot.providers.length === 0 && !snapshot.usageError && !snapshot.quotaError && <p className="text-xs text-muted-foreground">{t('chat:magpieUsage.empty')}</p>}
        <p className="px-1 text-[10px] text-muted-foreground">{t('chat:magpieUsage.updatedAt', { time: dateTime(snapshot.fetchedAt, i18n.language) })}</p>
      </>}
    </section>
  );
}
