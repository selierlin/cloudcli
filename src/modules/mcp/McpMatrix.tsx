import { Check, Copy, Globe, Info, Minus, MoreHorizontal, Pencil, Plus, RefreshCw, Server, Terminal, Trash2, Upload, Zap, type LucideIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  MCP_CATALOG_FORM_PROVIDER,
  MCP_GLOBAL_SUPPORTED_TRANSPORTS,
  MCP_PROVIDER_NAMES,
} from '@/shared/constants';
import type {
  McpCatalogEntry,
  McpCatalogProjectionOutcome,
  McpCatalogResyncProviderSummary,
  McpFormState,
  McpProvider,
  McpScope,
  McpTransport,
  ProviderMcpServer,
} from '@/shared/types';
import { ActionMenu, Button, Input } from '@/shared/ui';
import McpMatrixCell from '@/modules/mcp/McpMatrixCell';
import McpServerFormModal from '@/modules/mcp/McpServerFormModal';
import McpTransferModal from '@/modules/mcp/McpTransferModal';
import {
  useMcpCatalog,
  getMcpCellKey,
  type McpCatalogCellWrite,
} from '@/modules/mcp/hooks/useMcpCatalog';
import {
  describeDisabledReason,
  getCellDisabledReason,
  getCellState,
  getMatrixProviders,
  getSearchText,
} from '@/modules/mcp/utils/mcpMatrixRules';

/**
 * The scope list the entry form is given.
 *
 * Module-level because its identity matters: the form reloads its fields
 * whenever this list changes, so a fresh array per render would reset what the
 * user is typing. A catalog entry is always user scope, which is also why the
 * form never needs a project list.
 */
const CATALOG_FORM_SCOPES: McpScope[] = ['user'];

/**
 * Lifts this matrix's portal menus above the dialog that hosts them.
 *
 * Both the Settings dialog and ActionMenu's portal render into `<body>`, and the
 * dialog sits at `z-[9999]` (Settings.tsx). A menu left at ActionMenu's default
 * `z-[70]` therefore paints behind the dialog — on a phone, where the dialog is
 * full-screen, tapping "…" appears to do nothing at all.
 */
const MATRIX_MENU_CLASS = 'z-[10000]';

/**
 * The compact column-header labels, overriding the full harness names where they
 * are long enough to widen the column. The full name stays in the per-column
 * menu's ARIA label and every cell's hover text, so only the visible trigger
 * shortens and more harness columns fit on one screen.
 */
const MCP_MATRIX_PROVIDER_SHORT_NAMES: Partial<Record<McpProvider, string>> = {
  dsh: 'DeepSeek',
};

/** The transport glyph each row's leading column uses in place of a text badge, to keep that column narrow. */
const MCP_TRANSPORT_ICONS: Record<McpTransport, LucideIcon> = {
  stdio: Terminal,
  http: Globe,
  sse: Zap,
};

/** Renders an entry's transport as a small icon, narrower than the text badge it replaces. */
function TransportIcon({ transport }: { transport: McpTransport }) {
  const Icon = MCP_TRANSPORT_ICONS[transport];
  return (
    <span className="flex-shrink-0" title={transport}>
      <Icon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">{transport}</span>
    </span>
  );
}

/** Presents a catalog entry to the shared form, which expects one harness's server. */
const toFormServer = (entry: McpCatalogEntry): ProviderMcpServer => ({
  provider: MCP_CATALOG_FORM_PROVIDER,
  name: entry.name,
  scope: 'user',
  transport: entry.transport,
  ...entry.config,
});

/**
 * Used by the settings dialog's MCP tab to show one catalog of user-scope servers against every installed harness they can be projected into.
 *
 * `installedProviders` is null while the install probe is unanswered, in which
 * case every capable harness keeps its column.
 */
