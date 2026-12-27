import { afterEach, expect, it, vi } from 'vitest';

import { setLocalNotificationsEnabled, showLocalNotification } from '@/shared/utils';

const message = { title: 'Finished', body: 'Session', incrementBadge: true };

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('never registers a native plugin in a browser', async () => {
  const registerPlugin = vi.fn();
  vi.stubGlobal('Capacitor', { isNativePlatform: () => false, registerPlugin });
  expect(await setLocalNotificationsEnabled(true)).toBe(false);
  expect(await showLocalNotification(message)).toBe(false);
  expect(registerPlugin).not.toHaveBeenCalled();
});

it('requires explicit opt-in and checks for revoked permission before each delivery', async () => {
  const plugin = {
    requestPermission: vi.fn().mockResolvedValueOnce({ granted: false }).mockResolvedValue({ granted: true }),
    checkPermission: vi.fn().mockResolvedValueOnce({ granted: true }).mockResolvedValue({ granted: false }),
    show: vi.fn(),
  };
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true, registerPlugin: () => plugin });
  expect(await showLocalNotification(message)).toBe(false);
  expect(plugin.requestPermission).not.toHaveBeenCalled();
  expect(await setLocalNotificationsEnabled(true)).toBe(false);
  expect(await showLocalNotification(message)).toBe(false);
  expect(await setLocalNotificationsEnabled(true)).toBe(true);
  expect(await showLocalNotification(message)).toBe(true);
  expect(plugin.show).toHaveBeenCalledWith(message);
  expect(await showLocalNotification(message)).toBe(false);
  await setLocalNotificationsEnabled(false);
  expect(await showLocalNotification(message)).toBe(false);
  expect(plugin.checkPermission).toHaveBeenCalledTimes(2);
  expect(plugin.show).toHaveBeenCalledTimes(1);
});
