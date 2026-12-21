import type { CodexConfigOverrides } from '@/shared/codex-config.js';
import {
  CodexAppServerConnection,
  startCodexAppServerConnection,
} from '@/modules/providers/list/codex/codex-app-server.client.js';

/**
 * Warm `codex app-server` connections kept between turns of one app session.
 *
 * Starting an app-server costs the handshake (and the CLI's process startup)
 * on every turn; a thread belongs to one session, so the connection is pooled
 * per `(sessionId, config fingerprint)` rather than shared across sessions.
 * Sharing one process across sessions would multiplex reverse approval
 * requests, notifications and thread ids between unrelated chats for little
 * gain; per-session reuse already removes the cold start on every follow-up
 * turn while keeping routing one-to-one.
 *
 * Lifecycle:
 * - A lease is acquired for one run and is exclusive (`busy`).
 * - Released with `keepAlive` after a clean turn, it idles for 8 hours and
 *   is stopped if unreused; at most 5 pooled connections are kept, oldest
 *   idle evicted first.
 * - Released without `keepAlive` (abort, failure, dead child) or superseded by
 *   a new run for the same session, the process is stopped and removed.
 *
 * Consumed by `codex-runtime.provider.ts` (`queryCodex`, `disposeSession`),
 * the server shutdown hook (`stopAllCodexAppServerPoolConnections`), and its
 * focused tests.
 */
export const CODEX_APP_SERVER_IDLE_TTL_MS = 8 * 60 * 60_000;
export const CODEX_APP_SERVER_MAX_POOLED_CONNECTIONS = 5;

