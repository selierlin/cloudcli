const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    credential_revision INTEGER NOT NULL DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const API_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_name TEXT NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    api_key_hash TEXT,
    key_prefix TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const AUTH_DEVICES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS auth_devices (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    platform TEXT,
    user_agent TEXT,
    ip_first TEXT,
    ip_last TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    revoked_at DATETIME,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_CREDENTIALS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_name TEXT NOT NULL,
    credential_type TEXT NOT NULL, -- 'github_token', 'gitlab_token', 'bitbucket_token', etc.
    credential_value TEXT NOT NULL,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_notification_preferences (
    user_id INTEGER PRIMARY KEY,
    preferences_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const VAPID_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notification_channel_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    endpoint_id_hash TEXT,
    label TEXT,
    metadata_json TEXT,
    enabled BOOLEAN DEFAULT 1,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, channel, endpoint_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0,
    -- Newest conversation activity recorded for this project, updated only
    -- when one of its sessions produces a new message and only in the forward
    -- direction. Kept on the project rather than derived from sessions so the
    -- sidebar order survives deleting the session that last made it active.
    last_active_at DATETIME
);
`;

export const SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode, attachments) as
    -- they were when the message was scheduled, so it runs the way the user
    -- set it up rather than however the session is configured hours later.
    options TEXT NOT NULL DEFAULT '{}',
    -- UTC. The client sends an absolute instant so the schedule does not move
    -- when the user changes time zone between scheduling and firing.
    scheduled_for DATETIME NOT NULL,
    -- pending | sent | failed | cancelled
    status TEXT NOT NULL DEFAULT 'pending',
    -- Why a failed one failed, shown next to it in the composer.
    failure_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

/**
 * User-defined jobs that run a prompt on a schedule.
 *
 * `schedule_spec` is JSON whose shape depends on `schedule_kind`:
 * - once     `{ at: ISO instant }`
 * - interval `{ everyMinutes: number }`
 * - daily    `{ time: 'HH:mm' }`
 * - weekly   `{ time: 'HH:mm', weekdays: number[] }` (0 = Sunday)
 *
 * `timezone` is the IANA zone the wall-clock fields are read in, so a daily
 * 09:00 job stays at 09:00 for the user after a DST change rather than drifting
 * by an hour.
 *
 * `next_run_at` is stored so the poll is one indexed comparison; it is always
 * recomputed from the rule, never derived by adding a fixed offset.
 */
export const SCHEDULED_TASKS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    permission_mode TEXT,
    project_path TEXT NOT NULL,
    -- once | interval | daily | weekly
    schedule_kind TEXT NOT NULL,
    schedule_spec TEXT NOT NULL DEFAULT '{}',
    timezone TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at DATETIME NOT NULL,
    last_run_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * One execution of a scheduled task.
 *
 * Kept apart from `scheduled_tasks` so the task row stays small and the poll
 * never touches history. `session_id` deliberately has no foreign key: the
 * conversation can be deleted while the execution record stays as the audit
 * trail of what the task did.
 *
 * `status` is `running` while the provider turn is in flight, then `completed`,
 * `failed`, or `skipped` (a cycle that arrived while the previous run was still
 * going or while the global concurrency ceiling was reached).
 */
export const SCHEDULED_TASK_RUNS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    -- scheduled | manual
    trigger TEXT NOT NULL,
    -- running | completed | failed | skipped
    status TEXT NOT NULL,
    session_id TEXT,
    error TEXT,
    skipped_reason TEXT,
    scheduled_for DATETIME,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME,
    FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    custom_name TEXT,
    name_source TEXT NOT NULL DEFAULT 'legacy_unknown',
    -- 1 while custom_name is still the placeholder CloudCLI made from the
    -- first words of the first message. The provider's own title replaces a
    -- placeholder once; a name the user typed is never replaced.
    name_is_provisional BOOLEAN DEFAULT 0,
    project_path TEXT,
    jsonl_path TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- User-controlled priority for returning to an important conversation.
    -- Pinned sessions stay visible in the active recent-conversation feed.
    isPinned BOOLEAN DEFAULT 0,
    -- Permission mode this session runs with, recorded the same way so it
    -- follows the session to every browser instead of living in one.
    permission_mode TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    -- User-maintained ownership link: the session this one is filed under, or
    -- NULL for a top-level session. Deliberately NOT a foreign key (a self
    -- reference would force a table rebuild on SQLite); the delete paths clear
    -- it explicitly so children survive their parent (see sessions.db.ts).
    -- Constrained by the service, not the DB: one level deep; cross-project
    -- links are allowed because delegated child sessions may run elsewhere.
    parent_session_id TEXT,
    isArchived BOOLEAN DEFAULT 0,
    -- Marks a throwaway fork created by the "ask aside" (btw) drawer: a fully
    -- real session that must never appear in any user-visible list, must not be
    -- broadcast to clients, and is reclaimed as soon as the drawer closes.
    -- Read by the upsert broadcast (skip), the cleanup jobs (delete), and the
    -- visibility filters (exclude). Never exposed in session DTOs.
    is_ephemeral BOOLEAN NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    -- Timestamp of the newest main-line conversation event in the transcript,
    -- derived from the content itself rather than the file's mtime. NULL when
    -- the provider cannot supply one. Two consumers: the sessions watcher uses
    -- an unchanged value to tell a metadata-only touch from a real new message
    -- (so a bare file touch does not raise a false unread flag), and the read-state
    -- watermark compares against it to decide whether a session is unread.
    content_updated_at DATETIME,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Persistent custom-model library used by the Providers module.
 *
 * Only user-created models are stored here. Predefined models remain source-
 * controlled in each provider's `-models.provider.ts` adapter so they can be
 * updated without migrating application data. `model_id` is unique only within
 * a provider because different CLIs can accept the same identifier.
 *
 * `effort_values` (JSON array of level ids) and `effort_default` hold the
 * reasoning-effort levels the user declared for the model; both stay NULL when
 * none were declared. They sit after the timestamps so fresh installs match the
 * column order that `runMigrations` produces on upgraded databases.
 */
export const PROVIDER_MODELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'opencode', 'dsh', 'workbuddy', 'pi', 'zcode', 'omp', 'openclaw', 'traecli', 'antigravity')),
    model_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    effort_values TEXT DEFAULT NULL,
    effort_default TEXT DEFAULT NULL,
    UNIQUE(provider, model_id)
);
`;

/**
 * App-side MCP server catalog (the single source of truth for user-scope MCP).
 *
 * Each row is one MCP server definition plus one `enabled_<provider>` switch
 * per harness. The row is the SSOT: the harness-native config files are
 * projections of it (written by the providers module through the same
 * adapter used by the per-harness MCP pages), so editing here and toggling a
 * column is what moves a definition in or out of a harness file.
 *
 * `server_config` holds the connection definition as JSON, using the shape of
 * `ProviderMcpServer` minus `provider`/`scope`/`name`/`transport` (the last is
 * stored in its own column instead of being duplicated inside the JSON). It
 * stores the raw, unredacted values — response redaction happens at the REST
 * boundary, never before persistence.
 *
 * The provider set is hardcoded into the column list, mirroring
 * `provider_models`'s `CHECK (provider IN (...))`. Adding a harness therefore
 * needs an `ALTER TABLE` migration plus a constant update (known debt).
 */
export const MCP_SERVERS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,                     -- uuid; used as the route identity
    name TEXT NOT NULL UNIQUE,               -- catalog identity (= the key inside harness files)
    transport TEXT NOT NULL
        CHECK (transport IN ('stdio', 'http', 'sse')),
    server_config TEXT NOT NULL,
    enabled_claude BOOLEAN DEFAULT 0,
    enabled_cursor BOOLEAN DEFAULT 0,
    enabled_codex BOOLEAN DEFAULT 0,
    enabled_opencode BOOLEAN DEFAULT 0,
    enabled_dsh BOOLEAN DEFAULT 0,
    enabled_workbuddy BOOLEAN DEFAULT 0,
    enabled_pi BOOLEAN DEFAULT 0,
    enabled_zcode BOOLEAN DEFAULT 0,
    enabled_omp BOOLEAN DEFAULT 0,
    enabled_openclaw BOOLEAN DEFAULT 0,
    enabled_traecli BOOLEAN DEFAULT 0,
    enabled_antigravity BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Unsent composer text and queued messages, per user and per chat scope.
 *
 * `draft_scope` is a session id, or `project:<projectId>` for a chat that has
 * not been sent yet and therefore has no session. Storing this server-side is
 * what lets a message typed on a laptop be finished on a phone.
 */
export const SESSION_DRAFTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_drafts (
    user_id INTEGER NOT NULL,
    draft_scope TEXT NOT NULL,
    draft_text TEXT NOT NULL DEFAULT '',
    queued_message TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, draft_scope),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Per-user, per-session read watermark, so an unread indicator survives a
 * reload and follows the user to another device.
 *
 * `last_seen_at` is the session's `content_updated_at` as of the moment the
 * user left it — a content-level snapshot, not the local clock — so comparing
 * it with the current value is what tells "a new message arrived" from "the
 * file was touched". One row per (user, session) keeps writes conflict-free and
 * the table bounded, mirroring `session_drafts`; a session delete must clear
 * its rows explicitly (there is no foreign key into `sessions`).
 */
export const SESSION_READ_STATE_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_read_state (
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    last_seen_at DATETIME,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, session_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 *
 * Clearing a session's context leaves a provider session behind the same way,
 * with one difference recorded in \`reason\`: that transcript is still part of
 * the conversation the user sees, only no longer part of what the model reads.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    -- Why the session left it. 'edit' transcripts are a discarded version of
    -- the conversation and are never shown again; 'context_cleared' ones are
    -- earlier parts of the same conversation, still read back as its history.
    reason TEXT NOT NULL DEFAULT 'edit',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

/**
 * Login/session audit trail, one row per auth event.
 *
 * Records `login_success` / `login_failure` / `logout` / `register` /
 * `agent_auth_failure` with the source address and user agent so brute-force
 * and credential-stuffing attempts stay visible after the fact. `user_id` is
 * NULL for the failure kinds (`login_failure` / `agent_auth_failure`): the
 * attempted identity may not exist, and a failure row must not disclose whether
 * it did. `ip` is the transport source address, not proof of identity. Rows are
 * pruned on boot by the repository (90-day retention) and the gated failure
 * kinds are capacity-gated there so the public login endpoint and the machine
 * `/api/agent` endpoint cannot grow the table without bound.
 */
export const AUTH_EVENTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS auth_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,          -- 'login_success' | 'login_failure' | 'logout' | 'register' | 'agent_auth_failure'
    user_id INTEGER,                   -- subject user; NULL for login_failure / agent_auth_failure
    username TEXT,                     -- attempted username on failure (<=128 code points)
    ip TEXT,                           -- transport source address, not identity (<=64)
    user_agent TEXT,                   -- truncated to <=512 code points
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Frozen snapshots published at `/s/:token`.
 *
 * A share is a copy, not a pointer: the HTML file holds everything the viewer
 * sees, so the link keeps working after the session is renamed, continued, or
 * deleted. `session_id` is therefore deliberately not a foreign key.
 *
 * `token_hash` is what the public route looks a link up by; `token` keeps the
 * plaintext so the settings list can show and re-copy a link after the creation
 * dialog is gone. The trade is deliberate: this database already holds
 * `jwt_secret`, so a copy of it can mint a login anyway, and a share token adds
 * nothing to that. `file_name` is the share id, so the token never appears in a
 * path. Expiry and revocation are checked on every read; the row is kept after
 * revocation so a second DELETE still answers "already revoked" rather than
 * "unknown".
 */
export const SHARED_TRANSCRIPTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shared_transcripts (
    share_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    token TEXT,
    session_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    file_name TEXT NOT NULL,
    byte_size INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${API_KEYS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active);

${AUTH_DEVICES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_auth_devices_user_id ON auth_devices(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_devices_active ON auth_devices(user_id, revoked_at);

${USER_CREDENTIALS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_credentials_user_id ON user_credentials(user_id);
CREATE INDEX IF NOT EXISTS idx_user_credentials_type ON user_credentials(credential_type);
CREATE INDEX IF NOT EXISTS idx_user_credentials_active ON user_credentials(is_active);

${USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_notification_preferences_user_id ON user_notification_preferences(user_id);

${VAPID_KEYS_TABLE_SCHEMA_SQL}

${PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

${NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${PROVIDER_MODELS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
ON provider_models(provider, sort_order, id);

${MCP_SERVERS_TABLE_SCHEMA_SQL}

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SESSION_DRAFTS_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}

${AUTH_EVENTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_auth_events_created_at ON auth_events(created_at);
CREATE INDEX IF NOT EXISTS idx_auth_events_type ON auth_events(event_type);
CREATE INDEX IF NOT EXISTS idx_auth_events_username ON auth_events(username);

${SHARED_TRANSCRIPTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_shared_transcripts_session
ON shared_transcripts(session_id, created_at);
`;
