import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { MagpieUsagePeriod, MagpieUsageSnapshot } from '@/shared/types';

/** Used by the token dialog's Magpie panel to read suppliers independently of the active agent and discard late period responses. */
export function useMagpieUsage(period: MagpieUsagePeriod) {
  // Associates the snapshot with its period so a previous period never appears under the new selection.
  const [state, setState] = useState<{ period: MagpieUsagePeriod; revision: number; snapshot: MagpieUsageSnapshot | null; loading: boolean; error: boolean }>({ period, revision: 0, snapshot: null, loading: true, error: false });
  // Explicit refresh asks Magpie to query vendors; selecting a period only reads kept quota snapshots.
  const [refreshRequest, setRefreshRequest] = useState<{ period: MagpieUsagePeriod; revision: number } | null>(null);
  const revision = refreshRequest?.period === period ? refreshRequest.revision : 0;

  if (state.period !== period || state.revision !== revision) {
    // Reset before committing the new selection, so an old result or loading
    // flag cannot flash under a new period while its effect starts.
    setState({ period, revision, snapshot: state.period === period ? state.snapshot : null, loading: true, error: false });
  }
  if (state.period !== period && refreshRequest !== null) {
    // A refresh belongs to the period it was asked for. Carrying it across a
    // period switch would make returning to that period silently re-query the
    // vendors, which only the explicit refresh button should do.
    setRefreshRequest(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await api.providers.magpieUsage(period, revision > 0, controller.signal);
        if (!response.ok) throw new Error('Magpie read failed');
        const body = await response.json() as { success: boolean; data: MagpieUsageSnapshot };
        if (!body.success || body.data?.period !== period) throw new Error('Invalid Magpie snapshot');
        if (!controller.signal.aborted) setState({ period, revision, snapshot: body.data, loading: false, error: false });
      } catch {
        if (!controller.signal.aborted) setState(previous => ({ ...previous, period, loading: false, error: true }));
      }
    })();
    return () => controller.abort();
  }, [period, revision]);

  return {
    snapshot: state.period === period ? state.snapshot : null,
    loading: state.period !== period || state.loading,
    error: state.period === period && state.error,
    refresh: () => setRefreshRequest(previous => ({
      period,
      revision: previous?.period === period ? previous.revision + 1 : 1,
    })),
  };
}
