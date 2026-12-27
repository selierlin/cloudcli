import assert from 'node:assert/strict';

import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

/**
 * The mobile settings nav is a single horizontal strip. Its edge arrows and
 * fades are derived from the strip geometry, so a language change that widens
 * the pills must recompute them even though the window never resized.
 */

type ObserverRecord = {
  callback: ResizeObserverCallback;
  targets: Element[];
};

const observers: ObserverRecord[] = [];

class ResizeObserverStub {
  targets: Element[] = [];
  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    observers.push(this);
  }

  observe(target: Element) {
    this.targets.push(target);
  }

  unobserve() {}

  disconnect() {}
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('mobile nav overflow follows content width changes when labels change', async () => {
  const { default: SettingsSidebar } = await import('@/modules/settings/SettingsSidebar');
  const { container } = render(<SettingsSidebar activeTab="appearance" onChange={() => undefined} />);
  const strip = container.querySelector<HTMLElement>('.scrollbar-hide');
  assert.ok(strip, 'expected the mobile tab strip');
  Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 200 });
  Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
  Object.defineProperty(strip, 'scrollLeft', { configurable: true, writable: true, value: 0 });

  const observer = observers.find((entry) => entry.targets.includes(strip));
  assert.ok(observer, 'expected the tab strip to be observed');
  assert.ok(observer.targets.includes(strip.firstElementChild as Element), 'expected the pill content to be observed');

  const notify = () => act(() => observer.callback([], {} as ResizeObserver));
  notify();
  assert.ok(
    container.querySelector('button[aria-label="navigation.scrollTabsRight"]'),
    'right arrow must show while tabs are hidden past the edge',
  );

  strip.scrollLeft = 400;
  fireEvent.scroll(strip);
  assert.equal(
    container.querySelector('button[aria-label="navigation.scrollTabsRight"]'),
    null,
    'right arrow hides at the end of the strip',
  );

  // A language switch widens every pill without scrolling or resizing the window.
  Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 800 });
  notify();
  assert.ok(
    container.querySelector('button[aria-label="navigation.scrollTabsRight"]'),
    'a wider label set must bring the right arrow back',
  );
});
