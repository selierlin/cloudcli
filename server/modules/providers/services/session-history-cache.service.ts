import fsp from 'node:fs/promises';

import type { FetchHistoryResult } from '@/shared/types.js';

/**
 * Full-transcript cache for session history reads.
 *
 * Every provider history reader materializes the complete normalized
 * transcript and then slices out the requested page, so serving a 20-row page
 * of a large session re-read and re-parsed the whole transcript file on every
 * request — opening a session, each older page while scrolling up, and every
 * post-turn refresh. For a multi-megabyte JSONL that is most of a second of
 * CPU per request.
 *
 * Entries are keyed by app session id and validated with one `stat` per
 * request against the transcript file's identity (path + mtime + size), so
 * only the first read after the file changes pays the parse. Anything that
 * rewrites history (a new turn, an edit, a rewind, a fork) touches the file
 * and invalidates naturally.
 *
 * One thing the file cannot tell: whether the CLI process behind the session
 * is still running. Claude's history reader answers a background agent's
 * status from that, so a session's entry is also dropped explicitly when its
 * process starts or ends (`invalidate`) — otherwise a page read while the
 * process was up would keep reporting `running` after it had gone, until the
 * next row happened to land in the file.
 *
 * Only history readers that read `jsonl_path` itself may use this cache —
 * callers pass `transcriptPath: null` for providers whose messages live
 * elsewhere (Cursor's store.db, OpenCode's shared SQLite), which bypasses
 * caching entirely.
 */

type CacheEntry = {
  transcriptPath: string;
  mtimeMs: number;
  /** File size in bytes; used only to validate the stat, never as the entry's cost. */
  size: number;
  /** Estimated bytes this entry keeps alive on the heap; this is its eviction cost. */
  retainedBytes: number;
  full: FetchHistoryResult;
};

type GetFullHistoryArgs = {
  sessionId: string;
  /** Path of the file the provider's history reader actually parses, or null to bypass. */
  transcriptPath: string | null | undefined;
  /** Loads the complete transcript (`limit: null, offset: 0`) from the provider. */
  loadFull: () => Promise<FetchHistoryResult>;
};

/**
 * One row's object graph, plus a fixed allowance for the row object itself and
 * the arrays around it.
 */
const ROW_OVERHEAD_BYTES = 256;

/**
 * Rough upper bound on what one JSON value keeps alive.
 *
 * V8 stores a string as one or two bytes per character, so `length * 2` never
 * under-counts; objects and arrays add their own headers. This is deliberately
 * an estimate — the alternative is serializing megabytes per row just to weigh
 * them — but it is measured from the retained payload rather than the source
 * file, whose size-to-heap ratio ranged from 0.9× to 5.3× across P0 samples.
 */
function retainedBytesOf(value: unknown): number {
  if (typeof value === 'string') return value.length * 2;
  if (Array.isArray(value)) {
    let total = 8;
    for (const item of value) total += retainedBytesOf(item);
    return total;
  }
  if (value && typeof value === 'object') {
    let total = 16;
    for (const item of Object.values(value as Record<string, unknown>)) {
      total += retainedBytesOf(item);
    }
    return total;
  }
  return 8;
}

function estimateRetainedBytes(full: FetchHistoryResult): number {
  let total = 0;
  for (const message of full.messages) {
    total += ROW_OVERHEAD_BYTES + retainedBytesOf(message);
  }
  return total;
}

/**
 * Budgets are estimates of retained heap. The newest entry is always retained
 * even when it alone exceeds the total budget — evicting it would just re-parse
 * the same file on the next request — except for an entry over the per-entry
 * cap, which is not kept at all: one huge session must not pin the heap.
 */
const MAX_CACHED_HISTORY_BYTES = 512 * 1024 * 1024;
const MAX_CACHED_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;

export function createSessionHistoryCache(
  maxTotalRetainedBytes = MAX_CACHED_HISTORY_BYTES,
  maxEntries = MAX_CACHE_ENTRIES,
  maxEntryRetainedBytes = MAX_CACHED_ENTRY_BYTES,
) {
  const entries = new Map<string, CacheEntry>();
  const pendingLoads = new Map<string, Promise<FetchHistoryResult>>();

  function evictOverBudget(): void {
    let totalBytes = 0;
    for (const entry of entries.values()) {
      totalBytes += entry.retainedBytes;
    }
    for (const key of entries.keys()) {
      if (entries.size <= 1 || (totalBytes <= maxTotalRetainedBytes && entries.size <= maxEntries)) {
        break;
      }
      totalBytes -= entries.get(key)!.retainedBytes;
      entries.delete(key);
    }
  }

  return {
    /**
     * Returns the session's full transcript through the cache, or null when
     * the session is not cacheable (no transcript path, or the file cannot be
     * stat'ed) — the caller then falls back to a plain provider read.
     */
    async getFullHistory({ sessionId, transcriptPath, loadFull }: GetFullHistoryArgs): Promise<FetchHistoryResult | null> {
      if (!transcriptPath) {
        return null;
      }

      let stat;
      try {
        stat = await fsp.stat(transcriptPath);
      } catch {
        entries.delete(sessionId);
        return null;
      }
      if (!stat.isFile()) {
        entries.delete(sessionId);
        return null;
      }

      const cached = entries.get(sessionId);
      if (
        cached
        && cached.transcriptPath === transcriptPath
        && cached.mtimeMs === stat.mtimeMs
        && cached.size === stat.size
      ) {
        // Re-insert to mark as most recently used.
        entries.delete(sessionId);
        entries.set(sessionId, cached);
        return cached.full;
      }

      // Concurrent requests for the same session share one parse. The file may
      // gain rows while the load runs; the pre-load stat is what the entry is
      // keyed by, so the next request would see a changed stat and re-read.
      const pending = pendingLoads.get(sessionId);
      if (pending) {
        return pending;
      }

      const load = loadFull().then((full) => {
        entries.delete(sessionId);
        const retainedBytes = estimateRetainedBytes(full);
        // Over the per-entry cap: serve the read but keep nothing, so the next
        // request re-parses instead of the process holding this session forever.
        if (retainedBytes > maxEntryRetainedBytes) {
          return full;
        }
        entries.set(sessionId, {
          transcriptPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          retainedBytes,
          full,
        });
        evictOverBudget();
        return full;
      });
      pendingLoads.set(sessionId, load);
      try {
        return await load;
      } finally {
        pendingLoads.delete(sessionId);
      }
    },

    /** Forgets a session's entry so the next read re-parses its transcript. */
    invalidate(sessionId: string): void {
      entries.delete(sessionId);
    },
  };
}

export const sessionHistoryCache = createSessionHistoryCache();
