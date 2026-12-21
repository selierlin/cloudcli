import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ClaudeQueryPool,
  type ClaudePooledQuery,
} from '@/modules/providers/list/claude/claude-query-pool.js';

class FakeQuery implements ClaudePooledQuery {
  closeCalls = 0;
  canCloseNow = true;

  constructor(readonly signature: string) {}

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  canClose(): boolean {
    return this.canCloseNow;
  }
}

function createPool(options: { idleTtlMs?: number; maxConnections?: number } = {}) {
  const created: FakeQuery[] = [];
  const pool = new ClaudeQueryPool<FakeQuery>(options);
  const acquire = (sessionId: string | null | undefined, signature = 'sig') =>
    pool.acquire(sessionId, signature, () => {
      const query = new FakeQuery(signature);
      created.push(query);
      return query;
    });
  return { pool, created, acquire };
}

const delay = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('an idle connection with the same signature is reused by the next turn of its session', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1');
  assert.equal(first.reused, false);
  assert.equal(first.pooled, true);
  await pool.park('s1', first.value);

  const second = await acquire('s1');
  assert.equal(second.reused, true);
  assert.equal(second.value, first.value);
  assert.equal(created.length, 1);
  await pool.park('s1', second.value);
  await pool.disposeSession('s1');
  assert.equal(first.value.closeCalls, 1);
  assert.equal(pool.size, 0);
});

test('a changed signature or busy connection closes the existing query and creates a fresh one', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1', 'sig-a');
  await pool.park('s1', first.value);

  const changed = await acquire('s1', 'sig-b');
  assert.equal(changed.reused, false);
  assert.equal(first.value.closeCalls, 1);
  assert.equal(created.length, 2);
  await pool.park('s1', changed.value);

  const busy = await acquire('s1', 'sig-b');
  assert.equal(busy.reused, true);
  const superseded = await acquire('s1', 'sig-b');
  assert.equal(superseded.reused, false);
  assert.equal(changed.value.closeCalls, 1);
  await pool.park('s1', superseded.value);
});

test('without a session id a query is one-shot and never pooled', async () => {
  const { pool, acquire } = createPool();
  const oneShot = await acquire(null);
  assert.equal(oneShot.pooled, false);
  await pool.park('unused', oneShot.value);
  assert.equal(pool.size, 0);
  assert.equal(oneShot.value.closeCalls, 0);
});

test('an idle connection is closed after its TTL', async () => {
  const { pool, created, acquire } = createPool({ idleTtlMs: 20 });
  const lease = await acquire('s1');
  await pool.park('s1', lease.value);
  assert.equal(pool.size, 1);

  await delay(60);
  assert.equal(pool.size, 0);
  assert.equal(created[0].closeCalls, 1);
});

test('a connection that cannot close yet survives the TTL until it can', async () => {
  const { pool, created, acquire } = createPool({ idleTtlMs: 20 });
  const lease = await acquire('s1');
  created[0].canCloseNow = false;
  await pool.park('s1', lease.value);

  await delay(45);
  assert.equal(pool.size, 1, 'idle timer rearms while canClose is false');
  assert.equal(created[0].closeCalls, 0);

  created[0].canCloseNow = true;
  await delay(45);
  assert.equal(pool.size, 0);
  assert.equal(created[0].closeCalls, 1);
});

test('the pool keeps at most maxConnections and evicts the oldest idle one', async () => {
  const { pool, created, acquire } = createPool({ maxConnections: 2 });
  for (const sessionId of ['s1', 's2', 's3']) {
    const lease = await acquire(sessionId);
    await pool.park(sessionId, lease.value);
    await delay(5);
  }
  assert.equal(pool.size, 2);
  assert.equal(created[0].closeCalls, 1, 's1 was the oldest idle connection');
  assert.equal(created[1].closeCalls, 0);
  assert.equal(created[2].closeCalls, 0);

  const s1 = await acquire('s1');
  assert.equal(s1.reused, false);
  await pool.park('s1', s1.value);
  assert.equal(created[1].closeCalls, 1, 's2 is evicted once s1 becomes the newest idle entry');
});

test('remove drops a connection without closing; disposeSession closes only that session', async () => {
  const { pool, created, acquire } = createPool();
  const a = await acquire('s1');
  await pool.park('s1', a.value);
  const b = await acquire('s2');
  await pool.park('s2', b.value);

  pool.remove('s1', a.value);
  assert.equal(pool.size, 1);
  assert.equal(created[0].closeCalls, 0);

  await pool.disposeSession('s2');
  assert.equal(pool.size, 0);
  assert.equal(created[1].closeCalls, 1);
});

test('stopAll closes every connection and refuses further pooling', async () => {
  const { pool, created, acquire } = createPool();
  const a = await acquire('s1');
  await pool.park('s1', a.value);
  const b = await acquire('s2');
  await pool.park('s2', b.value);

  await pool.stopAll();
  assert.equal(pool.size, 0);
  assert.equal(created[0].closeCalls, 1);
  assert.equal(created[1].closeCalls, 1);

  const after = await acquire('s3');
  assert.equal(after.pooled, false);
  await pool.park('s3', after.value);
  assert.equal(pool.size, 0);
  assert.equal(created[2].closeCalls, 0);
});
