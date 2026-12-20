/**
 * The unknown-shape sink behind the decode boundaries.
 *
 * A provider upgrade may start emitting a frame this build does not render.
 * The run must absorb it, but the mismatch has to stay visible: one warning per
 * provider+shape, a counter for every occurrence, and a snapshot for the
 * diagnostics route.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexNotificationMapper } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import {
  getUnknownProviderEventCounts,
  reportUnknownProviderEvent,
  resetUnknownProviderEventCountsForTests,
} from '@/modules/providers/services/unknown-provider-events.service.js';

test.beforeEach(() => {
  resetUnknownProviderEventCountsForTests();
});

test('warns once per shape but counts every occurrence', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});

  assert.equal(reportUnknownProviderEvent('pi', 'type:mystery'), true);
  assert.equal(reportUnknownProviderEvent('pi', 'type:mystery'), false);
  assert.equal(reportUnknownProviderEvent('pi', 'type:mystery'), false);

  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(getUnknownProviderEventCounts(), [
    { provider: 'pi', shape: 'type:mystery', count: 3 },
  ]);
});

test('the same shape from two providers is tracked and warned separately', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});

  reportUnknownProviderEvent('pi', 'type:mystery');
  reportUnknownProviderEvent('omp', 'type:mystery');

  assert.equal(warn.mock.callCount(), 2);
  assert.deepEqual(
    getUnknownProviderEventCounts().map((entry) => [entry.provider, entry.count]),
    [['omp', 1], ['pi', 1]],
  );
});

test('an empty or oversized shape is normalized before it is counted', () => {
  reportUnknownProviderEvent('claude', '   ');
  reportUnknownProviderEvent('claude', `type:${'x'.repeat(400)}`);

  const shapes = getUnknownProviderEventCounts().map((entry) => entry.shape);
  assert.equal(shapes.length, 2);
  assert.ok(shapes.includes('unknown'));
  const longShape = shapes.find((shape) => shape !== 'unknown') ?? '';
  assert.equal(longShape.length, 121);
  assert.ok(longShape.endsWith('…'));
});

test('the codex mapper reports an unknown method with a bounded sample and absorbs known-ignored ones', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const mapper = createCodexNotificationMapper();

  assert.deepEqual(mapper.transformCodexNotification('turn/futureThing', { threadId: 'thread-1', extra: true }), []);
  assert.deepEqual(mapper.transformCodexNotification('thread/status/changed', {}), []);
  assert.deepEqual(mapper.transformCodexNotification('item/fileChange/outputDelta', { itemId: 'x', delta: 'y' }), []);

  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(getUnknownProviderEventCounts(), [
    { provider: 'codex', shape: 'method:turn/futureThing', count: 1, sample: '{"threadId":"thread-1","extra":true}' },
  ]);
});

test('an unknown frame sample is truncated and keeps the first occurrence', () => {
  reportUnknownProviderEvent('pi', 'type:huge', { blob: 'x'.repeat(400) });
  reportUnknownProviderEvent('pi', 'type:huge', { blob: 'later' });

  const [entry] = getUnknownProviderEventCounts();
  assert.equal(entry.count, 2);
  assert.equal(entry.sample?.length, 241);
  assert.ok(entry.sample?.endsWith('…'));
});
