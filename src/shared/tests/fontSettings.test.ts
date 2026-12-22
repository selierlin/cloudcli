import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test } from 'vitest';

import { readFontSettings, writeFontSettings } from '@/shared/fontSettings';
import { writeChatFontFamily } from '@/shared/chatFont';
import { useFontSettings } from '@/shared/hooks/useFontSettings';
import { resetUserPreferences } from '@/shared/userSettings';

/**
 * The terminal's face is stored alongside the other font choices, so it inherits
 * their upgrade behaviour: a key that was never written reads as the default, and
 * a key holding something unrecognisable falls back rather than reaching xterm.
 *
 * That default is `'theme'` — "no opinion" — which is what keeps the terminal's
 * font identical to what it was before the setting existed (§8.1/P1): the theme's
 * `--term-font-family` answers, and its base-layer value is the shipped stack.
 */

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
});

afterEach(() => {
  resetUserPreferences();
  document.documentElement.style.removeProperty('--ui-font-family');
});

test('a terminal font choice that was never written reads as "theme"', () => {
  assert.equal(readFontSettings().terminalFontFamily, 'theme');
});

test('an unrecognised terminal font choice falls back to "theme"', () => {
  localStorage.setItem('fontSettings.terminalFontFamily', 'comic-sans');

  assert.equal(readFontSettings().terminalFontFamily, 'theme');
});

test('a real terminal font choice survives the read', () => {
  localStorage.setItem('fontSettings.terminalFontFamily', 'fira-code');

  assert.equal(readFontSettings().terminalFontFamily, 'fira-code');
});

test('a typed custom chat font upgrades a missing font family to custom', () => {
  writeChatFontFamily('Microsoft YaHei');

  assert.equal(readFontSettings().fontFamily, 'custom');
});

test('the custom font family reaches --ui-font-family and follows edits', () => {
  writeFontSettings({
    uiFontSize: '14',
    terminalFontSize: '14',
    fontFamily: 'custom',
    codeFontSize: '13',
    codeFontFamily: 'system',
    terminalFontFamily: 'theme',
  });
  writeChatFontFamily('Microsoft YaHei, sans-serif');

  const { unmount } = renderHook(() => useFontSettings());
  const root = document.documentElement;
  assert.equal(root.style.getPropertyValue('--ui-font-family'), '"Microsoft YaHei", sans-serif');

  act(() => writeChatFontFamily('Inter, serif'));
  assert.equal(root.style.getPropertyValue('--ui-font-family'), '"Inter", serif');

  act(() => writeChatFontFamily(''));
  assert.equal(
    root.style.getPropertyValue('--ui-font-family'),
    'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
  );
  unmount();
});
