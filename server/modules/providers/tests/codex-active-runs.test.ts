import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import {
  clearCodexActiveRun,
  recordCodexActiveRun,
  recoverOrphanedCodexRuns,
} from '@/modules/providers/list/codex/codex-active-runs.js';

let tempDir: string | null = null;
let statePath = '';

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-active-runs-'));
  statePath = path.join(tempDir, 'active-runs.json');
  process.env.CLOUDCLI_CODEX_ACTIVE_RUNS_PATH = statePath;
});

afterEach(async () => {
  delete process.env.CLOUDCLI_CODEX_ACTIVE_RUNS_PATH;
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

const readRuns = async () => JSON.parse(await readFile(statePath, 'utf8')).runs as Array<Record<string, unknown>>;

test('records, refreshes and clears one running turn per app session', async () => {
  recordCodexActiveRun({ appSessionId: 's1', threadId: 't1', turnId: 'turn-1', pid: 111, cwd: '/tmp' });
  recordCodexActiveRun({ appSessionId: 's2', threadId: 't2', turnId: 'turn-2', pid: 222, cwd: '/tmp' });
  recordCodexActiveRun({ appSessionId: 's1', threadId: 't1', turnId: 'turn-3', pid: 111, cwd: '/tmp' });

  const runs = await readRuns();
  assert.equal(runs.length, 2);
  const s1 = runs.find((run) => run.appSessionId === 's1');
  assert.equal(s1?.turnId, 'turn-3');
  assert.equal(s1?.pid, 111);
  assert.equal(s1?.status, 'running');
  assert.equal(s1?.ownerPid, process.pid);

  clearCodexActiveRun('s1');
  const remaining = await readRuns();
  assert.deepEqual(remaining.map((run) => run.appSessionId), ['s2']);
});

test('startup recovery stops an app-server pid whose owner is gone and keeps the turn as interrupted', async () => {
  recordCodexActiveRun({ appSessionId: 's1', threadId: 't1', turnId: 'turn-1', pid: 111, cwd: '/tmp' });
  const killed: number[] = [];

  const result = recoverOrphanedCodexRuns({
    isProcessAlive: (pid) => pid === 111,
    readProcessCommand: () => 'node /opt/codex/bin/codex app-server --listen stdio',
    killProcessTree: (pid) => killed.push(pid),
    now: () => 10_000,
  });

  assert.equal(result.reaped, 1);
  assert.deepEqual(killed, [111]);
  assert.equal(result.interrupted.length, 1);
  assert.equal(result.interrupted[0].status, 'interrupted');
  assert.equal(result.interrupted[0].threadId, 't1');
  assert.equal(result.interrupted[0].turnId, 'turn-1');
  assert.equal(result.interrupted[0].interruptedAt, 10_000);

  const runs = await readRuns();
  assert.equal(runs[0].status, 'interrupted');
  assert.equal(runs[0].reason, 'cloudcli-restarted');
});

test('a live owner or a pid that is not an app-server is left alone', async () => {
  await writeFile(statePath, JSON.stringify({
    version: 1,
    runs: [
      { appSessionId: 'live', threadId: 't1', turnId: 'turn-1', pid: 111, ownerPid: 777, cwd: '/tmp', startedAt: 1, status: 'running' },
      { appSessionId: 'recycled', threadId: 't2', turnId: 'turn-2', pid: 222, ownerPid: 999, cwd: '/tmp', startedAt: 2, status: 'running' },
    ],
  }), 'utf8');
  const killed: number[] = [];

  const result = recoverOrphanedCodexRuns({
    isProcessAlive: (pid) => pid === 777 || pid === 222,
    readProcessCommand: () => '/usr/bin/redis-server',
    killProcessTree: (pid) => killed.push(pid),
    now: () => 20_000,
  });

  assert.equal(result.reaped, 0);
  assert.deepEqual(killed, []);
  const runs = await readRuns();
  assert.equal(runs.find((run) => run.appSessionId === 'live')?.status, 'running');
  assert.equal(runs.find((run) => run.appSessionId === 'recycled')?.status, 'interrupted');
});

test('interrupted markers are kept for seven days and pruned afterwards', async () => {
  recordCodexActiveRun({ appSessionId: 's1', threadId: 't1', turnId: 'turn-1', pid: 111, cwd: '/tmp' });
  const day = 24 * 60 * 60_000;
  const now = 100 * day;
  const first = recoverOrphanedCodexRuns({
    isProcessAlive: () => false,
    readProcessCommand: () => null,
    now: () => now,
  });
  assert.equal(first.interrupted.length, 1);

  const kept = recoverOrphanedCodexRuns({
    isProcessAlive: () => false,
    readProcessCommand: () => null,
    now: () => now + 7 * day,
  });
  assert.equal(kept.interrupted.length, 1);

  const pruned = recoverOrphanedCodexRuns({
    isProcessAlive: () => false,
    readProcessCommand: () => null,
    now: () => now + 7 * day + 1,
  });
  assert.equal(pruned.interrupted.length, 0);
  assert.deepEqual(await readRuns(), []);
});

test('retention is bounded to the newest 100 records', async () => {
  for (let index = 0; index < 105; index += 1) {
    recordCodexActiveRun({
      appSessionId: `s-${index}`,
      threadId: `t-${index}`,
      turnId: `turn-${index}`,
      pid: 1000 + index,
      cwd: '/tmp',
    });
  }
  const runs = await readRuns();
  assert.equal(runs.length, 100);
  assert.equal(runs.some((run) => run.appSessionId === 's-0'), false);
  assert.equal(runs.some((run) => run.appSessionId === 's-104'), true);
});
