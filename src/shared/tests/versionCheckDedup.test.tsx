import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { APP_VERSION } from '@/shared/constants';
import { useVersionCheck } from '@/shared/hooks/useVersionCheck';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('Sidebar and About share one version check, even under StrictMode', async () => {
  const owner = `owner-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const repo = 'version-check-dedup';
  const releaseUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/health') {
      return new Response(JSON.stringify({ installMode: 'npm', version: APP_VERSION }), { status: 200 });
    }
    return new Response(JSON.stringify({
      tag_name: 'v9.9.9',
      name: 'v9.9.9',
      body: 'release notes',
      html_url: 'https://example.test/release',
      published_at: '2026-01-01T00:00:00.000Z',
    }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);

  const { result, unmount } = renderHook(() => ({
    sidebar: useVersionCheck(owner, repo),
    about: useVersionCheck(owner, repo),
  }), { reactStrictMode: true });

  await waitFor(() => {
    assert.equal(result.current.sidebar.latestVersion, '9.9.9');
    assert.equal(result.current.about.latestVersion, '9.9.9');
    assert.equal(result.current.about.installMode, 'npm');
    assert.equal(result.current.about.restartRequired, false);
  });

  const urls = fetchMock.mock.calls.map(([input]) => String(input));
  assert.equal(urls.filter((url) => url === '/health').length, 1);
  assert.equal(urls.filter((url) => url === releaseUrl).length, 1);
  unmount();
});

test('a failed health check is retried by a later subscriber', async () => {
  const owner = `owner-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const repo = 'version-check-health-retry';
  const releaseUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  let healthAttempts = 0;
  let rejectHealth: (error: Error) => void = () => {};

  const fetchMock = vi.fn((input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url === '/health') {
      healthAttempts += 1;
      if (healthAttempts === 1) {
        return new Promise<Response>((_, reject) => { rejectHealth = reject; });
      }
      return Promise.resolve(new Response(JSON.stringify({
        installMode: 'npm',
        version: APP_VERSION,
      }), { status: 200 }));
    }
    assert.equal(url, releaseUrl);
    return Promise.resolve(new Response(JSON.stringify({
      tag_name: 'v0.0.0',
      name: 'v0.0.0',
      body: '',
      html_url: 'https://example.test/release',
      published_at: '2026-01-01T00:00:00.000Z',
    }), { status: 200 }));
  });
  vi.stubGlobal('fetch', fetchMock);

  const first = renderHook(() => useVersionCheck(owner, repo));

  await waitFor(() => assert.equal(healthAttempts, 1));
  await act(async () => {
    rejectHealth(new Error('health unavailable'));
    await Promise.resolve();
  });
  const second = renderHook(() => useVersionCheck(owner, repo));

  await waitFor(() => assert.equal(second.result.current.installMode, 'npm'));
  assert.equal(healthAttempts, 2);
  second.unmount();
  first.unmount();
});

test('a failed release check is retried by a later subscriber', async () => {
  const owner = `owner-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const repo = 'version-check-release-retry';
  const releaseUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  let releaseAttempts = 0;
  let rejectRelease: (error: Error) => void = () => {};
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const fetchMock = vi.fn((input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url === '/health') {
      return Promise.resolve(new Response(JSON.stringify({
        installMode: 'npm',
        version: APP_VERSION,
      }), { status: 200 }));
    }
    assert.equal(url, releaseUrl);
    releaseAttempts += 1;
    if (releaseAttempts === 1) {
      return new Promise<Response>((_, reject) => { rejectRelease = reject; });
    }
    return Promise.resolve(new Response(JSON.stringify({
      tag_name: 'v9.9.9',
      name: 'v9.9.9',
      body: 'release notes',
      html_url: 'https://example.test/release',
      published_at: '2026-01-01T00:00:00.000Z',
    }), { status: 200 }));
  });
  vi.stubGlobal('fetch', fetchMock);

  const first = renderHook(() => useVersionCheck(owner, repo));

  await waitFor(() => assert.equal(releaseAttempts, 1));
  await act(async () => {
    rejectRelease(new Error('GitHub unavailable'));
    await Promise.resolve();
  });
  const second = renderHook(() => useVersionCheck(owner, repo));

  await waitFor(() => assert.equal(second.result.current.latestVersion, '9.9.9'));
  assert.equal(releaseAttempts, 2);
  second.unmount();
  first.unmount();
});
