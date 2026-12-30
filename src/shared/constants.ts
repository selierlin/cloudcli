import {
  Activity,
  Bell,
  Bot,
  GitBranch,
  Globe,
  Info,
  KeyRound,
  ListChecks,
  MonitorPlay,
  Palette,
  Plug,
  ScrollText,
  Server,
  Share2,
  Zap,
} from 'lucide-react';
import type { ComponentType } from 'react';

import type { FileStatusCode, LLMProvider, McpAddBlockedReason, McpProvider, McpScope, McpTransport, SettingsMainTab, ThemeManifest } from '@/shared/types';
import type { UserPreferenceKey } from '@/shared/userSettings';

/** The four buckets the git changes view sorts working-tree files into. */
type GitStatusFileGroup = 'modified' | 'added' | 'deleted' | 'untracked';

//----------------- BRANDING ------------

/**
 * Font stack used to render the CloudCLI wordmark consistently wherever the brand name
 * appears as text. Apply it inline so the wordmark does not inherit a themed font.
 */
export const CLOUDCLI_WORDMARK_FONT_FAMILY =
  'ui-sans-serif, system-ui, sans-serif, Apple Color Emoji, Segoe UI Emoji, Segoe UI Symbol, Noto Color Emoji';

// ---------------------------

//----------------- APPLICATION VERSION ------------

/**
 * Version of the installed package, baked into the client bundle at build time.
 * Compare it with the version reported by `/health` to detect a package that was
 * updated without restarting the server. Empty outside a Vite build (for example
 * under the `tsx` test runner), where no build-time value is injected.
 */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';

// ---------------------------

//----------------- SETTINGS NAVIGATION ------------

/** Shape of one entry in `SETTINGS_MAIN_TABS`; only that constant needs it. */
type SettingsMainTabMeta = {
  id: SettingsMainTab;
  label: string;
  keywords: string;
  icon: ComponentType<{ className?: string }>;
};

/**
 * The ordered list of top-level settings tabs. The settings sidebar renders it directly and
 * the command palette turns each entry into an "open settings" command, so both stay in sync.
 */
export const SETTINGS_MAIN_TABS: SettingsMainTabMeta[] = [
  { id: 'agents', label: 'Agents', keywords: 'agents subagents claude code', icon: Bot },
  { id: 'appearance', label: 'Appearance', keywords: 'appearance theme dark light language', icon: Palette },
  { id: 'git', label: 'Git', keywords: 'git github commits', icon: GitBranch },
  { id: 'api', label: 'API Tokens', keywords: 'api tokens auth keys', icon: KeyRound },
  { id: 'loginLog', label: 'Login Log', keywords: 'login log audit security events signin signout', icon: ScrollText },
  { id: 'shares', label: 'Shared Links', keywords: 'share shared links public transcripts revoke', icon: Share2 },
  { id: 'quickReplies', label: 'Quick Replies', keywords: 'quick replies snippets canned prompts phrases composer', icon: Zap },
  { id: 'tasks', label: 'Tasks', keywords: 'tasks taskmaster', icon: ListChecks },
  { id: 'browser', label: 'Browser', keywords: 'browser playwright chromium automation', icon: MonitorPlay },
  { id: 'mcp', label: 'MCP', keywords: 'mcp model context protocol servers matrix', icon: Server },
  { id: 'notifications', label: 'Notifications', keywords: 'notifications alerts push', icon: Bell },
  { id: 'plugins', label: 'Plugins', keywords: 'plugins extensions integrations', icon: Plug },
  { id: 'network', label: 'Network', keywords: 'network proxy http https gateway no_proxy', icon: Globe },
  { id: 'diagnostics', label: 'Diagnostics', keywords: 'diagnostics recorder frames scroll debug', icon: Activity },
  { id: 'about', label: 'About', keywords: 'about version info', icon: Info },
];

// ---------------------------

//----------------- CHAT REASONING EFFORT ------------

