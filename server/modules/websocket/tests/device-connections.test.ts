import assert from 'node:assert/strict';
import test from 'node:test';

import type { WebSocket } from 'ws';

import {
  closeDeviceConnections,
  registerDeviceConnection,
  resetDeviceConnectionsForTests,
  unregisterDeviceConnection,
} from '@/modules/websocket/services/device-connections.service.js';
import { WS_CLOSE_DEVICE_REVOKED } from '@/shared/protocol.js';

type FakeSocket = {
  closes: Array<{ code?: number; reason?: string }>;
  close(code?: number, reason?: string): void;
};

function fakeSocket(): FakeSocket {
  return {
    closes: [],
    close(code?: number, reason?: string) {
      this.closes.push({ code, reason });
    },
  };
}

test('closing a device signs out only that device, with the revoked close code', () => {
  resetDeviceConnectionsForTests();
  const laptop = fakeSocket();
  const phone = fakeSocket();
  registerDeviceConnection('laptop', laptop as unknown as WebSocket);
  registerDeviceConnection('phone', phone as unknown as WebSocket);

  closeDeviceConnections('laptop');

  // The code matters: the client clears its token on 4001 instead of
  // reconnecting with the token the server just revoked.
  assert.deepEqual(laptop.closes, [{ code: WS_CLOSE_DEVICE_REVOKED, reason: 'device signed out' }]);
  assert.deepEqual(phone.closes, []);
});

test('a socket that already unregistered is not closed twice', () => {
  resetDeviceConnectionsForTests();
  const laptop = fakeSocket();
  registerDeviceConnection('laptop', laptop as unknown as WebSocket);
  unregisterDeviceConnection('laptop', laptop as unknown as WebSocket);

  closeDeviceConnections('laptop');

  assert.deepEqual(laptop.closes, []);
});
