/**
 * In-memory login attempt limiter.
 *
 * CloudCLI is deployed as a single process (the reverse proxy — nginx or frp —
 * fronts one Node server), so per-process memory is the whole deployment. A
 * shared store would only be needed if this ever runs as multiple replicas.
 *
 * The limiter is keyed by client IP: locking an account would let an attacker
 * deny the only user access by failing logins on purpose. IP keys are split by
 * the reverse proxy, which must be trusted in the Express `trust proxy` setup
 * for `req.ip` to be the real client.
 */

export type LoginRateLimiterOptions = {
  /** Failures allowed inside one window before the key is blocked. */
  maxFailures?: number;
  /** Rolling window in which failures are counted. */
  windowMs?: number;
  /** How long a blocked key stays blocked. */
  lockoutMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
};

type Entry = {
  failures: number;
  windowStartedAt: number;
  blockedUntil: number;
};

export type LoginRateLimiter = {
  isBlocked(key: string): boolean;
  retryAfterSeconds(key: string): number;
  recordFailure(key: string): void;
  reset(key: string): void;
};

const DEFAULT_MAX_FAILURES = 10;
const DEFAULT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_LOCKOUT_MS = 15 * 60 * 1000;

export function createLoginRateLimiter(options: LoginRateLimiterOptions = {}): LoginRateLimiter {
  const maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const lockoutMs = options.lockoutMs ?? DEFAULT_LOCKOUT_MS;
  const now = options.now ?? Date.now;

  const entries = new Map<string, Entry>();

  function pruneIfExpired(key: string, entry: Entry, current: number): Entry | null {
    if (entry.blockedUntil > current) {
      return entry;
    }
    if (current - entry.windowStartedAt >= windowMs) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  return {
    isBlocked(key: string): boolean {
      const entry = entries.get(key);
      if (!entry) {
        return false;
      }
      const current = now();
      const alive = pruneIfExpired(key, entry, current);
      return alive !== null && alive.blockedUntil > current;
    },

    retryAfterSeconds(key: string): number {
      const entry = entries.get(key);
      if (!entry) {
        return 0;
      }
      const remaining = entry.blockedUntil - now();
      return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
    },

    recordFailure(key: string): void {
      const current = now();
      const existing = entries.get(key);
      const entry = existing ? pruneIfExpired(key, existing, current) : null;

      if (!entry) {
        entries.set(key, {
          failures: 1,
          windowStartedAt: current,
          blockedUntil: 0,
        });
        return;
      }

      entry.failures += 1;
      if (entry.failures >= maxFailures) {
        entry.blockedUntil = current + lockoutMs;
      }
    },

    reset(key: string): void {
      entries.delete(key);
    },
  };
}