/**
 * Sentinel effort value meaning "use whatever the model defaults to". The composer's model
 * menu renders it as the first choice and the provider state treats it as "no explicit effort".
 */
export const DEFAULT_EFFORT_VALUE = 'default';

// ---------------------------

//----------------- CHAT ATTACHMENT LIMITS ------------

/** Most files the chat composer holds at once; the composer refuses the rest and names them in its rejection notice. */
export const MAX_CHAT_ATTACHMENT_COUNT = 10;

/** Largest single chat attachment, in megabytes. Source of truth for the byte limit below and for the size shown in the rejection notice. */
export const MAX_CHAT_ATTACHMENT_SIZE_MB = 10;

/** `MAX_CHAT_ATTACHMENT_SIZE_MB` in bytes, for comparing against `File.size` when a file is attached. */
export const MAX_CHAT_ATTACHMENT_SIZE_BYTES = MAX_CHAT_ATTACHMENT_SIZE_MB * 1024 * 1024;

// ---------------------------

//----------------- GIT CHANGE GROUPS ------------

/** Shape of one entry in `FILE_STATUS_GROUPS`; only that constant needs it. */
type GitStatusGroupEntry = {
  key: GitStatusFileGroup;
  status: FileStatusCode;
};

/**
 * The order in which the git changes view groups files, and the status code each group holds.
 * Both the change list and the status-grouping helper iterate it so the two stay aligned.
 */
export const FILE_STATUS_GROUPS: GitStatusGroupEntry[] = [
  { key: 'modified', status: 'M' },
  { key: 'added', status: 'A' },
  { key: 'deleted', status: 'D' },
  { key: 'untracked', status: 'U' },
];

// ---------------------------

//----------------- MCP SERVER CAPABILITIES ------------

/** Display name for each provider that can host MCP servers, used in headings and buttons. */
export const MCP_PROVIDER_NAMES: Record<McpProvider, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  dsh: 'DeepSeek Harness',
  pi: 'Pi',
  omp: 'OMP',
  openclaw: 'OpenClaw',
  workbuddy: 'WorkBuddy',
  traecli: 'TRAE',
  zcode: 'ZCode',
  antigravity: 'Antigravity',
};

/** Scopes each provider can install an MCP server into; drives the scope selector and validation. */
export const MCP_SUPPORTED_SCOPES: Record<McpProvider, McpScope[]> = {
  claude: ['user', 'project', 'local'],
  cursor: ['user', 'project'],
  codex: ['user', 'project'],
  opencode: ['user', 'project'],
  // The harness has no per-project MCP scope: every server it mounts comes from
  // its Cordis composition, whose machine-level layer CloudCLI writes.
  dsh: ['user'],
  workbuddy: ['user', 'local', 'project'],
  // Pi 1.0+ has native MCP support backed by `~/.pi/agent/mcp.json` (or the
  // `PI_CODING_AGENT_DIR` override); only the user scope is offered here.
  pi: ['user'],
  zcode: ['user', 'project'],
  // OMP reads MCP servers from config files it owns (`.mcp.json`, `mcp.json`,
  // `.claude.json`, `.cursor/mcp.json`, `.vscode/mcp.json`); CloudCLI does not
  // manage them yet, so no scope is offered.
  omp: [],
  // OpenClaw keeps `mcp.servers` in `~/.openclaw/openclaw.json` with a single
  // user scope, but CloudCLI does not project into that file yet.
  openclaw: [],
  // TRAE CLI keeps `mcp_servers` in `~/.trae/traecli.toml`; `traecli mcp` has
  // no per-project scope, so only the user scope is offered.
  traecli: ['user'],
  // The CLI reads one global `~/.gemini/config/mcp_config.json`; there is no
  // per-project MCP scope.
  antigravity: ['user'],
};

