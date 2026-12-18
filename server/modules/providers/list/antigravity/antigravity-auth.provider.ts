import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { probeCliVersion, probeCliVersionAsync } from '@/shared/utils.js';

/**
 * Antigravity CLI (`agy`) resolves its state from `$HOME/.gemini`; there is no
 * documented env override for the whole tree, so this adapter reads the same
 * two folders the CLI writes: `~/.gemini/config` (settings the CLI owns) and
 * `~/.gemini/antigravity-cli` (CLI state, sessions, logs).
 */

/** Stable install path the official installer writes, tried after PATH. */
const AGY_STABLE_BIN = path.join(os.homedir(), '.local', 'bin', 'agy');

/** Where the CLI keeps its own state (sessions, logs, MCP cache). */
const AGY_CLI_DIR_NAME = 'antigravity-cli';

/** Where the CLI keeps the user-level settings it shares with Gemini tooling. */
const GEMINI_CONFIG_DIR_NAME = 'config';

const RESOLUTION_TTL_MS = 30_000;
const AUTH_STATUS_TTL_MS = 30_000;
const STATUS_TIMEOUT_MS = 10_000;

/**
 * The gateway an `agy` child must be pointed at to run on a non-Google model.
 *
 * `agy` reads `GEMINI_API_KEY` plus `GOOGLE_GEMINI_BASE_URL` from its own
 * environment; a value configured in this app is injected into the child
 * because the daemon's environment never sees the user's shell. Absent both,
 * the child falls back to whatever the CLI itself is signed in to.
 */
export type AntigravityGatewayConfig = {
  apiKey: string;
  baseUrl: string;
};

/** A resolved `agy` launcher: the executable plus any fixed leading arguments. */
export type AntigravityCommandResolution = {
  command: string | null;
  baseArgs: string[];
  source: 'override' | 'path' | 'stable' | 'missing';
};

let resolution: { value: AntigravityCommandResolution; resolvedAt: number } | null = null;
let authStatus: { value: ProviderAuthStatus; checkedAt: number } | null = null;

/** Splits `ANTIGRAVITY_COMMAND` on whitespace, honoring quotes around one token. */
function splitCommandOverride(value: string): string[] {
  const matches = value.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return matches.map((token) => {
    if (token.length >= 2) {
      const first = token[0];
      const last = token[token.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        return token.slice(1, -1);
      }
    }
    return token;
  });
}

/** Wraps one argument for safe use inside a POSIX shell command string. */
function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The `~/.gemini` root. `GEMINI_DIR` relocates it for the CLI's own tooling. */
export function getGeminiRootDir(): string {
  const override = process.env.GEMINI_DIR?.trim();
  return override || path.join(os.homedir(), '.gemini');
}

/** The CLI's own state folder (`~/.gemini/antigravity-cli`). */
export function getAntigravityCliDir(): string {
  return path.join(getGeminiRootDir(), AGY_CLI_DIR_NAME);
}

/** User-level settings shared with Gemini tooling (`~/.gemini/config`). */
export function getGeminiConfigDir(): string {
  return path.join(getGeminiRootDir(), GEMINI_CONFIG_DIR_NAME);
}

/** The CLI's `settings.json` (model selection, custom models, permissions). */
export function getAntigravitySettingsPath(): string {
  return path.join(getAntigravityCliDir(), 'settings.json');
}

/** The user-level MCP document the CLI reads (`~/.gemini/config/mcp_config.json`). */
export function getAntigravityMcpConfigPath(): string {
  return path.join(getGeminiConfigDir(), 'mcp_config.json');
}

/** Where per-conversation SQLite stores live. */
export function getAntigravityConversationsDir(): string {
  return path.join(getAntigravityCliDir(), 'conversations');
}

/** The cross-conversation summary + full-text index (`conversation_summaries.db`). */
export function getAntigravitySummariesDbPath(): string {
  return path.join(getAntigravityCliDir(), 'conversation_summaries.db');
}

/** User skill root: the CLI reads `<workspace>/.agents/skills` and this global tree. */
export function getAntigravityUserSkillsDir(): string {
  return path.join(getGeminiConfigDir(), 'skills');
}

/**
 * Reads the gateway credentials this app should inject into `agy`.
 *
 * `ANTIGRAVITY_API_KEY` / `ANTIGRAVITY_BASE_URL` win, then the `GEMINI_*` pair
 * already present in this process (a deployment that exports them for the whole
 * server), then `null` — which leaves the child on whatever the CLI itself is
 * signed in to. Nothing here reads magpie's own files: that is the user's
 * configuration, not this app's.
 */
export function resolveAntigravityGateway(): AntigravityGatewayConfig | null {
  const apiKey = (process.env.ANTIGRAVITY_API_KEY ?? process.env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey) {
    return null;
  }
  const baseUrl = (process.env.ANTIGRAVITY_BASE_URL ?? process.env.GOOGLE_GEMINI_BASE_URL ?? '').trim();
  return { apiKey, baseUrl };
}

/**
 * Builds the environment an `agy` child is spawned with.
 *
 * The CLI authenticates from `GEMINI_API_KEY`; without one, `session/new` is
 * refused with `Authentication required`, so an unconfigured gateway is passed
 * through unchanged and surfaces as that error instead of a silent fallback.
 */
export function buildAntigravityEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const gateway = resolveAntigravityGateway();
  if (!gateway) {
    return env;
  }
  env.GEMINI_API_KEY = gateway.apiKey;
  if (gateway.baseUrl) {
    env.GOOGLE_GEMINI_BASE_URL = gateway.baseUrl;
  }
  return env;
}

