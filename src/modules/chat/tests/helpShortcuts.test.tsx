import assert from 'node:assert/strict';

import type { ComponentProps } from 'react';
import { render, screen } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import type { CommandModalPayload } from '@/shared/types';

const helpPayload: CommandModalPayload = { kind: 'help', data: { commands: [] } };

const renderHelp = (sideQuestionShortcutAvailable?: boolean) => {
  type Props = ComponentProps<typeof CommandResultModal>;
  return render(
    <CommandResultModal
      payload={helpPayload}
      onClose={() => undefined}
      providerModelCatalog={{}}
      providerModelActions={{} as Props['providerModelActions']}
      activeProvider="claude"
      activeProviderModel="test-model"
      savesPickOnSession={() => false}
      onSelectProviderModel={async (_provider, model) => ({ scope: 'default', model })}
      sideQuestionShortcutAvailable={sideQuestionShortcutAvailable}
    />,
  );
};

test('the help modal lists the standard shortcuts without side questions when unavailable', async () => {
  renderHelp(false);
  const dialog = await screen.findByRole('dialog');
  const text = dialog.textContent ?? '';
  assert.match(text, /Shortcuts/);
  assert.match(text, /Shift\+Enter/);
  assert.doesNotMatch(text, /Alt\+Enter/);
  assert.doesNotMatch(text, /\/btw/);
});

test('the help modal splits the side-question row between keyboard and touch devices', async () => {
  renderHelp(true);
  const dialog = await screen.findByRole('dialog');
  const text = dialog.textContent ?? '';
  assert.match(text, /Alt\+Enter/);
  assert.match(text, /\/btw/);
  assert.match(text, /Side question/);

  const altRow = screen.getByText('Alt+Enter').closest('div');
  assert.ok(altRow?.className.includes('[@media(hover:hover)_and_(pointer:fine)]:flex'), `Alt+Enter is desktop-only, got: ${altRow?.className}`);
  const btwRow = screen.getByText('/btw').closest('div');
  assert.ok(btwRow?.className.includes('[@media(hover:none)]:flex'), `/btw is touch-only, got: ${btwRow?.className}`);
});
