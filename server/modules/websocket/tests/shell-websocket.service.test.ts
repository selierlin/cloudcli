import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { WebSocket } from 'ws';

import { handleShellConnection, resolveUserShell } from '@/modules/websocket/services/shell-websocket.service.js';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(data);
  return socket;
}

function createFakePty() {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    killed: false,
    onData(listener: (data: string) => void) {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    emitData(data: string) {
      dataListener?.(data);
    },
    emitExit() {
      exitListener?.({ exitCode: 0 });
    },
    write() {},
    resize() {},
    kill() {
      this.killed = true;
    },
  };
}

test('a stale socket close cannot detach the socket that replaced it', () => {
  const pty = createFakePty();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };
  const initMessage = JSON.stringify({
    type: 'init',
    projectPath: process.cwd(),
    sessionId: `stale-close-${Date.now()}`,
    hasSession: false,
    provider: 'plain-shell',
    isPlainShell: true,
    initialCommand: 'test-command',
  });

  const firstSocket = createFakeSocket();
  handleShellConnection(firstSocket as never, dependencies);
  firstSocket.emit('message', initMessage);

  const replacementSocket = createFakeSocket();
  handleShellConnection(replacementSocket as never, dependencies);
  replacementSocket.emit('message', initMessage);
  replacementSocket.frames.length = 0;

  // This ordering reproduces a delayed close from a backgrounded mobile tab.
  firstSocket.emit('close');
  pty.emitData('output-after-stale-close');

  assert.equal(pty.killed, false);
  assert.equal(replacementSocket.frames.length, 1);
  assert.match(replacementSocket.frames[0], /output-after-stale-close/);

  pty.emitExit();
});

test('shell output detects and normalizes a wrapped authentication URL', () => {
  const pty = createFakePty();
  const socket = createFakeSocket();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };

  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `wrapped-url-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'test-command',
    })
  );
  socket.frames.length = 0;

  pty.emitData("Continue in your browser: https://example.com/authorize?\ncode=abc\x1b[0m");

  const frames = socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  const authenticationFrame = frames.find((frame) => frame.type === 'auth_url');
  assert.deepEqual(authenticationFrame, {
    type: 'auth_url',
    url: 'https://example.com/authorize?code=abc',
    autoOpen: false,
  });

  pty.emitExit();
});

test('bypassPermissions launches claude with --dangerously-skip-permissions', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const bypassSocket = createFakeSocket();
  handleShellConnection(bypassSocket as never, dependencies);
  bypassSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-on-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
      bypassPermissions: true,
    })
  );

  const defaultSocket = createFakeSocket();
  handleShellConnection(defaultSocket as never, dependencies);
  defaultSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-off-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
    })
  );

  assert.deepEqual(spawnedCommands, ['claude --dangerously-skip-permissions', 'claude']);
});

test('bypassPermissions carries through to resumed claude sessions', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => 'resumed-session-id',
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-resume-${Date.now()}`,
      hasSession: true,
      provider: 'claude',
      bypassPermissions: true,
    })
  );

  assert.equal(spawnedCommands.length, 1);
  if (os.platform() !== 'win32') {
    assert.equal(
      spawnedCommands[0],
      'claude --resume "resumed-session-id" --dangerously-skip-permissions || claude --dangerously-skip-permissions'
    );
  }
});

test('a missing project directory is reported as an error frame and starts no pty', () => {
  const socket = createFakeSocket();
  let spawnCount = 0;
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => {
      spawnCount += 1;
      return createFakePty() as never;
    },
  };

  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      // A project row survives its directory being deleted or unmounted, so
      // this is what the Shell tab sends for a stale sidebar entry.
      projectPath: path.join(os.tmpdir(), `shell-missing-${Date.now()}`),
      sessionId: `missing-path-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
    })
  );

  assert.equal(spawnCount, 0);
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>),
    [{ type: 'error', message: 'Invalid project path' }]
  );
});

test('a dsh session opens the user preferred shell instead of mis-resuming claude', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => 'dsh-native-session-id',
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `dsh-escape-${Date.now()}`,
      hasSession: true,
      provider: 'dsh',
    })
  );

  assert.equal(spawnedCommands.length, 1);
  assert.equal(spawnedCommands[0], resolveUserShell(process.env));
});

test('a commandless plain shell runs the user preferred shell', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `commandless-plain-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
    })
  );

  assert.equal(spawnedCommands.length, 1);
  assert.equal(spawnedCommands[0], resolveUserShell(process.env));
});