/**
 * Resolves how to launch `agy`: an explicit `ANTIGRAVITY_COMMAND` override, an
 * `agy` executable on PATH, then the official installer's stable entry under
 * the home directory (so a launchd-launched server without the install
 * directory on its PATH still finds it).
 */
function resolveCommandUncached(): AntigravityCommandResolution {
  const override = process.env.ANTIGRAVITY_COMMAND?.trim();
  if (override) {
    const [command, ...baseArgs] = splitCommandOverride(override);
    if (command) {
      return { command, baseArgs, source: 'override' };
    }
  }

  try {
    const resolved = execFileSync('which', ['agy'], { encoding: 'utf8' }).trim();
    if (resolved) {
      return { command: resolved, baseArgs: [], source: 'path' };
    }
  } catch {
    // Fall through to the stable entry.
  }

  if (fs.existsSync(AGY_STABLE_BIN)) {
    return { command: AGY_STABLE_BIN, baseArgs: [], source: 'stable' };
  }

  return { command: null, baseArgs: [], source: 'missing' };
}

/** Returns the cached command resolution, refreshing it after the TTL. */
export function resolveAntigravityCommand(): AntigravityCommandResolution {
  if (resolution && Date.now() - resolution.resolvedAt < RESOLUTION_TTL_MS) {
    return resolution.value;
  }

  const value = resolveCommandUncached();
  resolution = { value, resolvedAt: Date.now() };
  return value;
}

/**
 * Returns a shell-ready `agy` command, with any fixed arguments quoted.
 *
 * Consumed by the websocket shell service to spawn the CLI TUI in a PTY
 * without relying on the PTY's own PATH. Falls back to the bare name so a
 * missing install surfaces as a normal ENOENT.
 */
export function getAntigravityCommand(): string {
  const { command, baseArgs } = resolveAntigravityCommand();
  if (!command) {
    return 'agy';
  }
  return [command, ...baseArgs].map(quoteShellArg).join(' ');
}

/** Drops cached resolution and auth status (tests force re-resolution). */
export function resetAntigravityCommandForTests(): void {
  resolution = null;
  authStatus = null;
}

/**
 * Whether the CLI has a usable credential.
 *
 * `agy` has no `login status` command; the only non-interactive probe is
 * whether the auth-requiring `models` command succeeds. With a gateway key in
 * the environment it does so without any Google sign-in, which is exactly the
 * deployment this adapter is built for.
 */
function readAuthProbe(
  command: string,
  baseArgs: string[],
): Promise<{ authenticated: boolean } | null> {
  // Async on purpose: a sync spawn blocks the whole server event loop for as
  // long as a slow `agy` start takes, stalling unrelated requests such as the
  // settings share list.
  return new Promise((resolve) => {
    execFile(command, [...baseArgs, 'models'], {
      encoding: 'utf8',
      timeout: STATUS_TIMEOUT_MS,
      env: buildAntigravityEnv(),
      windowsHide: true,
    }, (error) => {
      resolve(error ? { authenticated: false } : { authenticated: true });
    });
  });
}

/**
 * Provider registry auth adapter for the Antigravity CLI.
 *
 * Consumed by `providerAuthService` and the frontend auth/onboarding surfaces.
 * The CLI owns its credential store (a Google sign-in, or the Gemini API key it
 * reads from the environment); CloudCLI only reports whether it can list
 * models and never starts a login flow itself.
 */
export class AntigravityProviderAuth implements IProviderAuth {
  async getStatus(): Promise<ProviderAuthStatus> {
    if (authStatus && Date.now() - authStatus.checkedAt < AUTH_STATUS_TTL_MS) {
      return authStatus.value;
    }

    const { command, baseArgs } = resolveAntigravityCommand();
    const probe = command ? await probeCliVersionAsync(command, [...baseArgs, '--version']) : null;
    const installed = probe !== null && probe.installed;
    let status: ProviderAuthStatus;

    if (!command || !installed) {
      status = {
        installed: false,
        installedVersion: null,
        provider: 'antigravity',
        authenticated: false,
        authVerified: false,
        email: null,
        method: null,
        error: `Antigravity CLI not found (set ANTIGRAVITY_COMMAND or install it; tried PATH and ${AGY_STABLE_BIN})`,
      };
    } else {
      const auth = await readAuthProbe(command, baseArgs);
      const authenticated = auth?.authenticated === true;
      const gateway = resolveAntigravityGateway();
      status = {
        installed: true,
        installedVersion: probe?.version ?? null,
        provider: 'antigravity',
        authenticated,
        authVerified: auth !== null,
        email: null,
        method: authenticated ? (gateway ? 'gemini_api_key' : 'google_sign_in') : null,
        error: authenticated
          ? undefined
          : gateway
            ? 'Antigravity CLI could not list models with the configured gateway credentials (run `agy models` to see the error)'
            : 'Antigravity CLI is not signed in and no gateway credentials are configured (set ANTIGRAVITY_API_KEY, or run `agy` once and sign in)',
      };
    }

    authStatus = { value: status, checkedAt: Date.now() };
    return status;
  }

  /** Runs `agy --version` against the same launcher the runtime spawns. */
  checkInstalled(): CliVersionProbe {
    const { command, baseArgs } = resolveAntigravityCommand();
    if (!command) {
      return { installed: false, exitCode: null, version: null };
    }
    return probeCliVersion(command, [...baseArgs, '--version']);
  }
}
