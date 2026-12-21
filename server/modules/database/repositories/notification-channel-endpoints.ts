import crypto from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import { decryptSecret, encryptSecret } from '@/shared/secrets.js';
import { normalizeContentTimestamp } from '@/shared/utils.js';

/**
 * A notification endpoint as callers see it: `endpoint_id` and `metadata_json`
 * are already decrypted. Storage keeps both encrypted, and identity lookups go
 * through `endpoint_id_hash` because ciphertext is randomized per write.
 */
type NotificationChannelEndpointRow = {
  id: number;
  user_id: number;
  channel: string;
  endpoint_id: string;
  label: string | null;
  metadata_json: string | null;
  enabled: number;
  last_seen_at: string;
  created_at: string;
  updated_at: string;
};

type UpsertNotificationChannelEndpointInput = {
  userId: number;
  channel: string;
  endpointId: string;
  label?: string | null;
  metadata?: Record<string, unknown> | null;
  enabled?: boolean;
};

function normalizeRequiredText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizeNullableText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized || null;
}

function serializeMetadata(metadata: Record<string, unknown> | null | undefined): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  return JSON.stringify(metadata);
}

function parseMetadata(metadataJson: string | null): Record<string, unknown> {
  if (!metadataJson) return {};
  try {
    const parsed = JSON.parse(metadataJson);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Lookup value for an endpoint; the identifier itself is stored encrypted. */
function hashEndpointId(endpointId: string): string {
  return crypto.createHash('sha256').update(endpointId).digest('hex');
}

/** Decrypts the two encrypted columns before a row leaves the repository. */
function toEndpointRecord(row: NotificationChannelEndpointRow): NotificationChannelEndpointRow {
  return {
    ...row,
    endpoint_id: decryptSecret(row.endpoint_id),
    metadata_json: row.metadata_json ? decryptSecret(row.metadata_json) : null,
    last_seen_at: normalizeContentTimestamp(row.last_seen_at) ?? row.last_seen_at,
    created_at: normalizeContentTimestamp(row.created_at) ?? row.created_at,
    updated_at: normalizeContentTimestamp(row.updated_at) ?? row.updated_at,
  };
}

const SELECT_COLUMNS = `id, user_id, channel, endpoint_id, label, metadata_json, enabled, last_seen_at, created_at, updated_at`;

export const notificationChannelEndpointsDb = {
  upsertEndpoint(input: UpsertNotificationChannelEndpointInput): NotificationChannelEndpointRow {
    const channel = normalizeRequiredText(input.channel);
    const endpointId = normalizeRequiredText(input.endpointId);
    if (!channel) throw new Error('channel is required');
    if (!endpointId) throw new Error('endpointId is required');

    // `undefined` means "the caller has no opinion": a new row starts enabled, but
    // re-saving an existing row keeps whatever state it was in. Without this an
    // upsert (e.g. re-adding the same device in Settings) would silently re-enable
    // an endpoint the user had turned off.
    const enabled = input.enabled === undefined ? null : input.enabled ? 1 : 0;
    const serializedMetadata = serializeMetadata(input.metadata);
    const db = getConnection();
    db.prepare(
      `INSERT INTO notification_channel_endpoints (
         user_id,
         channel,
         endpoint_id,
         endpoint_id_hash,
         label,
         metadata_json,
         enabled,
         last_seen_at,
         updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 1), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, channel, endpoint_id_hash) DO UPDATE SET
         label = excluded.label,
         metadata_json = excluded.metadata_json,
         enabled = COALESCE(?, notification_channel_endpoints.enabled),
         last_seen_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP`
    ).run(
      input.userId,
      channel,
      encryptSecret(endpointId),
      hashEndpointId(endpointId),
      normalizeNullableText(input.label),
      serializedMetadata ? encryptSecret(serializedMetadata) : null,
      enabled,
      enabled
    );

    return notificationChannelEndpointsDb.getEndpoint(input.userId, channel, endpointId)!;
  },

  getEndpoint(userId: number, channel: string, endpointId: string): NotificationChannelEndpointRow | null {
    const db = getConnection();
    const row = db.prepare(
      `SELECT ${SELECT_COLUMNS}
       FROM notification_channel_endpoints
       WHERE user_id = ? AND channel = ? AND endpoint_id_hash = ?`
    ).get(
      userId,
      normalizeRequiredText(channel),
      hashEndpointId(normalizeRequiredText(endpointId))
    ) as NotificationChannelEndpointRow | undefined;
    return row ? toEndpointRecord(row) : null;
  },

  getEndpoints(userId: number, channel: string): NotificationChannelEndpointRow[] {
    const db = getConnection();
    const rows = db.prepare(
      `SELECT ${SELECT_COLUMNS}
       FROM notification_channel_endpoints
       WHERE user_id = ? AND channel = ?
       ORDER BY last_seen_at DESC`
    ).all(userId, normalizeRequiredText(channel)) as NotificationChannelEndpointRow[];
    return rows.map(toEndpointRecord);
  },

  getEnabledEndpoints(userId: number, channel: string): NotificationChannelEndpointRow[] {
    const db = getConnection();
    const rows = db.prepare(
      `SELECT ${SELECT_COLUMNS}
       FROM notification_channel_endpoints
       WHERE user_id = ? AND channel = ? AND enabled = 1
       ORDER BY last_seen_at DESC`
    ).all(userId, normalizeRequiredText(channel)) as NotificationChannelEndpointRow[];
    return rows.map(toEndpointRecord);
  },

  setEndpointEnabled(userId: number, channel: string, endpointId: string, enabled: boolean): boolean {
    const db = getConnection();
    const result = db.prepare(
      `UPDATE notification_channel_endpoints
       SET enabled = ?, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND channel = ? AND endpoint_id_hash = ?`
    ).run(enabled ? 1 : 0, userId, normalizeRequiredText(channel), hashEndpointId(normalizeRequiredText(endpointId)));
    return result.changes > 0;
  },

  touchEndpoint(userId: number, channel: string, endpointId: string): boolean {
    const db = getConnection();
    const result = db.prepare(
      `UPDATE notification_channel_endpoints
       SET last_seen_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND channel = ? AND endpoint_id_hash = ?`
    ).run(userId, normalizeRequiredText(channel), hashEndpointId(normalizeRequiredText(endpointId)));
    return result.changes > 0;
  },

  removeEndpoint(userId: number, channel: string, endpointId: string): boolean {
    const db = getConnection();
    const result = db.prepare(
      'DELETE FROM notification_channel_endpoints WHERE user_id = ? AND channel = ? AND endpoint_id_hash = ?'
    ).run(userId, normalizeRequiredText(channel), hashEndpointId(normalizeRequiredText(endpointId)));
    return result.changes > 0;
  },

  parseMetadata,
};