/** Transports each provider can talk to an MCP server over; drives the transport selector and validation. */
export const MCP_SUPPORTED_TRANSPORTS: Record<McpProvider, McpTransport[]> = {
  claude: ['stdio', 'http', 'sse'],
  cursor: ['stdio', 'http'],
  codex: ['stdio', 'http'],
  opencode: ['stdio', 'http'],
  // DSH's ACP layer takes stdio and streamable HTTP only and rejects SSE, even
  // though the harness can host MCP servers itself.
  dsh: ['stdio', 'http'],
  workbuddy: ['stdio', 'http', 'sse'],
  // Pi speaks stdio and streamable HTTP only; its `mcp.json` rejects SSE.
  pi: ['stdio', 'http'],
  zcode: ['stdio', 'http', 'sse'],
  omp: [],
  openclaw: [],
  // TRAE CLI speaks stdio and streamable HTTP; `traecli mcp` has no SSE flag.
  traecli: ['stdio', 'http'],
  // Stdio (`command`) and Streamable HTTP (`url`); legacy SSE is refused.
  antigravity: ['stdio', 'http'],
};

/** Transports offered when configuring a global (provider-agnostic) MCP server; each provider accepts or rejects them individually, so the global entry does not narrow the list. */
export const MCP_GLOBAL_SUPPORTED_TRANSPORTS: McpTransport[] = ['stdio', 'http', 'sse'];

/**
 * Tool name the backend gives an MCP server's request for input ("elicitation") when it
 * forwards it as a permission request. The permission banner draws it with the elicitation
 * panel, and the composer steps aside while one is open, as it does for a question.
 */
export const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

/** Scopes offered when configuring a global (provider-agnostic) MCP server; a provider that does not support the chosen scope reports a per-provider failure instead of failing the whole add. */
export const MCP_GLOBAL_SUPPORTED_SCOPES: McpScope[] = ['user', 'project', 'local'];

/** Why a provider cannot store an app-managed MCP server at all, or null when it can; drives the disabled add entries and the pre-submit impact preview. */
export const MCP_ADD_BLOCKED_REASON: Record<McpProvider, McpAddBlockedReason | null> = {
  claude: null,
  cursor: null,
  codex: null,
  opencode: null,
  // CloudCLI writes into a marked block of the harness's own home patch layer,
  // so app-managed writes are allowed; the block coexists with the user's own
  // entries, which stay read-only.
  dsh: null,
  pi: null,
  // OMP has native MCP support, but it configures its servers in its own files
  // rather than through CloudCLI, which is what `harnessManaged` reports.
  omp: 'harnessManaged',
  // OpenClaw likewise keeps `mcp.servers` in its own `openclaw.json`.
  openclaw: 'harnessManaged',
  workbuddy: null,
  traecli: null,
  zcode: null,
  antigravity: null,
};

/** Whether a provider honours an MCP server's working-directory setting; the form hides the field when it does not. */
export const MCP_SUPPORTS_WORKING_DIRECTORY: Record<McpProvider, boolean> = {
  claude: false,
  cursor: false,
  codex: true,
  opencode: false,
  dsh: false,
  workbuddy: false,
  pi: true,
  zcode: false,
  omp: false,
  openclaw: false,
  // TRAE CLI's stdio entries accept `cwd`, like Codex's.
  traecli: true,
  // `mcp_config.json` has no working-directory key for stdio entries.
  antigravity: false,
};

/**
 * The harness whose capability flags drive the catalog entry form.
 *
 * A catalog entry is a cross-harness definition rather than one harness's
 * server, so the form's per-harness `provider` prop has no counterpart on it.
 * `McpServerFormModal` reads three provider-keyed tables to decide what to
 * show, and codex is the only harness that unlocks every field a catalog entry
 * can hold (`cwd` via the table above, plus the codex-only `envVars` /
 * `bearerTokenEnvVar`). The transport list is supplied explicitly, since a
 * catalog entry may use a transport that codex itself cannot speak and simply
 * stay switched off for it.
 */
export const MCP_CATALOG_FORM_PROVIDER: McpProvider = 'codex';

// ---------------------------

