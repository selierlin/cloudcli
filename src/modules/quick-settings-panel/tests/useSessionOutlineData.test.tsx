import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useSessionOutlineData } from '@/modules/quick-settings-panel/hooks/useSessionOutlineData';
import type { ProjectSession } from '@/shared/types';

const { fetchFromServer } = vi.hoisted(() => ({ fetchFromServer: vi.fn() }));

vi.mock('@/modules/chat', () => {
  // Stable across renders: a fresh store object would re-run the hook's effect
  // on every render and turn the fetch into a loop.
  const store = {
    getSessionSlot: () => null,
    isStale: () => false,
    setActiveSession: () => {},
    fetchFromServer: (...args: unknown[]) => fetchFromServer(...args),
    getMessages: () => [],
  };
  return {
    useSessionStore: () => store,
    normalizedToChatMessages: (messages: unknown[]) => messages,
  };
});

const nativeWindow = window as unknown as {
  Capacitor?: { isNativePlatform?: () => boolean };
};

const renderExportLoad = () => renderHook(() => useSessionOutlineData({
  isOpen: true,
  selectedSession: { id: 'session-1' } as ProjectSession,
  activeTab: 'settings',
  exportExpanded: true,
}));

beforeEach(() => {
  vi.clearAllMocks();
  delete nativeWindow.Capacitor;
});

afterEach(() => {
  delete nativeWindow.Capacitor;
});

/**
 * The export section expands with `limit: null`, which is the one read the
 * phone cannot survive. It must ask for the same cap as "load all", and a
 * refusal must become visible state instead of a hung loading row.
 */
test('the phone export read carries the full-transcript byte cap', async () => {
  nativeWindow.Capacitor = { isNativePlatform: () => true };
  fetchFromServer.mockResolvedValue(null);

  const { result } = renderExportLoad();

  await waitFor(() => {
    assert.equal(fetchFromServer.mock.calls.length, 1);
  });
  const options = fetchFromServer.mock.calls[0]?.[1] as { limit: null; maxBytes?: number };
  assert.equal(options.limit, null);
  assert.equal(options.maxBytes, 20 * 1024 * 1024);
  assert.equal(result.current.fullTranscriptTooLarge, false);
});

test('a size refusal becomes an explanatory state, not a silent failure', async () => {
  nativeWindow.Capacitor = { isNativePlatform: () => true };
  fetchFromServer.mockRejectedValue(
    Object.assign(new Error('HTTP 413'), { code: 'HISTORY_TOO_LARGE' }),
  );

  const { result } = renderExportLoad();

  await waitFor(() => {
    assert.equal(result.current.fullTranscriptTooLarge, true);
  });
  assert.equal(result.current.isLoading, false);
});

test('the desktop export read stays unbounded', async () => {
  fetchFromServer.mockResolvedValue(null);

  renderExportLoad();

  await waitFor(() => {
    assert.equal(fetchFromServer.mock.calls.length, 1);
  });
  const options = fetchFromServer.mock.calls[0]?.[1] as { maxBytes?: number };
  assert.equal(options.maxBytes, undefined);
});
