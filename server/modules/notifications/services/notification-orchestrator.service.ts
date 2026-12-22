import { createRequire } from 'node:module';

import { notificationPreferencesDb, pushSubscriptionsDb, sessionsDb } from '@/modules/database/index.js';
import {
  sendBarkNotification,
  type BarkIconKind,
} from '@/modules/notifications/services/bark-notification.service.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import { webhookNotificationsService } from '@/modules/notifications/services/webhook-notifications.service.js';

type NotificationKind = 'action_required' | 'stop' | 'error' | 'info';
type NotificationUserId = string | number | null | undefined;
type NotificationEventInput = {
  provider: string;
  sessionId?: string | null;
  kind?: NotificationKind;
  code?: string;
  meta?: Record<string, unknown>;
  severity?: 'info' | 'error';
  requiresUserAction?: boolean;
  dedupeKey?: string | null;
  createdAt?: string;
};
type NotificationEvent = Required<NotificationEventInput>;
type NotificationPayload = {
  title: string;
  body: string;
  data: {
    sessionId: string | null;
    code: string;
    provider: string | null;
    sessionName: string | null;
    tag: string;
  };
};
type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

const require = createRequire(import.meta.url);
const webPush = require('web-push') as {
  sendNotification: (
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
  ) => Promise<unknown>;
};

const KIND_TO_PREF_KEY: Partial<Record<NotificationKind, 'actionRequired' | 'stop' | 'error'>> = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error',
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  dsh: 'DeepSeek Harness',
  system: 'System',
  workbuddy: 'WorkBuddy',
  pi: 'Pi',
  zcode: 'ZCode',
  openclaw: 'OpenClaw',
  traecli: 'TRAE',
  antigravity: 'Antigravity',
};

const recentEventKeys = new Map<string, number>();
const DEDUPE_WINDOW_MS = 20_000;

const cleanupOldEventKeys = (): void => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(
  preferences: ReturnType<typeof notificationPreferencesDb.getPreferences>,
  event: NotificationEvent,
): boolean {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  return prefEventKey ? Boolean(preferences.events[prefEventKey]) : true;
}

function isDuplicate(event: NotificationEvent): boolean {
  cleanupOldEventKeys();
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

/** Used by provider runtimes and Settings to create normalized notification events. */
export function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false,
}: NotificationEventInput): NotificationEvent {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    createdAt: new Date().toISOString(),
  };
}

/** Renders the notification body for a stopped run, distinguishing successful completion from an abort. */
function buildRunStoppedMessage(stopReason: unknown): string {
  if (stopReason === 'completed') {
    return '✅ 回复已完成';
  }
  if (stopReason === 'aborted') {
    return '运行已中断';
  }
  return String(stopReason || 'Run Stopped: The run has stopped');
}

function normalizeErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName: unknown): string | null {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function rowMatchesProvider(row: SessionRow | null, provider: string): boolean {
  return Boolean(row && row.provider === provider);
}

function resolveSessionRow(sessionId: string | null, provider: string): SessionRow | null {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = sessionsDb.getSessionByProviderSessionId(sessionId);
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession(event: NotificationEvent): NotificationEvent {
  if (!event.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id,
  };
}

function resolveSessionName(event: NotificationEvent): string | null {
  const explicitSessionName = normalizeSessionName(event.meta.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

/** Used by notification delivery workflows and integration tests to create channel payloads. */
export function buildNotificationPayload(event: NotificationEventInput): NotificationPayload {
  const normalizedEvent = normalizeNotificationSession(createNotificationEvent(event));
  const codeMap: Record<string, string> = {
    'permission.required': normalizedEvent.meta.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': buildRunStoppedMessage(normalizedEvent.meta.stopReason),
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'push.enabled': 'Push notifications are now enabled!',
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  const message = codeMap[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'CloudCLI',
    body: `${providerLabel}: ${message}`,
    data: {
      sessionId: normalizedEvent.sessionId,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      tag: `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`,
    },
  };
}

async function sendWebPushPayload(userId: number, payload: NotificationPayload): Promise<void> {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return;

  const serializedPayload = JSON.stringify(payload);
  const results = await Promise.allSettled(
    subscriptions.map((sub) => webPush.sendNotification(
      {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.keys_p256dh,
          auth: sub.keys_auth,
        },
      },
      serializedPayload,
    )),
  );
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      const statusCode = result.reason?.statusCode;
      if (statusCode === 410 || statusCode === 404) {
        pushSubscriptionsDb.removeSubscription(subscriptions[index].endpoint);
      }
    }
  });
}

/**
 * Bark's icon is a static image per state, so the mark has to be chosen from the
 * event's semantics rather than rendered from its text. An aborted run
 * deliberately gets no mark: it is neither a success nor a failure the user must
 * look at.
 */
function resolveBarkIconKind(event: NotificationEvent): BarkIconKind | undefined {
  switch (event.code) {
    case 'run.failed':
      return 'failed';
    case 'permission.required':
      return 'approval';
    case 'run.background_completed':
      return 'complete';
    case 'run.stopped':
      return event.meta.stopReason === 'completed' ? 'complete' : undefined;
    default:
      return undefined;
  }
}

const notificationChannels: Array<{
  id: string;
  isEnabled: (preferences: ReturnType<typeof notificationPreferencesDb.getPreferences>) => boolean;
  bypassesDedupe?: boolean;
  send: (input: { userId: number; event: NotificationEvent; payload: NotificationPayload }) => unknown;
}> = [
  {
    id: 'webPush',
    // TODO: Web push still uses push_subscriptions. Do not remove that table until
    // browser push subscriptions are migrated into notification_channel_endpoints.
    isEnabled: (preferences) => Boolean(preferences.channels.webPush),
    send: ({ userId, payload }) => sendWebPushPayload(userId, payload),
  },
  {
    id: 'desktop',
    isEnabled: (preferences) => Boolean(preferences.channels.desktop),
    send: ({ userId, payload }) => sendDesktopNotificationToClients(userId, payload),
  },
  {
    id: 'bark',
    // An enabled endpoint is the switch: delivery reads the endpoint rows, so a
    // client holding a stale channels.bark snapshot cannot silence a configured
    // device. The endpoints API still mirrors the derived value for display.
    isEnabled: () => true,
    send: ({ userId, event, payload }) => sendBarkNotification(userId, {
      title: payload.title,
      body: payload.body,
      iconKind: resolveBarkIconKind(event),
      sessionId: payload.data.sessionId,
    }),
  },
  {
    id: 'webhook',
    // Gated by the webhook endpoint row's own `enabled` flag instead of
    // preferences.channels, which the Settings client rewrites with only its
    // known keys. The channel sends run lifecycle events only.
    isEnabled: () => true,
    // The dedupe window keeps a person from being pinged twice, but it also
    // swallows a second run of the same session that ends the same way within
    // 20 s. Each run reports its end once at the source, and receivers dedupe
    // on the event id, so every run is sent.
    bypassesDedupe: true,
    send: ({ userId, event }) => webhookNotificationsService.sendForEvent({ userId, event }),
  },
];

function normalizeUserId(userId: NotificationUserId): number | null {
  const numeric = Number(userId);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function isNotificationEventInput(event: unknown): event is NotificationEventInput {
  return Boolean(event)
    && typeof event === 'object'
    && typeof (event as { provider?: unknown }).provider === 'string';
}

/** Used by provider runtimes and Settings to deliver events through enabled channels. */
export function notifyUserIfEnabled({
  userId,
  event,
}: {
  userId: NotificationUserId;
  event: unknown;
}): void {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId || !isNotificationEventInput(event)) {
    return;
  }

  try {
    const normalizedEvent = normalizeNotificationSession(createNotificationEvent(event));
    const preferences = notificationPreferencesDb.getPreferences(normalizedUserId);
    if (!isNotificationEventEnabled(preferences, normalizedEvent)) {
      return;
    }
    const duplicate = isDuplicate(normalizedEvent);

    const payload = buildNotificationPayload(normalizedEvent);
    for (const channel of notificationChannels) {
      if ((duplicate && !channel.bypassesDedupe) || !channel.isEnabled(preferences)) {
        continue;
      }
      Promise.resolve(channel.send({ userId: normalizedUserId, event: normalizedEvent, payload })).catch((error: unknown) => {
        console.error(`Notification channel "${channel.id}" send error:`, error);
      });
    }
  } catch (error) {
    // Notifications are best-effort: a missing or locked database must not take
    // down the provider run whose completion triggered them.
    console.error('Notification delivery skipped:', error);
  }
}

/** Used by provider runtimes to report stopped or completed agent runs. */
export function notifyRunStopped({
  userId,
  provider,
  sessionId = null,
  stopReason = 'completed',
  sessionName = null,
}: {
  userId: NotificationUserId;
  provider: string;
  sessionId?: string | null;
  stopReason?: string;
  sessionName?: string | null;
}): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason, sessionName },
      severity: 'info',
      dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`,
    }),
  });
}

/** Used by provider runtimes to report background work that finished after a turn ended. */
export function notifyBackgroundWorkCompleted({
  userId,
  provider,
  sessionId = null,
  sessionName = null,
}: {
  userId: NotificationUserId;
  provider: string;
  sessionId?: string | null;
  sessionName?: string | null;
}): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.background_completed',
      meta: { sessionName },
      severity: 'info',
    }),
  });
}

/**
 * Reports a failed agent run through every channel the user enabled.
 *
 * Used by provider runtimes and the WebSocket chat gateway to report failed
 * agent runs.
 */
export function notifyRunFailed({
  userId,
  provider,
  sessionId = null,
  error,
  sessionName = null,
}: {
  userId: NotificationUserId;
  provider: string;
  sessionId?: string | null;
  error?: unknown;
  sessionName?: string | null;
}): void {
  const errorMessage = normalizeErrorMessage(error);

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`,
    }),
  });
}
