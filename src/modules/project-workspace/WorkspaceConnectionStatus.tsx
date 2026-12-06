import { Check, Copy, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useWebSocket } from '@/shared/context/WebSocketContext';

/** How long the pill confirms a copy before returning to the failure reason. */
const COPY_CONFIRM_MS = 2000;

/**
 * The pill itself. Mounted only while disconnected, so its "copied" state is
 * discarded by React when the connection recovers — no reset effect needed.
 */
function ConnectionStatusPill({ reason, hint }: { reason: string | null; hint: string }) {
  const { t } = useTranslation();
  const { buildDiagnosticsReport } = useWebSocket();
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
    }
  }, []);

  const copyDiagnostics = useCallback(async () => {
    if (!navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(buildDiagnosticsReport());
      setCopied(true);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => setCopied(false), COPY_CONFIRM_MS);
    } catch {
      // Clipboard permission can be denied; the pill stays as it was.
    }
  }, [buildDiagnosticsReport]);

  return (
    // Between sm and xl the title box is capped at a third of a narrow header,
    // so the pill drops its label there and keeps the tooltip.
    <button
      type="button"
      onClick={() => { void copyDiagnostics(); }}
      title={hint}
      className="inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-800 hover:bg-amber-500/20 dark:text-amber-300"
    >
      {copied
        ? <Check className="h-3.5 w-3.5 flex-shrink-0" />
        : <WifiOff className="h-3.5 w-3.5 flex-shrink-0" />}
      <span className="sm:hidden xl:inline">
        {copied ? t('status.diagnosticsCopied') : (reason ?? t('status.reconnecting'))}
      </span>
      {!copied && <Copy className="h-3 w-3 flex-shrink-0 opacity-60" aria-hidden="true" />}
    </button>
  );
}

/**
 * Rendered by WorkspaceHeader so that a lost chat connection is visible on
 * every tab: while the socket is down nothing typed into the chat can reach the
 * server. Shows nothing while connected or during the first handshake.
 *
 * Once the staged probes answer, the pill names the first failing stage and
 * clicking it copies a redacted report for support.
 */
export default function WorkspaceConnectionStatus() {
  const { t } = useTranslation();
  const { connectionStatus, connectionDiagnostic } = useWebSocket();
  const isDisconnected = connectionStatus === 'disconnected';
  const stage = connectionDiagnostic?.stage;
  const reason = stage === undefined ? null : t(`status.connectionIssue.${stage}`);
  const hint = stage === undefined
    ? t('status.chatConnectionLost')
    : t(`status.connectionHint.${stage}`, { status: connectionDiagnostic?.httpStatus ?? '—' });
  // Always names the chat connection, since the Shell tab shows its own socket.
  const announcement = reason === null
    ? t('status.chatConnectionLost')
    : `${t('status.chatConnectionLost')} ${reason}`;

  return (
    <>
      {/* Always mounted so screen readers announce the text when it appears (a
          region inserted together with its text is not reliably announced).
          Visually hidden and absolutely positioned, so while connected it takes
          no room and no flex gap from the title. */}
      <div role="status" aria-live="polite" className="sr-only">
        {isDisconnected ? announcement : null}
      </div>
      {isDisconnected && <ConnectionStatusPill reason={reason} hint={hint} />}
    </>
  );
}
