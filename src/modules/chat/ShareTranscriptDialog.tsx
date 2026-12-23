import { CheckIcon, CopyIcon, Loader2Icon, Share2Icon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  buildTranscriptExport,
  extractTranscriptTitleSeed,
  publishTranscriptHtml,
  type SharedTranscriptLink,
  type TranscriptExportInput,
} from '@/modules/chat/utils/chatExport';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { api } from '@/shared/api';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui/Dialog';
import { copyTextToClipboard } from '@/shared/utils';

type ShareTranscriptDialogProps = {
  /** Called by the close button, Escape, or a click on the backdrop. */
  onClose: () => void;
  /**
   * Called once the snapshot is published.
   *
   * The dialog stays open so the link can be copied, but the picking that
   * produced it is finished: the caller uses this to leave that mode instead
   * of leaving the reader in it after the dialog closes.
   */
  onShared?: () => void;
  /** The rows to publish: the whole transcript, or exactly the ones the reader picked. */
  messages: TranscriptExportInput['messages'];
  sessionTitle: string;
  provider: TranscriptExportInput['provider'];
  selectedProject?: TranscriptExportInput['selectedProject'];
  sessionId?: string | null;
  /** Whole conversation, when `messages` is only the selected subset. */
  totalMessages?: TranscriptExportInput['messages'];
  /** True when `messages` is a picked subset, even if the total is unknown. */
  isExcerpt?: boolean;
  /**
   * Stacking class for the modal layer.
   *
   * The default outranks the quick settings panel, because both entries into
   * this dialog — the chat's selection bar and that panel's export section —
   * can open it while the panel is on screen, and a dialog tucked under a
   * drawer is unusable. Set once here rather than per call site so a third
   * entry cannot forget it.
   */
  wrapperClassName?: string;
};

type SharePhase = 'building' | 'creating' | 'shared' | 'error';

type ShareSnapshot = TranscriptExportInput & { sessionId?: string | null };

/** How long the copy button and its status line confirm a successful copy. */
const COPIED_FEEDBACK_MS = 2000;

/**
 * Publishes a fixed snapshot of the transcript at `/s/<token>`.
 *
 * Rendered by a single answer's footer, chat's selection bar (for picked rows)
 * and the quick-settings export section (for the whole conversation). Mounted
 * only while open, so each opening starts from a clean slate and captures the
 * transcript as it was at that moment — a turn that keeps streaming must not
 * change what gets published. Opening the dialog is already the reader's
 * decision to share, so building and publishing run without a second confirm
 * step.
 */