type PooledEntry = {
  key: string;
  sessionId: string;
  connection: CodexAppServerConnection;
  busy: boolean;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

/** A run's exclusive claim on a live connection. */
export type CodexAppServerLease = {
  connection: CodexAppServerConnection;
  /** Whether the connection came from the pool (no new process was started). */
  reused: boolean;
  /**
   * Returns the connection. `keepAlive: true` parks an alive connection for
   * the next turn of the same session; any other release stops it.
   */
  release(options?: { keepAlive?: boolean }): Promise<void>;
};

type StartConnection = (
  configOverrides?: CodexConfigOverrides | null,
  runtimeConfigOverrides?: CodexConfigOverrides | null,
) => Promise<CodexAppServerConnection>;

/** One pool instance; exported for focused tests that use a short idle TTL. */
export class CodexAppServerConnectionPool {
  private readonly entries = new Map<string, PooledEntry>();
  private disposed = false;

  constructor(private readonly options: {
    idleTtlMs?: number;
    maxConnections?: number;
    startConnection?: StartConnection;
  } = {}) {}

  private get idleTtlMs(): number {
    return this.options.idleTtlMs ?? CODEX_APP_SERVER_IDLE_TTL_MS;
  }

  private get maxConnections(): number {
    return this.options.maxConnections ?? CODEX_APP_SERVER_MAX_POOLED_CONNECTIONS;
  }

  private get startConnection(): StartConnection {
    return this.options.startConnection ?? startCodexAppServerConnection;
  }

  private keyFor(
    sessionId: string,
    configOverrides?: CodexConfigOverrides | null,
    runtimeConfigOverrides?: CodexConfigOverrides | null,
  ): string {
    return JSON.stringify([sessionId, configOverrides ?? null, runtimeConfigOverrides ?? null]);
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
      if (this.entries.get(entry.key) !== entry || entry.busy) {
        return;
      }
      this.entries.delete(entry.key);
      void entry.connection.stop().catch(() => undefined);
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
      this.entries.delete(oldest.key);
      this.clearIdleTimer(oldest);
      await oldest.connection.stop().catch(() => undefined);
    }
  }

  /**
   * Claims a connection for one run. An idle live connection for the same
   * session and config is reused; a busy one is stopped first (the newest
   * turn supersedes the old background work, matching the composer's
   * "Send now stops the background work" contract).
   */
  async acquire(input: {
    sessionId?: string | null;
    configOverrides?: CodexConfigOverrides | null;
    runtimeConfigOverrides?: CodexConfigOverrides | null;
  }): Promise<CodexAppServerLease> {
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim()
      ? input.sessionId
      : null;

    if (!sessionId || this.disposed) {
      const connection = await this.startConnection(input.configOverrides, input.runtimeConfigOverrides);
      let released = false;
      return {
        connection,
        reused: false,
        release: async (options) => {
          if (released) {
            return;
          }
          released = true;
          if (sessionId && options?.keepAlive && connection.isAlive && !this.disposed) {
            const entry: PooledEntry = {
              key: this.keyFor(sessionId, input.configOverrides, input.runtimeConfigOverrides),
              sessionId,
              connection,
              busy: false,
              lastUsedAt: Date.now(),
              idleTimer: null,
            };
            this.entries.set(entry.key, entry);
            this.armIdleTimer(entry);
            await this.evictIdleUntilWithinLimit(entry);
          } else {
            await connection.stop();
          }
        },
      };
    }

    const key = this.keyFor(sessionId, input.configOverrides, input.runtimeConfigOverrides);
    const existing = this.entries.get(key);
    if (existing) {
      this.clearIdleTimer(existing);
      if (existing.connection.isAlive && !existing.busy) {
        existing.busy = true;
        existing.lastUsedAt = Date.now();
        return this.leaseForEntry(existing, true);
      }
      this.entries.delete(key);
      await existing.connection.stop().catch(() => undefined);
    }

    const connection = await this.startConnection(input.configOverrides, input.runtimeConfigOverrides);
    if (this.disposed) {
      await connection.stop().catch(() => undefined);
      let released = false;
      return {
        connection,
        reused: false,
        release: async () => {
          if (!released) {
            released = true;
            await connection.stop();
          }
        },
      };
    }
    const entry: PooledEntry = {
      key,
      sessionId,
      connection,
      busy: true,
      lastUsedAt: Date.now(),
      idleTimer: null,
    };
    this.entries.set(key, entry);
    await this.evictIdleUntilWithinLimit(entry);
    return this.leaseForEntry(entry, false);
  }

  private leaseForEntry(entry: PooledEntry, reused: boolean): CodexAppServerLease {
    let released = false;
    return {
      connection: entry.connection,
      reused,
      release: async (options) => {
        if (released) {
          return;
        }
        released = true;
        if (this.entries.get(entry.key) !== entry) {
          await entry.connection.stop().catch(() => undefined);
          return;
        }
        if (options?.keepAlive && entry.connection.isAlive && !this.disposed) {
          entry.busy = false;
          entry.lastUsedAt = Date.now();
          this.armIdleTimer(entry);
          await this.evictIdleUntilWithinLimit(entry);
          return;
        }
        this.entries.delete(entry.key);
        this.clearIdleTimer(entry);
        await entry.connection.stop();
      },
    };
  }

  /** Stops warm or active connections belonging to one app session. */
  async disposeSession(sessionId: string): Promise<void> {
    const matching: PooledEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) {
        matching.push(entry);
      }
    }
    for (const entry of matching) {
      this.entries.delete(entry.key);
      this.clearIdleTimer(entry);
    }
    await Promise.all(matching.map((entry) => entry.connection.stop().catch(() => undefined)));
  }

  /** Stops every connection and refuses further pooling (server shutdown). */
  async stopAll(): Promise<void> {
    this.disposed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      this.clearIdleTimer(entry);
    }
    await Promise.all(entries.map((entry) => entry.connection.stop().catch(() => undefined)));
  }

  /** Number of pooled connections; used by focused pool tests. */
  get size(): number {
    return this.entries.size;
  }
}

/** Process-wide app-server connection pool; no session key means one-shot. */
export const codexAppServerPool = new CodexAppServerConnectionPool();

/**
 * Stops every warm/held Codex app-server connection. Used by the server
 * entrypoint's shutdown hook, through the providers barrel, so a normal server
 * stop does not leave pooled children behind.
 */
export async function stopAllCodexAppServerPoolConnections(): Promise<void> {
  await codexAppServerPool.stopAll();
}
