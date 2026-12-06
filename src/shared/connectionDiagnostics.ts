/**
 * Staged connection diagnosis for the chat socket.
 *
 * A browser hides why a WebSocket handshake failed: `onclose` carries a code
 * (normal closure vs 1006) and nothing else, so "Reconnecting..." on its own
 * cannot tell a device that is offline from a server that is down, an expired
 * session, or a rejected upgrade. This module probes the same origin in stages
 * and reports only the first one that fails, which is the one worth acting on.
 *
 * The order is the dependency order: an offline device cannot resolve a name, a
 * dead server cannot answer `/health`, and `/api/environment` (which requires
 * the same JWT the socket uses) cannot say anything about auth until the server
 * answers at all. Every probe has its own budget, so a hung request cannot keep
 * the UI in an unlabelled spinner.
 */

export type ConnectionFailureStage =
  | 'offline'
  | 'network'
  | 'server'
  | 'auth'
  | 'protocol'
  | 'handshake'
  | 'unknown';

export type ConnectionDiagnostic = {
  stage: ConnectionFailureStage;
  /** Status of the HTTP probe that decided the stage, when there was one. */
  httpStatus?: number;
  /** Probe outcome (`timeout`, `network-error`, `invalid-response`) or a socket close code. */
  detail?: string;
  /** `readyState` of the socket at the moment it closed (3 for any normal drop). */
  readyState?: number;
  checkedAt: number;
};

export const CONNECTION_PROBE_TIMEOUT_MS = 2500;

type ProbeOutcome =
  | { kind: 'response'; response: Response }
  | { kind: 'rejected'; detail: 'timeout' | 'network-error' };

type DiagnoseOptions = {
  token?: string | null;
  clientProtocolVersion: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

async function probe(
  path: string,
  token: string | null | undefined,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<ProbeOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(path, {
      method: 'GET',
      cache: 'no-store',
      // Same-origin cookies carry the platform-mode session; the Bearer header
      // is the OSS session. Neither ever appears in the report.
      credentials: 'same-origin',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
    return { kind: 'response', response };
  } catch {
    return { kind: 'rejected', detail: controller.signal.aborted ? 'timeout' : 'network-error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs the stage probes and returns the first failure. When every probe passes
 * the socket itself is the failure, which is a handshake rejection: the server
 * answered both HTTP probes but did not complete the upgrade.
 */
export async function diagnoseConnection({
  token,
  clientProtocolVersion,
  timeoutMs = CONNECTION_PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = Date.now,
}: DiagnoseOptions): Promise<ConnectionDiagnostic> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { stage: 'offline', checkedAt: now() };
  }

  if (typeof fetchImpl !== 'function') {
    return { stage: 'unknown', detail: 'fetch-unavailable', checkedAt: now() };
  }

  // Stage: same origin reachable at all. `/health` is public, so this says
  // nothing about the session.
  const health = await probe('/health', token, timeoutMs, fetchImpl);
  if (health.kind === 'rejected') {
    return { stage: 'network', detail: health.detail, checkedAt: now() };
  }
  if (!health.response.ok) {
    return { stage: 'server', httpStatus: health.response.status, checkedAt: now() };
  }

  // Stage: the JWT the socket carries is still accepted, and the server's
  // protocol version still matches this build. `/api/environment` is the one
  // authenticated descriptor that needs no extra permission.
  const environment = await probe('/api/environment', token, timeoutMs, fetchImpl);
  if (environment.kind === 'rejected') {
    return { stage: 'network', detail: environment.detail, checkedAt: now() };
  }
  if (environment.response.status === 401 || environment.response.status === 403) {
    return { stage: 'auth', httpStatus: environment.response.status, checkedAt: now() };
  }
  if (!environment.response.ok) {
    return { stage: 'server', httpStatus: environment.response.status, checkedAt: now() };
  }

  let descriptor: unknown;
  try {
    descriptor = await environment.response.json();
  } catch {
    return { stage: 'unknown', detail: 'invalid-response', checkedAt: now() };
  }
  const serverProtocolVersion = (descriptor as { protocolVersion?: unknown } | null)?.protocolVersion;
  // A server too old to advertise a version is a supported client (the socket
  // simply omits the version token), so only a stated mismatch is a failure.
  if (typeof serverProtocolVersion === 'number' && serverProtocolVersion !== clientProtocolVersion) {
    return {
      stage: 'protocol',
      detail: `server-v${serverProtocolVersion}`,
      checkedAt: now(),
    };
  }

  return { stage: 'handshake', checkedAt: now() };
}

/** Keeps only `scheme://host`, dropping path, query, fragment and userinfo. */
export function sanitizeServerUrl(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return 'unknown';
  }
}

type DiagnosticsReportInput = {
  serverUrl: string;
  diagnostic: ConnectionDiagnostic | null;
  readyState?: number | null;
  lastConnectedAt?: number | null;
};

/**
 * The text behind "copy diagnostics". Deliberately carries no header, token,
 * cookie or full URL — support needs the stage and the numbers, not the
 * credential.
 */
export function formatConnectionDiagnostics({
  serverUrl,
  diagnostic,
  readyState,
  lastConnectedAt,
}: DiagnosticsReportInput): string {
  const lines = [
    'CloudCLI connection diagnostics',
    `Server: ${sanitizeServerUrl(serverUrl)}`,
    `Stage: ${diagnostic?.stage ?? 'unknown'}`,
  ];
  if (diagnostic?.httpStatus !== undefined) {
    lines.push(`HTTP status: ${diagnostic.httpStatus}`);
  }
  if (diagnostic?.detail) {
    lines.push(`Detail: ${diagnostic.detail}`);
  }
  if (readyState !== undefined && readyState !== null) {
    lines.push(`WebSocket readyState: ${readyState}`);
  }
  lines.push(`Last successful connection: ${lastConnectedAt ? new Date(lastConnectedAt).toISOString() : 'never'}`);
  lines.push(`Checked at: ${diagnostic ? new Date(diagnostic.checkedAt).toISOString() : 'unknown'}`);
  return lines.join('\n');
}
