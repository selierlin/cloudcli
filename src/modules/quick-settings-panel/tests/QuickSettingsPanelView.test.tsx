import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import QuickSettingsPanelView from '@/modules/quick-settings-panel/QuickSettingsPanelView';
import type { OutlineJumpTarget } from '@/shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const deviceState = vi.hoisted(() => ({ isMobile: false }));

vi.mock('@/shared/hooks/useDeviceSettings', () => ({
  useDeviceSettings: () => ({ isMobile: deviceState.isMobile }),
}));

const mainState = vi.hoisted(() => ({
  setActiveTab: vi.fn(),
  handleSessionSelect: vi.fn(),
  outlineJumpTarget: null as OutlineJumpTarget | null,
}));

vi.mock('@/modules/project-workspace', () => ({
  useProjectMainState: () => ({
    selectedProject: null,
    selectedSession: { id: 'session-1' },
    handleSessionSelect: mainState.handleSessionSelect,
    setActiveTab: mainState.setActiveTab,
    outlineJumpTarget: mainState.outlineJumpTarget,
  }),
}));

vi.mock('@/modules/quick-settings-panel/hooks/useQuickSettingsDrag', () => ({
  useQuickSettingsDrag: () => ({
    isDragging: false,
    handleStyle: { top: '50%' },
    startDrag: vi.fn(),
    handlePointerMove: vi.fn(),
    endDrag: vi.fn(),
    consumeSuppressedClick: () => false,
  }),
}));

vi.mock('@/modules/quick-settings-panel/hooks/useSessionOutlineData', () => ({
  useSessionOutlineData: () => ({
    outlineItems: [],
    chatMessages: [],
    isLoading: false,
  }),
}));

const handleProps = vi.hoisted(() => ({
  current: null as { openOffset?: number; onClick?: (event: { preventDefault: () => void }) => void } | null,
}));

vi.mock('@/modules/quick-settings-panel/QuickSettingsHandle', () => ({
  default: (props: { openOffset?: number; onClick?: (event: { preventDefault: () => void }) => void }) => {
    handleProps.current = props;
    return null;
  },
}));

vi.mock('@/modules/quick-settings-panel/QuickSettingsPanelHeader', () => ({
  default: () => null,
}));

vi.mock('@/modules/quick-settings-panel/QuickSettingsContent', () => ({
  default: () => <div data-testid="quick-settings-content" />,
}));

vi.mock('@/modules/quick-settings-panel/QuickSettingsOutline', () => ({
  default: ({
    onJumpToMessage,
    activeTarget,
  }: {
    onJumpToMessage: (timestamp: string, snippet: string) => void;
    activeTarget?: OutlineJumpTarget | null;
  }) => (
    <button
      type="button"
      data-testid="outline-jump"
      data-active-session={activeTarget?.sessionId ?? ''}
      onClick={() => onJumpToMessage('2026-12-01T04:43:44.160Z', 'prompt text')}
    >
      jump
    </button>
  ),
}));

beforeEach(() => {
  window.localStorage.clear();
  deviceState.isMobile = false;
  mainState.setActiveTab.mockClear();
  mainState.handleSessionSelect.mockClear();
  mainState.outlineJumpTarget = null;
});

it('renders the settings tab by default', () => {
  render(<QuickSettingsPanelView selectedProject={null} />);

  expect(screen.getByTestId('quick-settings-content')).toBeTruthy();
  expect(screen.queryByTestId('quick-settings-outline')).toBeNull();
});

