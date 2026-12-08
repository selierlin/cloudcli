import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import { expireAuthSession } from '@/shared/authToken';
import { IS_PLATFORM } from '@/shared/utils';
import type { AuthDeviceInfo } from '@shared/contracts/devices';

/** Wire shape of `GET /api/auth/devices`; only used here. */
type DevicesResponse = {
  devices?: AuthDeviceInfo[];
};

/**
 * Loads the devices signed in to this account and offers the two ways to end
 * a session from here: revoke one other device, or sign out everywhere.
 */
export function useAuthDevices() {
  const [devices, setDevices] = useState<AuthDeviceInfo[]>([]);
  // True while any request is in flight; disables the actions so a double click
  // cannot queue two revokes of the same row.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const refresh = useCallback(async () => {
    if (IS_PLATFORM) {
      // Platform deployments have no sign-in flow, so there is no device list.
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      setError(false);
      const response = await api.auth.devices();
      if (!response.ok) {
        setError(true);
        return;
      }
      const payload = (await response.json()) as DevicesResponse;
      setDevices(Array.isArray(payload.devices) ? payload.devices : []);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const revokeDevice = useCallback(async (deviceId: string) => {
    try {
      setLoading(true);
      const response = await api.auth.revokeDevice(deviceId);
      if (!response.ok) {
        setError(true);
        return;
      }
      setDevices((current) => current.filter((device) => device.id !== deviceId));
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  /**
   * Signs out every device, including this one.
   *
   * The request is started first (authenticatedFetch reads the token
   * synchronously, so the header is already built), then the local session is
   * cleared without waiting: the sign-out has to hold even if the server call
   * is slow or fails.
   */
  const signOutAll = useCallback(() => {
    void api.auth.logoutAll().catch(() => undefined);
    expireAuthSession();
  }, []);

  return { devices, loading, error, refresh, revokeDevice, signOutAll };
}
