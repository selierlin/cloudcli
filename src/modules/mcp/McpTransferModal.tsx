import { Copy, Upload, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { ESCAPE_LAYER_SELECTOR, MCP_PROVIDER_NAMES } from '@/shared/constants';
import type {
  McpCatalogEntry,
  McpCatalogExportResult,
  McpCatalogImportConflict,
  McpCatalogImportResult,
} from '@/shared/types';
import { Button, Input } from '@/shared/ui';
import { copyTextToClipboard, isImeKeyEvent } from '@/shared/utils';

type McpTransferMode = 'export' | 'import';

type McpTransferModalProps = {
  mode: McpTransferMode;
  entries: McpCatalogEntry[];
  /** Pre-selects one entry when the dialog is opened from that row's menu. */
  preselectEntryId?: string;
  onClose: () => void;
  onExport: (ids: string[], passphrase: string) => Promise<McpCatalogExportResult>;
  onImport: (
    token: string,
    passphrase: string,
    conflict: McpCatalogImportConflict,
  ) => Promise<McpCatalogImportResult>;
};

/** Rendered by McpMatrix to copy encrypted MCP catalog entries to or from another CloudCLI server. */
export default function McpTransferModal({
  mode,
  entries,
  preselectEntryId,
  onClose,
  onExport,
  onImport,
}: McpTransferModalProps) {
  const { t } = useTranslation('settings');
  const modalRef = useRef<HTMLDivElement | null>(null);

  // Same escape-layer rule as the other MCP modal: the Settings dialog sits
  // below this portal and must not close while this one is on top.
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

  return createPortal(
    <div ref={modalRef} data-escape-layer className="fixed inset-0 z-[10000] flex items-center justify-center bg-overlay/50 p-4">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background">
        <div className="flex items-center justify-between border-b border-border p-4">
          <h3 className="text-lg font-medium text-foreground">
            {t(mode === 'export' ? 'mcpMatrix.transfer.exportTitle' : 'mcpMatrix.transfer.importTitle')}
          </h3>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label={t('mcpMatrix.transfer.close')}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        {mode === 'export' ? (
          <ExportPanel
            entries={entries}
            preselectEntryId={preselectEntryId}
            onExport={onExport}
          />
        ) : (
          <ImportPanel onImport={onImport} />
        )}
      </div>
    </div>,
    document.body,
  );
}

function ExportPanel({
  entries,
  preselectEntryId,
  onExport,
}: {
  entries: McpCatalogEntry[];
  preselectEntryId?: string;
  onExport: McpTransferModalProps['onExport'];
}) {
  const { t } = useTranslation('settings');
  const exportable = useMemo(
    () => entries.filter((entry) => !entry.name.startsWith('cloudcli-')),
    [entries],
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(
    preselectEntryId && exportable.some((entry) => entry.id === preselectEntryId)
      ? [preselectEntryId]
      : exportable.map((entry) => entry.id),
  ));
  const [passphrase, setPassphrase] = useState('');
  const [token, setToken] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const selectedCount = exportable.filter((entry) => selectedIds.has(entry.id)).length;
  const canGenerate = selectedCount > 0 && passphrase.trim().length > 0 && !isBusy;

  const toggleEntry = (id: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    setToken('');
    setCopied(false);
    setError(null);
  };

  const handleGenerate = async (event: FormEvent) => {
    event.preventDefault();
    if (!canGenerate) {
      return;
    }

    const ids = exportable.filter((entry) => selectedIds.has(entry.id)).map((entry) => entry.id);
    setIsBusy(true);
    setError(null);
    setCopied(false);
    setToken('');
    try {
      const result = await onExport(ids, passphrase);
      setToken(result.token);
    } catch (generateError) {
      setError(t('mcpMatrix.transfer.exportFailed', {
        error: generateError instanceof Error ? generateError.message : String(generateError),
      }));
    } finally {
      setIsBusy(false);
    }
  };

  const handleCopy = async () => {
    const didCopy = await copyTextToClipboard(token);
    setCopied(didCopy);
    setError(didCopy ? null : t('mcpMatrix.transfer.copyFailed'));
  };

  return (
    <form onSubmit={handleGenerate} className="space-y-4 p-4">
      <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
        {t('mcpMatrix.transfer.exportDescription')}
      </p>

      <div>
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-foreground">
            {t('mcpMatrix.transfer.selectEntries')}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('mcpMatrix.transfer.selectedCount', {
              selected: selectedCount,
              total: exportable.length,
            })}
          </span>
        </div>
        {exportable.length === 0 ? (
          <p className="rounded-lg border border-border bg-card/50 px-3 py-2 text-sm text-muted-foreground">
            {t('mcpMatrix.transfer.noExportable')}
          </p>
        ) : (
          <ul className="max-h-48 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
            {exportable.map((entry) => (
              <li key={entry.id}>
                <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-muted/50">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-border"
                    checked={selectedIds.has(entry.id)}
                    onChange={() => toggleEntry(entry.id)}
                  />
                  <span className="min-w-0 truncate" title={entry.name}>{entry.name}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <label className="mb-2 block text-sm font-medium text-foreground" htmlFor="mcp-export-passphrase">
          {t('mcpMatrix.transfer.passphrase')}
        </label>
        <Input
          id="mcp-export-passphrase"
          type="password"
          autoComplete="new-password"
          value={passphrase}
          onChange={(event) => {
            setPassphrase(event.target.value);
            setToken('');
            setCopied(false);
          }}
          placeholder={t('mcpMatrix.transfer.passphrasePlaceholder')}
        />
        <p className="mt-1 text-xs text-muted-foreground">{t('mcpMatrix.transfer.passphraseHint')}</p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-200">
          {error}
        </div>
      )}

      <div className="flex justify-end">
        <Button type="submit" disabled={!canGenerate}>
          <Copy />
          {isBusy ? t('mcpMatrix.transfer.generating') : t('mcpMatrix.transfer.generate')}
        </Button>
      </div>

      {token && (
        <div className="space-y-2">
          <label className="block text-sm font-medium text-foreground" htmlFor="mcp-export-token">
            {t('mcpMatrix.transfer.ciphertext')}
          </label>
          <textarea
            id="mcp-export-token"
            readOnly
            rows={4}
            value={token}
            onFocus={(event) => event.currentTarget.select()}
            className="w-full break-all rounded-md border border-input bg-muted/30 p-2 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <div className="flex justify-end">
            <Button type="button" variant="outline" onClick={() => void handleCopy()}>
              <Copy />
              {copied ? t('mcpMatrix.transfer.copied') : t('mcpMatrix.transfer.copyCiphertext')}
            </Button>
          </div>
        </div>
      )}
    </form>
  );
}

function ImportPanel({ onImport }: { onImport: McpTransferModalProps['onImport'] }) {
  const { t } = useTranslation('settings');
  const [token, setToken] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [overwrite, setOverwrite] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<McpCatalogImportResult | null>(null);

  const canImport = token.trim().length > 0 && passphrase.trim().length > 0 && !isBusy;
  const failureDetails = result
    ? result.outcomes
      .filter((outcome) => !outcome.ok)
      .map((outcome) => `${MCP_PROVIDER_NAMES[outcome.provider]}: ${outcome.error ?? t('mcpMatrix.errors.unknown')}`)
      .join('; ')
    : '';

  const handleImport = async (event: FormEvent) => {
    event.preventDefault();
    if (!canImport) {
      return;
    }

    setIsBusy(true);
    setError(null);
    setResult(null);
    try {
      const imported = await onImport(token, passphrase, overwrite ? 'overwrite' : 'skip');
      setResult(imported);
      setToken('');
    } catch (importError) {
      setError(t('mcpMatrix.transfer.importFailed', {
        error: importError instanceof Error ? importError.message : String(importError),
      }));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <form onSubmit={handleImport} className="space-y-4 p-4">
      <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
        {t('mcpMatrix.transfer.importDescription')}
      </p>

      <div>
        <label className="mb-2 block text-sm font-medium text-foreground" htmlFor="mcp-import-token">
          {t('mcpMatrix.transfer.importToken')}
        </label>
        <textarea
          id="mcp-import-token"
          rows={4}
          value={token}
          onChange={(event) => {
            setToken(event.target.value);
            setResult(null);
          }}
          placeholder={t('mcpMatrix.transfer.importTokenPlaceholder')}
          className="w-full break-all rounded-md border border-input bg-background p-2 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </div>

      <div>
        <label className="mb-2 block text-sm font-medium text-foreground" htmlFor="mcp-import-passphrase">
          {t('mcpMatrix.transfer.importPassphrase')}
        </label>
        <Input
          id="mcp-import-passphrase"
          type="password"
          autoComplete="off"
          value={passphrase}
          onChange={(event) => {
            setPassphrase(event.target.value);
            setResult(null);
          }}
          placeholder={t('mcpMatrix.transfer.passphrasePlaceholder')}
        />
      </div>

      <label className="flex items-start gap-2 text-sm text-foreground">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 rounded border-border"
          checked={overwrite}
          onChange={(event) => setOverwrite(event.target.checked)}
        />
        <span>
          {t('mcpMatrix.transfer.overwrite')}
          <span className="block text-xs text-muted-foreground">
            {t('mcpMatrix.transfer.overwriteHint')}
          </span>
        </span>
      </label>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-200">
          {error}
        </div>
      )}

      {result && (
        <div
          role="status"
          className="space-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
        >
          <p>{t('mcpMatrix.transfer.importedCount', { count: result.entries.length })}</p>
          {result.skipped.length > 0 && (
            <p className="text-muted-foreground">
              {t('mcpMatrix.transfer.importSkipped', {
                count: result.skipped.length,
                names: result.skipped.join(', '),
              })}
            </p>
          )}
          {result.ignoredProviders.length > 0 && (
            <p className="text-muted-foreground">
              {t('mcpMatrix.transfer.importIgnoredProviders', {
                providers: result.ignoredProviders
                  .map((provider) => MCP_PROVIDER_NAMES[provider])
                  .join(', '),
              })}
            </p>
          )}
          {failureDetails && (
            <p className="text-red-700 dark:text-red-200">
              {t('mcpMatrix.transfer.importProjectionFailed', { details: failureDetails })}
            </p>
          )}
        </div>
      )}

      <div className="flex justify-end">
        <Button type="submit" disabled={!canImport}>
          <Upload />
          {isBusy ? t('mcpMatrix.transfer.importing') : t('mcpMatrix.transfer.importAction')}
        </Button>
      </div>
    </form>
  );
}
