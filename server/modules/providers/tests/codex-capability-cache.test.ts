import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CODEX_CAPABILITY_MAX_ENTRIES,
  CODEX_CAPABILITY_RETRY_INTERVAL_MS,
  createCodexCapabilityProbeCache,
  isCodexUnsupportedMethodError,
} from '@/modules/providers/list/codex/codex-capability-cache.js';
import { AppError } from '@/shared/utils.js';

const method = 'thread/backgroundTerminals/terminate';

const rpcError = (rpcCode: number, message: string) =>
  new AppError(message, {
    code: 'CODEX_APP_SERVER_ERROR',
    statusCode: 502,
    details: { method, rpcCode },
  });

test('classifies method-not-found and unknown-variant refusals as unsupported', () => {
  assert.equal(isCodexUnsupportedMethodError(rpcError(-32601, 'Method not found')), true);
  assert.equal(isCodexUnsupportedMethodError(rpcError(-32600, 'unknown variant `backgroundTerminals/terminate`')), true);
  assert.equal(isCodexUnsupportedMethodError(rpcError(-32600, 'invalid params')), false);
  assert.equal(isCodexUnsupportedMethodError(rpcError(-32000, 'internal error')), false);
  assert.equal(isCodexUnsupportedMethodError(new Error('Method not found')), false);
});

test('remembers unsupported methods for the retry window, then probes again', () => {
  let now = 1_000;
  const cache = createCodexCapabilityProbeCache({ now: () => now });

  assert.equal(cache.shouldProbe('codex/1.0', method), true);
  cache.rememberUnsupported('codex/1.0', method);
  assert.equal(cache.shouldProbe('codex/1.0', method), false);

  now += CODEX_CAPABILITY_RETRY_INTERVAL_MS - 1;
  assert.equal(cache.shouldProbe('codex/1.0', method), false);
  now += 1;
  assert.equal(cache.shouldProbe('codex/1.0', method), true);

  // The retry was consumed; the next probe is allowed until it is refused again.
  assert.equal(cache.shouldProbe('codex/1.0', method), true);
});

test('supported methods stay probed and keys are scoped by user agent and method', () => {
  const cache = createCodexCapabilityProbeCache();

  cache.rememberUnsupported('codex/1.0', method);
  cache.rememberSupported('codex/2.0', method);

  assert.equal(cache.shouldProbe('codex/1.0', method), false);
  assert.equal(cache.shouldProbe('codex/2.0', method), true);
  assert.equal(cache.shouldProbe('codex/1.0', 'thread/backgroundTerminals/list'), true);
  // A null user agent gets its own key instead of sharing a real build's entry.
  assert.equal(cache.shouldProbe(null, method), true);
  cache.rememberUnsupported(null, method);
  assert.equal(cache.shouldProbe(null, method), false);
  assert.equal(cache.shouldProbe('codex/1.0', method), false);
});

test('cache entries are bounded by evicting the oldest', () => {
  const cache = createCodexCapabilityProbeCache({ maxEntries: 2, now: () => 0 });
  cache.rememberUnsupported('u1', method);
  cache.rememberUnsupported('u2', method);
  cache.rememberUnsupported('u3', method);

  assert.equal(cache.shouldProbe('u1', method), true, 'the oldest entry was evicted');
  assert.equal(cache.shouldProbe('u2', method), false);
  assert.equal(cache.shouldProbe('u3', method), false);
  assert.ok(CODEX_CAPABILITY_MAX_ENTRIES >= 2);
});

test('clear drops both supported and unsupported entries', () => {
  const cache = createCodexCapabilityProbeCache();
  cache.rememberUnsupported('codex/1.0', method);
  cache.rememberSupported('codex/2.0', method);
  cache.clear();

  assert.equal(cache.shouldProbe('codex/1.0', method), true);
  assert.equal(cache.shouldProbe('codex/2.0', method), true);
});