//----------------- QUICK SETTINGS PANEL ROWS ------------

/** Bordered groups in the preferences, export and MCP lists. */
export const SETTING_GROUP_CLASS =
  'divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card';

/** Shared spacing and interaction feedback for rows inside a drawer group. */
export const SETTING_ROW_CLASS =
  'flex items-center justify-between gap-2 px-3 py-2.5 motion-safe:transition-colors hover:bg-muted/50 focus-within:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent';

// ---------------------------

//----------------- SESSION LOADING MODE ------------

/**
 * Browser-local key selecting the paged-history contract (`turns` unless it
 * reads `cursor`). It stays per device rather than in the synced preference
 * store: the cursor protocol is an experiment a user turns on for one browser,
 * not a setting that should follow the account. The chat store reads it, and
 * the quick settings drawer writes it from the experimental switch.
 */
export const SESSION_STORE_MODE_STORAGE_KEY = 'cloudcli.sessionStoreMode';

/**
 * Byte ceiling for an unbounded history read on the Capacitor native shell.
 *
 * A phone cannot hold a 100 MB transcript in its JS heap, so both "load all"
 * and the export section's full download ask the server to refuse an over-size
 * read before sending it. Desktop reads stay uncapped: the browser has the
 * memory, and a refusal there would remove a capability rather than protect one.
 */
export const NATIVE_FULL_TRANSCRIPT_MAX_BYTES = 20 * 1024 * 1024;

// ---------------------------

//----------------- TERMINAL TIMING ------------

/**
 * Delay before the terminal is measured and fitted after it is attached. Gives the browser one
 * layout pass so the initial fit and the resize message sent to the backend use real dimensions.
 */
export const TERMINAL_INIT_DELAY_MS = 100;

// ---------------------------

//----------------- CODE EDITOR DISPLAY SETTINGS ------------

/**
 * The four localStorage keys the code-editor display settings used to live
 * under, kept only so `userSettings` can migrate an existing install onto the
 * stored `codeEditorSettings` preference. Nothing writes them any more.
 */
export const CODE_EDITOR_STORAGE_KEYS = {
  wordWrap: 'codeEditorWordWrap',
  showMinimap: 'codeEditorShowMinimap',
  lineNumbers: 'codeEditorLineNumbers',
  fontSize: 'codeEditorFontSize',
} as const;

/**
 * Values applied when a code-editor setting has never been written. These are
 * the editor's own historical defaults; the settings dialog used to carry its
 * own copy with a different fontSize, so merely opening it rewrote the user's
 * editor font.
 */
export const CODE_EDITOR_DEFAULTS = {
  wordWrap: false,
  showMinimap: true,
  lineNumbers: true,
  fontSize: '12',
} as const;


// ---------------------------

//----------------- PROVIDER AUTHENTICATION ------------

/**
 * Providers whose CLI has an interactive login command CloudCLI can run in its
 * embedded terminal, owned by the provider-auth module's login modal.
 *
 * Every other provider authenticates out-of-band — through its desktop app, a
 * config file, or a key in its own environment — so the settings account panel
 * and the onboarding connection cards must not offer them a login button.
 */
export const PROVIDERS_WITH_IN_APP_LOGIN: LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode'];

// ---------------------------

//----------------- PROVIDER MODEL CATALOG ------------

/**
 * Window event announcing that a provider's model catalog may have changed on the
 * server and cached copies should be re-fetched.
 *
 * Dispatched by the settings module after a provider settings source is saved
 * (the active settings file can carry ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_*_MODEL
 * mappings that the backend folds into the catalog), and observed by the chat
 * module's `useChatProviderState`, whose catalog is otherwise fetched once per
 * app mount and would keep showing stale model labels.
 */
export const PROVIDER_MODELS_CHANGED_EVENT = 'provider-models:changed';

// ---------------------------

//----------------- PROVIDER TOOL SETTINGS STORAGE ------------