// Pinning used to dock the panel 64px narrower than the overlay it replaced,
// which read as a bug: the stored width has to survive the switch.
it('pins to the same width the overlay opens with', () => {
  window.localStorage.setItem('quickSettingsPanelWidth', '420');
  window.localStorage.setItem('quickSettingsPanel', JSON.stringify({ pinned: true, tab: 'settings' }));

  const docked = render(<QuickSettingsPanelView selectedProject={null} />);
  const separator = screen.getByRole('separator');
  expect((separator.parentElement as HTMLElement).style.width).toBe('420px');
  // The edge handle sits at the panel's outer edge; a hardcoded 320px offset
  // would leave it floating inside a panel that was dragged wider.
  expect(handleProps.current?.openOffset).toBe(420);
  docked.unmount();

  window.localStorage.setItem('quickSettingsPanel', JSON.stringify({ pinned: false, tab: 'settings' }));
  render(<QuickSettingsPanelView selectedProject={null} />);
  // The wrapper sits above the panel body, which is the tabpanel's parent.
  const overlay = screen.getByRole('tabpanel').parentElement?.parentElement as HTMLElement;
  expect(overlay.style.width).toBe('420px');
  expect(handleProps.current?.openOffset).toBe(420);

  window.localStorage.removeItem('quickSettingsPanelWidth');
  window.localStorage.removeItem('quickSettingsPanel');
});

/**
 * The outline is rendered over (or beside) the chat, so a jump has two ways to
 * look broken even when the transcript scrolled correctly: the workspace may
 * still be showing another tab, where the jump effect waits until chat becomes
 * visible, and on a phone the panel covers the row the user asked to read.
 */
it('jumping from the outline switches to the chat tab and dismisses the mobile panel', () => {
  deviceState.isMobile = true;
  render(<QuickSettingsPanelView selectedProject={null} />);
  act(() => {
    handleProps.current?.onClick?.({ preventDefault: () => {} });
  });
  expect(screen.getByRole('tabpanel')).toBeTruthy();

  fireEvent.click(screen.getByRole('tab', { name: 'quickSettings.tabs.outline' }));
  fireEvent.click(screen.getByTestId('outline-jump'));

  expect(mainState.setActiveTab).toHaveBeenCalledWith('chat');
  expect(mainState.handleSessionSelect).toHaveBeenCalledWith(expect.objectContaining({
    id: 'session-1',
    __searchTargetTimestamp: '2026-12-01T04:43:44.160Z',
    __searchTargetSnippet: 'prompt text',
  }));
  // A phone panel covers most of the transcript; it slides away, while the body
  // stays mounted behind the transform.
  const overlay = screen.getByRole('tabpanel').parentElement?.parentElement as HTMLElement;
  expect(overlay.className).toContain('translate-x-full');
});

it('jumping from the outline leaves a desktop overlay open for the next pick', () => {
  render(<QuickSettingsPanelView selectedProject={null} />);
  act(() => {
    handleProps.current?.onClick?.({ preventDefault: () => {} });
  });
  fireEvent.click(screen.getByRole('tab', { name: 'quickSettings.tabs.outline' }));
  fireEvent.click(screen.getByTestId('outline-jump'));

  expect(mainState.setActiveTab).toHaveBeenCalledWith('chat');
  const overlay = screen.getByRole('tabpanel').parentElement?.parentElement as HTMLElement;
  expect(overlay.className).toContain('translate-x-0');
});

it('jumping from the outline keeps a docked panel in the layout', () => {
  window.localStorage.setItem('quickSettingsPanel', JSON.stringify({ pinned: true, tab: 'outline' }));

  render(<QuickSettingsPanelView selectedProject={null} />);
  fireEvent.click(screen.getByTestId('outline-jump'));

  expect(mainState.setActiveTab).toHaveBeenCalledWith('chat');
  expect(mainState.handleSessionSelect).toHaveBeenCalled();
  expect(screen.getByRole('tabpanel')).toBeTruthy();
});

it('passes the reported jump target to the outline for the viewed session', () => {
  mainState.outlineJumpTarget = {
    sessionId: 'session-1',
    timestamp: '2026-12-01T04:43:44.160Z',
    snippet: 'prompt text',
  };
  render(<QuickSettingsPanelView selectedProject={null} />);
  fireEvent.click(screen.getByRole('tab', { name: 'quickSettings.tabs.outline' }));

  expect(screen.getByTestId('outline-jump').getAttribute('data-active-session')).toBe('session-1');
});
