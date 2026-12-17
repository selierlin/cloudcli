import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket, type RawData } from 'ws';

import { parseIncomingJsonObject, stripAnsiSequences } from '@/shared/utils.js';
import { buildAntigravityEnv, getAntigravityCommand, getOpenclawCommand, getPiCommand, getTraecliCommand, getWorkbuddyCommand, getZcodeCommand } from '@/modules/providers/index.js';

type ShellIncomingMessage = {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string;
  hasSession?: boolean;
  provider?: string;
  initialCommand?: string;
  isPlainShell?: boolean;
  forceRestart?: boolean;
  bypassPermissions?: boolean;
};

type PtySessionEntry = {
  pty: IPty;
  ws: WebSocket | null;
  buffer: string[];
  timeoutId: NodeJS.Timeout | null;
  // When the pty last showed signs of life (ms since the epoch): its latest
  // output, or the moment its client detached if that came later. A detached
  // pty is only ended once it has been quiet for the whole timeout.
  lastActivityAt: number;
  projectPath: string;
  sessionId: string | null;
};

const ptySessionsMap = new Map<string, PtySessionEntry>();
// How long a detached pty may go without output before it is ended.
const PTY_SESSION_TIMEOUT = 30 * 60 * 1000;
const SHELL_URL_PARSE_BUFFER_LIMIT = 32768;
const TRAILING_URL_PUNCTUATION_REGEX = /[)\]}>.,;:!?]+$/;

/**
 * Resolves the POSIX shell a PTY should run inside: the account's preferred
 * login shell from `SHELL`, falling back to the passwd entry and finally
 * `bash`. Exported for the tests that pin the fallback chain. Every POSIX
 * shell accepts `-c "<command>"`, so the argument shape does not change with
 * the resolved shell.
 */
export function resolveUserShell(env: NodeJS.ProcessEnv): string {
  let preferred = env.SHELL?.trim() || '';
  if (!preferred) {
    try {
      preferred = os.userInfo().shell?.trim() || '';
    } catch {
      // uid resolution can fail in restricted environments; fall through to bash.
    }
  }
  return preferred || 'bash';
}

function normalizeDetectedUrl(url: string): string | null {
  const cleanedUrl = url.trim().replace(TRAILING_URL_PUNCTUATION_REGEX, '');
  if (!cleanedUrl) {
    return null;
  }

  try {
    const parsedUrl = new URL(cleanedUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return null;
    }
    return parsedUrl.toString();
  } catch {
    return null;
  }
}

function extractUrlsFromText(value: string): string[] {
  const directMatches = value.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/gi) ?? [];

  // Terminal width can split a URL across lines, so valid URL characters on
  // immediately following lines are joined before the URL is validated.
  const wrappedMatches: string[] = [];
  const urlContinuationPattern = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;
  const lines = value.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex].trim();
    const startMatch = line.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/i);
    if (!startMatch) {
      continue;
    }

    let combinedUrl = startMatch[0];
    let continuationIndex = lineIndex + 1;
    while (continuationIndex < lines.length) {
      const continuation = lines[continuationIndex].trim();
      if (!continuation || !urlContinuationPattern.test(continuation)) {
        break;
      }
      combinedUrl += continuation;
      continuationIndex += 1;
    }

    wrappedMatches.push(combinedUrl);
  }

  return Array.from(new Set([...directMatches, ...wrappedMatches]));
}

function shouldAutoOpenUrlFromOutput(value: string): boolean {
  const normalizedOutput = value.toLowerCase();
  return (
    normalizedOutput.includes("browser didn't open") ||
    normalizedOutput.includes('open this url') ||
    normalizedOutput.includes('continue in your browser') ||
    normalizedOutput.includes('press enter to open') ||
    normalizedOutput.includes('open_url:')
  );
}

type ShellWebSocketDependencies = {
  resolveProviderSessionId: (
    sessionId: string,
    provider: string,
  ) => string | null | undefined;
  spawnPty?: typeof pty.spawn;
  /**
   * Resolves the app-recorded composer model of a session (the same value the
   * chat runtime passes as the SDK model), or null when the session has none.
   * Consumed by the shell service to mirror the chat-side model selection on
   * resumed claude terminals; optional so tests can omit it.
   */
  resolveSessionModel?: (sessionId: string) => string | null;
  /**
   * Resolves a provider's active settings source file (the `claude --settings`
   * equivalent maintained by the provider settings-source service), or null.
   * Consumed by the shell service so terminal claude runs against the same
   * relay/auth config as chat runs; optional so tests can omit it.
   */
  resolveActiveSettingsFile?: (provider: string) => string | null;
};

