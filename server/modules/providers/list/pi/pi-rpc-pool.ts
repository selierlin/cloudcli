import type { PiRpcConnection } from '@/modules/providers/list/pi/pi-rpc-connection.js';

/**
 * Warm `pi --mode rpc` processes kept between turns of one app session.
 *
 * A one-shot `pi -p` run pays the CLI startup, model/auth resolution, MCP
 * discovery and skill loading on every turn, and can only be steered by
 * killing it. An RPC process holds one conversation open, so it is pooled per
 * app session: the next turn of the same session writes another `prompt` into
 * the same stdin instead of starting over.
 *
 * Lifecycle:
 * - A lease is acquired for one turn and is exclusive (`busy`).
 * - Released with `keepAlive` after a clean turn, the process idles for 8 hours
 *   and is stopped if unreused; at most 5 pooled processes are kept, oldest
 *   idle evicted first.
 * - Released without `keepAlive` (abort, failure, dead child) or superseded by
 *   a turn whose launch signature differs, the process is stopped and removed.
 *
 * Consumed by `pi-runtime.provider.ts` (`run`, `disposeSession`, and the server
 * shutdown hook), and its focused tests.
 */
export const PI_RPC_IDLE_TTL_MS = 8 * 60 * 60_000;
export const PI_RPC_MAX_POOLED_CONNECTIONS = 5;

/** One pooled process: the transport plus the turn-level bookkeeping the runtime needs. */
export type PiPooledConnection = {
  /**
   * Fingerprint of the launch configuration. It deliberately excludes the
   * resume target: a live process *is* this app session's conversation, and a
   * genuine rewind disposes it instead of relaunching on another transcript.
   */
  signature: string;
  readonly rpc: PiRpcConnection;
  /** Working directory the process was spawned in; attachment paths resolve against it. */
  readonly cwd: string;
  /** Provider-native session id as Pi reports it (`get_state.sessionId`). */
  providerSessionId: string | null;
  close(): Promise<void>;
};

type PooledEntry = {
  sessionId: string;
  connection: PiPooledConnection;
  busy: boolean;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

/** A turn's exclusive claim on a live process. */
export type PiRpcLease = {
  connection: PiPooledConnection;
  /** Whether the process came from the pool (no new one was started). */
  reused: boolean;
  /**
   * Returns the process. `keepAlive: true` parks an alive one for the next turn
   * of the same session; any other release stops it.
   */
  release(options?: { keepAlive?: boolean }): Promise<void>;
};

/** One pool instance; exported for focused tests that use a short idle TTL. */
export class PiRpcConnectionPool {
  private readonly entries = new Map<string, PooledEntry>();
  private disposed = false;

  constructor(private readonly options: {
    idleTtlMs?: number;
    maxConnections?: number;
  } = {}) {}

  private get idleTtlMs(): number {
    return this.options.idleTtlMs ?? PI_RPC_IDLE_TTL_MS;
  }

  private get maxConnections(): number {
    return this.options.maxConnections ?? PI_RPC_MAX_POOLED_CONNECTIONS;
  }

  private clearIdleTimer(entry: PooledEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private armIdleTimer(entry: PooledEntry): void {
    this.clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (this.entries.get(entry.sessionId) !== entry || entry.busy) {
        return;
      }
      this.entries.delete(entry.sessionId);
      void entry.connection.close().catch(() => undefined);
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private async evictIdleUntilWithinLimit(except?: PooledEntry): Promise<void> {
    while (this.entries.size > this.maxConnections) {
      let oldest: PooledEntry | undefined;
      for (const entry of this.entries.values()) {
        if (entry.busy || entry === except) {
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
      await oldest.connection.close().catch(() => undefined);
    }
  }

  /**
   * Claims the session's process. An idle process with the same signature is
   * reused; any other existing one is stopped first, because its model, effort
   * or permission mode is what the next turn must not inherit.
   */
  async acquire(
    sessionId: string | null | undefined,
    signature: string,
    create: () => Promise<PiPooledConnection> | PiPooledConnection,
  ): Promise<PiRpcLease> {
    const key = typeof sessionId === 'string' && sessionId.trim() ? sessionId : null;
    if (!key || this.disposed) {
      return this.oneShotLease(await create());
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.clearIdleTimer(existing);
      if (!existing.busy && existing.connection.signature === signature && existing.connection.rpc.alive) {
        existing.busy = true;
        existing.lastUsedAt = Date.now();
        return this.leaseForEntry(existing, true);
      }
      this.entries.delete(key);
      await existing.connection.close().catch(() => undefined);
    }

    const connection = await create();
    if (this.disposed) {
      return this.oneShotLease(connection);
    }
    const entry: PooledEntry = {
      sessionId: key,
      connection,
      busy: true,
      lastUsedAt: Date.now(),
      idleTimer: null,
    };
    this.entries.set(key, entry);
    await this.evictIdleUntilWithinLimit(entry);
    return this.leaseForEntry(entry, false);
  }

  private oneShotLease(connection: PiPooledConnection): PiRpcLease {
    let released = false;
    return {
      connection,
      reused: false,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        await connection.close().catch(() => undefined);
      },
    };
  }

  private leaseForEntry(entry: PooledEntry, reused: boolean): PiRpcLease {
    let released = false;
    return {
      connection: entry.connection,
      reused,
      release: async (options) => {
        if (released) {
          return;
        }
        released = true;
        if (this.entries.get(entry.sessionId) !== entry) {
          await entry.connection.close().catch(() => undefined);
          return;
        }
        if (options?.keepAlive && entry.connection.rpc.alive && !this.disposed) {
          entry.busy = false;
          entry.lastUsedAt = Date.now();
          this.armIdleTimer(entry);
          await this.evictIdleUntilWithinLimit(entry);
          return;
        }
        this.entries.delete(entry.sessionId);
        this.clearIdleTimer(entry);
        await entry.connection.close().catch(() => undefined);
      },
    };
  }

  /** Reports the live process for a session, if any, without claiming it. */
  peek(sessionId: string): PiPooledConnection | null {
    return this.entries.get(sessionId)?.connection ?? null;
  }

  /** Stops the warm or active process belonging to one app session. */
  async disposeSession(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      return;
    }
    this.entries.delete(sessionId);
    this.clearIdleTimer(entry);
    await entry.connection.close().catch(() => undefined);
  }

  /** Stops every process and refuses further pooling (server shutdown). */
  async stopAll(): Promise<void> {
    this.disposed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      this.clearIdleTimer(entry);
    }
    await Promise.all(entries.map((entry) => entry.connection.close().catch(() => undefined)));
  }

  /** Number of pooled processes; used by focused pool tests. */
  get size(): number {
    return this.entries.size;
  }
}
