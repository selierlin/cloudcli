import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { killCodexProcessTreeByPid } from '@/modules/providers/list/codex/codex-app-server.client.js';

/**
 * Persisted record of a Codex turn running in an app-server process.
 *
 * Written when `turn/start` answers and updated with the turn id, so a
 * CloudCLI process that dies without running its cleanup (SIGKILL, crash,
 * power loss) can be recovered on the next startup:
 * - the recorded app-server pid (and its descendants) is stopped, and
 * - the thread/turn identity is retained as `interrupted` rather than lost,
 *   so the next turn on the session clears the marker and the transcript can
 *   still be resumed from the provider-native thread id.
 *
 * The file lives next to the local server marker
 * (`~/.cloudcli/codex-active-runs.json`) and is overridable through
 * `CLOUDCLI_CODEX_ACTIVE_RUNS_PATH` for test isolation.
 *
 * Consumed by `codex-runtime.provider.ts` (record/clear for each run) and
 * `recoverOrphanedCodexRuns` at server startup, through the providers barrel.
 */
export type CodexActiveRunRecord = {
  appSessionId: string;
  threadId: string | null;
  turnId: string | null;
  pid: number;
  ownerPid: number;
  cwd: string;
  startedAt: number;
  status?: 'running' | 'interrupted';
  interruptedAt?: number;
  reason?: string;
};

type CodexActiveRunsFile = {
  version: 1;
  runs: CodexActiveRunRecord[];
};

const DEFAULT_ACTIVE_RUNS_PATH = path.join(os.homedir(), '.cloudcli', 'codex-active-runs.json');
const MAX_RETAINED_RUNS = 100;
const INTERRUPTED_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** Path of the persisted active-run records; env override is test-only. */
export function resolveCodexActiveRunsPath(): string {
  const override = process.env.CLOUDCLI_CODEX_ACTIVE_RUNS_PATH?.trim();
  return override || DEFAULT_ACTIVE_RUNS_PATH;
}

function readState(filePath: string): CodexActiveRunsFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<CodexActiveRunsFile>;
    const runs = Array.isArray(parsed.runs)
      ? parsed.runs.filter((entry): entry is CodexActiveRunRecord =>
        Boolean(entry)
        && typeof entry.appSessionId === 'string'
        && typeof entry.pid === 'number'
        && typeof entry.ownerPid === 'number')
      : [];
    return { version: 1, runs };
  } catch {
    return { version: 1, runs: [] };
  }
}

function writeState(filePath: string, runs: CodexActiveRunRecord[]): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const sorted = [...runs]
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-MAX_RETAINED_RUNS);
    const payload: CodexActiveRunsFile = { version: 1, runs: sorted };
    const tempPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    console.warn('[Codex] Could not persist active run state:', error instanceof Error ? error.message : error);
  }
}

/** Records (or refreshes) the running turn for one app session. */
export function recordCodexActiveRun(input: {
  appSessionId: string;
  threadId: string | null;
  turnId: string | null;
  pid: number;
  cwd: string;
}): void {
  if (!input.appSessionId || !Number.isInteger(input.pid) || input.pid <= 0) {
    return;
  }
  const filePath = resolveCodexActiveRunsPath();
  const state = readState(filePath);
  const existing = state.runs.find((entry) => entry.appSessionId === input.appSessionId);
  const record: CodexActiveRunRecord = {
    appSessionId: input.appSessionId,
    threadId: input.threadId,
    turnId: input.turnId,
    pid: input.pid,
    ownerPid: process.pid,
    cwd: input.cwd,
    startedAt: existing?.startedAt ?? Date.now(),
    status: 'running',
  };
  writeState(filePath, [
    ...state.runs.filter((entry) => entry.appSessionId !== input.appSessionId),
    record,
  ]);
}

/** Removes the running/interrupted marker once a turn ends or a new one starts. */
export function clearCodexActiveRun(appSessionId: string): void {
  if (!appSessionId) {
    return;
  }
  const filePath = resolveCodexActiveRunsPath();
  const state = readState(filePath);
  const remaining = state.runs.filter((entry) => entry.appSessionId !== appSessionId);
  if (remaining.length !== state.runs.length) {
    writeState(filePath, remaining);
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readProcessCommand(pid: number): string | null {
  if (process.platform === 'win32') {
    return null;
  }
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim();
  } catch {
    return null;
  }
}

export type CodexOrphanRecoveryOptions = {
  statePath?: string;
  isProcessAlive?: (pid: number) => boolean;
  readProcessCommand?: (pid: number) => string | null;
  killProcessTree?: (pid: number) => void;
  now?: () => number;
};

export type CodexOrphanRecoveryResult = {
  /** Orphaned app-server process trees that were stopped. */
  reaped: number;
  /** Turns whose state was kept as interrupted for the next resume. */
  interrupted: CodexActiveRunRecord[];
};

/**
 * Startup recovery for app-server processes a dead CloudCLI process left
 * behind.
 *
 * A process is only stopped when its recorded owner is gone, the pid is still
 * alive, and its command line still looks like a Codex app-server; anything
 * else is treated as a recycled pid and left alone. The turn's thread/turn ids
 * are kept in the state file as `interrupted` (bounded and pruned after 7
 * days) so the transcript identity is not lost.
 *
 * Used by the server entrypoint at startup, through the providers barrel.
 */
export function recoverOrphanedCodexRuns(
  options: CodexOrphanRecoveryOptions = {},
): CodexOrphanRecoveryResult {
  const filePath = options.statePath ?? resolveCodexActiveRunsPath();
  const alive = options.isProcessAlive ?? isProcessAlive;
  const commandOf = options.readProcessCommand ?? readProcessCommand;
  const killTree = options.killProcessTree ?? ((pid: number) => killCodexProcessTreeByPid(pid, 'SIGKILL'));
  const now = options.now ?? Date.now;
  const state = readState(filePath);
  const nowMs = now();
  let reaped = 0;
  let changed = false;
  const interrupted: CodexActiveRunRecord[] = [];
  const nextRuns: CodexActiveRunRecord[] = [];

  for (const record of state.runs) {
    if (record.status === 'interrupted') {
      const interruptedAt = record.interruptedAt ?? record.startedAt;
      if (nowMs - interruptedAt <= INTERRUPTED_RETENTION_MS) {
        nextRuns.push(record);
        interrupted.push(record);
      } else {
        changed = true;
      }
      continue;
    }

    // Another live CloudCLI instance still owns this app-server.
    if (alive(record.ownerPid)) {
      nextRuns.push(record);
      continue;
    }

    if (alive(record.pid)) {
      const command = commandOf(record.pid);
      if (command && /\bapp-server\b/.test(command)) {
        try {
          killTree(record.pid);
          reaped += 1;
        } catch {
          // Already gone by the time the signal went out.
        }
      }
    }

    const marked: CodexActiveRunRecord = {
      ...record,
      status: 'interrupted',
      interruptedAt: nowMs,
      reason: 'cloudcli-restarted',
    };
    nextRuns.push(marked);
    interrupted.push(marked);
    changed = true;
  }

  if (changed) {
    writeState(filePath, nextRuns);
  }
  return { reaped, interrupted };
}