/**
 * Reads a string field from untyped payloads and falls back when absent.
 */
function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Reads a boolean field from untyped payloads and falls back when absent.
 */
function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Reads a finite number field from untyped payloads and falls back when absent.
 */
function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Parses incoming websocket shell messages and keeps processing safe when
 * malformed payloads are received.
 */
function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  const payload = parseIncomingJsonObject(rawMessage);
  if (!payload) {
    return null;
  }

  return payload as ShellIncomingMessage;
}

const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_.\-:]+$/;

// Values interpolated into the shell command inside double quotes. Reject the
// characters that are live inside double quotes in bash ($ ` ! and the quote
// itself) or in PowerShell subexpressions $( ), plus command separators.
const SHELL_UNSAFE_VALUE_PATTERN = /["`$;&|<>()\r\n]/;

function resolveResumeSessionId(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  const hasSession = readBoolean(message.hasSession);
  const sessionId = readString(message.sessionId);
  const provider = readString(message.provider, 'claude');

  if (!hasSession || !sessionId) {
    return '';
  }

  let resumeSessionId: string | null | undefined;
  try {
    resumeSessionId = dependencies.resolveProviderSessionId(sessionId, provider);
  } catch (error) {
    console.error('Failed to resolve provider session ID:', error);
    resumeSessionId = undefined;
  }

  const resolvedSessionId = resumeSessionId === undefined ? sessionId : resumeSessionId;
  if (!resolvedSessionId || !SAFE_SESSION_ID_PATTERN.test(resolvedSessionId)) {
    return '';
  }

  return resolvedSessionId;
}

/**
 * Builds the `--model` / `--settings` flags that mirror the chat-side claude
 * configuration on a terminal launch. The model comes from the session's
 * recorded composer preference (absent for fresh terminals without a session),
 * and the settings file from the provider settings-source selection that every
 * chat run loads. Both are user-maintained values interpolated into a shell
 * command, so an unsafe value skips its flag (with a warning) instead of
 * reaching the shell.
 */
function buildClaudeConfigFlags(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  let flags = '';

  const sessionId = readString(message.sessionId);
  if (sessionId) {
    const model = dependencies.resolveSessionModel?.(sessionId) ?? null;
    if (model) {
      if (SHELL_UNSAFE_VALUE_PATTERN.test(model)) {
        console.warn('Shell launch skipped the --model flag: unsafe model value');
      } else {
        flags += ` --model "${model}"`;
      }
    }
  }

  const settingsFile = dependencies.resolveActiveSettingsFile?.('claude') ?? null;
  if (settingsFile) {
    if (SHELL_UNSAFE_VALUE_PATTERN.test(settingsFile)) {
      console.warn('Shell launch skipped the --settings flag: unsafe settings file path');
    } else {
      flags += ` --settings "${settingsFile}"`;
    }
  }

  return flags;
}

/**
 * Resolves provider command line for plain shell and agent-backed shell modes.
 */
function buildShellCommand(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  const hasSession = readBoolean(message.hasSession);
  const initialCommand = readString(message.initialCommand);
  const provider = readString(message.provider, 'claude');
  const resumeSessionId = resolveResumeSessionId(message, dependencies);
  const isPlainShell =
    readBoolean(message.isPlainShell) ||
    (!!initialCommand && !hasSession) ||
    provider === 'plain-shell';

  if (isPlainShell) {
    // A plain shell without an explicit command runs the user's preferred
    // shell (see resolveUserShell) instead of a hardcoded bash.
    return initialCommand || resolveUserShell(process.env);
  }

  if (provider === 'cursor') {
    if (resumeSessionId) {
      return `cursor-agent --resume="${resumeSessionId}"`;
    }
    return 'cursor-agent';
  }

  if (provider === 'codex') {
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `codex resume "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { codex }`;
      }
      return `codex resume "${resumeSessionId}" || codex`;
    }
    return 'codex';
  }

  if (provider === 'opencode') {
    if (resumeSessionId) {
      return `opencode --session "${resumeSessionId}"`;
    }
    return initialCommand || 'opencode';
  }

  if (provider === 'workbuddy') {
    // Resolve the absolute path (e.g. /Users/.../.local/bin/codebuddy or the
    // embedded .app path) so the PTY's bash does not need `codebuddy` on its
    // own PATH — the backend process's PATH is sufficient for resolution.
    const codebuddyBin = getWorkbuddyCommand();
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `${codebuddyBin} --resume "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { ${codebuddyBin} }`;
      }
      return `${codebuddyBin} --resume "${resumeSessionId}" || ${codebuddyBin}`;
    }
    return initialCommand || codebuddyBin;
  }

  if (provider === 'pi') {
    const piBin = getPiCommand();
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `${piBin} --session "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { ${piBin} }`;
      }
      return `${piBin} --session "${resumeSessionId}" || ${piBin}`;
    }
    return initialCommand || piBin;
  }

  if (provider === 'zcode') {
    // Resolve to `zcode` on PATH or `node <bundle>` so the PTY's bash does not
    // need the desktop app's bundle on its own PATH.
    const zcodeBin = getZcodeCommand();
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `${zcodeBin} --resume "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { ${zcodeBin} }`;
      }
      return `${zcodeBin} --resume "${resumeSessionId}" || ${zcodeBin}`;
    }
    return initialCommand || zcodeBin;
  }

  if (provider === 'dsh') {
    // DSH ships no interactive TUI profile (shipped profiles: acp, web,
    // headless, sdk), so a session cannot be taken over in a terminal. Fall
    // back to the user's preferred shell instead of the claude default branch
    // below, which would mis-resume the DSH session id against
    // `claude --resume` and then open an unrelated new claude session.
    return initialCommand || resolveUserShell(process.env);
  }

  if (provider === 'openclaw') {
    // OpenClaw's TUI takes the session *key* (`--session agent:main:…`), which
    // is exactly the provider-native id the app stores, so a session can be
    // taken over in a terminal. The absolute binary is resolved so the PTY's
    // bash does not need it on its own PATH.
    const openclawBin = getOpenclawCommand();
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `${openclawBin} tui --session "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { ${openclawBin} tui }`;
      }
      return `${openclawBin} tui --session "${resumeSessionId}" || ${openclawBin} tui`;
    }
    return initialCommand || `${openclawBin} tui`;
  }

  if (provider === 'traecli') {
    // `traecli resume <thread-id>` opens the TUI on the provider-native thread
    // id the app stores. The absolute binary is resolved so the PTY's bash
    // does not need it on its own PATH.
    const traecliBin = getTraecliCommand();
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `${traecliBin} resume "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { ${traecliBin} }`;
      }
      return `${traecliBin} resume "${resumeSessionId}" || ${traecliBin}`;
    }
    return initialCommand || traecliBin;
  }

  if (provider === 'antigravity') {
    // `agy --conversation <id>` reopens the provider-native conversation the app
    // stores. The absolute binary is resolved so the PTY's bash does not need
    // it on its own PATH.
    const agyBin = getAntigravityCommand();
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `${agyBin} --conversation "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { ${agyBin} }`;
      }
      return `${agyBin} --conversation "${resumeSessionId}" || ${agyBin}`;
    }
    return initialCommand || agyBin;
  }

  // Launching with the flag is what unlocks "bypass permissions" in the CLI's
  // shift+tab permission-mode cycle; it cannot be enabled from inside a
  // session started without it.
  const bypassFlag = readBoolean(message.bypassPermissions)
    ? ' --dangerously-skip-permissions'
    : '';
  const claudeConfigFlags = buildClaudeConfigFlags(message, dependencies);
  const claudeArgs = `${bypassFlag}${claudeConfigFlags}`;
  const command = initialCommand || `claude${claudeArgs}`;
  if (resumeSessionId) {
    if (os.platform() === 'win32') {
      return `claude --resume "${resumeSessionId}"${claudeArgs}; if ($LASTEXITCODE -ne 0) { claude${claudeArgs} }`;
    }
    return `claude --resume "${resumeSessionId}"${claudeArgs} || claude${claudeArgs}`;
  }
  return command;
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const resolvedKey = Object.keys(env).find((envKey) => envKey.toLowerCase() === key.toLowerCase());
  return resolvedKey ? env[resolvedKey] : undefined;
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

