import { api } from '@/shared/api';
import { CODE_EDITOR_STORAGE_KEYS } from '@/shared/constants';
import type { FontSettingsState, PastedUserTheme, QuickReply, SettingsMainTab, SidebarSearchMode } from '@/shared/types';
import { readLegacyProviderModelSettings } from '@/shared/providerModelSettings';
import type { ProviderModelSettings } from '@/shared/providerModelSettings';

/**
 * The one reader and writer for the settings that used to live in browser
 * localStorage and now live in `auth.db`.
 *
 * The server is the source of truth — that is what makes a setting follow the
 * user from a laptop to a phone. localStorage keeps a mirror of the last known
 * server state purely so the very first paint is synchronous: without it the
 * app would flash the default light theme, the default language and a
 * collapsed sidebar on every load while the fetch was in flight.
 *
 * Reads are therefore synchronous against the mirror, and writes go to the
 * mirror immediately and to the server on a short debounce.
 */

/** Every setting the server stores for a user. */
export type UserPreferences = {
  theme: 'light' | 'dark';
  /**
   * The overlay theme the user picked, or null to follow the default for whichever
   * appearance `theme` resolves to. Kept apart from `theme` because the two axes are
   * orthogonal: `theme` is the only light/dark control, and this only picks which
   * `[data-theme]` overlay is layered on top of it.
   */
  themeId: string | null;
  /**
   * The themes the user pasted in the settings page. They live here rather than
   * in the host's themes folder precisely because this store is synced: a pasted
   * theme follows the user to their other devices, which is the whole point of
   * the second source (§5.4 v3). Only `@/shared/userThemePastes` reads or writes
   * them.
   */
  userThemePastes: PastedUserTheme[];
  /**
   * The format a newly pasted theme is written in: `json` for option A's token
   * map, `css` for option B's raw stylesheet. It is the settings page's advanced
   * mode, and it is read by `@/modules/settings/hooks/useThemePasteFormat`.
   *
   * This decides what the paste box compiles next, not how an entry already in
   * `userThemePastes` is read — each of those records the format it was written
   * in (`PastedUserTheme.format`), so switching modes never re-reads a stored
   * theme as something else.
   */
  themePasteFormat: 'json' | 'css';
  userLanguage: string;
  tasksEnabled: boolean;
  /** Which section the sidebar's mode strip is on, so a reload lands back on it. */
  sidebarSearchMode: SidebarSearchMode;
  /**
   * The settings dialog section the user was last on, so reopening Settings
   * resumes there instead of resetting to the default. Only
   * `@/modules/settings/hooks/useSettingsController` reads or writes it; a
   * value this build no longer has falls back to the dialog's own default.
   */
  settingsLastTab: SettingsMainTab;
  claudePermissions: unknown;
  cursorPermissions: unknown;
  codexPermissions: unknown;
  opencodePermissions: unknown;
  dshPermissions: unknown;
  workbuddyPermissions: unknown;
  piPermissions: unknown;
  zcodePermissions: unknown;
  ompPermissions: unknown;
  openclawPermissions: unknown;
  traecliPermissions: unknown;
  antigravityPermissions: unknown;
  codeEditorSettings: unknown;
  uiPreferences: unknown;
  /** The composer's saved snippets; only `@/shared/quickReplies` reads or writes them. */
  quickReplies: QuickReply[];
  /**
   * How many times the user has picked each slash command or skill, keyed by
   * `SlashCommand.name`. It lives here, synced, rather than in localStorage so
   * the count follows the account across devices; only
   * `@/modules/chat/hooks/useSlashCommands` reads or writes it.
   *
   * The key is the command name because that name is derived from the skill
   * file itself (frontmatter / directory name) and is therefore the same on
   * every device — unlike the per-device `projectId` it used to be filed under.
   * Whether a name surfaces in a given project's menu is decided by that
   * project's own scanned command list, never by what is recorded here.
   */
  commandUsage: Record<string, number>;
  selectedProvider: string;
  fontSettings: FontSettingsState;
  providerModelSettings: ProviderModelSettings;
  /** The font names the user typed for chat messages; empty means the default. */
  chatFontFamily: string;
};

export type UserPreferenceKey = keyof UserPreferences;

/** Fired after any preference changes, from a local write or from a hydrate. */
export const USER_PREFERENCES_CHANGED_EVENT = 'user-preferences:changed';

/** The single localStorage blob mirroring the server's copy. */
const MIRROR_STORAGE_KEY = 'user-preferences';

/**
 * Long enough to collapse a burst of edits (dragging the font-size select,
 * toggling several switches) into one request, short enough that closing the
 * tab right after a change almost never loses it.
 */
