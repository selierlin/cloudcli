import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexAppServerConnectionPool } from '@/modules/providers/list/codex/codex-app-server.pool.js';

class FakeConnection {
  alive = true;
  stopCalls = 0;

  get isAlive(): boolean {
    return this.alive;
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.alive = false;
  }
}

function createPool(options: { idleTtlMs?: number; maxConnections?: number } = {}) {
  const started: FakeConnection[] = [];
  const pool = new CodexAppServerConnectionPool({
    ...options,
    startConnection: async () => {
      const connection = new FakeConnection();
      started.push(connection);
      return connection as unknown as import('@/modules/providers/list/codex/codex-app-server.client.js').CodexAppServerConnection;
    },
  });
  return { pool, started };
}

test('a released live connection is reused by the next turn of the same session', async () => {
  const { pool, started } = createPool();
  const first = await pool.acquire({ sessionId: 's1' });
  assert.equal(first.reused, false);
  await first.release({ keepAlive: true });
  assert.equal(pool.size, 1);

  const second = await pool.acquire({ sessionId: 's1' });
  assert.equal(second.reused, true);
  assert.equal(second.connection, first.connection);
  assert.equal(started.length, 1);
  await second.release({ keepAlive: false });
  assert.equal(pool.size, 0);
  assert.equal((first.connection as unknown as FakeConnection).stopCalls, 1);
});

test('different sessions and config fingerprints never share a connection', async () => {
  const { pool, started } = createPool();

  const a = await pool.acquire({ sessionId: 's1' });
  await a.release({ keepAlive: true });
  const b = await pool.acquire({ sessionId: 's2' });
  assert.equal(b.reused, false);
  await b.release({ keepAlive: true });

  const c = await pool.acquire({ sessionId: 's1', configOverrides: { model: 'other' } });
  assert.equal(c.reused, false);
  assert.equal(started.length, 3);
  await c.release({ keepAlive: false });

  // Without a session id a connection is one-shot even when keepAlive is set.
  const oneShot = await pool.acquire({ sessionId: null });
  await oneShot.release({ keepAlive: true });
  assert.equal(pool.size, 2);
  assert.equal((oneShot.connection as unknown as FakeConnection).stopCalls, 1);
});

test('releasing without keepAlive stops the connection', async () => {
  const { pool, started } = createPool();
  const lease = await pool.acquire({ sessionId: 's1' });
  await lease.release();
  assert.equal(pool.size, 0);
  assert.equal((started[0] as FakeConnection).stopCalls, 1);
  // Releasing twice is a no-op.
  await lease.release();
  assert.equal((started[0] as FakeConnection).stopCalls, 1);
});

test('a new acquire for a busy session stops the superseded connection', async () => {
  const { pool, started } = createPool();
  const first = await pool.acquire({ sessionId: 's1' });
  const second = await pool.acquire({ sessionId: 's1' });

  assert.equal(second.reused, false);
  assert.equal(started.length, 2);
  assert.equal((started[0] as FakeConnection).stopCalls, 1);
  await first.release({ keepAlive: true });
  // The superseded lease cannot put its dead connection back in the pool.
  assert.equal(pool.size, 1);
  assert.equal((second.connection as unknown as FakeConnection).isAlive, true);
  await second.release({ keepAlive: false });
});

test('an idle connection is stopped after its TTL', async () => {
  const { pool, started } = createPool({ idleTtlMs: 20 });
  const lease = await pool.acquire({ sessionId: 's1' });
  await lease.release({ keepAlive: true });
  assert.equal(pool.size, 1);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(pool.size, 0);
  assert.equal((started[0] as FakeConnection).stopCalls, 1);
});

test('the pool keeps at most maxConnections and evicts the oldest idle one', async () => {
  const { pool } = createPool({ maxConnections: 2 });
  for (const sessionId of ['s1', 's2', 's3']) {
    const lease = await pool.acquire({ sessionId });
    await lease.release({ keepAlive: true });
  }
  assert.equal(pool.size, 2);
  // s1 was evicted, so asking for it starts a new connection.
  const s1 = await pool.acquire({ sessionId: 's1' });
  assert.equal(s1.reused, false);
  await s1.release({ keepAlive: false });
});

test('disposeSession stops only that session; stopAll clears and disables pooling', async () => {
  const { pool, started } = createPool();
  const a = await pool.acquire({ sessionId: 's1' });
  await a.release({ keepAlive: true });
  const b = await pool.acquire({ sessionId: 's2' });
  await b.release({ keepAlive: true });

  await pool.disposeSession('s1');
  assert.equal(pool.size, 1);
  assert.equal((started[0] as FakeConnection).stopCalls, 1);
  assert.equal((started[1] as FakeConnection).stopCalls, 0);

  await pool.stopAll();
  assert.equal(pool.size, 0);
  assert.equal((started[1] as FakeConnection).stopCalls, 1);

  const after = await pool.acquire({ sessionId: 's1' });
  await after.release({ keepAlive: true });
  assert.equal(pool.size, 0);
  assert.equal((after.connection as unknown as FakeConnection).stopCalls, 1);
});