export default function ShareTranscriptDialog({
  onClose,
  onShared,
  messages,
  sessionTitle,
  provider,
  selectedProject,
  sessionId,
  totalMessages,
  isExcerpt,
  wrapperClassName = 'z-[10000]',
}: ShareTranscriptDialogProps) {
  const { t, i18n } = useTranslation('chat');
  const createDiff = useMemo(() => createCachedDiffCalculator(), []);
  // Frozen at mount. `useState`'s initializer runs once, which is exactly the
  // lifetime of one dialog opening.
  const [snapshot] = useState<ShareSnapshot>(() => ({
    messages,
    sessionTitle,
    provider,
    selectedProject,
    createDiff,
    totalMessages,
    isExcerpt,
    sessionId,
    // The published page is served under a CSP without `script-src`, so it must
    // not ship the two inline scripts or the scripted theme button. Its
    // checkbox theme switch and `<details>` image zoom are pure markup and stay.
    // Kept out of the props because it is a property of publishing, not of the
    // transcript.
    interactive: false,
  }));

  const [phase, setPhase] = useState<SharePhase>('building');
  // Incremented by "retry"; it re-runs the build-and-publish effect below.
  const [attempt, setAttempt] = useState(0);
  const [link, setLink] = useState<SharedTranscriptLink | null>(null);
  // Feedback for the copy button only; the link stays selectable when the
  // clipboard API is unavailable (insecure origins). `copyFeedbackKey` remounts
  // the status line on every click so copying again gets fresh feedback even
  // when the link was already copied automatically.
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [copyFeedbackKey, setCopyFeedbackKey] = useState(0);
  const [revoking, setRevoking] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const onSharedRef = useRef(onShared);

  useEffect(() => {
    onSharedRef.current = onShared;
  }, [onShared]);

  // Copy confirms itself for a moment, then returns the button to its resting
  // label so a second click visibly re-triggers the same feedback.
  useEffect(() => {
    if (!copied && !copyFailed) return;
    const timer = window.setTimeout(() => {
      setCopied(false);
      setCopyFailed(false);
    }, COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copied, copyFailed, copyFeedbackKey]);

  const count = snapshot.messages.length;

  const copyLink = useCallback(async (url: string, manual = false) => {
    const didCopy = await copyTextToClipboard(url);
    setCopied(didCopy);
    setCopyFailed(manual && !didCopy);
    setCopyFeedbackKey((previous) => previous + 1);
    if (!didCopy && manual) {
      linkInputRef.current?.focus();
      linkInputRef.current?.select();
    }
    return didCopy;
  }, []);

  useEffect(() => {
    let cancelled = false;

    const buildAndPublish = async () => {
      let built: string;
      try {
        built = await buildTranscriptExport('html', snapshot, new Date());
      } catch (error) {
        if (cancelled) return;
        console.error('[Chat] Failed to build the shared transcript:', error);
        setPhase('error');
        return;
      }
      if (cancelled) return;

      setPhase('creating');
      try {
        // Publish exactly the document that was measured above: building again
        // after an await could include a turn that kept streaming.
        const published = await publishTranscriptHtml(built, {
          title: snapshot.sessionTitle,
          sessionId: snapshot.sessionId,
          messageCount: count,
          // Only an excerpt needs a fresh title; a whole-conversation share
          // already carries the session's own title.
          titleSeed: snapshot.isExcerpt ? extractTranscriptTitleSeed(snapshot.messages) : null,
        });
        if (cancelled) return;
        setLink(published);
        setPhase('shared');
        // Copying the link is the usual next step, so do it as soon as it
        // exists; the input still lets the reader copy it by hand afterwards.
        void copyLink(published.url);
        // The snapshot is public and frozen now, so the picking that led here
        // has done its job; the dialog itself stays open for copying the link.
        onSharedRef.current?.();
      } catch (error) {
        if (cancelled) return;
        console.error('[Chat] Failed to publish the transcript:', error);
        setPhase('error');
      }
    };

    void buildAndPublish();
    return () => {
      cancelled = true;
    };
  }, [snapshot, count, attempt, copyLink]);

  const retry = useCallback(() => {
    setLink(null);
    setCopied(false);
    setCopyFailed(false);
    setRevoked(false);
    setPhase('building');
    setAttempt((previous) => previous + 1);
  }, []);

  const handleCopy = async () => {
    if (!link) return;
    await copyLink(link.url, true);
  };

  const handleRevoke = async () => {
    if (!link || revoking) return;
    setRevoking(true);
    try {
      const response = await api.shares.revoke(link.shareId);
      if (!response.ok && response.status !== 404) {
        throw new Error(`Revoke failed (${response.status})`);
      }
      setRevoked(true);
    } catch (error) {
      console.error('[Chat] Failed to revoke the shared transcript:', error);
    } finally {
      setRevoking(false);
    }
  };

  const expiresAt = link
    ? new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
      .format(new Date(link.expiresAt))
    : '';

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-md p-5" wrapperClassName={wrapperClassName}>
        <DialogTitle className="flex items-center gap-2 text-base font-semibold">
          <Share2Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t('transcript.share.title')}
        </DialogTitle>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('transcript.share.description', { count })}
        </p>

        {(phase === 'building' || phase === 'creating') && (
          <>
            <p className="mt-3 text-xs text-muted-foreground">{t('transcript.share.warning')}</p>
            <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2Icon className="h-4 w-4 animate-spin" aria-hidden="true" />
              {t('transcript.share.creating')}
            </div>
          </>
        )}

        {phase === 'shared' && link && (
          <div className="mt-4 space-y-3">
            <label htmlFor="share-transcript-link" className="text-xs font-medium text-muted-foreground">
              {t('transcript.share.linkLabel')}
            </label>
            <div className="flex gap-2">
              <input
                ref={linkInputRef}
                id="share-transcript-link"
                readOnly
                value={link.url}
                onFocus={(event) => event.currentTarget.select()}
                className="min-w-0 flex-1 rounded-lg border border-input bg-card px-2 py-1.5 text-xs text-foreground"
              />
              <button
                type="button"
                onClick={() => { void handleCopy(); }}
                title={t('transcript.share.copy')}
                aria-label={t('transcript.share.copy')}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs transition-[color,transform,background-color,border-color] active:scale-95 ${
                  copied
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-input bg-card text-foreground hover:bg-muted'
                }`}
              >
                {copied ? (
                  <CheckIcon className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <CopyIcon className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{copied ? t('transcript.share.copied') : t('transcript.share.copy')}</span>
              </button>
            </div>
            {copied && (
              <p
                key={copyFeedbackKey}
                role="status"
                className="flex animate-in items-center gap-1 text-xs text-primary fade-in-0 duration-150"
              >
                <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                {t('transcript.share.copiedHint')}
              </p>
            )}
            {copyFailed && (
              <p
                key={`failed-${copyFeedbackKey}`}
                role="alert"
                className="animate-in text-xs text-destructive fade-in-0 duration-150"
              >
                {t('transcript.share.copyFailed')}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {revoked
                ? t('transcript.share.revoked')
                : t('transcript.share.expires', { date: expiresAt })}
            </p>
            {!revoked && (
              <p className="text-xs text-muted-foreground">{t('transcript.share.manageHint')}</p>
            )}
            {!revoked && (
              <button
                type="button"
                onClick={() => { void handleRevoke(); }}
                disabled={revoking}
                className="text-xs text-destructive transition-colors hover:underline disabled:cursor-default disabled:opacity-60"
              >
                {revoking ? t('transcript.share.revoking') : t('transcript.share.revoke')}
              </button>
            )}
          </div>
        )}

        {phase === 'error' && (
          <div className="mt-4 space-y-3">
            <p role="alert" className="text-xs text-destructive">{t('transcript.share.error')}</p>
            <button
              type="button"
              onClick={retry}
              className="rounded-lg border border-input px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-muted"
            >
              {t('transcript.share.retry')}
            </button>
          </div>
        )}

        <div className="mt-5 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('transcript.share.close')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
