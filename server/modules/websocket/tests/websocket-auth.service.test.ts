import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyWebSocketClient } from '../services/websocket-auth.service.js';

type Info = Parameters<typeof verifyWebSocketClient>[0];

const user = { id: 1, username: 'alice' };

function createInfo(url: string, headers: Record<string, string>): Info {
  return {
    origin: 'https://example.com',
    secure: true,
    req: { url, headers },
  } as unknown as Info;
}

function createDependencies(seen: Array<string | null>, isPlatform = false) {
  return {
    isPlatform,
    authenticateWebSocket: (token: string | null) => {
      seen.push(token);
      if (isPlatform && token === null) return user;
      return token === 'valid-token' ? user : null;
    },
  };
}

test('reads the token from the bearer subprotocol', () => {
  const seen: Array<string | null> = [];
  const info = createInfo('/ws', {
    'sec-websocket-protocol': 'cloudcli, bearer.valid-token',
  });

  const accepted = verifyWebSocketClient(info, createDependencies(seen));

  assert.equal(accepted, true);
  assert.deepEqual(seen, ['valid-token']);
  assert.deepEqual((info.req as { user?: unknown }).user, {
    id: 1,
    username: 'alice',
  });
});

test('ignores a token left in the query string', () => {
  const seen: Array<string | null> = [];

  const accepted = verifyWebSocketClient(
    createInfo('/ws?token=valid-token', {}),
    createDependencies(seen)
  );

  assert.equal(accepted, false);
  assert.deepEqual(seen, [null]);
});

test('falls back to the Authorization header for native clients', () => {
  const seen: Array<string | null> = [];

  const accepted = verifyWebSocketClient(
    createInfo('/ws', { authorization: 'Bearer valid-token' }),
    createDependencies(seen)
  );

  assert.equal(accepted, true);
  assert.deepEqual(seen, ['valid-token']);
});

test('rejects a connection without any token', () => {
  const seen: Array<string | null> = [];

  const accepted = verifyWebSocketClient(createInfo('/ws', {}), createDependencies(seen));

  assert.equal(accepted, false);
  assert.deepEqual(seen, [null]);
});

test('platform mode authenticates the first user without a token', () => {
  const seen: Array<string | null> = [];

  const accepted = verifyWebSocketClient(
    createInfo('/ws', {}),
    createDependencies(seen, true)
  );

  assert.equal(accepted, true);
  assert.deepEqual(seen, [null]);
});
