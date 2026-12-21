import { useCallback, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/utils';

type CopyState = 'loading' | 'idle' | 'copying' | 'copied' | 'error';

/**
 * The transcript file path behind a session row's "copy file path" action.
 *
 * Mirrors useProviderSessionIdCopy: the path costs a request, so it is fetched
 * when the menu opens and dropped when the menu closes, and stale replies are
 * discarded by request sequence. `setOptionsOpen` stays stable for a given
 * session because ActionMenu depends on it in document-listener effects.
 */
export function useTranscriptPathCopy(sessionId: string, providerLabel: string, t: TFunction) {
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const [transcriptPath, setTranscriptPath] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setCopyState('loading');
    try {
      const response = await api.sessionTranscriptPath(sessionId);
      const payload = await response.json();
      const loadedPath = payload?.data?.transcriptPath;
      if (!response.ok || typeof loadedPath !== 'string' || !loadedPath) {
        throw new Error('Session transcript path is unavailable');
      }

      if (requestId !== requestRef.current) return;
      setTranscriptPath(loadedPath);
      setCopyState('idle');
    } catch {
      if (requestId !== requestRef.current) return;
      setTranscriptPath(null);
      setCopyState('error');
    }
  }, [sessionId]);

  const reset = useCallback(() => {
    requestRef.current += 1;
    setCopyState('idle');
    setTranscriptPath(null);
  }, []);

  const setOptionsOpen = useCallback((open: boolean) => {
    if (open) {
      setTranscriptPath(null);
      void load();
    } else {
      reset();
    }
  }, [load, reset]);

  const copy = useCallback(async () => {
    if (!transcriptPath) {
      setCopyState('error');
      return;
    }

    setCopyState('copying');
    const didCopy = await copyTextToClipboard(transcriptPath);
    setCopyState(didCopy ? 'copied' : 'error');
  }, [transcriptPath]);

  // A failed fetch leaves nothing to copy, so the same control retries the
  // fetch instead; a failed clipboard write has a path and retries the write.
  const handleCopyAction = useCallback(() => {
    if (copyState === 'error' && !transcriptPath) {
      void load();
    } else {
      void copy();
    }
  }, [copy, copyState, load, transcriptPath]);

  // Keep the label constant while loading (the spinner carries that state) so
  // the item never changes height and shifts the items below it.
  const copyLabel = copyState === 'copied'
    ? t('sessions.sessionFilePathCopied', { provider: providerLabel })
    : copyState === 'error'
      ? transcriptPath
        ? t('sessions.copySessionFilePathFailed', { provider: providerLabel })
        : t('sessions.sessionFilePathUnavailable', { provider: providerLabel })
      : t('sessions.copySessionFilePath', { provider: providerLabel });

  return {
    copyState,
    copyLabel,
    setOptionsOpen,
    handleCopyAction,
    isCopyPending: copyState === 'loading' || copyState === 'copying',
    CopyStateIcon: copyState === 'copied' ? Check : Copy,
  };
}
