import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { AgentProvider, ProviderQuota } from '@/shared/types';

type ProviderQuotaOptions = {
  /** When true, the first read asks the server to bypass its cache; the token dialog sets it so opening the dialog shows the provider's current reading instead of a snapshot up to a minute old. */
  refreshOnMount?: boolean;
};

type ProviderQuotaResult = {
  /** Latest snapshot for the requested provider, or null when it reports no quota or the read failed. */
  quota: ProviderQuota | null;
  /** True until the request for the current provider settles, so the panel can hold back an empty state. */
  loading: boolean;
  /** Forces a read that bypasses the server cache; used by the token dialog's refresh button. */
  refresh: () => void;
};

type ProviderQuotaState = {
  /** The provider a stored snapshot belongs to, so a switch cannot render one agent's numbers under another agent's name. */
  provider: AgentProvider | null;
  quota: ProviderQuota | null;
  loading: boolean;
};

type ProviderQuotaApiResponse = {
  success?: boolean;
  data?: { quota?: ProviderQuota | null };
};

/**
 * Reads the selected provider's quota snapshot for the settings account panel
 * and the chat token-usage dialog.
 *
 * Refetches whenever the selected provider changes and drops the previous
 * provider's snapshot on the way, so switching between agents never leaves one
 * agent's numbers under another agent's name. A null provider disables the read
 * and reports nothing, so callers that only want quota for one provider do not
 * ask the server about the others. `refresh()` bumps the revision the effect
 * keys on, which makes the next read skip the server cache.
 */
export function useProviderQuota(
  provider: AgentProvider | null,
  options: ProviderQuotaOptions = {},
): ProviderQuotaResult {
  const refreshOnMount = options.refreshOnMount === true;
  // Revision bumped by refresh() so the effect reruns and asks the server to
  // bypass its cache; essential because a cached snapshot otherwise looks
  // identical and the hook would keep the stale value on screen.
  const [revision, setRevision] = useState(0);
  // Holds the snapshot plus the provider it belongs to and whether a first read is pending.
  const [state, setState] = useState<ProviderQuotaState>({ provider, quota: null, loading: provider !== null });

  if (state.provider !== provider) {
    // Dropped during render rather than from an effect: the previous provider's
    // snapshot must not reach the DOM even for the frame before an effect runs.
    setState({ provider, quota: null, loading: provider !== null });
    setRevision(0);
  }

  useEffect(() => {
    if (provider === null) {
      return;
    }

    let cancelled = false;
    const forceRefresh = revision > 0 || refreshOnMount;

    void (async () => {
      try {
        const response = await api.providers.quota(provider, forceRefresh);
        const body = (await response.json()) as ProviderQuotaApiResponse;
        if (cancelled) {
          return;
        }
        setState({
          provider,
          quota: body.success ? body.data?.quota ?? null : null,
          loading: false,
        });
      } catch (error) {
        if (cancelled) {
          return;
        }
        console.error(`Error loading ${provider} quota:`, error);
        // A provider that cannot report quota is not an error the account
        // panel should surface; it just renders nothing.
        setState({
          provider,
          quota: null,
          loading: false,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [provider, revision, refreshOnMount]);

  return {
    quota: state.quota,
    loading: state.loading,
    refresh: () => {
      setState((previous) => (previous.loading ? previous : { ...previous, loading: true }));
      setRevision((value) => value + 1);
    },
  };
}
