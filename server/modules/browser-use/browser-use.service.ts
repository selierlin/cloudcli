import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution.
import spawn from 'cross-spawn';

import { appConfigDb } from '@/modules/database/index.js';
import { mcpCatalogService, providerMcpService, providerRegistry } from '@/modules/providers/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { getModuleDirectory } from '@/shared/utils.js';

import { getBrowserUseRuntime } from './browser-use-runtime.js';

const require = createRequire(import.meta.url);
const __dirname = getModuleDirectory(import.meta.url);
const MAX_SESSIONS_PER_OWNER = Number.parseInt(process.env.CLOUDCLI_BROWSER_USE_MAX_SESSIONS_PER_OWNER || '3', 10);
const SESSION_TTL_MS = Number.parseInt(process.env.CLOUDCLI_BROWSER_USE_SESSION_TTL_MS || String(30 * 60 * 1000), 10);
const BROWSER_USE_MCP_TOKEN_KEY = 'browser_use_mcp_token';
const DEFAULT_VIEWPORT = { width: 1440, height: 900 };
/**
 * Caller-supplied viewports are clamped instead of rejected: Chromium accepts
 * device metrics far beyond anything a layout test needs, and an oversized
 * viewport only fails later in `page.screenshot`, after the session is already
 * registered. 4K is the widest layout these caps are meant to cover.
 */
const MAX_VIEWPORT_WIDTH = 3840;
const MAX_VIEWPORT_HEIGHT = 2160;
/** Upper bound for one user wheel request so a single gesture cannot jump an entire page. */
const MAX_WHEEL_DELTA = 2000;
/** Width at which a session is treated as a phone viewport, matching the app's own mobile breakpoint. */
const MOBILE_VIEWPORT_WIDTH = 768;
/** One-shot flag: the legacy per-harness direct-write layout has been converged into the MCP catalog. */
const BROWSER_MCP_RECONCILED_KEY = 'browser.mcp.reconciled';

type BrowserUseRuntime = ReturnType<typeof getBrowserUseRuntime>;
type BrowserUseSessionStatus = 'ready' | 'stopped' | 'unavailable';

type BrowserUseSession = {
  id: string;
  ownerId: string;
  createdBy: 'agent';
  runtime: BrowserUseRuntime;
  status: BrowserUseSessionStatus;
  url: string | null;
  title: string | null;
  // Raw JPEG bytes stay server-side; the panel fetches them per version instead
  // of every session list response carrying a base64 copy of every screenshot.
  screenshot: Buffer | null;
  // Monotonic per-session counter so the panel can detect a newer frame without
  // comparing image contents or timestamps.
  screenshotVersion: number;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  message: string | null;
  profileName: string | null;
  viewport: {
    width: number;
    height: number;
  } | null;
  cursor: {
    x: number;
    y: number;
    actor: 'agent';
  } | null;
};

type PublicBrowserUseSession = Omit<BrowserUseSession, 'ownerId' | 'screenshot'>;

type BrowserUserInput =
  | { type: 'click'; x: number; y: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'wheel'; deltaX: number; deltaY: number; x?: number; y?: number }
  | { type: 'navigate'; url: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' };

type RuntimeHandle = {
  browser?: any;
  context?: any;
  page?: any;
};

type RuntimeReadiness = {
  playwright: any | null;
  playwrightInstalled: boolean;
  playwrightVersion: string | null;
  chromiumInstalled: boolean;
  chromiumVersion: string | null;
  chromiumExecutablePath: string | null;
  installInProgress: boolean;
  installMessage: string | null;
};

type RuntimeProbe = Omit<RuntimeReadiness, 'installInProgress' | 'installMessage'>;

const sessions = new Map<string, BrowserUseSession>();
const handles = new Map<string, RuntimeHandle>();

const sessionLocks = new Map<string, Promise<unknown>>();

/**
 * Runs page actions for one session one at a time. Agent and panel actions share the same
 * page, so without this a Tab from the agent could move focus while the user's text is
 * being typed, and an older screenshot could overwrite a newer one.
 */
function withSessionLock<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
  const previous = sessionLocks.get(sessionId) ?? Promise.resolve();
  const run = previous.then(action, action);
  const tail = run.catch(() => undefined);
  sessionLocks.set(sessionId, tail);
  void tail.then(() => {
    if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId);
  });
  return run;
}
let installPromise: Promise<{ success: boolean; message: string }> | null = null;
let lastInstallMessage: string | null = null;
let runtimeProbeCache: { value: RuntimeProbe; updatedAt: number } | null = null;