function prioritizeUserNpmGlobalBin(env: NodeJS.ProcessEnv): { key: string; value: string | undefined } {
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey];
  if (!currentPath) {
    return { key: pathKey, value: currentPath };
  }

  const delimiter = path.delimiter;
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const npmPrefix = readEnvValue(env, 'npm_config_prefix');
  const appData = readEnvValue(env, 'APPDATA');
  const candidates = [
    npmPrefix || '',
    npmPrefix ? path.join(npmPrefix, 'bin') : '',
    appData ? path.join(appData, 'npm') : '',
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm'),
    path.join(os.homedir(), '.npm-global', 'bin'),
  ].filter(Boolean);

  const normalizedPathEntries = pathEntries.map((entry) => os.platform() === 'win32' ? entry.toLowerCase() : entry);
  const preferredEntries = candidates.filter((candidate, index) => {
    const normalizedCandidate = os.platform() === 'win32' ? candidate.toLowerCase() : candidate;
    return (
      candidates.indexOf(candidate) === index &&
      normalizedPathEntries.includes(normalizedCandidate)
    );
  });

  if (preferredEntries.length === 0) {
    return { key: pathKey, value: currentPath };
  }

  const normalizedPreferredEntries = preferredEntries.map((entry) =>
    os.platform() === 'win32' ? entry.toLowerCase() : entry
  );

  const value = [
    ...preferredEntries,
    ...pathEntries.filter((entry) => {
      const normalizedEntry = os.platform() === 'win32' ? entry.toLowerCase() : entry;
      return !normalizedPreferredEntries.includes(normalizedEntry);
    }),
  ].join(delimiter);

  return { key: pathKey, value };
}

