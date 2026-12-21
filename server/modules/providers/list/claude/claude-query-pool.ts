/**
 * Warm Claude SDK query connections kept between turns of one app session.
 *
 * Starting a Claude query costs the CLI startup, SDK initialization and MCP
 * discovery on every turn; a query is tied to one provider conversation, so
 * connections are pooled per app session instead of shared across sessions.
 *
 * Lifecycle:
 * - A connection is created busy for the turn that started it.
 * - After a clean turn (and after any background work finishes) it is parked
 *   idle for 8 hours; at most 5 pooled connections are kept, oldest idle
 *   evicted first.
 * - Aborts, failures, config changes and session disposal close the
 *   connection instead of parking it.
 *
 * Consumed by `claude-runtime.provider.ts` (`queryClaudeSDK`,
 * `disposeClaudeSession`, `stopAllClaudeQueries`), and its focused tests.
 */
export const CLAUDE_QUERY_IDLE_TTL_MS = 8 * 60 * 60_000;
export const CLAUDE_QUERY_MAX_POOLED_CONNECTIONS = 5;

export type ClaudePooledQuery = {
  /** Stable fingerprint of the launch configuration that created this query. */
  readonly signature: string;
  /** Stops the query and releases its process; must be idempotent. */
  close(): void | Promise<void>;
  /** False while an operation (e.g. a native side question) still owns the input. */
  canClose?(): boolean;
};

type PooledEntry<T extends ClaudePooledQuery> = {
  sessionId: string;
  value: T;
  busy: boolean;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

export type ClaudeQueryAcquireResult<T extends ClaudePooledQuery> = {
  value: T;
  reused: boolean;
  pooled: boolean;
};

/** One pool instance; exported for focused tests that use a short idle TTL. */
export class ClaudeQueryPool<T extends ClaudePooledQuery> {
  private readonly entries = new Map<string, PooledEntry<T>>();
  private disposed = false;

  constructor(private readonly options: {
    idleTtlMs?: number;
    maxConnections?: number;
  } = {}) {}

  private get idleTtlMs(): number {
    return this.options.idleTtlMs ?? CLAUDE_QUERY_IDLE_TTL_MS;
  }

  private get maxConnections(): number {
    return this.options.maxConnections ?? CLAUDE_QUERY_MAX_POOLED_CONNECTIONS;
  }

  private clearIdleTimer(entry: PooledEntry<T>): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private armIdleTimer(entry: PooledEntry<T>): void {
    this.clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (this.entries.get(entry.sessionId) !== entry || entry.busy) {
        return;
      }
      if (entry.value.canClose && !entry.value.canClose()) {
        this.armIdleTimer(entry);
        return;
      }
      this.entries.delete(entry.sessionId);
      void Promise.resolve(entry.value.close()).catch(() => undefined);
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private async evictIdleUntilWithinLimit(except?: PooledEntry<T>): Promise<void> {
    while (this.entries.size > this.maxConnections) {
      let oldest: PooledEntry<T> | undefined;
      for (const entry of this.entries.values()) {
        if (entry.busy || entry === except) {
          continue;
        }
        if (entry.value.canClose && !entry.value.canClose()) {
          continue;
        }
        if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
          oldest = entry;
        }
      }
      if (!oldest) {
        return;
      }
      this.entries.delete(oldest.sessionId);
      this.clearIdleTimer(oldest);
      await Promise.resolve(oldest.value.close()).catch(() => undefined);
    }
  }

  /** Reports the live connection for a session and whether it is busy, without claiming it. */
  peek(sessionId: string): { value: T; busy: boolean } | null {
    const entry = this.entries.get(sessionId);
    return entry ? { value: entry.value, busy: entry.busy } : null;
  }

  /**
   * Claims the session's connection. An idle connection with the same
   * signature is reused; any other existing connection is closed first.
   */
  async acquire(
    sessionId: string | null | undefined,
    signature: string,
    create: () => Promise<T> | T,
  ): Promise<ClaudeQueryAcquireResult<T>> {
    const key = typeof sessionId === 'string' && sessionId.trim() ? sessionId : null;
    const existing = key ? this.entries.get(key) : undefined;
    if (key && existing) {
      this.clearIdleTimer(existing);
      if (!existing.busy && existing.value.signature === signature) {
        existing.busy = true;
        existing.lastUsedAt = Date.now();
        return { value: existing.value, reused: true, pooled: true };
      }
      this.entries.delete(key);
      await Promise.resolve(existing.value.close()).catch(() => undefined);
    }

    const value = await create();
    if (!key || this.disposed) {
      return { value, reused: false, pooled: false };
    }
    const entry: PooledEntry<T> = {
      sessionId: key,
      value,
      busy: true,
      lastUsedAt: Date.now(),
      idleTimer: null,
    };
    this.entries.set(key, entry);
    await this.evictIdleUntilWithinLimit(entry);
    return { value, reused: false, pooled: true };
  }

  /** Parks a busy connection for the next turn of its session. */
  async park(sessionId: string, value: T): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.value !== value || this.disposed) {
      return;
    }
    if (entry.busy) {
      entry.busy = false;
    }
    entry.lastUsedAt = Date.now();
    this.armIdleTimer(entry);
    await this.evictIdleUntilWithinLimit(entry);
  }

  /** Removes one connection from the pool without closing it. */
  remove(sessionId: string, value?: T): void {
    const entry = this.entries.get(sessionId);
    if (!entry || (value && entry.value !== value)) {
      return;
    }
    this.entries.delete(sessionId);
    this.clearIdleTimer(entry);
  }

  /** Closes and drops the connection belonging to one app session. */
  async disposeSession(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      return;
    }
    this.entries.delete(sessionId);
    this.clearIdleTimer(entry);
    await Promise.resolve(entry.value.close()).catch(() => undefined);
  }

  /** Closes every connection and refuses further pooling (server shutdown). */
  async stopAll(): Promise<void> {
    this.disposed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      this.clearIdleTimer(entry);
    }
    await Promise.all(entries.map((entry) =>
      Promise.resolve(entry.value.close()).catch(() => undefined)));
  }

  /** Number of pooled connections; used by focused pool tests. */
  get size(): number {
    return this.entries.size;
  }
}