const SERVER_WRITE_DEBOUNCE_MS = 400;

/**
 * The localStorage keys each preference was read from before this module.
 *
 * Kept so an existing install does not lose its settings on upgrade: on the
 * first hydrate, any key the server has never seen is seeded from its legacy
 * location and pushed up. Removing an entry here silently resets that setting
 * for every user who has not opened the app since the migration.
 */
const LEGACY_STORAGE_KEYS: Record<UserPreferenceKey, string> = {
  theme: 'theme',
  // A theme overlay pick never had a browser-local home: the appearance did, and
  // this key is the one thing the appearance cannot express. An empty legacy key
  // is therefore what keeps it unset rather than seeded from a stale value.
  themeId: '',
  // Pasted themes never had a browser-local home either, and an empty legacy key
  // is what leaves the list unset so the server's copy (or an empty list) is what
  // this device starts from.
  userThemePastes: '',
  // The paste format never had a browser-local home either, and an empty key
  // leaves it unset so the server's copy wins — or, with none, the reader's own
  // default, which is option A's format (the safe one).
  themePasteFormat: '',
  userLanguage: 'userLanguage',
  tasksEnabled: 'tasks-enabled',
  // Never had a browser-local home. An empty legacy key leaves it unset, so the
  // server's copy wins and a fresh install starts on `projects`.
  sidebarSearchMode: '',
  // Never had a browser-local home either: a fresh install opens the dialog on
  // its own default tab, which the controller supplies.
  settingsLastTab: '',
  claudePermissions: 'claude-settings',
  cursorPermissions: 'cursor-tools-settings',
  codexPermissions: 'codex-settings',
  opencodePermissions: 'opencode-settings',
  // DSH and WorkBuddy never had tool-settings storage. Keep these empty so
  // hydration creates independent server-backed preferences without trying to
  // interpret either provider's unrelated legacy configuration.
  dshPermissions: '',
  workbuddyPermissions: '',
  piPermissions: '',
  zcodePermissions: '',
  ompPermissions: '',
  openclawPermissions: '',
  traecliPermissions: '',
  antigravityPermissions: '',
  // Unused: the four code-editor settings never shared one key, so they are
  // read by readLegacyCodeEditorSettings instead.
  codeEditorSettings: '',
  uiPreferences: 'uiPreferences',
  // Quick replies never had a browser-local home, and an empty legacy key is
  // what leaves the preference unset so the shipped snippets keep being
  // rendered from i18n instead of being frozen into the user's own list.
  quickReplies: '',
  // Command usage never had a browser-local home: it was stored per project
  // under `command_history_<projectId>`, a shape this single key cannot imply,
  // so no migration is attempted (the old keys stay behind, unused). An empty
  // legacy key is what leaves it unset so the server's copy — or an empty map —
  // is what this device starts from.
  commandUsage: '',
  selectedProvider: 'selected-provider',
  // Migrated from the six legacy `fontSettings.*` keys.
  fontSettings: '',
  // Migrated from provider-specific `*-model` and `*-effort` keys.
  providerModelSettings: '',
  // Unused: this preference was never kept in localStorage.
  chatFontFamily: '',
};

const PREFERENCE_KEYS = Object.keys(LEGACY_STORAGE_KEYS) as UserPreferenceKey[];

type PreferenceRecord = Partial<Record<UserPreferenceKey, unknown>>;

const listeners = new Set<() => void>();

let preferences: PreferenceRecord = {};
let pendingServerWrites: PreferenceRecord = {};
let serverWriteTimer: ReturnType<typeof setTimeout> | null = null;
let hasHydrated = false;

/**
 * Values that must win over the server's copy the next time preferences hydrate.
 * See `preferLocalValueOnHydrate` for why such a thing has to exist.
 */
let hydrateOverrides: PreferenceRecord = {};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

function readMirror(): PreferenceRecord {
  try {
    const raw = localStorage.getItem(MIRROR_STORAGE_KEY);
    if (!raw) {
      return {};
    }

    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as PreferenceRecord) : {};
  } catch {
    return {};
  }
}

function writeMirror(): void {
  try {
    localStorage.setItem(MIRROR_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // A full or unavailable localStorage costs the first-paint optimization,
    // not the setting itself — the server copy is authoritative.
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(USER_PREFERENCES_CHANGED_EVENT));
  }
}

