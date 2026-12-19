import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import BtwDrawer from '@/modules/chat/btw/BtwDrawer';
import type { BtwController } from '@/modules/chat/hooks/useBtwSession';
import type { SideAskPlacement } from '@/modules/chat/hooks/useSideAskPlacement';

vi.mock('react-i18next', () => ({
  // ToolGroupContainer pulls in ExportDisclosure, which imports the i18n
  // instance; its module-level initReactI18next.use() needs this stub.
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));

/**
 * Expanding is a reading aid for a docked drawer: the reader can widen the
 * panel to read long answers without giving up their place in the transcript.
 * An overlay has nowhere to widen to, so it fills the column; a sheet is
 * already full width and offers no toggle.
 */

const makeBtw = (): BtwController => ({
  sessionId: 'aside-1',
  creating: false,
  closing: false,
  closeFailure: null,
  createError: null,
  anchorInfo: null,
  abort: () => {},
} as unknown as BtwController);

const renderDrawer = ({
  placement = 'docked' as SideAskPlacement,
  expanded = false,
  dockedWidth = 420,
  onToggleExpanded = () => {},
}: {
  placement?: SideAskPlacement;
  expanded?: boolean;
  dockedWidth?: number;
  onToggleExpanded?: () => void;
} = {}) => render(
  <BtwDrawer
    open
    btw={makeBtw()}
    placement={placement}
    expanded={expanded}
    dockedWidth={dockedWidth}
    onToggleExpanded={onToggleExpanded}
    minimized={false}
    onMinimize={() => {}}
    onRestore={() => {}}
    sourceTitle="Source conversation"
    provider="claude"
    selectedProject={null}
    messages={[]}
    isProcessing={false}
    canAbort={false}
    sourceIsProcessing={false}
    anchorLabel={null}
    anchorNotice={null}
    permissionModeLabel="Default"
    modelLabel={null}
    activity={null}
    onAbort={() => {}}
    permissionRequests={[]}
    onPermissionDecision={() => {}}
    onGrantToolPermission={() => ({ success: true })}
    onSend={async () => true}
    onClose={() => {}}
    onRefork={() => {}}
    onPromote={() => {}}
    createDiff={() => []}
  />,
);

test('a docked drawer offers the expand toggle and reports the flip', () => {
  const onToggleExpanded = vi.fn();
  renderDrawer({ placement: 'docked', onToggleExpanded });

  fireEvent.click(screen.getByRole('button', { name: 'sideAsk.expand' }));

  expect(onToggleExpanded).toHaveBeenCalledTimes(1);
});

test('an expanded drawer offers to shrink back', () => {
  const onToggleExpanded = vi.fn();
  renderDrawer({ placement: 'docked', expanded: true, dockedWidth: 540, onToggleExpanded });

  fireEvent.click(screen.getByRole('button', { name: 'sideAsk.shrink' }));

  expect(onToggleExpanded).toHaveBeenCalledTimes(1);
});

test('a full-width sheet hides the expand toggle', () => {
  renderDrawer({ placement: 'sheet' });

  expect(screen.queryByRole('button', { name: 'sideAsk.expand' })).toBeNull();
});

test('an expanded docked drawer takes the width its host resolved', () => {
  renderDrawer({ placement: 'docked', expanded: true, dockedWidth: 708 });

  expect(screen.getByRole('complementary').style.width).toBe('708px');
});

test('a narrow docked drawer keeps the default width', () => {
  renderDrawer({ placement: 'docked', expanded: false, dockedWidth: 420 });

  expect(screen.getByRole('complementary').style.width).toBe('420px');
});

test('an expanded overlay fills the column instead of floating at the narrow width', () => {
  renderDrawer({ placement: 'overlay', expanded: true, dockedWidth: 420 });

  const drawer = screen.getByRole('complementary');
  expect(drawer.className).toContain('w-full');
  expect(drawer.style.width).toBe('');
});
