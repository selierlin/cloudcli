/**
 * Auth device repository.
 *
 * A device is one browser profile, desktop install or automation client that
 * signed in. Its id travels in the session token, so revoking the row revokes
 * every token issued for that device without touching the others.
 */

import { getConnection } from '@/modules/database/connection.js';
import { AppError, normalizeContentTimestamp } from '@/shared/utils.js';

export type AuthDeviceRow = {
  id: string;
  user_id: number;
  name: string;
  platform: string | null;
  user_agent: string | null;
  ip_first: string | null;
  ip_last: string | null;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
};

/** SQLite `CURRENT_TIMESTAMP` columns are UTC without a zone suffix; expose ISO instants. */
function normalizeDeviceRow(row: AuthDeviceRow): AuthDeviceRow {
  return {
    ...row,
    created_at: normalizeContentTimestamp(row.created_at) ?? row.created_at,
    last_seen_at: normalizeContentTimestamp(row.last_seen_at) ?? row.last_seen_at,
    revoked_at: normalizeContentTimestamp(row.revoked_at),
  };
}

export type UpsertAuthDeviceInput = {
  id: string;
  userId: number;
  name: string;
  platform?: string | null;
  userAgent?: string | null;
  ip?: string | null;
};

export const authDevicesDb = {
  /**
   * Records a sign-in for a device.
   *
   * A known device is refreshed in place and un-revoked: the password check
   * has already passed, and rejecting here would leave a user who lost their
   * token unable to sign in again on that device. The user id is part of the
   * conflict guard so a device id cannot be claimed across accounts.
   */
  upsert(input: UpsertAuthDeviceInput): AuthDeviceRow {
    const db = getConnection();
    const result = db.prepare(`
      INSERT INTO auth_devices (id, user_id, name, platform, user_agent, ip_first, ip_last, last_seen_at)
      VALUES (@id, @userId, @name, @platform, @userAgent, @ip, @ip, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        platform = excluded.platform,
        user_agent = excluded.user_agent,
        ip_last = excluded.ip_last,
        last_seen_at = CURRENT_TIMESTAMP,
        revoked_at = NULL
      WHERE auth_devices.user_id = excluded.user_id
    `).run({
      id: input.id,
      userId: input.userId,
      name: input.name,
      platform: input.platform ?? null,
      userAgent: input.userAgent ?? null,
      ip: input.ip ?? null,
    });

    if (result.changes === 0) {
      throw new AppError('This device id belongs to another account', {
        code: 'DEVICE_ID_CONFLICT',
        statusCode: 409,
      });
    }

    const row = db.prepare('SELECT * FROM auth_devices WHERE id = ?').get(input.id) as AuthDeviceRow;
    return normalizeDeviceRow(row);
  },

  /** Returns an active device owned by the user, or undefined when it is missing or revoked. */
  getActive(userId: number, deviceId: string): AuthDeviceRow | undefined {
    const db = getConnection();
    const row = db.prepare(
      'SELECT * FROM auth_devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
    ).get(deviceId, userId) as AuthDeviceRow | undefined;
    return row ? normalizeDeviceRow(row) : undefined;
  },

  /** Active devices, most recently seen first. */
  list(userId: number): AuthDeviceRow[] {
    const db = getConnection();
    return (db.prepare(
      'SELECT * FROM auth_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC'
    ).all(userId) as AuthDeviceRow[]).map(normalizeDeviceRow);
  },

  /** Marks one device revoked; returns false when it was missing or already revoked. */
  revoke(userId: number, deviceId: string): boolean {
    const db = getConnection();
    const result = db.prepare(
      'UPDATE auth_devices SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
    ).run(deviceId, userId);
    return result.changes > 0;
  },

  /** Revokes every active device for the user. */
  revokeAll(userId: number): number {
    const db = getConnection();
    const result = db.prepare(
      'UPDATE auth_devices SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL'
    ).run(userId);
    return result.changes;
  },

  /** Refreshes what the device list shows; skipped when it was revoked meanwhile. */
  touch(userId: number, deviceId: string, ip?: string | null): void {
    const db = getConnection();
    db.prepare(
      'UPDATE auth_devices SET last_seen_at = CURRENT_TIMESTAMP, ip_last = COALESCE(?, ip_last) WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
    ).run(ip ?? null, deviceId, userId);
  },
};
