/**
 * One signed-in device, as the device list shows it.
 *
 * Sent by `GET /api/auth/devices`. `current` marks the device reading the list,
 * so the UI can hide "sign out" on the row that is the caller itself.
 */
export type AuthDeviceInfo = {
  id: string;
  name: string;
  platform: string | null;
  createdAt: string;
  lastSeenAt: string;
  ipLast: string | null;
  current?: boolean;
};
