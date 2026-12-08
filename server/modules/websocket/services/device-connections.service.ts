import type { WebSocket } from 'ws';

import { WS_CLOSE_DEVICE_REVOKED } from '@/shared/protocol.js';

/**
 * Live websocket connections grouped by the device that opened them.
 *
 * Signing a device out has to end its long-lived sockets too: a token is
 * checked once during the upgrade, so a socket opened before the revocation
 * would otherwise keep streaming a session the device is no longer allowed to
 * see. Connections are registered centrally by the websocket gateway, which
 * covers chat, shell, notifications and plugin proxies alike.
 */
const connectionsByDevice = new Map<string, Set<WebSocket>>();

export function registerDeviceConnection(deviceId: string, ws: WebSocket): void {
  const existing = connectionsByDevice.get(deviceId);
  if (existing) {
    existing.add(ws);
    return;
  }
  connectionsByDevice.set(deviceId, new Set([ws]));
}

export function unregisterDeviceConnection(deviceId: string, ws: WebSocket): void {
  const connections = connectionsByDevice.get(deviceId);
  if (!connections) {
    return;
  }
  connections.delete(ws);
  if (connections.size === 0) {
    connectionsByDevice.delete(deviceId);
  }
}

/**
 * Closes every socket opened by one device. The close code tells the client
 * this was a deliberate sign-out, so it clears its token instead of treating
 * the drop as a network failure and reconnecting with the same revoked token.
 */
export function closeDeviceConnections(deviceId: string): void {
  const connections = connectionsByDevice.get(deviceId);
  if (!connections) {
    return;
  }
  for (const ws of connections) {
    try {
      ws.close(WS_CLOSE_DEVICE_REVOKED, 'device signed out');
    } catch {
      ws.terminate();
    }
  }
  connectionsByDevice.delete(deviceId);
}

/** Test-only: module state must not leak between cases in one process. */
export function resetDeviceConnectionsForTests(): void {
  connectionsByDevice.clear();
}