/**
 * Arms the timer that ends a detached pty once it has been quiet for
 * PTY_SESSION_TIMEOUT. Output does not touch the timer: it only moves
 * `lastActivityAt`, and the timer re-arms itself for the time still left when
 * it finds the pty was active in the meantime. That keeps the per-chunk cost of
 * a busy pty at a single timestamp write.
 */
function scheduleDetachedPtyCleanup(
  ptySessionKey: string,
  session: PtySessionEntry,
  delayMs: number
): void {
  session.timeoutId = setTimeout(() => {
    // A reconnect may win just as this timer becomes runnable. Re-check the
    // active socket so a queued cleanup can never kill a reattached PTY.
    if (ptySessionsMap.get(ptySessionKey) !== session || session.ws !== null) {
      return;
    }

    // Capped at the full timeout so a clock that jumped backwards cannot keep
    // the pty alive for longer than one extra timeout.
    const remainingMs = Math.min(
      PTY_SESSION_TIMEOUT - (Date.now() - session.lastActivityAt),
      PTY_SESSION_TIMEOUT
    );
    if (remainingMs > 0) {
      scheduleDetachedPtyCleanup(ptySessionKey, session, remainingMs);
      return;
    }

    console.log(
      `[INFO] Ending detached shell session after ${PTY_SESSION_TIMEOUT / 60000} minutes without a client or output: project=${session.projectPath} session=${session.sessionId ?? 'default'}`
    );
    session.pty.kill();
    ptySessionsMap.delete(ptySessionKey);
  }, delayMs);
}

/**
 * Used by this module's websocket gateway to connect the standalone Shell UI
 * to a retained PTY while keeping process lifecycle ownership on the server.
 */