export default function McpMatrix({
  installedProviders = null,
}: {
  installedProviders?: ReadonlySet<McpProvider> | null;
}) {
  const { t } = useTranslation('settings');
  const {
    entries,
    isLoading,
    error,
    cellWrites,
    reload,
    toggle,
    upsert,
    applyBatch,
    remove,
    resync,
    exportEntries,
    importEntries,
    undo,
    undoBatch,
    dismissUndo,
  } = useMcpCatalog();
  // The search query filters rows only; empty means every entry is shown.
  const [searchQuery, setSearchQuery] = useState('');
  // Holds a failed action (a delete a harness refused) since it is not the load error.
  const [actionError, setActionError] = useState<string | null>(null);
  // Holds a completed action worth stating (a save that had to drop columns).
  const [notice, setNotice] = useState<string | null>(null);
  // The resync is the only action whose progress has no cell to show it in.
  const [isResyncing, setIsResyncing] = useState(false);
  // The entry the add/edit form is open for; `entry: null` means a new one.
  const [formTarget, setFormTarget] = useState<{ entry: McpCatalogEntry | null } | null>(null);
  // Which copy dialog is open: exporting to or importing from another CloudCLI server.
  const [transferMode, setTransferMode] = useState<{
    mode: 'export' | 'import';
    preselectEntryId?: string;
  } | null>(null);
  const hasExportableEntries = entries.some((entry) => !entry.name.startsWith('cloudcli-'));

  // Memoized on the state object, which keeps its identity across re-renders, so
  // the form does not reload its fields on every parent render.
  const editingServer = useMemo(
    () => (formTarget?.entry ? toFormServer(formTarget.entry) : null),
    [formTarget],
  );

  const visibleEntries = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) {
      return entries;
    }

    return entries.filter((entry) => getSearchText(entry).includes(needle));
  }, [entries, searchQuery]);

  const isNarrowedBySearch = searchQuery.trim().length > 0;

  // Columns are the harnesses installed on this machine: an uninstalled harness
  // has no config to write, so its column would be noise the user cannot act on.
  const matrixProviders = useMemo(
    () => getMatrixProviders(installedProviders),
    [installedProviders],
  );

  // One label per entry × harness, so the cell's hover text and accessible name
  // state the exact pair the user is looking at.
  const describeCell = (entry: McpCatalogEntry, provider: McpProvider, write?: McpCatalogCellWrite): string => {
    const reason = getCellDisabledReason(entry, provider);
    if (reason) {
      return describeDisabledReason(reason, provider, t);
    }

    if (write?.status === 'failed') {
      return t('mcpMatrix.cell.fail', {
        name: entry.name,
        provider: MCP_PROVIDER_NAMES[provider],
        error: write.error || t('mcpMatrix.errors.unknown'),
      });
    }

    const state = getCellState(entry, provider);
    return t(`mcpMatrix.cell.${state}`, { name: entry.name, provider: MCP_PROVIDER_NAMES[provider] });
  };

  /**
   * Flips one cell — or repeats the write it last failed.
   *
   * A failed projection leaves the switch where the user put it, so clicking
   * that cell again retries the value the write was reaching for instead of
   * flipping away from the user's own intent.
   */
  const handleToggle = (entry: McpCatalogEntry, provider: McpProvider, write?: McpCatalogCellWrite) => {
    const enabled = write?.status === 'failed' ? write.desired : !entry.enabled[provider];
    void toggle(entry, provider, enabled);
  };

  /** Sets one value down a column. The scope follows the search, so a narrowed table narrows the batch. */
  const handleColumnBatch = (provider: McpProvider, enabled: boolean) => {
    setActionError(null);
    void applyBatch(visibleEntries.map((entry) => ({ entry, provider })), enabled);
  };

  /** Sets one value across a row's harnesses, skipping the ones that refuse it. */
  const handleRowBatch = (entry: McpCatalogEntry, enabled: boolean) => {
    setActionError(null);
    void applyBatch(matrixProviders.map((provider) => ({ entry, provider })), enabled);
  };

  const describeOutcomeFailures = (outcomes: McpCatalogProjectionOutcome[]): string => outcomes
    .filter((outcome) => !outcome.ok)
    .map((outcome) => `${MCP_PROVIDER_NAMES[outcome.provider]}: ${outcome.error ?? t('mcpMatrix.errors.unknown')}`)
    .join('; ');

  /**
   * Turns the per-harness tallies into the sentence the notice shows.
   *
   * Only harnesses that had a difference produce a fragment; the returned total
   * lets the caller distinguish "nothing to do" from "3 fixed".
   */
  const describeResyncChanges = (
    summaries: McpCatalogResyncProviderSummary[],
  ): { total: number; providers: string } => {
    const fragments: string[] = [];
    let total = 0;

    for (const summary of summaries) {
      const changes = summary.added + summary.updated + summary.removed;
      if (changes === 0) {
        continue;
      }

      total += changes;
      const parts: string[] = [];
      if (summary.added > 0) {
        parts.push(t('mcpMatrix.resyncChangeAdded', { n: summary.added }));
      }
      if (summary.updated > 0) {
        parts.push(t('mcpMatrix.resyncChangeUpdated', { n: summary.updated }));
      }
      if (summary.removed > 0) {
        parts.push(t('mcpMatrix.resyncChangeRemoved', { n: summary.removed }));
      }
      fragments.push(t('mcpMatrix.resyncProviderLine', {
        provider: MCP_PROVIDER_NAMES[summary.provider],
        changes: parts.join(t('mcpMatrix.resyncSeparator')),
      }));
    }

    return { total, providers: fragments.join(t('mcpMatrix.resyncBetween')) };
  };

  const handleDelete = (entry: McpCatalogEntry) => {
    if (!window.confirm(t('mcpMatrix.row.deleteConfirm', { name: entry.name }))) {
      return;
    }

    setActionError(null);
    void remove(entry).then((outcomes) => {
      const details = describeOutcomeFailures(outcomes);
      if (details) {
        setActionError(t('mcpMatrix.row.deleteFailed', { details }));
      }
    });
  };

  /**
   * Re-applies the whole catalog, then reports what it found and fixed.
   *
   * The cells themselves show the outcome — a repaired one drops its `fail`
   * state — so only the remaining failures need saying out loud. A clean run
   * still says how many differences it repaired (or that there were none),
   * because a silent success reads as "nothing happened".
   */
  const handleResync = () => {
    setActionError(null);
    setNotice(null);
    setIsResyncing(true);
    void resync()
      .then((result) => {
        const details = describeOutcomeFailures(result.outcomes);
        if (details) {
          setActionError(t('mcpMatrix.resyncFailed', { details }));
          return;
        }

        const changes = describeResyncChanges(result.providers);
        setNotice(changes.total === 0
          ? t('mcpMatrix.resyncNoChanges')
          : t('mcpMatrix.resyncDone', { total: changes.total, providers: changes.providers }));
      })
      .finally(() => setIsResyncing(false));
  };

  /**
   * Saves the form and closes it.
   *
   * A rejection (a duplicate name, an entry deleted while the form was open) is
   * left to propagate: the form reports it and keeps the user's input, so the
   * dialog only closes once the catalog accepted the write.
   */
  const handleFormSubmit = async (formData: McpFormState) => {
    const dropped = await upsert(formTarget?.entry ?? null, formData);
    setFormTarget(null);
    setActionError(null);
    setNotice(dropped.length > 0
      ? t('mcpMatrix.form.droppedColumns', {
        providers: dropped.map((provider) => MCP_PROVIDER_NAMES[provider]).join(', '),
      })
      : null);
  };

  return (
    <div className="space-y-4">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <Server className="mt-0.5 h-5 w-5 flex-shrink-0 text-purple-500" />
          <div className="min-w-0 space-y-1">
            <h3 className="text-lg font-medium text-foreground">{t('mcpMatrix.title')}</h3>
            <p className="text-sm text-muted-foreground">{t('mcpMatrix.description')}</p>
            {/* A switch only rewrites a config file, so say when a harness actually
                reads it — otherwise "enabled" looks like a live connection flip. */}
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
              <span>{t('mcpMatrix.timing')}</span>
            </p>
          </div>
        </div>
        <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setTransferMode({ mode: 'export' })}
            disabled={!hasExportableEntries}
          >
            <Copy />
            {t('mcpMatrix.transfer.exportButton')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setTransferMode({ mode: 'import' })}
          >
            <Upload />
            {t('mcpMatrix.transfer.importButton')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleResync}
            disabled={isResyncing || entries.length === 0}
            aria-busy={isResyncing}
          >
            <RefreshCw className={isResyncing ? 'animate-spin' : undefined} />
            {t('mcpMatrix.resync')}
          </Button>
          <Button size="sm" onClick={() => setFormTarget({ entry: null })}>
            <Plus />
            {t('mcpMatrix.addEntry')}
          </Button>
        </div>
      </div>

      <div className="min-h-4">
        {isLoading && <span className="text-xs text-muted-foreground">{t('mcpMatrix.loading')}</span>}
      </div>

      {(error || actionError) && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-200">
          <span className="min-w-0 break-words">{actionError || error}</span>
          {error && (
            <button
              type="button"
              onClick={reload}
              className="flex-shrink-0 font-medium underline underline-offset-2"
            >
              {t('mcpMatrix.reload')}
            </button>
          )}
        </div>
      )}

      {entries.length > 0 && (
        <Input
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder={t('mcpMatrix.searchPlaceholder')}
          aria-label={t('mcpMatrix.searchPlaceholder')}
          className="max-w-sm"
        />
      )}

      {notice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
        >
          <span className="min-w-0 break-words">{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="flex-shrink-0 font-medium underline underline-offset-2"
          >
            {t('mcpMatrix.undo.dismiss')}
          </button>
        </div>
      )}

      {undo && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
        >
          <span className="min-w-0 break-words">
            {t(undo.enabled ? 'mcpMatrix.undo.enabled' : 'mcpMatrix.undo.disabled', {
              count: undo.targets.length,
            })}
          </span>
          <div className="flex flex-shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void undoBatch()}
              className="font-medium underline underline-offset-2"
            >
              {t('mcpMatrix.undo.action')}
            </button>
            <Button variant="ghost" size="sm" onClick={dismissUndo} aria-label={t('mcpMatrix.undo.dismiss')}>
              <span aria-hidden>×</span>
            </Button>
          </div>
        </div>
      )}

      {!isLoading && !error && entries.length === 0 && (
        <div className="py-8 text-center text-muted-foreground">{t('mcpMatrix.empty')}</div>
      )}

      {entries.length > 0 && visibleEntries.length === 0 && (
        <div className="py-8 text-center text-muted-foreground">{t('mcpMatrix.searchNoResults')}</div>
      )}

      {visibleEntries.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                <th
                  scope="col"
                  className="sticky left-0 z-10 bg-background px-2 py-1.5 text-left font-medium text-muted-foreground"
                >
                  {t('mcpMatrix.serverColumn')}
                </th>
                {matrixProviders.map((provider) => {
                  const columnDisabled = visibleEntries.every(
                    (entry) => getCellDisabledReason(entry, provider) !== null,
                  );
                  return (
                    <th key={provider} scope="col" className="px-1 py-1.5 text-center font-medium text-muted-foreground">
                      <ActionMenu
                        label={MCP_MATRIX_PROVIDER_SHORT_NAMES[provider] ?? MCP_PROVIDER_NAMES[provider]}
                        ariaLabel={t('mcpMatrix.bulk.menuLabel', { provider: MCP_PROVIDER_NAMES[provider] })}
                        variant="ghost"
                        size="sm"
                        // A compact header keeps each harness column narrow, so a
                        // tablet fits all of them without scrolling the table.
                        triggerClassName="h-8 gap-1 px-1 text-xs"
                        portal
                        menuClassName={MATRIX_MENU_CLASS}
                        disabled={columnDisabled}
                        header={
                          <p className="px-3 pb-1 pt-2 text-xs text-muted-foreground">
                            {t(
                              isNarrowedBySearch ? 'mcpMatrix.bulk.scopeSearch' : 'mcpMatrix.bulk.scopeAll',
                              { count: visibleEntries.length },
                            )}
                          </p>
                        }
                        items={[
                          {
                            key: 'enable',
                            label: t('mcpMatrix.bulk.enableAll'),
                            icon: Check,
                            onSelect: () => handleColumnBatch(provider, true),
                          },
                          {
                            key: 'disable',
                            label: t('mcpMatrix.bulk.disableAll'),
                            icon: Minus,
                            onSelect: () => handleColumnBatch(provider, false),
                          },
                        ]}
                      />
                    </th>
                  );
                })}
                <th scope="col" className="px-2 py-1.5 text-right font-medium text-muted-foreground">
                  <span className="sr-only">{t('mcpMatrix.actionsColumn')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleEntries.map((entry) => {
                // A CloudCLI feature-owned entry (the Browser server) is a frozen
                // definition: its config can only be changed by the feature, so the
                // matrix offers only the per-harness switch, never edit or delete.
                const isManaged = entry.name.startsWith('cloudcli-');
                return (
                  <tr key={entry.id}>
                    <th
                      scope="row"
                      className="sticky left-0 z-10 border-t border-border bg-background px-2 py-0.5 text-left font-medium text-foreground"
                    >
                      {isManaged ? (
                        <div className="flex min-w-0 max-w-[8.5rem] items-center gap-1.5 px-1 sm:max-w-none">
                          <span className="truncate" title={entry.name}>{entry.name}</span>
                          <TransportIcon transport={entry.transport} />
                        </div>
                      ) : (
                        // The whole name is the edit target: a lone 24px pencil
                        // is a fiddly tap on a phone, where this table is mostly used.
                        <button
                          type="button"
                          onClick={() => setFormTarget({ entry })}
                          title={t('mcpMatrix.row.edit')}
                          aria-label={t('mcpMatrix.row.edit')}
                          className="group -mx-1 flex min-w-0 max-w-[8.5rem] items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-muted/60 sm:max-w-none"
                        >
                          <span className="truncate" title={entry.name}>{entry.name}</span>
                          <TransportIcon transport={entry.transport} />
                          <Pencil className="h-3 w-3 flex-shrink-0 text-muted-foreground/60 transition-colors group-hover:text-foreground" />
                        </button>
                      )}
                    </th>
                  {matrixProviders.map((provider) => {
                    const write = cellWrites[getMcpCellKey(entry.id, provider)];
                    const disabled = getCellDisabledReason(entry, provider) !== null;
                    return (
                      <td key={provider} className="border-t border-border px-1 py-0.5 text-center">
                        <McpMatrixCell
                          state={getCellState(entry, provider, write?.status === 'failed')}
                          label={describeCell(entry, provider, write)}
                          isBusy={write?.status === 'pending'}
                          onToggle={disabled ? undefined : () => handleToggle(entry, provider, write)}
                        />
                      </td>
                    );
                  })}
                  <td className="border-t border-border px-2 py-0.5 text-right">
                    <ActionMenu
                      label={t('mcpMatrix.row.menuLabel', { name: entry.name })}
                      iconOnly
                      icon={MoreHorizontal}
                      variant="ghost"
                      size="sm"
                      portal
                      menuClassName={MATRIX_MENU_CLASS}
                      align="right"
                      items={[
                        {
                          key: 'enable',
                          label: t('mcpMatrix.row.enableAll'),
                          icon: Check,
                          onSelect: () => handleRowBatch(entry, true),
                        },
                        {
                          key: 'disable',
                          label: t('mcpMatrix.row.disableAll'),
                          icon: Minus,
                          onSelect: () => handleRowBatch(entry, false),
                        },
                        ...(isManaged ? [] : [
                          {
                            key: 'export',
                            label: t('mcpMatrix.row.export'),
                            icon: Copy,
                            onSelect: () => setTransferMode({ mode: 'export', preselectEntryId: entry.id }),
                          },
                          {
                            key: 'delete',
                            label: t('mcpMatrix.row.delete'),
                            icon: Trash2,
                            isDanger: true,
                            showDividerBefore: true,
                            onSelect: () => handleDelete(entry),
                          },
                        ]),
                      ]}
                    />
                  </td>
                </tr>
              );
            })}
            </tbody>
          </table>
        </div>
      )}

      {formTarget && (
        <McpServerFormModal
          provider={MCP_CATALOG_FORM_PROVIDER}
          editingServer={editingServer}
          currentProjects={[]}
          supportedScopes={CATALOG_FORM_SCOPES}
          supportedTransports={MCP_GLOBAL_SUPPORTED_TRANSPORTS}
          catalogEntryId={formTarget?.entry?.id}
          title={t(editingServer ? 'mcpMatrix.form.editTitle' : 'mcpMatrix.form.addTitle')}
          description={t('mcpMatrix.form.description')}
          submitLabel={t(editingServer ? 'mcpMatrix.form.submitEdit' : 'mcpMatrix.form.submitAdd')}
          onClose={() => setFormTarget(null)}
          onSubmit={handleFormSubmit}
        />
      )}

      {transferMode && (
        <McpTransferModal
          mode={transferMode.mode}
          entries={entries}
          preselectEntryId={transferMode.preselectEntryId}
          onClose={() => setTransferMode(null)}
          onExport={exportEntries}
          onImport={importEntries}
        />
      )}
    </div>
  );
}
