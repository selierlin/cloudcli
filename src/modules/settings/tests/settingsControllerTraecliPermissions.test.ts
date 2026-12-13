import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

const settingsApiMocks = vi.hoisted(() => ({
  notificationPreferences: vi.fn(() => Promise.resolve({ ok: false })),
  saveNotificationPreferences: vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })),
}));

/**
 * TRAE CLI's settings picker exposes four modes, but the preference parser used
 * to keep only `default`/`auto`. A persisted Full Access or plan therefore came
 * back as "Ask each time" the next time settings loaded. These pin the
 * load/save round-trip and the composer-override drop for all four.
 */

vi.mock('@/shared/api', () => {
  const ok = async () => new Response('{}', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  return {
    api: {
      settings: {
        notificationPreferences: settingsApiMocks.notificationPreferences,
        saveNotificationPreferences: settingsApiMocks.saveNotificationPreferences,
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

// These mocks must return stable identities: the hook's open-effect depends on
// the functions they expose, so fresh ones each render would re-run it forever.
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

/**
 * Seeds the store the way a returning user's browser already holds it: the
 * mirror is read once, when the module loads, so this has to happen before the
 * controller is imported.
 */
const seedPreferences = (preferences: Record<string, unknown>) => {
  localStorage.setItem(MIRROR_STORAGE_KEY, JSON.stringify(preferences));
};

const storedPermissions = (key: string): Record<string, unknown> | undefined => {
  const raw = localStorage.getItem(MIRROR_STORAGE_KEY);
  if (raw === null) {
    return undefined;
  }

  return (JSON.parse(raw) as Record<string, Record<string, unknown>>)[key];
};

const renderSettings = async () => {
  const { useSettingsController } = await import(
    '@/modules/settings/hooks/useSettingsController'
  );
  return renderHook(() => useSettingsController({ isOpen: true, initialTab: 'agents' }));
};

beforeEach(() => {
  // A fresh module graph per test, so the seeded mirror above is what the
  // preference store picks up when the controller pulls it in.
  vi.resetModules();
  settingsApiMocks.notificationPreferences.mockClear();
  settingsApiMocks.saveNotificationPreferences.mockClear();
  localStorage.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('opening settings restores persisted Full Access instead of resetting it', async () => {
  seedPreferences({
    traecliPermissions: { permissionMode: 'bypassPermissions' },
  });

  const { result } = await renderSettings();

  await waitFor(() => {
    assert.equal(result.current.traecliPermissionMode, 'bypassPermissions');
  });
});

test('opening settings restores persisted plan instead of resetting it', async () => {
  seedPreferences({
    traecliPermissions: { permissionMode: 'plan' },
  });

  const { result } = await renderSettings();

  await waitFor(() => {
    assert.equal(result.current.traecliPermissionMode, 'plan');
  });
});

test('an unknown persisted mode still falls back to default', async () => {
  seedPreferences({
    traecliPermissions: { permissionMode: 'acceptEdits' },
  });

  const { result } = await renderSettings();

  await waitFor(() => {
    assert.ok(result.current.traecliPermissionMode);
  });
  assert.equal(result.current.traecliPermissionMode, 'default');
});

test('saving Full Access persists it and drops the composer override', async () => {
  localStorage.setItem('permissionMode-last-traecli', 'default');

  const { result } = await renderSettings();
  await waitFor(() => {
    assert.equal(settingsApiMocks.notificationPreferences.mock.calls.length, 1);
  });
  await act(async () => {
    await Promise.resolve();
  });

  act(() => {
    result.current.setTraecliPermissionMode('bypassPermissions');
  });

  assert.equal(localStorage.getItem('permissionMode-last-traecli'), null);
  await waitFor(() => {
    assert.equal(
      storedPermissions('traecliPermissions')?.permissionMode,
      'bypassPermissions',
    );
  }, { timeout: 1200 });
});
