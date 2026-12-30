import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test, vi } from 'vitest';

import QuickSettingsOutline from '@/modules/quick-settings-panel/QuickSettingsOutline';
import type { OutlineJumpTarget, SessionOutlineItem } from '@/shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const ITEMS: SessionOutlineItem[] = [
  { timestamp: '2026-03-01T10:00:00.000Z', snippet: 'oldest prompt' },
  { timestamp: '2026-03-01T10:05:00.000Z', snippet: 'middle prompt' },
  { timestamp: '2026-03-01T10:07:00.000Z', snippet: 'newest prompt' },
];

const buttonsOf = (container: HTMLElement): HTMLButtonElement[] =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('button'));

const target = (overrides: Partial<OutlineJumpTarget>): OutlineJumpTarget => ({
  sessionId: 'session-1',
  timestamp: ITEMS[0].timestamp,
  snippet: ITEMS[0].snippet,
  ...overrides,
});

test('marks the newest row when no jump target has been reported', () => {
  const { container } = render(
    <QuickSettingsOutline items={ITEMS} isLoading={false} onJumpToMessage={() => undefined} />,
  );
  const buttons = buttonsOf(container);
  assert.equal(buttons.length, 3);
  // Newest first: rows are reversed, so the first button is the latest item.
  assert.equal(buttons[0].getAttribute('aria-current'), 'true');
  assert.equal(buttons[1].getAttribute('aria-current'), null);
  assert.ok(buttons[0].querySelector('.bg-primary'), 'the current row dot carries the primary fill');
  assert.equal(buttons[1].querySelector('.bg-primary'), null);
});

test('moves the marker to the message a jump landed on', () => {
  const { container } = render(
    <QuickSettingsOutline
      items={ITEMS}
      isLoading={false}
      onJumpToMessage={() => undefined}
      activeTarget={target({ timestamp: ITEMS[0].timestamp, snippet: ITEMS[0].snippet })}
    />,
  );
  const buttons = buttonsOf(container);
  assert.equal(buttons[0].getAttribute('aria-current'), null);
  assert.equal(buttons[2].getAttribute('aria-current'), 'true');
  assert.ok(buttons[2].querySelector('.bg-primary'));
});

test('prefers the snippet match when two rows share a timestamp', () => {
  const sameTimestamp: SessionOutlineItem[] = [
    { timestamp: '2026-03-01T10:00:00.000Z', snippet: 'first at this time' },
    { timestamp: '2026-03-01T10:00:00.000Z', snippet: 'second at this time' },
  ];
  const { container } = render(
    <QuickSettingsOutline
      items={sameTimestamp}
      isLoading={false}
      onJumpToMessage={() => undefined}
      activeTarget={target({ timestamp: '2026-03-01T10:00:00.000Z', snippet: 'second at this time' })}
    />,
  );
  const buttons = buttonsOf(container);
  // Reversed order: 'second at this time' is rendered first.
  assert.equal(buttons[0].getAttribute('aria-current'), 'true');
  assert.equal(buttons[1].getAttribute('aria-current'), null);
});

test('picks the first rendered row when identical rows duplicate the target', () => {
  const duplicates: SessionOutlineItem[] = [
    { timestamp: '2026-03-01T10:00:00.000Z', snippet: 'repeated prompt' },
    { timestamp: '2026-03-01T10:05:00.000Z', snippet: 'newer prompt' },
    { timestamp: '2026-03-01T10:00:00.000Z', snippet: 'repeated prompt' },
  ];
  const { container } = render(
    <QuickSettingsOutline
      items={duplicates}
      isLoading={false}
      onJumpToMessage={() => undefined}
      activeTarget={target({ timestamp: '2026-03-01T10:00:00.000Z', snippet: 'repeated prompt' })}
    />,
  );
  const buttons = buttonsOf(container);
  assert.equal(buttons[0].getAttribute('aria-current'), 'true');
  assert.equal(buttons[2].getAttribute('aria-current'), null);
});

test('marks no row when a reported target matches nothing', () => {
  const { container } = render(
    <QuickSettingsOutline
      items={ITEMS}
      isLoading={false}
      onJumpToMessage={() => undefined}
      activeTarget={target({ timestamp: '2026-03-01T09:59:00.000Z' })}
    />,
  );
  assert.ok(buttonsOf(container).every((button) => button.getAttribute('aria-current') === null));
});

test('marks no row for an invalid target timestamp', () => {
  const { container } = render(
    <QuickSettingsOutline
      items={ITEMS}
      isLoading={false}
      onJumpToMessage={() => undefined}
      activeTarget={target({ timestamp: 'not a date' })}
    />,
  );
  assert.ok(buttonsOf(container).every((button) => button.getAttribute('aria-current') === null));
});
