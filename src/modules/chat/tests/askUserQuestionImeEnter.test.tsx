import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';
import type { PermissionPanelProps } from '@/shared/types';

afterEach(() => {
  vi.useRealTimers();
});

/** The question panel's free-text answer field must not treat an IME Enter as submit. */
function renderOtherInput(onDecision: PermissionPanelProps['onDecision']) {
  const view = render(
    <AskUserQuestionPanel
      request={{
        requestId: 'req-ime',
        toolName: 'AskUserQuestion',
        input: { questions: [{ question: 'Which file?', options: [{ label: 'a.ts' }] }] },
      }}
      onDecision={onDecision}
    />,
  );
  fireEvent.click(view.getByText('Other...'));
  const input = view.container.querySelector('input');
  assert.ok(input, 'Other input should be rendered');
  return input;
}

test('Enter during IME composition does not submit the answer', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  const onDecision = vi.fn();
  const input = renderOtherInput(onDecision);

  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: 'Enter' });

  assert.equal(onDecision.mock.calls.length, 0);
});

test('Enter after composition has ended submits the answer', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  const onDecision = vi.fn();
  const input = renderOtherInput(onDecision);

  fireEvent.compositionEnd(input);
  vi.advanceTimersByTime(31);
  fireEvent.keyDown(input, { key: 'Enter' });

  assert.equal(onDecision.mock.calls.length, 1);
});