function flushServerWrites(): void {
  serverWriteTimer = null;
  const updates = pendingServerWrites;
  pendingServerWrites = {};

  if (Object.keys(updates).length === 0) {
    return;
  }

  // A save that fails must never surface as an unhandled rejection out of a
  // timer callback: the mirror already holds the value, and the next write
  // re-sends it.
  try {
    void api.user.savePreferences(updates as Record<string, unknown>).catch((error: unknown) => {
      console.error('Failed to save user preferences:', error);
    });
  } catch (error) {
    console.error('Failed to save user preferences:', error);
  }
}

function queueServerWrite(updates: PreferenceRecord): void {
  pendingServerWrites = { ...pendingServerWrites, ...updates };

  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
  }
  serverWriteTimer = setTimeout(flushServerWrites, SERVER_WRITE_DEBOUNCE_MS);
}

/**
 * Reads one preference, or `fallback` when the user has never set it.
 *
 * Synchronous by design: callers include module-level initializers and
 * `useState` initial values that run before any fetch could resolve.
 */
export function readUserPreference<T>(key: UserPreferenceKey, fallback: T): T {
  const value = preferences[key];
  return value === undefined || value === null ? fallback : (value as T);
}

/** Writes one preference through to the mirror, the listeners and the server. */
export function writeUserPreference(key: UserPreferenceKey, value: unknown): void {
  if (JSON.stringify(preferences[key]) === JSON.stringify(value)) {
    return;
  }

  preferences = { ...preferences, [key]: value };
  writeMirror();
  queueServerWrite({ [key]: value });
  notifyListeners();
}

/** Writes several preferences as one change, so listeners re-render once. */
export function writeUserPreferences(updates: PreferenceRecord): void {
  const changed: PreferenceRecord = {};
  for (const [key, value] of Object.entries(updates) as Array<[UserPreferenceKey, unknown]>) {
    if (JSON.stringify(preferences[key]) !== JSON.stringify(value)) {
      changed[key] = value;
    }
  }

  if (Object.keys(changed).length === 0) {
    return;
  }

  preferences = { ...preferences, ...changed };
  writeMirror();
  queueServerWrite(changed);
  notifyListeners();
}

/**
 * Makes `value` win over the server's copy of `key` when preferences hydrate,
 * and pushes it up so the server agrees.
 *
 * A plain local write is not enough for this. Hydration adopts the server's copy
 * wholesale, so a value written *before* the client has a session — when the
 * server cannot be told yet — would be replaced by the very copy it was meant to
 * supersede. The theme reset channel is exactly that case: it clears a pick on
 * the strength of a URL parameter at boot, and the hydrate that follows would
 * otherwise put the unusable pick straight back (§5.6).
 */
export function preferLocalValueOnHydrate(key: UserPreferenceKey, value: unknown): void {
  hydrateOverrides = { ...hydrateOverrides, [key]: value };
}

/** Subscribes to any preference change; returns the unsubscribe function. */
export function subscribeToUserPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Reads what a preference was stored under before this module existed.
 *
 * `claude-settings` held several settings in one blob, so `claudePermissions`
 * is pulled out of it rather than read as the whole record.
 */
function readLegacyPreference(key: UserPreferenceKey): unknown {
  const storageKey = LEGACY_STORAGE_KEYS[key];
  if (!storageKey) {
    return undefined;
  }

  let raw: string | null = null;
  try {
    raw = localStorage.getItem(storageKey);
  } catch {
    return undefined;
  }

  if (raw === null) {
    return undefined;
  }

  if (key === 'theme' || key === 'userLanguage' || key === 'selectedProvider') {
    return raw;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (key === 'claudePermissions') {
    if (!isRecord(parsed)) {
      return undefined;
    }
    // The sort order rides along in the same legacy blob but is its own
    // preference now, so it is deliberately not copied into the permissions.
    const { allowedTools, disallowedTools, skipPermissions } = parsed;
    return { allowedTools, disallowedTools, skipPermissions };
  }

  return parsed;
}

/**
 * Reads the four code-editor settings, which never shared a single key.
 *
 * They were stored as four separate strings, so unlike every other legacy
 * value there is nothing to `JSON.parse` — hence the dedicated reader.
 */
function readLegacyFontSettings(): unknown {
  try {
    const settings: Record<string, string> = {};
    for (const key of ['uiFontSize', 'terminalFontSize', 'fontFamily', 'codeFontSize', 'codeFontFamily', 'terminalFontFamily']) {
      const value = localStorage.getItem(`fontSettings.${key}`);
      if (value !== null) settings[key] = value;
    }
    return Object.keys(settings).length > 0 ? settings : undefined;
  } catch {
    return undefined;
  }
}

function readLegacyCodeEditorSettings(): unknown {
  try {
    const wordWrap = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.wordWrap);
    const showMinimap = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.showMinimap);
    const lineNumbers = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.lineNumbers);
    const fontSize = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.fontSize);

    if (wordWrap === null && showMinimap === null && lineNumbers === null && fontSize === null) {
      return undefined;
    }

    const settings: Record<string, unknown> = {};
    if (wordWrap !== null) settings.wordWrap = wordWrap !== 'false';
    if (showMinimap !== null) settings.showMinimap = showMinimap !== 'false';
    if (lineNumbers !== null) settings.lineNumbers = lineNumbers !== 'false';
    if (fontSize !== null) settings.fontSize = fontSize;
    return settings;
  } catch {
    return undefined;
  }
}