/**
 * Per-provider preference key holding that provider's tool-permission
 * settings, sent with every `chat.send`.
 *
 * `opencode` intentionally maps to its own key even though no settings UI
 * writes it yet: without the entry the lookup would fall through to Claude's
 * key and OpenCode sessions would silently inherit Claude's `skipPermissions`.
 * DSH and WorkBuddy likewise keep their defaults separate from every other
 * provider until either gains a dedicated tool-permission UI.
 */
export const PROVIDER_PERMISSION_PREFERENCE_KEYS: Record<LLMProvider, UserPreferenceKey> = {
  claude: 'claudePermissions',
  cursor: 'cursorPermissions',
  codex: 'codexPermissions',
  opencode: 'opencodePermissions',
  dsh: 'dshPermissions',
  workbuddy: 'workbuddyPermissions',
  pi: 'piPermissions',
  zcode: 'zcodePermissions',
  omp: 'ompPermissions',
  openclaw: 'openclawPermissions',
  traecli: 'traecliPermissions',
  antigravity: 'antigravityPermissions',
};

/**
 * Browser-local blob holding WorkBuddy's permission pick.
 *
 * Unlike every other provider, WorkBuddy does not keep its mode in the synced
 * preference store: the picker writes this per-device key instead. The settings
 * controller (read + write) and the composer's default-mode fallback must agree
 * on the literal, so it is shared here rather than spelled out on both sides.
 */
export const WORKBUDDY_SETTINGS_STORAGE_KEY = 'workbuddy-settings';

// ---------------------------

//----------------- NATIVE STORAGE KEYS ------------

/**
 * Key holding the server picker's saved list, written through `@capacitor/preferences`
 * (which stores it in native UserDefaults). The restore-target tracker reads it to skip
 * origins that are no longer saved, and the server menu reads it to list saved servers.
 *
 * `mobile/www/picker.js` writes the same literal string because that file is plain JS
 * loaded directly by the picker page and cannot import this constant; changing one side
 * without the other silently breaks both the saved-server list and session restore.
 */
export const CLOUDCLI_SERVERS_KEY = 'cloudcli.servers';

/**
 * Key holding the display name of the server the native shell is currently
 * showing, written before every switch so the sidebar title and the launch
 * splash can label the incoming server before its WebView has loaded. Only a
 * fallback: the sidebar prefers reverse-looking it up by origin, because this
 * scalar is shared across every live WebView and can be overwritten by a
 * hidden sibling. `mobile/www/picker.js` writes the same literal.
 */
export const CLOUDCLI_SERVER_NAME_KEY = 'cloudcli.serverName';

/**
 * Key holding the URL of the server picker page, written by the picker when it
 * connects. Remote pages read it to navigate "back to server list" without
 * bundling the picker's address. `mobile/www/picker.js` writes the same literal.
 */
export const CLOUDCLI_PICKER_URL_KEY = 'cloudcli.pickerUrl';

// ---------------------------

//----------------- THEMES ------------

/**
 * The themes shipped with the app, in selector order. `cc-light` and `cc-dark`
 * are the two default appearances and declare no overlay of their own: their
 * palette is exactly the one `src/index.css` declares in `:root` / `.dark`, and
 * they are what `data-theme` falls back to when no overlay is picked (which is
 * why they are not offered in the selector — "no overlay" is the absence of a
 * `themeId`, not one of these ids).
 *
 * Every further built-in theme is an overlay: `appearance: 'system'`, applied
 * through the `[data-theme="<id>"]` rules the stylesheet declares outside any
 * `@layer`. An overlay theme paints both appearances, so the light/dark capsule
 * stays the single appearance control. `coverage` says how far it reaches
 * (`accent` = the accent family only, `full` = substrate, terminal, editor and
 * graph as well) and is what the selector's badge reports.
 *
 * Read by the theme provider, which writes the id matching the current
 * appearance to `<html data-theme>`, and by the appearance settings' theme
 * selector.
 */