test('claude terminals carry the session model and the active settings file', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    resolveSessionModel: (sessionId: string) =>
      sessionId.startsWith('configured') ? 'claude-sonnet-4-5' : null,
    resolveActiveSettingsFile: (provider: string) =>
      provider === 'claude' ? '/home/user/relay configs/settings-glm.json' : null,
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const configuredSocket = createFakeSocket();
  handleShellConnection(configuredSocket as never, dependencies);
  configuredSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `configured-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
    })
  );

  const unconfiguredSocket = createFakeSocket();
  handleShellConnection(unconfiguredSocket as never, dependencies);
  unconfiguredSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `unconfigured-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
    })
  );

  assert.equal(spawnedCommands.length, 2);
  assert.match(spawnedCommands[0], /--model "claude-sonnet-4-5"/);
  assert.match(spawnedCommands[0], /--settings "\/home\/user\/relay configs\/settings-glm\.json"/);
  // The settings source is provider-scoped and applies to every run; only the
  // model needs a session to read a composer preference from.
  assert.equal(
    spawnedCommands[1],
    'claude --settings "/home/user/relay configs/settings-glm.json"'
  );
});

test('unsafe settings file paths are dropped instead of reaching the shell', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    resolveActiveSettingsFile: () => '/tmp/settings$(rm -rf).json',
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `unsafe-settings-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
    })
  );

  assert.equal(spawnedCommands.length, 1);
  assert.equal(spawnedCommands[0], 'claude');
});

test('resolveUserShell prefers SHELL over the passwd entry and bash', () => {
  assert.equal(resolveUserShell({ SHELL: '/bin/zsh' }), '/bin/zsh');
  assert.equal(resolveUserShell({ SHELL: '  /opt/homebrew/bin/fish  ' }), '/opt/homebrew/bin/fish');

  // With no SHELL the answer comes from the passwd entry or, failing that,
  // the bash default — whatever it is, the PTY needs a real shell name.
  const fallback = resolveUserShell({});
  assert.equal(typeof fallback, 'string');
  assert.ok(fallback.length > 0);
  assert.ok(!fallback.includes('\0'));
});

test('the pty launches inside the user preferred shell, not a hardcoded bash', () => {
  const spawnedShells: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (shell: string) => {
      spawnedShells.push(shell);
      return createFakePty() as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `preferred-shell-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'test-command',
    })
  );

  assert.equal(spawnedShells.length, 1);
  assert.equal(spawnedShells[0], resolveUserShell(process.env));
});

const MINUTE_MS = 60 * 1000;

/**
 * Starts a plain shell on a fake pty with the clock and timers mocked, so a
 * test can detach it and step through the 30 minute timeout.
 */
function startShellWithMockedClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const log = t.mock.method(console, 'log', () => undefined);

  const pty = createFakePty();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };
  // The mocked clock starts at 0 in every test, so a time-based id would repeat.
  const initMessage = JSON.stringify({
    type: 'init',
    projectPath: process.cwd(),
    sessionId: `detached-${randomUUID()}`,
    hasSession: false,
    provider: 'plain-shell',
    isPlainShell: true,
    initialCommand: 'test-command',
  });

  const attach = () => {
    const socket = createFakeSocket();
    handleShellConnection(socket as never, dependencies);
    socket.emit('message', initMessage);
    return socket;
  };

  t.after(() => {
    // Drops the session from the module's registry so tests stay independent.
    pty.emitExit();
  });

  return {
    pty,
    attach,
    socket: attach(),
    tick: (milliseconds: number) => t.mock.timers.tick(milliseconds),
    cleanupLogs: () =>
      log.mock.calls
        .map((call) => String(call.arguments[0]))
        .filter((line) => line.includes('Ending detached shell session')),
  };
}

test('a detached pty that stays quiet is ended after 30 minutes', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);
  assert.deepEqual(shell.cleanupLogs(), []);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
  assert.equal(shell.cleanupLogs().length, 1);
  assert.match(shell.cleanupLogs()[0], /30 minutes without a client or output/);
});

test('output from a detached pty restarts its countdown', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(20 * MINUTE_MS);
  shell.pty.emitData('still working');

  // 40 minutes after the detach, but only 20 after the last output.
  shell.tick(20 * MINUTE_MS);
  assert.equal(shell.pty.killed, false);

  shell.tick(10 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});

test('a detached pty that keeps producing output is not ended', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  for (let step = 0; step < 24; step += 1) {
    shell.tick(25 * MINUTE_MS);
    shell.pty.emitData(`progress ${step}`);
  }

  assert.equal(shell.pty.killed, false);

  // Once it goes quiet it gets the usual 30 minutes and no more.
  shell.tick(30 * MINUTE_MS);
  assert.equal(shell.pty.killed, true);
});

test('output from before the detach does not shorten the timeout', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.pty.emitData('last output while attached');
  shell.tick(29 * MINUTE_MS);
  shell.socket.emit('close');

  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});

test('reattaching cancels the cleanup and replays what the pty printed meanwhile', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(20 * MINUTE_MS);
  shell.pty.emitData('printed-while-detached');

  const returningSocket = shell.attach();
  assert.ok(returningSocket.frames.some((frame) => frame.includes('printed-while-detached')));

  shell.tick(24 * 60 * MINUTE_MS);
  assert.equal(shell.pty.killed, false);

  // A later detach starts a fresh countdown.
  returningSocket.emit('close');
  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);
  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});
