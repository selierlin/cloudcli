import assert from 'node:assert/strict';

import { beforeEach, test } from 'vitest';

import {
  readStoredUiPreferences,
  uiPreferencesReducer,
} from '@/shared/uiPreferences';
import type { UiPreferences } from '@/shared/uiPreferences';
import { writeUserPreference, resetUserPreferences } from '@/shared/userSettings';

/**
 * These preferences were previously held by four independent useReducer
 * instances that reconciled through a CustomEvent, then by one localStorage
 * blob, and now by the server-backed preference store. Consolidating them has
 * to preserve the stored shape and the string/boolean coercion, or users lose
 * settings on upgrade.
 */

beforeEach(() => {
  localStorage.clear();
  // The preference store is a module-level singleton, so its in-memory copy
  // outlives localStorage.clear() and would leak one test's writes into the next.
  resetUserPreferences();
});

const storeUiPreferences = (value: unknown) => {
  writeUserPreference('uiPreferences', value);
};

const baseline = (): UiPreferences => readStoredUiPreferences();

test('a fresh install gets the documented defaults', () => {
  assert.deepEqual(readStoredUiPreferences(), {
    sendByCtrlEnter: false,
    sidebarVisible: true,
    voiceInputEnabled: false,
    voiceOutputEnabled: false,
    keepProjectsExpanded: false,
    autoGenerateSessionTitles: true,
    speakSessionNames: false,
    showOnlyFinalAnswer: false,
  });
});

test('the stored blob is read back', () => {
  storeUiPreferences({ sidebarVisible: false, voiceInputEnabled: true });

  const preferences = readStoredUiPreferences();
  assert.equal(preferences.sidebarVisible, false);
  assert.equal(preferences.voiceInputEnabled, true);
  assert.equal(preferences.autoGenerateSessionTitles, true, 'unlisted keys keep their default');
});

test('values stored as strings are coerced, as older versions wrote them', () => {
  storeUiPreferences({ sidebarVisible: 'false', voiceInputEnabled: 'true' });

  const preferences = readStoredUiPreferences();
  assert.equal(preferences.sidebarVisible, false);
  assert.equal(preferences.voiceInputEnabled, true);
});

test('a stored value of the wrong type falls back instead of throwing', () => {
  storeUiPreferences('not an object');

  assert.equal(readStoredUiPreferences().sidebarVisible, true);
});

test('the legacy voiceEnabled switch is inherited by both new toggles', () => {
  storeUiPreferences({ voiceEnabled: true });

  const preferences = readStoredUiPreferences();
  assert.equal(preferences.voiceInputEnabled, true);
  assert.equal(preferences.voiceOutputEnabled, true);
});

test('a legacy voiceEnabled: false keeps both new toggles off', () => {
  storeUiPreferences({ voiceEnabled: false });

  const preferences = readStoredUiPreferences();
  assert.equal(preferences.voiceInputEnabled, false);
  assert.equal(preferences.voiceOutputEnabled, false);
});

test('once either new toggle has its own stored value the legacy switch is ignored', () => {
  storeUiPreferences({ voiceEnabled: true, voiceOutputEnabled: false });

  const preferences = readStoredUiPreferences();
  assert.equal(preferences.voiceInputEnabled, false, 'the untoggled toggle keeps its default');
  assert.equal(preferences.voiceOutputEnabled, false, 'the toggled toggle keeps its own value');
});

test('setting a preference changes only that key', () => {
  const state = baseline();
  const next = uiPreferencesReducer(state, { type: 'set', key: 'sidebarVisible', value: false });

  assert.equal(next.sidebarVisible, false);
  assert.equal(next.keepProjectsExpanded, state.keepProjectsExpanded);
});

test('setting a preference to its current value keeps the same object', () => {
  const state = baseline();
  const next = uiPreferencesReducer(state, { type: 'set', key: 'sidebarVisible', value: true });

  assert.equal(next, state, 'a no-op must not wake consumers');
});

test('an unknown key is ignored', () => {
  const state = baseline();
  const next = uiPreferencesReducer(state, {
    type: 'set',
    key: 'notAPreference' as never,
    value: true,
  });

  assert.equal(next, state);
});

test('a cross-tab update applies every changed key at once', () => {
  const state = baseline();
  const next = uiPreferencesReducer(state, {
    type: 'set_many',
    value: { sidebarVisible: false, voiceInputEnabled: true },
  });

  assert.equal(next.sidebarVisible, false);
  assert.equal(next.voiceInputEnabled, true);
});

test('a cross-tab update with nothing new keeps the same object', () => {
  const state = baseline();
  const next = uiPreferencesReducer(state, {
    type: 'set_many',
    value: { sidebarVisible: state.sidebarVisible },
  });

  assert.equal(next, state);
});
