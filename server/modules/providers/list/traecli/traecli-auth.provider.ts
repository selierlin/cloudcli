import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { probeCliVersion, probeCliVersionAsync } from '@/shared/utils.js';

/** Stable install path the official installer writes, tried after PATH. */
const TRAECLI_STABLE_BIN = path.join(os.homedir(), '.local', 'bin', 'traecli');

const RESOLUTION_TTL_MS = 30_000;
const AUTH_STATUS_TTL_MS = 30_000;
const STATUS_TIMEOUT_MS = 10_000;

/** A resolved TRAE CLI launcher: the executable plus any fixed leading arguments. */
export type TraecliCommandResolution = {
  command: string | null;
  baseArgs: string[];
  source: 'override' | 'path' | 'stable' | 'missing';
};

let resolution: { value: TraecliCommandResolution; resolvedAt: number } | null = null;
let authStatus: { value: ProviderAuthStatus; checkedAt: number } | null = null;

/** Splits `TRAECLI_COMMAND` on whitespace, honoring quotes around one token. */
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

/**
 * Resolves how to launch TRAE CLI: an explicit `TRAECLI_COMMAND` override, a
 * `traecli` executable on PATH, then the official installer's stable entry
 * under the home directory (so a launchd-launched server without the install
 * directory on its PATH still finds it).
 */
function resolveCommandUncached(): TraecliCommandResolution {
  const override = process.env.TRAECLI_COMMAND?.trim();
  if (override) {
    const [command, ...baseArgs] = splitCommandOverride(override);
    if (command) {
      return { command, baseArgs, source: 'override' };
    }
  }

  try {
    const resolved = execFileSync('which', ['traecli'], { encoding: 'utf8' }).trim();
    if (resolved) {
      return { command: resolved, baseArgs: [], source: 'path' };
    }
  } catch {
    // Fall through to the stable entry.
  }

  if (fs.existsSync(TRAECLI_STABLE_BIN)) {
    return { command: TRAECLI_STABLE_BIN, baseArgs: [], source: 'stable' };
  }

  return { command: null, baseArgs: [], source: 'missing' };
}

/** Returns the cached command resolution, refreshing it after the TTL. */
export function resolveTraecliCommand(): TraecliCommandResolution {
  if (resolution && Date.now() - resolution.resolvedAt < RESOLUTION_TTL_MS) {
    return resolution.value;
  }

  const value = resolveCommandUncached();
  resolution = { value, resolvedAt: Date.now() };
  return value;
}

/**
 * Returns a shell-ready TRAE CLI command, with any fixed arguments quoted.
 *
 * Consumed by the websocket shell service to spawn the TRAE CLI TUI in a PTY
 * without relying on the PTY's own PATH. Falls back to the bare name so a
 * missing install surfaces as a normal ENOENT.
 */
export function getTraecliCommand(): string {
  const { command, baseArgs } = resolveTraecliCommand();
  if (!command) {
    return 'traecli';
  }
  return [command, ...baseArgs].map(quoteShellArg).join(' ');
}

/** Drops cached resolution and auth status (tests force re-resolution). */
export function resetTraecliCommandForTests(): void {
  resolution = null;
  authStatus = null;
}

/**
 * Reads `traecli login status`. Exit 0 means a stored credential is present;
 * the personal-login CLI prints `Not logged in` and exits 1 otherwise.
 */
function readLoginStatus(
  command: string,
  baseArgs: string[],
): Promise<{ authenticated: boolean; email: string | null } | null> {
  // Async on purpose: a sync spawn blocks the whole server event loop for as
  // long as the CLI takes to report its login state.
  return new Promise((resolve) => {
    execFile(command, [...baseArgs, 'login', 'status'], {
      encoding: 'utf8',
      timeout: STATUS_TIMEOUT_MS,
      windowsHide: true,
    }, (error, stdout) => {
      if (!error) {
        const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(stdout)?.[0] ?? null;
        resolve({ authenticated: true, email });
        return;
      }

      const errorStdout = (error as { stdout?: unknown }).stdout;
      const output = typeof stdout === 'string' && stdout ? stdout : errorStdout;
      if (typeof output === 'string' && /not logged in/i.test(output)) {
        resolve({ authenticated: false, email: null });
        return;
      }
      resolve(null);
    });
  });
}

/**
 * Provider registry auth adapter for TRAE CLI.
 *
 * Consumed by `providerAuthService` and the frontend auth/onboarding surfaces.
 * TRAE CLI owns the credential store; CloudCLI only reports whether
 * `traecli login status` finds one, and never starts a login flow itself.
 */
export class TraecliProviderAuth implements IProviderAuth {
  async getStatus(): Promise<ProviderAuthStatus> {
    if (authStatus && Date.now() - authStatus.checkedAt < AUTH_STATUS_TTL_MS) {
      return authStatus.value;
    }

    const { command, baseArgs } = resolveTraecliCommand();
    const probe = command ? await probeCliVersionAsync(command, [...baseArgs, '--version']) : null;
    const installed = probe !== null && probe.installed;
    let status: ProviderAuthStatus;

    if (!command || !installed) {
      status = {
        installed: false,
        installedVersion: null,
        provider: 'traecli',
        authenticated: false,
        authVerified: false,
        email: null,
        method: null,
        error: `TRAE CLI not found (set TRAECLI_COMMAND or install TRAE CLI; tried PATH and ${TRAECLI_STABLE_BIN})`,
      };
    } else {
      const login = await readLoginStatus(command, baseArgs);
      const authenticated = login?.authenticated === true;
      status = {
        installed: true,
        installedVersion: probe?.version ?? null,
        provider: 'traecli',
        authenticated,
        authVerified: login !== null,
        email: login?.email ?? null,
        method: authenticated ? 'traecli_login' : null,
        error: authenticated
          ? undefined
          : login === null
            ? 'TRAE CLI could not report its login state (run `traecli login status`)'
            : 'TRAE CLI is not logged in (run `traecli login`)',
      };
    }

    authStatus = { value: status, checkedAt: Date.now() };
    return status;
  }

  /** Runs `traecli --version` against the same launcher the runtime spawns. */
  checkInstalled(): CliVersionProbe {
    const { command, baseArgs } = resolveTraecliCommand();
    if (!command) {
      return { installed: false, exitCode: null, version: null };
    }
    return probeCliVersion(command, [...baseArgs, '--version']);
  }
}