export const BUILTIN_THEMES: ThemeManifest[] = [
  {
    id: 'cc-light',
    name: '默认（浅色）',
    nameEn: 'Light',
    appearance: 'light',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-dark',
    name: '默认（深色）',
    nameEn: 'Dark',
    appearance: 'dark',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-ocean',
    name: '海洋',
    nameEn: 'Ocean',
    appearance: 'system',
    source: 'builtin',
    coverage: 'accent',
  },
  {
    id: 'cc-catppuccin',
    name: '卡布奇诺',
    nameEn: 'Catppuccin',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-islands',
    name: '岛屿',
    nameEn: 'Islands',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-onedark',
    name: '暗夜一号',
    nameEn: 'One Dark',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-onedark-vivid',
    name: '暗夜一号·浓彩',
    nameEn: 'One Dark Vivid',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-dracula',
    name: '德古拉',
    nameEn: 'Dracula',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-gruvbox',
    name: '复古盒',
    nameEn: 'Gruvbox',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-kanagawa',
    name: '神奈川',
    nameEn: 'Kanagawa',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
  {
    id: 'cc-tokyo-night',
    name: '东京夜',
    nameEn: 'Tokyo Night',
    appearance: 'system',
    source: 'builtin',
    coverage: 'full',
  },
];

// ---------------------------

//----------------- SESSION OWNERSHIP DRAG ------------

/**
 * Drag payload type for the sidebar's session-ownership drag & drop. Both the
 * drag source and the drop targets read it, so a drop can be told apart from an
 * unrelated drag that happens to pass over a row (a file from the desktop, a
 * link): only a drag carrying this type is treated as a session being filed.
 */
export const SESSION_OWNERSHIP_DRAG_MIME = 'application/x-cloudcli-session';

// ---------------------------

//----------------- TEXT INPUT COMPOSITION ------------

/**
 * How long after an IME composition ends an Enter still belongs to it, in
 * milliseconds.
 *
 * An Enter that confirms an IME candidate must not also submit.
 * `event.isComposing` alone is not enough: Safari fires `compositionend`
 * BEFORE the confirming Enter's `keydown`, so the flag is already `false` when
 * the handler runs. Chrome and Firefox fire it after, which is why the naive
 * guard looks correct on those two. That Safari sequence is synchronous
 * (microseconds), while a person pressing Enter a second time takes at least
 * 100ms and never lands inside this window. Used by the chat composer and by
 * the deny-reason field of a permission prompt: compare it with the time since
 * the field's last `compositionend`.
 */
export const SAFARI_IME_RACE_WINDOW_MS = 30;

// ---------------------------

//----------------- KEYBOARD ESCAPE LAYERS ------------

/**
 * Matches an open layer that dismisses itself on Escape: a menu, a modal
 * dialog, or any overlay marked with `data-escape-layer`. Page-wide Escape
 * handlers (closing the code editor, stopping a running chat turn) check for it
 * with `document.querySelector` and step aside while one is open, so dismissing
 * the layer is all that Escape does.
 */
export const ESCAPE_LAYER_SELECTOR = '[data-escape-layer], [aria-modal="true"], [role="menu"]';

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Links installed manifest IDs to the settings resource shared by recommendation cards and tab labels. */
export const PLUGIN_TRANSLATION_KEYS = {
  'project-stats': 'starterPlugin',
  'web-terminal': 'terminalPlugin',
  'workspace-scheduled-prompts': 'scheduledPromptPlugin',
  'prism': 'prismCloudCLI',
  'session-manager': 'sessionManagerPlugin',
  'token-cost-calculator': 'tokenCostCalculatorPlugin',
  'task-queue': 'taskQueuePlugin',
  'claude-github-issue': 'githubIssuesBoardPlugin',
  'claude-usage': 'claudeUsagePlugin',
  'codex-usage': 'codexUsagePlugin',
  'glm-usage': 'glmUsagePlugin',
  'agent-monitor': 'agentMonitorPlugin',
} as const;