const AGENT_OWNER_ID = 'agent';
const PROFILE_ROOT = path.join(os.homedir(), '.cloudcli', 'browser-use', 'profiles');
const MCP_SERVER_NAME = 'cloudcli-browser';
const LEGACY_MCP_SERVER_NAMES = ['cloudcli-browser-use'];
const RUNTIME_READINESS_CACHE_TTL_MS = 30_000;

function getOrCreateMcpToken(): string {
  const existing = appConfigDb.get(BROWSER_USE_MCP_TOKEN_KEY);
  if (existing) {
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  appConfigDb.set(BROWSER_USE_MCP_TOKEN_KEY, token);
  return token;
}

function getSetupMessage(readiness: RuntimeReadiness): string {
  if (!readiness.playwrightInstalled) {
    return 'Install Playwright and Chromium to use browser sessions.';
  }

  if (!readiness.chromiumInstalled) {
    return 'Playwright is installed, but Chromium is missing. Install the Chromium runtime to continue.';
  }

  return readiness.installMessage || 'Browser runtime is not ready.';
}

function getPlaywright(): any | null {
  try {
    return require('playwright');
  } catch {
    return null;
  }
}

function getMcpCommand(): { command: string; args: string[] } {
  const mcpScriptPath = path.join(__dirname, 'browser-use-mcp.js');
  if (fs.existsSync(mcpScriptPath)) {
    return {
      command: process.execPath,
      args: [mcpScriptPath],
    };
  }

  return {
    command: 'cloudcli',
    args: ['browser-use-mcp'],
  };
}

function getMcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}/api/browser-use-mcp`;
}

function normalizeProfileName(profileName?: string | null): string | null {
  const normalized = String(profileName || '').trim();
  if (!normalized) {
    return null;
  }

  return normalized.slice(0, 80);
}

function getProfilePath(profileName: string): string {
  const safeName = profileName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'default';
  return path.join(PROFILE_ROOT, safeName);
}

/**
 * Reads a bearer token from a file for the browser session to inject on load.
 * Verification runs are headless, so the agent cannot type a password; minting a
 * token with scripts/mint-auth-token.mjs and handing the file over is the
 * supported way in. The file is read here (not by the MCP client) so the token
 * never has to appear in the transcript.
 */
function readAuthTokenFile(filePath?: string | null): string | null {
  const normalized = String(filePath || '').trim();
  if (!normalized) {
    return null;
  }
  const token = fs.readFileSync(path.resolve(normalized), 'utf8').trim();
  if (!token) {
    throw new Error(`Auth token file is empty: ${normalized}`);
  }
  return token;
}

function readPackageVersion(packageName: string): string | null {
  try {
    return require(`${packageName}/package.json`).version || null;
  } catch {
    return null;
  }
}

/**
 * Resolves the Chrome version of the installed Chromium build. Playwright bakes
 * the browser revision (e.g. `chromium-1243`) into the executable path and maps
 * it to a Chrome version in playwright-core's browsers.json. A path whose
 * revision is unknown (a browser installed by another Playwright version)
 * yields null rather than a misleading version.
 */
function readChromiumVersion(executablePath: string | null): string | null {
  const revision = executablePath && /[\\/]chromium-(\d+)[\\/]/.exec(executablePath)?.[1];
  if (!revision) {
    return null;
  }

  try {
    const browsersJsonPath = path.join(path.dirname(require.resolve('playwright-core/package.json')), 'browsers.json');
    const { browsers } = JSON.parse(fs.readFileSync(browsersJsonPath, 'utf8')) as {
      browsers?: Array<{ name?: string; revision?: string; browserVersion?: string }>;
    };
    return browsers?.find((item) => item.name === 'chromium' && item.revision === revision)?.browserVersion || null;
  } catch {
    return null;
  }
}

function probeRuntime(): RuntimeProbe {
  const playwright = getPlaywright();
  const readiness: RuntimeProbe = {
    playwright,
    playwrightInstalled: Boolean(playwright),
    playwrightVersion: playwright ? readPackageVersion('playwright') : null,
    chromiumInstalled: false,
    chromiumVersion: null,
    chromiumExecutablePath: null,
  };

  if (!playwright) {
    return readiness;
  }

  try {
    const executablePath = playwright.chromium.executablePath();
    readiness.chromiumExecutablePath = executablePath;
    readiness.chromiumInstalled = Boolean(executablePath && fs.existsSync(executablePath));
    readiness.chromiumVersion = readiness.chromiumInstalled ? readChromiumVersion(executablePath) : null;
  } catch {
    readiness.chromiumInstalled = false;
  }

  return readiness;
}

function getRuntimeReadiness(options: { force?: boolean } = {}): RuntimeReadiness {
  const now = Date.now();
  const cachedProbe = runtimeProbeCache;
  const canUseCache = !options.force
    && !installPromise
    && cachedProbe
    && now - cachedProbe.updatedAt < RUNTIME_READINESS_CACHE_TTL_MS;
  const probe = canUseCache ? cachedProbe.value : probeRuntime();

  if (!canUseCache && !installPromise) {
    runtimeProbeCache = { value: probe, updatedAt: now };
  }

  return {
    ...probe,
    installInProgress: Boolean(installPromise),
    installMessage: lastInstallMessage,
  };
}

const INSTALL_COMMAND_TIMEOUT_MS = Number.parseInt(
  process.env.CLOUDCLI_BROWSER_USE_INSTALL_TIMEOUT_MS || String(10 * 60 * 1000),
  10,
);

function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output: string[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error(
        `${command} ${args.join(' ')} timed out after ${INSTALL_COMMAND_TIMEOUT_MS}ms.`,
      )));
    }, INSTALL_COMMAND_TIMEOUT_MS);
    timer.unref?.();

    // stdio config above guarantees the pipes exist; cross-spawn's types
    // just don't narrow them the way node's spawn overloads do.
    child.stdout?.on('data', (chunk) => output.push(String(chunk)));
    child.stderr?.on('data', (chunk) => output.push(String(chunk)));
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => finish(() => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(output.join('').trim() || `${command} ${args.join(' ')} exited with code ${code}`));
    }));
  });
}

function formatInstallError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('sudo') && message.includes('password')) {
    return 'Installing Chromium system dependencies requires administrator privileges. Run `npx playwright install-deps chromium` on the machine where CloudCLI runs, then try again.';
  }
  return message || 'Failed to install Browser runtime.';
}

async function installRuntime(): Promise<{ success: boolean; message: string }> {
  if (installPromise) {
    return installPromise;
  }

  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  runtimeProbeCache = null;
  installPromise = (async () => {
    try {
      lastInstallMessage = 'Installing Playwright package...';
      await runCommand(npmCommand, ['install', '--no-save', '--no-package-lock', 'playwright']);

      if (process.platform === 'linux') {
        lastInstallMessage = 'Installing Chromium system dependencies...';
        await runCommand(npmCommand, ['exec', '--', 'playwright', 'install-deps', 'chromium']);
      }

      lastInstallMessage = 'Installing Chromium runtime...';
      await runCommand(npmCommand, ['exec', '--', 'playwright', 'install', 'chromium']);

      lastInstallMessage = 'Browser runtime installed.';
      return { success: true, message: lastInstallMessage };
    } catch (error) {
      lastInstallMessage = formatInstallError(error);
      return { success: false, message: lastInstallMessage };
    }
  })();

  try {
    return await installPromise;
  } finally {
    installPromise = null;
    runtimeProbeCache = null;
  }
}

function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL is required.');
  }

  const withProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = new URL(withProtocol);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http and https URLs are supported.');
  }

  return parsed.toString();
}

const MAX_UPLOAD_FILES = 10;
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;

/**
 * Validates file paths an agent wants to attach to a page's file input.
 * Only absolute paths to existing regular files within the size cap are accepted, and symlinks are
 * resolved so the size/type checks apply to the real target.
 */
function resolveUploadFiles(rawPaths: string[]): string[] {
  if (rawPaths.length === 0) {
    throw new Error('Provide at least one file path.');
  }
  if (rawPaths.length > MAX_UPLOAD_FILES) {
    throw new Error(`At most ${MAX_UPLOAD_FILES} files can be uploaded at once.`);
  }
  return rawPaths.map((rawPath) => {
    if (!path.isAbsolute(rawPath)) {
      throw new Error(`File path must be absolute: ${rawPath}`);
    }
    let realPath: string;
    let stat: fs.Stats;
    try {
      realPath = fs.realpathSync(rawPath);
      stat = fs.statSync(realPath);
    } catch {
      throw new Error(`File not found: ${rawPath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${rawPath}`);
    }
    if (stat.size > MAX_UPLOAD_FILE_BYTES) {
      throw new Error(`File is larger than ${MAX_UPLOAD_FILE_BYTES / (1024 * 1024)} MB: ${rawPath}`);
    }
    return realPath;
  });
}

function publicSession(session: BrowserUseSession): PublicBrowserUseSession {
  const { ownerId: _ownerId, screenshot: _screenshot, ...publicFields } = session;
  return publicFields;
}

function ownerSessions(ownerId: string): BrowserUseSession[] {
  return [...sessions.values()].filter((session) => session.ownerId === ownerId);
}

async function closeHandle(sessionId: string): Promise<void> {
  const handle = handles.get(sessionId);
  handles.delete(sessionId);
  await handle?.context?.close?.().catch(() => undefined);
  await handle?.browser?.close().catch(() => undefined);
}

async function expireStaleSessions(now = Date.now()): Promise<void> {
  await Promise.all([...sessions.values()].map(async (session) => {
    if (session.status !== 'ready') {
      return;
    }

    const updatedAt = Date.parse(session.updatedAt);
    if (!Number.isFinite(updatedAt) || now - updatedAt <= SESSION_TTL_MS) {
      return;
    }

    await closeHandle(session.id);
    session.status = 'stopped';
    session.updatedAt = new Date(now).toISOString();
    session.lastAction = 'expire';
    session.message = 'Browser session expired after inactivity.';
  }));
}

/** Caller must hold the session lock for `session.id`. */
async function navigateLocked(session: BrowserUseSession, handle: RuntimeHandle, rawUrl: string): Promise<string> {
  const url = normalizeUrl(rawUrl);
  await handle.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  session.lastAction = `navigate:${url}`;
  session.cursor = null;
  return url;
}

async function captureSession(session: BrowserUseSession, page: any): Promise<void> {
  const screenshot = await page.screenshot({ type: 'jpeg', quality: 72, fullPage: false });
  session.screenshot = Buffer.from(screenshot);
  session.screenshotVersion += 1;
  session.title = await page.title().catch(() => null);
  session.url = page.url() || session.url;
  session.viewport = page.viewportSize?.() || session.viewport;
  session.updatedAt = new Date().toISOString();
}

async function getActionPoint(page: any, input: { selector?: string; text?: string; x?: number; y?: number }) {
  if (typeof input.x === 'number' && typeof input.y === 'number') {
    return { x: input.x, y: input.y };
  }

  const locator = input.selector
    ? page.locator(input.selector).first()
    : input.text
      ? page.getByText(input.text, { exact: false }).first()
      : null;

  if (!locator) {
    return null;
  }

  const box = await locator.boundingBox().catch(() => null);
  if (!box) {
    return null;
  }

  return {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
  };
}

/**
 * Fractional widths close to zero round to 0, and Chromium accepts 0 (and
 * oversized values) in `newContext`/`newPage` without complaint — the failure
 * surfaces only in `page.screenshot`, which cannot capture a 0-width or an
 * over-sized page. So dimensions are rounded to whole pixels and clamped to the
 * cap here, and anything below 1 (missing, not a number, or small enough to
 * round to 0) falls back to the default instead of reaching Chromium.
 * Consumed by `createAgentSession` and the module's unit tests.
 */
export function resolveViewport(width: unknown, height: unknown): { width: number; height: number } {
  const dimension = (value: unknown, fallback: number, max: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
      return fallback;
    }
    return Math.min(Math.round(value), max);
  };

  return {
    width: dimension(width, DEFAULT_VIEWPORT.width, MAX_VIEWPORT_WIDTH),
    height: dimension(height, DEFAULT_VIEWPORT.height, MAX_VIEWPORT_HEIGHT),
  };
}

export const browserUseService = {
  async getStatus() {
    // The one-shot legacy layout migration normally runs at server startup (see
    // index.ts startServer). This stays as a safety net: when that boot run
    // failed, the flag is unset and the first status call retries it; once the
    // flag is set, this returns immediately and status stays read-only.
    await this.ensureReconciled();
    const readiness = getRuntimeReadiness();
    const available = readiness.playwrightInstalled && readiness.chromiumInstalled;
    // Once the runtime is ready, a CloudCLI feature server appears in the MCP
    // catalog; which harnesses actually get it is decided in the MCP matrix.
    await this.ensureMcpDefinitionWhenReady(readiness);

    return {
      runtime: getBrowserUseRuntime(),
      available,
      playwrightInstalled: readiness.playwrightInstalled,
      playwrightVersion: readiness.playwrightVersion,
      chromiumInstalled: readiness.chromiumInstalled,
      chromiumVersion: readiness.chromiumVersion,
      installInProgress: readiness.installInProgress,
      sessionCount: sessions.size,
      message: available
        ? 'Browser runtime is available.'
        : getSetupMessage(readiness),
    };
  },

  /**
   * Makes the Browser feature appear in the MCP catalog exactly when the runtime
   * is ready (option (b)): nothing is written before Playwright/Chromium exist,
   * and once created the entry persists even if the runtime is later removed, so
   * the user's per-harness matrix selection is never wiped.
   */
  async ensureMcpDefinitionWhenReady(readiness: RuntimeReadiness) {
    if (!readiness.playwrightInstalled || !readiness.chromiumInstalled) {
      return;
    }
    const exists = mcpCatalogService.listCatalog().some((entry) => entry.name === MCP_SERVER_NAME);
    if (!exists) {
      await this.syncCatalogEntry();
    }
  },

  /**
   * The catalog definition for the Browser feature MCP server. The runtime
   * command, the minted auth token and the backend HTTP URL are all owned by the
   * Browser module; the catalog merely stores them as the SSOT definition.
   */
  getCatalogDraft() {
    const { command, args } = getMcpCommand();
    return {
      name: MCP_SERVER_NAME,
      transport: 'stdio' as const,
      config: {
        command,
        args,
        env: {
          CLOUDCLI_BROWSER_USE_MCP_TOKEN: getOrCreateMcpToken(),
          CLOUDCLI_BROWSER_USE_API_URL: getMcpApiUrl(),
        },
      },
    };
  },

  /**
   * Ensures the Browser MCP definition exists in the catalog (preserving the
   * user's per-agent matrix selection), without projecting it anywhere — which
   * harnesses actually get the tools is decided in the MCP matrix.
   */
  async syncCatalogEntry() {
    return mcpCatalogService.upsertManagedEntry(this.getCatalogDraft());
  },

  /** Strips legacy direct-write entries the old on/off path left in harness configs. */
  async unregisterAgentMcp() {
    const results: Array<{ provider: LLMProvider; removed: boolean; error?: string }> = [];
    for (const name of [MCP_SERVER_NAME, ...LEGACY_MCP_SERVER_NAMES]) {
      results.push(...await providerMcpService.removeMcpServerFromAllProviders({ name, scope: 'user' }));
    }
    return { name: MCP_SERVER_NAME, results };
  },

  /**
   * One-shot migration from the old "write to every harness" layout to a single
   * catalog definition the user toggles per harness in the MCP matrix.
   *
   * It mirrors whichever harnesses still carry a direct-write `cloudcli-browser`
   * entry into the catalog's per-harness switches (so no harness silently loses
   * the tools it already had), then removes those now-redundant direct writes so
   * the definition lives in exactly one place and the "mirrored" badge no longer
   * splits between the matrix and the file.
   */
  async reconcileMcp() {
    const readiness = getRuntimeReadiness();
    // Mirror and migrate legacy direct-writes into the catalog only when the
    // runtime is actually available (option (b)). When it is not, we skip the
    // migration entirely (flag left unset, existing direct-writes left in
    // place): stripping them here would delete the very per-harness choices the
    // mirror below is meant to preserve, and a later install would then repopulate
    // the matrix empty. A runtime install/launch triggers reconcile again (via
    // getStatus), so nothing is orphaned by the wait.
    if (readiness.playwrightInstalled && readiness.chromiumInstalled) {
      const entry = await this.syncCatalogEntry();
      const mirrored = await this.findProvidersWithDirectWrite();
      for (const provider of providerRegistry.listProviders()) {
        const desired = mirrored.has(provider.id);
        if (entry.enabled[provider.id] === desired) {
          continue;
        }
        await mcpCatalogService.toggleCatalogApp(entry.id, provider.id, desired);
      }
      // The migration is only "done" once the runtime-backed mirror has run and
      // the per-harness switches are preserved. Marking it done without the
      // mirror (see the else path) would freeze the flag early and let a later
      // install overwrite the user's original per-harness choice with an empty
      // matrix, so the flag is set solely here.
      await this.unregisterAgentMcp();
      appConfigDb.set(BROWSER_MCP_RECONCILED_KEY, 'true');
    }
  },

  /** Idempotent guard so the one-shot reconcile runs at most once. */
  async ensureReconciled() {
    if (appConfigDb.get(BROWSER_MCP_RECONCILED_KEY)) {
      return;
    }
    await this.reconcileMcp();
  },

  /** Which harnesses still hold a legacy direct-write `cloudcli-browser` entry, best-effort. */
  async findProvidersWithDirectWrite(): Promise<Set<LLMProvider>> {
    const found = new Set<LLMProvider>();
    for (const provider of providerRegistry.listProviders()) {
      try {
        const servers = await provider.mcp.listRawServersForScope('user');
        if (servers.some((server) => server.name === MCP_SERVER_NAME)) {
          found.add(provider.id);
        }
      } catch {
        // Best-effort: a harness we cannot read simply is not part of the mirror set.
      }
    }
    return found;
  },

  getMcpToken() {
    return getOrCreateMcpToken();
  },

  async installRuntime() {
    const result = await installRuntime();
    return {
      ...result,
      status: await this.getStatus(),
    };
  },

  async listSessions() {
    await expireStaleSessions();
    return [...sessions.values()]
      .filter((session) => session.ownerId === AGENT_OWNER_ID)
      .map(publicSession);
  },

  async createAgentSession(options?: {
    profileName?: string | null;
    authTokenFile?: string | null;
    authOrigin?: string | null;
    width?: number | null;
    height?: number | null;
  }) {
    await expireStaleSessions();
    const viewport = resolveViewport(options?.width, options?.height);
    const profileName = normalizeProfileName(options?.profileName);
    const authToken = readAuthTokenFile(options?.authTokenFile);
    const authOrigin = String(options?.authOrigin || '').trim().replace(/\/$/, '');
    if (authToken && !authOrigin) {
      throw new Error('authOrigin is required when authTokenFile is provided.');
    }

    const now = new Date().toISOString();
    const session: BrowserUseSession = {
      id: randomUUID(),
      ownerId: AGENT_OWNER_ID,
      createdBy: 'agent',
      runtime: getBrowserUseRuntime(),
      status: 'unavailable',
      url: null,
      title: null,
      screenshot: null,
      screenshotVersion: 0,
      createdAt: now,
      updatedAt: now,
      lastAction: 'create',
      message: null,
      profileName,
      viewport,
      cursor: null,
    };

    const activeOwnerSessions = ownerSessions(AGENT_OWNER_ID).filter((item) => item.status === 'ready');
    if (activeOwnerSessions.length >= MAX_SESSIONS_PER_OWNER) {
      throw new Error(`Browser is limited to ${MAX_SESSIONS_PER_OWNER} active agent sessions.`);
    }

    const readiness = getRuntimeReadiness();
    if (!readiness.playwrightInstalled || !readiness.chromiumInstalled || !readiness.playwright) {
      session.message = getSetupMessage(readiness);
      sessions.set(session.id, session);
      return publicSession(session);
    }

    let browser: any | undefined;
    let context: any | undefined;
    let page: any;
    const launchOptions = {
      headless: true,
      args: ['--disable-dev-shm-usage'],
    };
    const contextOptions = {
      viewport,
      // A narrow viewport alone still reports a fine pointer, so the app's
      // `(hover: none) and (pointer: coarse)` branches (touch targets,
      // tap-to-reveal) would keep the desktop path and a "phone" check would
      // pass for the wrong reason. hasTouch flips those without `isMobile`,
      // which widens the layout to 980px on pages that ship no meta viewport.
      ...(viewport.width < MOBILE_VIEWPORT_WIDTH ? { hasTouch: true } : {}),
      serviceWorkers: 'block',
    };

    if (profileName) {
      fs.mkdirSync(PROFILE_ROOT, { recursive: true });
      context = await readiness.playwright.chromium.launchPersistentContext(getProfilePath(profileName), {
        ...launchOptions,
        ...contextOptions,
      });
      page = context.pages()[0] || await context.newPage();
    } else {
      browser = await readiness.playwright.chromium.launch(launchOptions);
      context = await browser.newContext(contextOptions);
      page = await context.newPage();
    }
    if (authToken && authOrigin) {
      // Scoped to a single origin: the token must never be written into
      // third-party pages the agent happens to visit in the same context.
      // This callback runs in the page, not in Node, so DOM globals are typed by hand.
      await context.addInitScript(
        ({ token, origin }: { token: string; origin: string }) => {
          const page = globalThis as unknown as {
            location: { origin: string };
            localStorage: { setItem: (key: string, value: string) => void };
          };
          try {
            if (page.location.origin === origin) {
              page.localStorage.setItem('auth-token', token);
            }
          } catch {
            // Storage is unavailable on opaque origins; those pages stay logged out.
          }
        },
        { token: authToken, origin: authOrigin },
      );
    }
    session.status = 'ready';
    session.message = 'Browser session is ready.';
    sessions.set(session.id, session);
    handles.set(session.id, { browser, context, page });
    try {
      await captureSession(session, page);
    } catch (error) {
      // A failure here (screenshot of a page Chromium cannot capture) would
      // otherwise leave a live context and a 'ready' session behind for a
      // caller that never received the id, so it could neither use nor close
      // it while it held one of the owner's session slots for the whole TTL.
      sessions.delete(session.id);
      await closeHandle(session.id);
      throw error;
    }
    return publicSession(session);
  },

  async listAgentSessions() {
    await expireStaleSessions();
    return [...sessions.values()]
      .filter((session) => session.ownerId === AGENT_OWNER_ID)
      .map(publicSession);
  },

  async getAgentSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    return session;
  },

  /** Used by the panel screenshot endpoint to serve the latest cached frame for a session. */
  async getSessionScreenshot(sessionId: string) {
    const session = await this.getAgentSession(sessionId);
    if (!session.screenshot) {
      throw new Error('Browser screenshot is not available.');
    }
    return { data: session.screenshot, version: session.screenshotVersion };
  },

  async agentNavigate(sessionId: string, rawUrl: string) {
    return withSessionLock(sessionId, async () => {
      await this.getAgentSession(sessionId);
      await expireStaleSessions();

      const session = sessions.get(sessionId);
      if (!session || session.ownerId !== AGENT_OWNER_ID) {
        throw new Error('Browser session not found.');
      }

      if (session.status !== 'ready') {
        throw new Error(session.message || 'Browser session is not available.');
      }

      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }

      await navigateLocked(session, handle, rawUrl);
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  /**
   * Evaluates a JavaScript expression in the page and returns its JSON value.
   * Expression evaluation is the only way to read layout measurements
   * (getBoundingClientRect/getComputedStyle) during headless verification.
   */
  async agentEvaluate(sessionId: string, expression: string) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    const source = String(expression || '').trim();
    if (!source) {
      throw new Error('expression is required.');
    }

    const value = await handle.page.evaluate(source);
    const text = JSON.stringify(value === undefined ? null : value) ?? 'null';
    const MAX_LENGTH = 20_000;
    const truncated = text.length > MAX_LENGTH;
    session.lastAction = 'evaluate';
    await captureSession(session, handle.page);
    return {
      session: publicSession(session),
      result: truncated ? `${text.slice(0, MAX_LENGTH)}…` : (value ?? null),
      truncated,
    };
  },

  async agentSnapshot(sessionId: string) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      await captureSession(session, handle.page);
      const text = await handle.page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
      return {
        session: publicSession(session),
        text: text.slice(0, 30_000),
      };
    });
  },

  async agentClick(sessionId: string, input: { selector?: string; text?: string; x?: number; y?: number }) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      const point = await getActionPoint(handle.page, input);

      if (input.selector) {
        await handle.page.locator(input.selector).first().click({ timeout: 10_000 });
      } else if (input.text) {
        await handle.page.getByText(input.text, { exact: false }).first().click({ timeout: 10_000 });
      } else if (typeof input.x === 'number' && typeof input.y === 'number') {
        await handle.page.mouse.click(input.x, input.y);
      } else {
        throw new Error('Provide selector, text, or x/y coordinates.');
      }

      session.lastAction = 'click';
      session.cursor = point ? { ...point, actor: 'agent' } : null;
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentType(sessionId: string, input: { selector?: string; text: string; submit?: boolean }) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }

      if (input.selector) {
        await handle.page.locator(input.selector).first().fill(input.text, { timeout: 10_000 });
        session.cursor = await getActionPoint(handle.page, input).then((point) => (
          point ? { ...point, actor: 'agent' as const } : null
        ));
      } else {
        await handle.page.keyboard.type(input.text);
      }
      if (input.submit) {
        await handle.page.keyboard.press('Enter');
      }

      session.lastAction = 'type';
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentFillForm(sessionId: string, fields: Array<{ selector: string; value: string }>) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      for (const field of fields) {
        await handle.page.locator(field.selector).first().fill(field.value, { timeout: 10_000 });
      }
      session.lastAction = 'fill_form';
      if (fields[0]) {
        session.cursor = await getActionPoint(handle.page, { selector: fields[0].selector }).then((point) => (
          point ? { ...point, actor: 'agent' as const } : null
        ));
      }
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentPressKey(sessionId: string, key: string) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      await handle.page.keyboard.press(key);
      session.lastAction = `press_key:${key}`;
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentSelectOption(sessionId: string, selector: string, values: string[]) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      await handle.page.locator(selector).first().selectOption(values, { timeout: 10_000 });
      session.lastAction = 'select_option';
      session.cursor = await getActionPoint(handle.page, { selector }).then((point) => (
        point ? { ...point, actor: 'agent' as const } : null
      ));
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentUploadFiles(sessionId: string, input: { selector?: string; paths: string[] }) {
    // Validate the files first so bad input fails fast, before taking the session lock.
    const files = resolveUploadFiles(input.paths);
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      const selector = input.selector || 'input[type="file"]';
      // setInputFiles works on hidden inputs too, which is how most upload widgets are built.
      await handle.page.locator(selector).first().setInputFiles(files, { timeout: 10_000 });
      session.lastAction = `upload_files:${files.length}`;
      await captureSession(session, handle.page);
      return { session: publicSession(session), uploaded: files.map((file) => path.basename(file)) };
    });
  },

  async agentWaitFor(sessionId: string, input: { text?: string; url?: string; timeoutMs?: number }) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      const timeout = Math.max(250, Math.min(input.timeoutMs || 5_000, 30_000));
      if (input.text) {
        await handle.page.getByText(input.text, { exact: false }).first().waitFor({ timeout });
      } else if (input.url) {
        await handle.page.waitForURL(input.url, { timeout });
      } else {
        await handle.page.waitForTimeout(timeout);
      }
      session.lastAction = 'wait_for';
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async agentTabs(sessionId: string, input: { action?: 'list' | 'new' | 'select' | 'close'; index?: number; url?: string }) {
    return withSessionLock(sessionId, async () => {
      const session = await this.getAgentSession(sessionId);
      const handle = handles.get(sessionId);
      if (!handle?.context || !handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }
      const action = input.action || 'list';
      if (action === 'new') {
        const page = await handle.context.newPage();
        const newHandle = { ...handle, page };
        handles.set(sessionId, newHandle);
        if (input.url) {
          // Not agentNavigate: it would wait on the session lock this call already holds.
          await navigateLocked(session, newHandle, input.url);
        }
      } else if (action === 'select') {
        const page = handle.context.pages()[input.index || 0];
        if (!page) {
          throw new Error('Tab not found.');
        }
        handles.set(sessionId, { ...handle, page });
      } else if (action === 'close') {
        const pages = handle.context.pages();
        const page = pages[input.index ?? pages.indexOf(handle.page)];
        if (!page) {
          throw new Error('Tab not found.');
        }
        await page.close();
        handles.set(sessionId, { ...handle, page: handle.context.pages()[0] || await handle.context.newPage() });
      }
      const updatedHandle = handles.get(sessionId);
      await captureSession(session, updatedHandle?.page || handle.page);
      return {
        session: publicSession(session),
        tabs: handle.context.pages().map((page: any, index: number) => ({
          index,
          url: page.url(),
          active: page === (updatedHandle?.page || handle.page),
        })),
      };
    });
  },

  /** Lets the signed-in user drive an agent-owned session (e.g. to complete a login the agent must not handle). */
  async userInput(sessionId: string, input: BrowserUserInput) {
    return withSessionLock(sessionId, async () => {
      const session = sessions.get(sessionId);
      if (!session || session.ownerId !== AGENT_OWNER_ID) {
        throw new Error('Browser session not found.');
      }
      if (session.status !== 'ready') {
        throw new Error(session.message || 'Browser session is not available.');
      }
      const handle = handles.get(sessionId);
      if (!handle?.page) {
        throw new Error('Browser runtime handle is not available.');
      }

      switch (input.type) {
        case 'click':
          await handle.page.mouse.click(input.x, input.y);
          session.lastAction = 'user_click';
          break;
        case 'text':
          await handle.page.keyboard.type(input.text);
          session.lastAction = 'user_text';
          break;
        case 'key':
          await handle.page.keyboard.press(input.key);
          session.lastAction = 'user_key';
          break;
        case 'wheel': {
          // deltaMode can produce large line/page values; clamp so one request
          // cannot scroll a whole page at once.
          const clamp = (value: number) => Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, Math.round(value)));
          const deltaX = clamp(input.deltaX);
          const deltaY = clamp(input.deltaY);
          if (typeof input.x === 'number' && typeof input.y === 'number') {
            await handle.page.mouse.move(input.x, input.y);
          }
          if (deltaX !== 0 || deltaY !== 0) {
            await handle.page.mouse.wheel(deltaX, deltaY);
          }
          session.lastAction = 'user_wheel';
          break;
        }
        case 'navigate': {
          const url = await navigateLocked(session, handle, input.url);
          session.lastAction = `user_navigate:${url}`;
          break;
        }
        case 'back':
        case 'forward':
          if (input.type === 'back') {
            await handle.page.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 });
          } else {
            await handle.page.goForward({ waitUntil: 'domcontentloaded', timeout: 30_000 });
          }
          session.lastAction = `user_${input.type}`;
          break;
        case 'reload':
          await handle.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
          session.lastAction = 'user_reload';
          break;
      }

      session.cursor = null;
      await captureSession(session, handle.page);
      return publicSession(session);
    });
  },

  async stopSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return { stopped: false };
    }

    await closeHandle(sessionId);

    session.status = 'stopped';
    session.updatedAt = new Date().toISOString();
    session.lastAction = 'stop';
    session.message = 'Browser session stopped. Create a new session to continue browsing.';
    return { stopped: true, session: publicSession(session) };
  },

  async deleteSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return { deleted: false };
    }

    await closeHandle(sessionId);
    sessions.delete(sessionId);
    return { deleted: true, sessionId };
  },

  async agentStopSession(sessionId: string) {
    await this.getAgentSession(sessionId);
    return this.stopSession(sessionId);
  },

  async stopAllSessions() {
    await Promise.all([...sessions.keys()].map(async (sessionId) => {
      await closeHandle(sessionId);
      const session = sessions.get(sessionId);
      if (session) {
        session.status = 'stopped';
        session.updatedAt = new Date().toISOString();
        session.lastAction = 'shutdown';
        session.message = 'Browser session stopped during server shutdown.';
      }
    }));
  },
};

process.once('beforeExit', () => {
  void browserUseService.stopAllSessions();
});
