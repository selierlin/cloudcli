import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { SettingsMainTab } from '@/shared/types';

/**
 * Settings should reopen on the section the user was last on, but an explicit
 * target — the command palette, the browser panel, the editor — must still win.
 * The distinction lives entirely in the controller: `initialTab === null` means
 * "resume", any tab means "go there and remember it".
 */

vi.mock('@/shared/api', () => {
  const ok = async () => new Response('{}', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  return {
    api: {
      settings: {
        notificationPreferences: async () => Promise.resolve({ ok: false }),
        saveNotificationPreferences: ok,
      },
      user: {
        preferences: async () => new Response(JSON.stringify({ preferences: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
        savePreferences: ok,
        drafts: ok,
        saveDraft: ok,
        deleteDraft: ok,
      },
    },
  };
});

// Stable identities: the hook's open-effect depends on what these expose.
vi.mock('@/shared/context/ThemeContext', () => {
  const theme = { isDarkMode: false, toggleDarkMode: () => undefined };
  return { useTheme: () => theme };
});

vi.mock('@/modules/provider-auth', () => {
  const authStatus = {
    providerAuthStatus: {},
    checkProviderAuthStatus: () => Promise.resolve({ authenticated: false }),
    refreshProviderAuthStatuses: () => Promise.resolve(),
  };
  return { useProviderAuthStatus: () => authStatus };
});

/** The single localStorage blob the preference store mirrors the server into. */
const MIRROR_STORAGE_KEY = 'user-preferences';

/** Seeds the mirror the way a returning user's browser already holds it. */
const seedPreferences = (preferences: Record<string, unknown>) => {
  localStorage.setItem(MIRROR_STORAGE_KEY, JSON.stringify(preferences));
};

const storedLastTab = (): unknown => {
  const raw = localStorage.getItem(MIRROR_STORAGE_KEY);
  return raw === null ? undefined : (JSON.parse(raw) as { settingsLastTab?: unknown }).settingsLastTab;
};

const renderSettings = async (initialTab: SettingsMainTab | null) => {
  const { useSettingsController } = await import(
    '@/modules/settings/hooks/useSettingsController'
  );
  return renderHook(() => useSettingsController({ isOpen: true, initialTab }));
};

beforeEach(() => {
  // A fresh module graph per test, so the seeded mirror is what the preference
  // store picks up when the controller pulls it in.
  vi.resetModules();
  localStorage.clear();
});

test('a fresh install opens on appearance and writes nothing', async () => {
  const { result } = await renderSettings(null);

  assert.equal(result.current.activeTab, 'appearance');
  assert.equal(
    storedLastTab(),
    undefined,
    'resuming the default must not materialize a preference the user never set',
  );
});

test('reopening with no target resumes the remembered section', async () => {
  seedPreferences({ settingsLastTab: 'mcp' });

  const { result } = await renderSettings(null);

  assert.equal(result.current.activeTab, 'mcp');
});

test('an explicit target wins and becomes the remembered section', async () => {
  seedPreferences({ settingsLastTab: 'mcp' });

  const { result } = await renderSettings('browser');

  assert.equal(result.current.activeTab, 'browser');
  assert.equal(storedLastTab(), 'browser');
});

test('switching sections remembers the new one', async () => {
  const { result } = await renderSettings(null);

  act(() => {
    result.current.setActiveTab('diagnostics');
  });

  assert.equal(result.current.activeTab, 'diagnostics');
  assert.equal(storedLastTab(), 'diagnostics');
});

test('a section this build no longer has falls back to appearance', async () => {
  seedPreferences({ settingsLastTab: 'not-a-tab' });

  const { result } = await renderSettings(null);

  assert.equal(result.current.activeTab, 'appearance');
});

test('closing and reopening resumes the section the user left on', async () => {
  const { useSettingsController } = await import(
    '@/modules/settings/hooks/useSettingsController'
  );
  const { result, rerender } = renderHook(
    ({ isOpen }: { isOpen: boolean }) => useSettingsController({ isOpen, initialTab: null }),
    { initialProps: { isOpen: true } },
  );

  act(() => {
    result.current.setActiveTab('diagnostics');
  });

  rerender({ isOpen: false });
  rerender({ isOpen: true });

  await waitFor(() => {
    assert.equal(result.current.activeTab, 'diagnostics');
  });
});