/**
 * Loads the server's copy and adopts it as the source of truth.
 *
 * Called once the user is authenticated. Any key the server has never seen is
 * seeded from wherever it used to live in localStorage and pushed up, so the
 * settings an existing install already had survive the move.
 */
export async function hydrateUserPreferences(): Promise<void> {
  let serverPreferences: PreferenceRecord = {};

  try {
    const response = await api.user.preferences();
    if (response.ok) {
      const payload = (await response.json()) as { preferences?: unknown };
      if (isRecord(payload.preferences)) {
        serverPreferences = payload.preferences as PreferenceRecord;
      }
    }
  } catch (error) {
    // Keep whatever the mirror holds; an offline load must still render the
    // user's own theme and language rather than snapping back to defaults.
    console.error('Failed to load user preferences:', error);
    return;
  }

  const migrated: PreferenceRecord = {};
  for (const key of PREFERENCE_KEYS) {
    if (serverPreferences[key] !== undefined) {
      continue;
    }

    const legacyValue = key === 'codeEditorSettings'
      ? readLegacyCodeEditorSettings()
      : key === 'fontSettings'
        ? readLegacyFontSettings()
        : key === 'providerModelSettings'
          ? readLegacyProviderModelSettings()
          : readLegacyPreference(key);

    if (legacyValue !== undefined) {
      migrated[key] = legacyValue;
    }
  }

  // A local value that outranks the server's copy on this load. It is queued as
  // a migration rather than merely adopted: the point of the override is that
  // the value sticks, so the server has to end up holding it too (§5.6).
  for (const [key, value] of Object.entries(hydrateOverrides) as Array<[UserPreferenceKey, unknown]>) {
    serverPreferences[key] = value;
    migrated[key] = value;
  }
  hydrateOverrides = {};

  // Anything still queued for a key the server just answered for was computed
  // from pre-hydrate state and is now stale. Letting it flush would push this
  // device's start-up value over the one that was just fetched — the exact
  // shape of a preference silently resetting itself on a second device.
  for (const key of Object.keys(serverPreferences) as UserPreferenceKey[]) {
    delete pendingServerWrites[key];
  }

  preferences = { ...serverPreferences, ...migrated };
  hasHydrated = true;
  writeMirror();

  if (Object.keys(migrated).length > 0) {
    queueServerWrite(migrated);
  }

  notifyListeners();
}

/** True once the server's copy has been read at least one time this session. */
export function hasHydratedUserPreferences(): boolean {
  return hasHydrated;
}

/**
 * Drops the in-memory and mirrored copies on sign-out, so the next user on
 * this device does not start out looking at the previous user's settings.
 */
export function resetUserPreferences(): void {
  preferences = {};
  pendingServerWrites = {};
  // An override belongs to the user who asked for it, so it does not outlive
  // their session: the next user on this device must not inherit a cleared pick.
  hydrateOverrides = {};
  hasHydrated = false;
  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
    serverWriteTimer = null;
  }
  try {
    localStorage.removeItem(MIRROR_STORAGE_KEY);
  } catch {
    // Nothing to do: the in-memory copy is already cleared.
  }
  notifyListeners();
}

// The mirror is read at module load rather than on first use because the theme
// and language readers run during module initialization, before any component
// has mounted.
if (typeof localStorage !== 'undefined') {
  preferences = readMirror();
}

// A second tab on this device writes the same mirror blob (a code-editor or
// theme change there, for instance). `storage` events never reach the writing
// tab, only the other tabs, so this handler is what keeps each tab's in-memory
// copy current without a server round-trip. The freshly-read mirror is
// authoritative; anything still queued from before the event is stale relative
// to it and would push an outdated value over the copy the other tab just wrote.
if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== MIRROR_STORAGE_KEY) {
      return;
    }
    preferences = readMirror();
    pendingServerWrites = {};
    notifyListeners();
  });
}
