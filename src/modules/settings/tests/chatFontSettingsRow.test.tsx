import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import ChatFontSettingsRow from '@/modules/settings/tabs/ChatFontSettingsRow';
import { api } from '@/shared/api';
import { readChatFontFamily, writeChatFontFamily } from '@/shared/chatFont';
import { hydrateUserPreferences, resetUserPreferences } from '@/shared/userSettings';

const fontField = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Custom font name' });

afterEach(() => {
  vi.restoreAllMocks();
  resetUserPreferences();
});

describe('the message font setting', () => {
  it('starts empty, which means the default font', () => {
    render(<ChatFontSettingsRow />);

    expect(fontField().value).toBe('');
  });

  it('shows the font chosen earlier', () => {
    writeChatFontFamily('Microsoft YaHei');

    render(<ChatFontSettingsRow />);

    expect(fontField().value).toBe('Microsoft YaHei');
  });

  it('fills in the saved font when the preferences arrive after the dialog was opened', async () => {
    vi.spyOn(api.user, 'preferences').mockResolvedValue({
      ok: true,
      json: async () => ({ preferences: { chatFontFamily: 'Inter' } }),
    } as Response);
    render(<ChatFontSettingsRow />);
    expect(fontField().value).toBe('');

    await act(() => hydrateUserPreferences());

    expect(fontField().value).toBe('Inter');
  });

  it('stores what is typed, unchanged, so the field does not rewrite itself', () => {
    render(<ChatFontSettingsRow />);

    fireEvent.change(fontField(), { target: { value: 'Microsoft YaHei, ' } });

    expect(fontField().value).toBe('Microsoft YaHei, ');
    expect(readChatFontFamily()).toBe('Microsoft YaHei, ');
  });

  it('shows how to list installed font names on macOS, Windows and Linux', () => {
    render(<ChatFontSettingsRow />);

    const summary = screen.getByText(/How to find installed font names/);
    expect(summary).toBeTruthy();
    expect(summary.closest('details')?.open).toBe(false);
    expect(screen.getByText('system_profiler SPFontsDataType | grep "Full Name:"')).toBeTruthy();
    expect(screen.getByText(/InstalledFontCollection/)).toBeTruthy();
    expect(screen.getByText('fc-list : family | sort -u')).toBeTruthy();
  });
});
