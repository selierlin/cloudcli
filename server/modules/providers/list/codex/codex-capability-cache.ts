import { AppError } from '@/shared/utils.js';
import { readObjectRecord } from '@/shared/utils.js';

/**
 * Cache for `codex app-server` optional RPC support, keyed by the build the
 * connection's `initialize` reported (`userAgent`) plus the method name.
 *
 * A Codex release that lacks an optional RPC answers method-not-found (or
 * serde's `unknown variant` refusal). Repeating that probe on every stop or
 * list wastes a round trip and, on a hung server, a timeout window. Absence is
 * remembered for 30 minutes and retried afterwards, so an in-place CLI upgrade
 * starts using the method without restarting CloudCLI, while transient
 * failures (timeouts, dropped children) are never cached as absence.
 *
 * Consumed by the Codex runtime's background-terminal stop path and the
 * orphan/background tests. Bounded to 256 entries so a long-lived server seeing
 * many versions cannot grow the map forever.
 */
export const CODEX_CAPABILITY_RETRY_INTERVAL_MS = 30 * 60_000;
export const CODEX_CAPABILITY_MAX_ENTRIES = 256;

/** Whether an app-server error proves the method is absent from this build. */
export function isCodexUnsupportedMethodError(error: unknown): boolean {
  if (!(error instanceof AppError)) {
    return false;
  }
  const details = readObjectRecord(error.details);
  const rpcCode = typeof details?.rpcCode === 'number' ? details.rpcCode : null;
  if (rpcCode === -32601 || /method not found/i.test(error.message)) {
    return true;
  }
  // serde rejects an RPC enum variant it does not know with -32600.
  return rpcCode === -32600 && /unknown variant/i.test(error.message);
}

/** One bounded capability cache; exported so focused tests can drive it with a fake clock. */
export function createCodexCapabilityProbeCache(options: {
  retryIntervalMs?: number;
  maxEntries?: number;
  now?: () => number;
} = {}) {
  const retryIntervalMs = options.retryIntervalMs ?? CODEX_CAPABILITY_RETRY_INTERVAL_MS;
  const maxEntries = options.maxEntries ?? CODEX_CAPABILITY_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const supported = new Set<string>();
  const retryAfter = new Map<string, number>();

  const keyOf = (userAgent: string | null | undefined, method: string): string =>
    `${method}\u0000${userAgent || 'unknown'}`;

  const remember = <T>(map: Map<string, T> | Set<string>, key: string, value?: T): void => {
    if (map instanceof Set) {
      map.delete(key);
      map.add(key);
    } else if (value !== undefined) {
      map.delete(key);
      map.set(key, value);
    }
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      map.delete(oldest);
    }
  };

  return {
    /** Whether calling `method` is worth trying for this build right now. */
    shouldProbe(userAgent: string | null | undefined, method: string): boolean {
      const key = keyOf(userAgent, method);
      if (supported.has(key)) {
        return true;
      }
      const until = retryAfter.get(key);
      if (until === undefined) {
        return true;
      }
      if (now() < until) {
        return false;
      }
      retryAfter.delete(key);
      return true;
    },

    rememberSupported(userAgent: string | null | undefined, method: string): void {
      const key = keyOf(userAgent, method);
      retryAfter.delete(key);
      remember(supported, key);
    },

    rememberUnsupported(userAgent: string | null | undefined, method: string): void {
      const key = keyOf(userAgent, method);
      supported.delete(key);
      remember(retryAfter, key, now() + retryIntervalMs);
    },

    clear(): void {
      supported.clear();
      retryAfter.clear();
    },
  };
}

/** Shared cache for app-server capability probes; one process-wide instance. */
export const codexCapabilityCache = createCodexCapabilityProbeCache();