export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies
): void {
  console.log('[INFO] Shell websocket connected');

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        const projectPath = readString(data.projectPath, process.cwd());
        const sessionId = readString(data.sessionId) || null;
        const hasSession = readBoolean(data.hasSession);
        const provider = readString(data.provider, 'claude');
        const initialCommand = readString(data.initialCommand);
        const forceRestart = readBoolean(data.forceRestart);
        const isPlainShell =
          readBoolean(data.isPlainShell) ||
          (!!initialCommand && !hasSession) ||
          provider === 'plain-shell';

        urlDetectionBuffer = '';
        announcedAuthUrls.clear();

        const isLoginCommand =
          !!initialCommand &&
          (initialCommand.includes('setup-token') ||
            initialCommand.includes('cursor-agent login') ||
            initialCommand.includes('auth login'));

        // The suffix fingerprints the command this plain PTY will actually
        // run (buildShellCommand may substitute the user's preferred shell
        // when no command was given), so differently-flavoured plain shells
        // never share a retained PTY.
        const shellCommand = buildShellCommand(data, dependencies);
        const commandSuffix = isPlainShell
          ? `_cmd_${Buffer.from(shellCommand).toString('base64').slice(0, 16)}`
          : '';
        ptySessionKey = `${projectPath}_${sessionId ?? 'default'}${commandSuffix}`;

        if (isLoginCommand || forceRestart) {
          const oldSession = ptySessionsMap.get(ptySessionKey);
          if (oldSession) {
            if (oldSession.timeoutId) {
              clearTimeout(oldSession.timeoutId);
            }
            oldSession.pty.kill();
            ptySessionsMap.delete(ptySessionKey);
          }
        }

        const existingSession =
          isLoginCommand || forceRestart ? null : ptySessionsMap.get(ptySessionKey);
        if (existingSession) {
          shellProcess = existingSession.pty;
          if (existingSession.timeoutId) {
            clearTimeout(existingSession.timeoutId);
            existingSession.timeoutId = null;
          }

          ws.send(
            JSON.stringify({
              type: 'output',
              data: '\x1b[36m[Reconnected to existing session]\x1b[0m\r\n',
            })
          );

          if (existingSession.buffer.length > 0) {
            existingSession.buffer.forEach((bufferedData) => {
              ws.send(
                JSON.stringify({
                  type: 'output',
                  data: bufferedData,
                })
              );
            });
          }

          existingSession.ws = ws;
          return;
        }

        const resolvedProjectPath = path.resolve(projectPath);
        try {
          const stats = fs.statSync(resolvedProjectPath);
          if (!stats.isDirectory()) {
            throw new Error('Not a directory');
          }
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
          return;
        }

        const safeSessionIdPattern = /^[a-zA-Z0-9_.\-:]+$/;
        if (sessionId && !safeSessionIdPattern.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }

        const resumeSessionId = resolveResumeSessionId(data, dependencies);
        const shell = os.platform() === 'win32' ? 'powershell.exe' : resolveUserShell(process.env);
        const shellArgs =
          os.platform() === 'win32' ? ['-Command', shellCommand] : ['-c', shellCommand];
        const termCols = readNumber(data.cols, 80);
        const termRows = readNumber(data.rows, 24);
        const prioritizedPath = prioritizeUserNpmGlobalBin(process.env);

        shellProcess = (dependencies.spawnPty ?? pty.spawn)(shell, shellArgs, {
          name: 'xterm-256color',
          cols: termCols,
          rows: termRows,
          cwd: resolvedProjectPath,
          env: {
            // The TUI reads the gateway from GEMINI_*; an ANTIGRAVITY_* alias
            // configured for the app must reach this PTY too.
            ...(provider === 'antigravity' ? buildAntigravityEnv() : process.env),
            [prioritizedPath.key]: prioritizedPath.value,
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            FORCE_COLOR: '3',
          },
        });

        ptySessionsMap.set(ptySessionKey, {
          pty: shellProcess,
          ws,
          buffer: [],
          timeoutId: null,
          lastActivityAt: Date.now(),
          projectPath,
          sessionId,
        });

        shellProcess.onData((chunk) => {
          if (!ptySessionKey) {
            return;
          }

          const session = ptySessionsMap.get(ptySessionKey);
          if (!session) {
            return;
          }

          // Output counts as activity, so a detached pty that is still working
          // is not ended; see scheduleDetachedPtyCleanup.
          session.lastActivityAt = Date.now();

          if (session.buffer.length < 5000) {
            session.buffer.push(chunk);
          } else {
            session.buffer.shift();
            session.buffer.push(chunk);
          }

          if (session.ws && session.ws.readyState === WebSocket.OPEN) {
            let outputData = chunk;
            const cleanChunk = stripAnsiSequences(chunk);
            urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);

            outputData = outputData.replace(
              /OPEN_URL:\s*(https?:\/\/[^\s\x1b\x07]+)/g,
              '[INFO] Opening in browser: $1'
            );

            const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
              const normalizedUrl = normalizeDetectedUrl(detectedUrl);
              if (!normalizedUrl) {
                return;
              }

              const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
              if (isNewUrl) {
                announcedAuthUrls.add(normalizedUrl);
                session.ws?.send(
                  JSON.stringify({
                    type: 'auth_url',
                    url: normalizedUrl,
                    autoOpen,
                  })
                );
              }
            };

            const normalizedDetectedUrls = extractUrlsFromText(urlDetectionBuffer)
              .map((url) => normalizeDetectedUrl(url))
              .filter((url): url is string => Boolean(url));

            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
              (url, _, urls) =>
                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url))
            );

            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

            if (
              shouldAutoOpenUrlFromOutput(cleanChunk) &&
              dedupedDetectedUrls.length > 0
            ) {
              const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                current.length > longest.length ? current : longest
              );
              emitAuthUrl(bestUrl, true);
            }

            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: outputData,
              })
            );
          }
        });

        shellProcess.onExit((exitCode) => {
          if (!ptySessionKey) {
            return;
          }

          const session = ptySessionsMap.get(ptySessionKey);
          if (session && session.pty !== shellProcess) {
            return;
          }

          if (session && session.ws && session.ws.readyState === WebSocket.OPEN) {
            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: `\r\n\x1b[33mProcess exited with code ${exitCode.exitCode}${
                  exitCode.signal != null ? ` (${exitCode.signal})` : ''
                }\x1b[0m\r\n`,
              })
            );
          }

          if (session?.timeoutId) {
            clearTimeout(session.timeoutId);
          }

          ptySessionsMap.delete(ptySessionKey);
          shellProcess = null;
        });

        let welcomeMsg = `\x1b[36mStarting terminal in: ${projectPath}\x1b[0m\r\n`;
        if (!isPlainShell) {
          const providerName =
            provider === 'cursor'
              ? 'Cursor'
              : provider === 'codex'
                ? 'Codex'
                : provider === 'opencode'
                    ? 'OpenCode'
                  : provider === 'workbuddy'
                      ? 'WorkBuddy'
                    : provider === 'pi'
                        ? 'Pi'
                      : provider === 'zcode'
                          ? 'ZCode'
                      : provider === 'openclaw'
                          ? 'OpenClaw'
                      : provider === 'traecli'
                          ? 'TRAE'
                      : provider === 'antigravity'
                          ? 'Antigravity'
                    : 'Claude';
          welcomeMsg = hasSession && resumeSessionId
            ? `\x1b[36mResuming ${providerName} session ${resumeSessionId} in: ${projectPath}\x1b[0m\r\n`
            : `\x1b[36mStarting new ${providerName} session in: ${projectPath}\x1b[0m\r\n`;
        }

        ws.send(
          JSON.stringify({
            type: 'output',
            data: welcomeMsg,
          })
        );
        return;
      }

      if (data.type === 'input') {
        if (shellProcess) {
          shellProcess.write(readString(data.data));
        }
        return;
      }

      if (data.type === 'resize') {
        if (shellProcess) {
          shellProcess.resize(readNumber(data.cols, 80), readNumber(data.rows, 24));
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Shell WebSocket error:', message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `\r\n\x1b[31mError: ${message}\x1b[0m\r\n`,
          })
        );
      }
    }
  });

  ws.on('close', () => {
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    if (!session) {
      return;
    }

    // Mobile networks can deliver an old socket's close after its replacement
    // has attached. Only the socket that currently owns the PTY may detach it.
    if (session.ws !== ws) {
      return;
    }

    session.ws = null;
    if (session.timeoutId) {
      clearTimeout(session.timeoutId);
    }

    // The quiet period starts at the detach: output from before it does not
    // shorten the time a client has to come back.
    session.lastActivityAt = Date.now();
    scheduleDetachedPtyCleanup(ptySessionKey, session, PTY_SESSION_TIMEOUT);
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}
