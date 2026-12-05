import assert from 'node:assert/strict';
import test from 'node:test';

import { WS_PROTOCOL_VERSION } from '@/shared/protocol.js';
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

  const verdict = verifyWebSocketClient(info, createDependencies(seen));

  assert.equal(verdict.ok, true);
  assert.deepEqual(seen, ['valid-token']);
  assert.deepEqual((info.req as { user?: unknown }).user, {
    id: 1,
    username: 'alice',
  });
});

test('ignores a token left in the query string', () => {
  const seen: Array<string | null> = [];

  const verdict = verifyWebSocketClient(
    createInfo('/ws?token=valid-token', {}),
    createDependencies(seen)
  );

  assert.equal(verdict.ok, false);
  assert.deepEqual(seen, [null]);
});

test('falls back to the Authorization header for native clients', () => {
  const seen: Array<string | null> = [];

  const verdict = verifyWebSocketClient(
    createInfo('/ws', { authorization: 'Bearer valid-token' }),
    createDependencies(seen)
  );

  assert.equal(verdict.ok, true);
  assert.deepEqual(seen, ['valid-token']);
});

test('rejects a connection without any token', () => {
  const seen: Array<string | null> = [];

  const verdict = verifyWebSocketClient(createInfo('/ws', {}), createDependencies(seen));

  assert.equal(verdict.ok, false);
  assert.equal(verdict.ok ? 0 : verdict.status, 401);
  assert.deepEqual(seen, [null]);
});

test('platform mode authenticates the first user without a token', () => {
  const seen: Array<string | null> = [];

  const verdict = verifyWebSocketClient(
    createInfo('/ws', {}),
    createDependencies(seen, true)
  );

  assert.equal(verdict.ok, true);
  assert.deepEqual(seen, [null]);
});

test('accepts a client that offers the supported protocol version', () => {
  const seen: Array<string | null> = [];

  const verdict = verifyWebSocketClient(
    createInfo('/ws', {
      'sec-websocket-protocol': `cloudcli, cloudcli.v${WS_PROTOCOL_VERSION}, bearer.valid-token`,
    }),
    createDependencies(seen)
  );

  assert.equal(verdict.ok, true);
  assert.deepEqual(seen, ['valid-token']);
});

test('rejects a protocol version this server does not speak with 426', () => {
  const seen: Array<string | null> = [];

  const verdict = verifyWebSocketClient(
    createInfo('/ws', {
      'sec-websocket-protocol': `cloudcli, cloudcli.v${WS_PROTOCOL_VERSION + 1}, bearer.valid-token`,
    }),
    createDependencies(seen)
  );

  assert.equal(verdict.ok, false);
  assert.equal(verdict.ok ? 0 : verdict.status, 426);
  assert.match(verdict.ok ? '' : verdict.message, new RegExp(`v${WS_PROTOCOL_VERSION}`));
  assert.deepEqual(seen, [], 'the mismatch is rejected before authentication');
});

test('still accepts a legacy client that offers no protocol version', () => {
  const seen: Array<string | null> = [];

  const verdict = verifyWebSocketClient(
    createInfo('/ws', { 'sec-websocket-protocol': 'cloudcli, bearer.valid-token' }),
    createDependencies(seen)
  );

  assert.equal(verdict.ok, true);
});
