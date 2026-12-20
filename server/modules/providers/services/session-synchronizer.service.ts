import path from 'node:path';
import { access } from 'node:fs/promises';

import { scanStateDb, sessionsDb } from '@/modules/database/index.js';
import { isDshScratchDirectoryName } from '@/modules/providers/list/dsh/dsh-session-path.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { removeDirectoryBesideTranscript } from '@/shared/utils.js';
import type { LLMProvider } from '@/shared/types.js';

type SessionSynchronizeResult = {
  processedByProvider: Record<LLMProvider, number>;
  /** Indexed sessions dropped because their transcript file no longer exists. */
  prunedOrphans: number;
  failures: string[];
};

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
};

/**
 * Removes indexed sessions whose transcript file has disappeared from disk.
 *
 * Nothing else deletes these rows: the synchronizers only ever upsert, and the
 * watcher reacts to `add`/`change` but not `unlink`. A transcript removed by
 * hand — or written by a test run that pointed at the real `~/.claude` — left a
 * permanent sidebar entry that opened an empty "Untitled" session.
 *
 * A row is only dropped when its *containing directory* still exists. That
 * keeps an unmounted or not-yet-created home from being read as "every
 * transcript was deleted" and wiping the whole index.
 *
 * The one exception is a row pointing into fork scratch space (`.../.tmp-<uuid>`):
 * a successful fork renames that directory onto its final name, so the
 * directory is legitimately gone and the row can never be satisfied. Those rows
 * also cannot be reached by a rescan, because the directory the indexer would
 * have to read no longer exists.
 *
 * Dropping the row is not enough on providers that keep a sibling `<id>/`
 * directory (Claude's subagent transcripts and tool output, WorkBuddy's tool
 * output): the transcript is already gone, so that folder is unreachable once
 * the row goes, and it is exactly what accumulates one copy per deleted session.
 * It is reclaimed in the same pass.
 */
const pruneOrphanedSessions = async (): Promise<number> => {
  const knownDirectoryExists = new Map<string, boolean>();
  let pruned = 0;

  for (const { session_id: sessionId, jsonl_path: jsonlPath } of sessionsDb.getSessionsWithTranscriptPath()) {
    if (await pathExists(jsonlPath)) {
      continue;
    }

    const directory = path.dirname(jsonlPath);
    let directoryExists = knownDirectoryExists.get(directory);
    if (directoryExists === undefined) {
      directoryExists = await pathExists(directory);
      knownDirectoryExists.set(directory, directoryExists);
    }

    if (!directoryExists && !isDshScratchDirectoryName(path.basename(directory))) {
      continue;
    }

    if (sessionsDb.deleteSessionById(sessionId)) {
      await removeDirectoryBesideTranscript(jsonlPath);
      pruned += 1;
    }
  }

  return pruned;
};

/**
 * The scan that every `synchronizeSessions()` caller shares while it runs.
 *
 * Opening the UI fires `/api/projects` and `/api/projects/archived` at once,
 * and each used to start its own full provider scan from the same
 * `last_scanned_at` cursor: identical work over identical transcripts,
 * contending for the same synchronous SQLite writes and doubling how long the
 * sidebar sits on its loading screen. Callers that arrive while a scan is
 * already running now await that scan instead of starting another.
 */
let inFlightSynchronization: Promise<SessionSynchronizeResult> | null = null;

/**
 * Runs all provider synchronizers and updates scan_state.last_scanned_at.
 */
async function runSessionSynchronization(): Promise<SessionSynchronizeResult> {
  const lastScanAt = scanStateDb.getLastScannedAt();
  const scanBoundary = new Date();
  const processedByProvider: Record<LLMProvider, number> = {
    claude: 0,
    codex: 0,
    cursor: 0,
    opencode: 0,
    dsh: 0,
    workbuddy: 0,
    pi: 0,
    zcode: 0,
    omp: 0,
    openclaw: 0,
    traecli: 0,
    antigravity: 0,
  };
  const failures: string[] = [];

  const results = await Promise.allSettled(
    providerRegistry.listProviders().map(async (provider) => ({
      provider: provider.id,
      processed: await provider.sessionSynchronizer.synchronize(lastScanAt ?? undefined),
    }))
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      processedByProvider[result.value.provider] = result.value.processed;
      continue;
    }

    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
    failures.push(reason);
  }

  // Pruning is skipped after a partial sync: a provider that just failed may
  // not have re-indexed transcripts it would otherwise have re-created.
  const prunedOrphans = failures.length === 0 ? await pruneOrphanedSessions() : 0;

  if (failures.length === 0) {
    scanStateDb.updateLastScannedAt(scanBoundary);
  } else {
    console.warn(
      `[Sessions] Skipping scan_state cursor advance because ${failures.length} provider sync(s) failed.`,
    );
  }

  return {
    processedByProvider,
    prunedOrphans,
    failures,
  };
}

/**
 * Orchestrates provider-specific session indexers and indexed-session lifecycle operations.
 */
export const sessionSynchronizerService = {
  /**
   * Scans every provider for new or changed sessions, coalescing concurrent
   * callers onto a single scan.
   */
  async synchronizeSessions(): Promise<SessionSynchronizeResult> {
    if (inFlightSynchronization) {
      return inFlightSynchronization;
    }

    inFlightSynchronization = runSessionSynchronization().finally(() => {
      inFlightSynchronization = null;
    });

    return inFlightSynchronization;
  },

  /**
   * Indexes one provider artifact file without running a full provider rescan.
   *
   * `contentChanged` is the provider's answer to "did the conversation move on,
   * or did only the file's metadata change?" — true when the transcript content
   * advanced, false when it was a metadata-only touch or there was no baseline,
   * and null when the provider cannot tell (its synchronizer has no
   * content-level signal). The watcher treats null as content, so a provider
   * that cannot tell behaves exactly as it did before the signal existed.
   */
  async synchronizeProviderFile(
    provider: LLMProvider,
    filePath: string
  ): Promise<{
    provider: LLMProvider;
    indexed: boolean;
    sessionId: string | null;
    contentChanged: boolean | null;
  }> {
    const synchronizer = providerRegistry.resolveProvider(provider).sessionSynchronizer;

    const detailed = await synchronizer.synchronizeFileDetailed?.(filePath);
    if (detailed) {
      return {
        provider,
        indexed: Boolean(detailed.sessionId),
        sessionId: detailed.sessionId,
        contentChanged: detailed.contentChanged,
      };
    }

    const sessionId = await synchronizer.synchronizeFile(filePath);
    return { provider, indexed: Boolean(sessionId), sessionId, contentChanged: null };
  },
};
