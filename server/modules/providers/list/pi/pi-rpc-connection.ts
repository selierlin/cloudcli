import { spawn, type ChildProcess } from 'node:child_process';

import type { AnyRecord } from '@/shared/types.js';

/**
 * Transport for one `pi --mode rpc` process.
 *
 * Pi's RPC mode is a newline-delimited JSON protocol on the child's stdio: each
 * command is one `{type, id?}` line on stdin, and stdout carries both the
 * agent's event stream and one `{type: "response", id, command, success}` line
 * per command. Framing is LF-only — Pi's own client splits on `\n` alone,
 * because U+2028/U+2029 are legal inside JSON strings — so this reader does the
 * same instead of using readline.
 *
 * Consumed by `pi-rpc-pool.ts`/`pi-runtime.provider.ts`: the runtime sends
 * `prompt`/`steer`/`abort`/`get_state` and receives the session's events through
 * `onEvent`.
 */

/** How long one protocol request waits for its `response` line before failing. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** How long a closing process gets to exit on stdin EOF/SIGTERM before SIGKILL. */
const CLOSE_GRACE_MS = 2_000;
/** Bounded stderr kept for the failure message when the process dies. */
const STDERR_TAIL_CHARS = 4_000;

/** How the process ended, with enough stderr to explain a startup failure. */
export type PiRpcExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
};

export type PiRpcConnectionOptions = {
  /** Resolved executable (`getPiCommand()`). */
  command: string;
  /** Launch arguments, always including `--mode rpc`. */
  args: string[];
  cwd: string;
  /** Every line that is not a command response: turn events and extension UI requests. */
  onEvent(event: AnyRecord): void;
  onExit(info: PiRpcExitInfo): void;
  /** Diagnostics only; the caller redacts before logging. */
  onStderr?(text: string): void;
};

export class PiRpcConnection {
  private readonly child: ChildProcess;
  private readonly options: PiRpcConnectionOptions;
  private readonly pending = new Map<string, {
    resolve(response: AnyRecord): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private buffer = '';
  private stderrTail = '';
  private nextRequestId = 0;
  private exited = false;
  private closing = false;

  constructor(options: PiRpcConnectionOptions) {
    this.options = options;
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => this.readChunk(chunk));
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
      const text = chunk.trim();
      if (text) {
        options.onStderr?.(text);
      }
    });
    // A write after the child died is a normal teardown race, not a failure:
    // the exit handler is what reports the run's outcome.
    this.child.stdin?.on('error', () => undefined);
    this.child.on('error', (error) => this.handleExit(null, null, error));
    this.child.on('close', (code, signal) => this.handleExit(code, signal));
  }

  get alive(): boolean {
    return !this.exited;
  }

  /**
   * Sends one command and resolves its `response` line. A command Pi rejects
   * still resolves — `success: false` and `error` are the caller's to read —
   * while a timeout, a dead process or a closed connection rejects.
   */
  request(command: AnyRecord, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<AnyRecord> {
    if (this.exited) {
      return Promise.reject(new Error(this.exitMessage()));
    }
    const id = String(++this.nextRequestId);
    return new Promise<AnyRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi did not answer "${String(command.type)}" within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ ...command, id });
    });
  }

  /** Writes a command whose answer nobody waits for (`extension_ui_response`). */
  send(command: AnyRecord): void {
    if (this.exited) {
      return;
    }
    this.write(command);
  }

  /**
   * Ends the process. Pi shuts down on stdin EOF, so that goes first; a child
   * that does not exit within the grace window gets SIGTERM, then SIGKILL.
   */
  async close(): Promise<void> {
    if (this.exited || this.closing) {
      return;
    }
    this.closing = true;
    try {
      this.child.stdin?.end();
    } catch {
      // Already gone.
    }
    if (await this.waitForExit(CLOSE_GRACE_MS)) {
      return;
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      // Already gone.
    }
    if (await this.waitForExit(CLOSE_GRACE_MS)) {
      return;
    }
    try {
      this.child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (this.exited) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.off('close', onClose);
        resolve(this.exited);
      }, ms);
      timer.unref?.();
      const onClose = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.child.once('close', onClose);
    });
  }

  private write(record: AnyRecord): void {
    try {
      this.child.stdin?.write(`${JSON.stringify(record)}\n`);
    } catch {
      // The exit handler reports the run's outcome; a failed write is a symptom.
    }
  }

  private readChunk(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');
      if (line) {
        this.readLine(line);
      }
    }
  }

  private readLine(line: string): void {
    let record: AnyRecord;
    try {
      record = JSON.parse(line) as AnyRecord;
    } catch {
      console.warn('[Pi] Ignoring invalid rpc line', { lineLength: line.length });
      return;
    }
    if (record.type === 'response') {
      const id = typeof record.id === 'string' ? record.id : '';
      const waiter = id ? this.pending.get(id) : undefined;
      if (waiter) {
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.resolve(record);
        return;
      }
    }
    this.options.onEvent(record);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    // Pi may leave a final record without a trailing newline.
    const trailing = this.buffer.trim();
    this.buffer = '';
    if (trailing) {
      this.readLine(trailing);
    }
    const failure = error
      ? new Error(`${error.message}${this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ''}`)
      : new Error(`${this.exitMessage(code, signal)}${this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ''}`);
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(failure);
    }
    this.pending.clear();
    this.options.onExit({ code, signal, stderrTail: this.stderrTail });
  }

  private exitMessage(code?: number | null, signal?: NodeJS.Signals | null): string {
    return `Pi process exited (code ${code ?? 'none'}, signal ${signal ?? 'none'})`;
  }
}
