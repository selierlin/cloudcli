/**
 * Device-revocation signal.
 *
 * Auth owns revoking a device, but only the websocket gateway owns the live
 * sockets that device opened. This one-way signal lets auth announce the
 * revocation without importing the websocket module - the auth router is also
 * mounted by the CLI, where pulling the chat gateway would drag in every
 * provider runtime for endpoints that never open a socket.
 */

type DeviceRevokedListener = (deviceId: string) => void;

const listeners = new Set<DeviceRevokedListener>();

/** Registers the transport that closes a revoked device's open connections. */
export function onDeviceRevoked(listener: DeviceRevokedListener): void {
  listeners.add(listener);
}

/**
 * Announces that a device was revoked. A no-op when no transport registered,
 * which is the normal case for a process without a websocket gateway.
 */
export function notifyDeviceRevoked(deviceId: string): void {
  for (const listener of listeners) {
    listener(deviceId);
  }
}
