import assert from 'node:assert/strict';

import { beforeEach, test, vi } from 'vitest';

/**
 * The device id ties a session token to one row in the server's device list, so
 * these rules are load-bearing: the same browser profile keeps one id across
 * reloads (otherwise every reload looks like a new device), and an id handed
 * back by the server is adopted rather than replaced.
 */

const DEVICE_ID_KEY = 'cloudcli-device-id';

// Imported per test because the module keeps the id in module scope.
async function loadModule() {
  return import('@/shared/deviceIdentity');
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

test('getDeviceId mints once per profile and reuses the stored id', async () => {
  const { getDeviceId } = await loadModule();

  const first = getDeviceId();
  const stored = localStorage.getItem(DEVICE_ID_KEY);

  assert.equal(stored, first);
  assert.match(first, /^[A-Za-z0-9._:-]{8,64}$/);

  // A fresh module instance (page reload) reads the same id back.
  vi.resetModules();
  const { getDeviceId: getDeviceIdAfterReload } = await loadModule();
  assert.equal(getDeviceIdAfterReload(), first);
});

test('rememberDeviceId adopts the id the server answered with', async () => {
  const { getDeviceId, rememberDeviceId } = await loadModule();

  rememberDeviceId('server-assigned-device-1');

  assert.equal(localStorage.getItem(DEVICE_ID_KEY), 'server-assigned-device-1');
  assert.equal(getDeviceId(), 'server-assigned-device-1');
});

test('rememberDeviceId ignores a missing or blank id instead of clearing the stored one', async () => {
  const { getDeviceId, rememberDeviceId } = await loadModule();
  const original = getDeviceId();

  rememberDeviceId(undefined);
  rememberDeviceId('   ');

  assert.equal(getDeviceId(), original);
  assert.equal(localStorage.getItem(DEVICE_ID_KEY), original);
});

test('getDevicePlatform falls back to web outside Capacitor', async () => {
  const { getDevicePlatform } = await loadModule();
  assert.equal(getDevicePlatform(), 'web');
});
