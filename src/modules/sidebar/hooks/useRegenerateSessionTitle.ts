import { useCallback, useState } from 'react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';

/**
 * The session row's explicit "regenerate title" action.
 *
 * Used by SessionOptions. A successful draft is persisted by the server and
 * announced through `session_upserted`, so this hook does not refresh the
 * sidebar itself; it only reports a skipped or failed attempt to the user.
 */
export function useRegenerateSessionTitle(sessionId: string, t: TFunction) {
  // Drives the menu item's spinner while the background draft is in flight.
  const [isRegenerating, setIsRegenerating] = useState(false);

  const regenerate = useCallback(async () => {
    if (isRegenerating) {
      return;
    }

    setIsRegenerating(true);
    try {
      const response = await api.regenerateSessionTitle(sessionId);
      const payload = await response.json().catch(() => null) as {
        data?: { status?: string };
      } | null;

      if (!response.ok) {
        alert(t('sessions.regenerateTitleFailed'));
        return;
      }

      if (payload?.data?.status === 'skipped') {
        alert(t('sessions.regenerateTitleSkipped'));
        return;
      }

      if (payload?.data?.status === 'failed') {
        alert(t('sessions.regenerateTitleFailed'));
      }
    } catch {
      alert(t('sessions.regenerateTitleFailed'));
    } finally {
      setIsRegenerating(false);
    }
  }, [isRegenerating, sessionId, t]);

  return { isRegenerating, regenerate };
}
