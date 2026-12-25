import { useProviderQuota } from '@/shared/hooks/useProviderQuota';
import type { AgentProvider } from '@/shared/types';
import { ProviderQuotaPanel } from '@/shared/ui';

type ProviderQuotaSectionProps = {
  agent: AgentProvider;
};

/** Rendered by AgentCategoryContentSection under the account panel to show the selected provider's plan tier, rolling windows and remaining quota, read from that provider's own account. */
export default function ProviderQuotaSection({ agent }: ProviderQuotaSectionProps) {
  const { quota, loading } = useProviderQuota(agent);

  // Held back until the first read settles: providers with no quota source
  // answer null, and a placeholder would flash for every one of them. Either
  // half is enough to render: codex reports rolling windows and a prepaid
  // balance.
  if (loading || !quota || (quota.windows.length === 0 && !quota.credits)) {
    return null;
  }

  return <ProviderQuotaPanel quota={quota} />;
}
