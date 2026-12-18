import assert from 'node:assert/strict';
import test from 'node:test';

import { probeCliVersionAsync } from '@/shared/utils.js';

test('probeCliVersionAsync parses the version of a successful probe', async () => {
  const probe = await probeCliVersionAsync(process.execPath, ['-e', 'console.log("codex-cli 0.156.1")']);
  assert.deepEqual(probe, { installed: true, exitCode: 0, version: '0.156.1' });
});

test('probeCliVersionAsync reports a non-zero exit as installed with that code', async () => {
  const probe = await probeCliVersionAsync(process.execPath, ['-e', 'process.exitCode = 3']);
  assert.deepEqual(probe, { installed: true, exitCode: 3, version: null });
});

test('probeCliVersionAsync reports a missing command as not installed', async () => {
  const probe = await probeCliVersionAsync('/definitely-not-a-command-xyz');
  assert.equal(probe.installed, false);
  assert.equal(probe.exitCode, null);
  assert.equal(probe.version, null);
});

test('probeCliVersionAsync counts a timeout as installed with an unknown version', async () => {
  const probe = await probeCliVersionAsync(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 5000)'],
    100,
  );
  assert.deepEqual(probe, { installed: true, exitCode: null, version: null });
});
