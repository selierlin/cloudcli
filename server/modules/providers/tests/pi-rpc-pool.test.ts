import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PiRpcConnectionPool,
  type PiPooledConnection,
} from '@/modules/providers/list/pi/pi-rpc-pool.js';

/** Stands in for a live process: only what the pool itself reads. */
class FakeConnection {
  closeCalls = 0;
  alive = true;
  providerSessionId: string | null = null;

  constructor(readonly signature: string, readonly cwd = '/tmp') {}

  /** The pool reads liveness through the transport, as it does in production. */
  get rpc(): { readonly alive: boolean } {
    return { alive: this.alive };
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.alive = false;
  }
}

function asPooled(fake: FakeConnection): PiPooledConnection {
  return fake as unknown as PiPooledConnection;
}

function createPool(options: { idleTtlMs?: number; maxConnections?: number } = {}) {
  const created: FakeConnection[] = [];
  const pool = new PiRpcConnectionPool(options);
  const acquire = (sessionId: string | null | undefined, signature = 'sig') =>
    pool.acquire(sessionId, signature, () => {
      const connection = new FakeConnection(signature);
      created.push(connection);
      return asPooled(connection);
    });
  return { pool, created, acquire };
}

const delay = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('an idle process with the same signature is reused by the next turn of its session', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1');
  assert.equal(first.reused, false);
  await first.release({ keepAlive: true });

  const second = await acquire('s1');
  assert.equal(second.reused, true);
  assert.equal(second.connection, first.connection);
  assert.equal(created.length, 1);
  await second.release();
  assert.equal(pool.size, 0);
});

test('a changed signature stops the existing process and starts a fresh one', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1', 'sig-a');
  await first.release({ keepAlive: true });

  const changed = await acquire('s1', 'sig-b');
  assert.equal(changed.reused, false);
  assert.equal(created.length, 2);
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 1);
  await changed.release();
});

test('a process whose child died is replaced rather than reused', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1');
  await first.release({ keepAlive: true });
  (first.connection as unknown as FakeConnection).alive = false;

  const second = await acquire('s1');
  assert.equal(second.reused, false);
  assert.equal(created.length, 2);
  await second.release();
});

test('a release without keepAlive stops the process instead of parking it', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1');
  await first.release();
  assert.equal(pool.size, 0);
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 1);

  const second = await acquire('s1');
  assert.equal(second.reused, false);
  assert.equal(created.length, 2);
  await second.release();
});

test('an idle process is closed once its TTL passes', async () => {
  const { pool, created, acquire } = createPool({ idleTtlMs: 30 });
  const first = await acquire('s1');
  await first.release({ keepAlive: true });
  assert.equal(pool.size, 1);

  await delay(80);
  assert.equal(pool.size, 0);
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 1);
  assert.equal(created.length, 1);
});

test('the oldest idle process is evicted once the pool is full', async () => {
  const { pool, created, acquire } = createPool({ maxConnections: 2 });
  const first = await acquire('s1');
  await first.release({ keepAlive: true });
  const second = await acquire('s2');
  await second.release({ keepAlive: true });
  const third = await acquire('s3');
  await third.release({ keepAlive: true });

  assert.equal(pool.size, 2);
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 1);
  assert.equal(created.length, 3);
});

test('a busy process is never evicted or reused by a second turn', async () => {
  const { pool, created, acquire } = createPool({ maxConnections: 1 });
  const first = await acquire('s1');
  // A second session's turn has to start its own process; the busy one stays.
  const second = await acquire('s2');
  assert.equal(second.reused, false);
  assert.equal(created.length, 2);
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 0);
  await first.release();
  await second.release();
});

test('a session without an id gets a one-shot process', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire(null);
  assert.equal(first.reused, false);
  assert.equal(pool.size, 0);
  await first.release({ keepAlive: true });
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 1);
  assert.equal(created.length, 1);
});

test('disposeSession stops only that session\'s process', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1');
  await first.release({ keepAlive: true });
  const second = await acquire('s2');
  await second.release({ keepAlive: true });

  await pool.disposeSession('s1');
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 1);
  assert.equal((second.connection as unknown as FakeConnection).closeCalls, 0);
  assert.equal(pool.size, 1);
  await pool.disposeSession('s2');
});

test('stopAll closes every process and refuses further pooling', async () => {
  const { pool, created, acquire } = createPool();
  const first = await acquire('s1');
  await first.release({ keepAlive: true });

  await pool.stopAll();
  assert.equal(pool.size, 0);
  assert.equal((first.connection as unknown as FakeConnection).closeCalls, 1);

  // A stopped pool hands out one-shot processes rather than pooling them.
  const after = await acquire('s1');
  assert.equal(pool.size, 0);
  await after.release({ keepAlive: true });
  assert.equal((after.connection as unknown as FakeConnection).closeCalls, 1);
  assert.equal(created.length, 2);
});
