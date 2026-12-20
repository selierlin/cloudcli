export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
// initializeOrphanReclaim/closeOrphanReclaim: used by server/index.ts to reclaim
// rows whose owner is gone on boot, and to keep re-checking on a slow timer.
// reclaimOrphanedRows: the single pass, exported for tests.
export {
  closeOrphanReclaim,
  initializeOrphanReclaim,
  reclaimOrphanedRows,
} from '@/modules/database/orphan-reclaim.service.js';
// ephemeralForkRegistry: used by Providers to protect the btw placeholder window
// (register before forking, settle/abandon after) and by the cleanup job to
// sweep registrations that never settled.
export {
  abandonEphemeralFork,
  claimEphemeralFork,
  isRetiredProviderSession,
  registerEphemeralFork,
  retireProviderSession,
  settleEphemeralFork,
  sweepExpiredEphemeralForks,
} from '@/modules/database/ephemeral-fork-registry.service.js';
// resetEphemeralForkRegistryForTests: test-only, keeps module state from leaking
// between cases that reuse one process.
export { resetEphemeralForkRegistryForTests } from '@/modules/database/ephemeral-fork-registry.service.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
// authEventsDb: used by Auth to record login/logout events and Settings to read them back.
// authDevicesDb: used by Auth to bind session tokens to a revocable device.
export { authDevicesDb } from '@/modules/database/repositories/auth-devices.js';
export type { AuthDeviceRow, UpsertAuthDeviceInput } from '@/modules/database/repositories/auth-devices.js';
export { authEventsDb } from '@/modules/database/repositories/auth-events.js';
export type {
  AuthEventInput,
  AuthEventListParams,
  AuthEventRow,
  AuthEventType,
} from '@/modules/database/repositories/auth-events.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// mcpServersDb: used by Providers to persist the app-side user-scope MCP catalog.
export { mcpServersDb } from '@/modules/database/repositories/mcp-servers.db.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
// sharedTranscriptsDb: used by the Shares module to persist published snapshots.
export { sharedTranscriptsDb } from './repositories/shared-transcripts.db.js';
// sessionReadStateDb: used by User to persist each user's per-session read watermark.
export { sessionReadStateDb } from '@/modules/database/repositories/session-read-state.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
// scheduledTasksDb: used by the Scheduled Tasks module for task definitions and execution history.
export { scheduledTasksDb } from './repositories/scheduled-tasks.db.js';
export type {
  ScheduledTaskRow,
  ScheduledTaskRunRow,
  ScheduledTaskRunStatus,
  ScheduledTaskRunTrigger,
  ScheduledTaskScheduleKind,
} from './repositories/scheduled-tasks.db.js';
