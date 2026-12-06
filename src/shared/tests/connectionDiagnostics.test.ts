import assert from 'node:assert/strict';

import { afterEach, describe, test, vi } from 'vitest';

import {
  diagnoseConnection,
  formatConnectionDiagnostics,
  sanitizeServerUrl,
  type ConnectionDiagnostic,
} from '@/shared/connectionDiagnostics';

/**
 * `onclose` cannot say why a socket failed, so these probes are the only thing
 * that can. The order is deliberate: each stage assumes every earlier one
 * passed, and the returned stage is the first failure worth acting on.
 */

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

type Route = () => Response | Promise<Response>;

const fakeFetch = (routes: Record<string, Route>) => {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    const route = routes[path];
    if (!route) {
      throw new TypeError('Failed to fetch');
    }
    return route();
  }) as typeof fetch;
  return { impl, calls };
};

const diagnose = (fetchImpl: typeof fetch, overrides: Partial<Parameters<typeof diagnoseConnection>[0]> = {}) =>
  diagnoseConnection({
    clientProtocolVersion: 1,
    fetchImpl,
    now: () => 1_000,
    ...overrides,
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('stage order', () => {
  test('an offline device fails before any request leaves the browser', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const { impl, calls } = fakeFetch({});

    assert.deepEqual(await diagnose(impl), { stage: 'offline', checkedAt: 1_000 });
    assert.deepEqual(calls, []);
  });

  test('a rejected health probe is a network failure, not an auth one', async () => {
    const { impl, calls } = fakeFetch({});

    const result = await diagnose(impl);

    assert.equal(result.stage, 'network');
    assert.equal(result.detail, 'network-error');
    assert.deepEqual(calls, ['/health']);
  });

  test('a non-OK health response is a server failure and stops the ladder', async () => {
    const { impl, calls } = fakeFetch({ '/health': () => json(502, { error: 'bad gateway' }) });

    const result = await diagnose(impl);

    assert.equal(result.stage, 'server');
    assert.equal(result.httpStatus, 502);
    assert.deepEqual(calls, ['/health'], 'the auth probe is not sent to a server that is already failing');
  });

  test('a 401 from the authenticated descriptor is an auth failure', async () => {
    const { impl } = fakeFetch({
      '/health': () => json(200, { status: 'ok' }),
      '/api/environment': () => json(401, { error: 'Access denied.' }),
    });

    const result = await diagnose(impl, { token: 'jwt' });

    assert.equal(result.stage, 'auth');
    assert.equal(result.httpStatus, 401);
  });

  test('a stated protocol mismatch is reported with the server version', async () => {
    const { impl } = fakeFetch({
      '/health': () => json(200, { status: 'ok' }),
      '/api/environment': () => json(200, { protocolVersion: 2 }),
    });

    const result = await diagnose(impl);

    assert.equal(result.stage, 'protocol');
    assert.equal(result.detail, 'server-v2');
  });

  test('a matching descriptor leaves the handshake as the failure', async () => {
    const { impl } = fakeFetch({
      '/health': () => json(200, { status: 'ok' }),
      '/api/environment': () => json(200, { protocolVersion: 1 }),
    });

    assert.equal((await diagnose(impl)).stage, 'handshake');
  });

  test('a legacy server without a version is not a mismatch', async () => {
    const { impl } = fakeFetch({
      '/health': () => json(200, { status: 'ok' }),
      '/api/environment': () => json(200, { name: 'cloudcli' }),
    });

    assert.equal((await diagnose(impl)).stage, 'handshake');
  });

  test('an unreadable descriptor is unknown, not a version decision', async () => {
    const { impl } = fakeFetch({
      '/health': () => json(200, { status: 'ok' }),
      '/api/environment': () => new Response('not json', { status: 200 }),
    });

    const result = await diagnose(impl);

    assert.equal(result.stage, 'unknown');
    assert.equal(result.detail, 'invalid-response');
  });

  test('a probe that outlives its budget is reported as a timeout', async () => {
    vi.useFakeTimers();
    const hanging = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    const running = diagnose(hanging);
    await vi.advanceTimersByTimeAsync(2500);
    const result = await running;

    assert.equal(result.stage, 'network');
    assert.equal(result.detail, 'timeout');
  });
});

describe('report', () => {
  test('the server URL is reduced to its origin, dropping credentials and query', () => {
    assert.equal(
      sanitizeServerUrl('https://user:pass@example.com:8443/app?token=secret#x'),
      'https://example.com:8443',
    );
  });

  test('the report carries the stage and the numbers, never a credential', () => {
    const diagnostic: ConnectionDiagnostic = {
      stage: 'auth',
      httpStatus: 401,
      checkedAt: 1_000,
    };

    const report = formatConnectionDiagnostics({
      serverUrl: 'https://example.com/app?token=secret',
      diagnostic,
      readyState: 3,
      lastConnectedAt: 500,
    });

    assert.match(report, /Server: https:\/\/example\.com$/m);
    assert.match(report, /Stage: auth/);
    assert.match(report, /HTTP status: 401/);
    assert.match(report, /WebSocket readyState: 3/);
    assert.doesNotMatch(report, /secret|token|bearer/i);
  });

  test('a connection that never succeeded says so', () => {
    const report = formatConnectionDiagnostics({
      serverUrl: 'https://example.com',
      diagnostic: null,
      readyState: null,
      lastConnectedAt: null,
    });

    assert.match(report, /Stage: unknown/);
    assert.match(report, /Last successful connection: never/);
  });
});
