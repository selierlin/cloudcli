import { act, render } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import type { LazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';

/**
 * iOS keeps coasting after the finger lifts: the transcript keeps receiving
 * scroll events and no touch events, and WKWebView discards (or ends the
 * deceleration on) any `scrollTop` write made during that coast. Mounting an
 * unmeasured row above the viewport changes its height and needs exactly such
 * a write, so the observer holds those mounts until the scroll has gone quiet,
 * then lets the row mount and its correction land on a stationary pane.
 */

class StubIntersectionObserver {
  static instances: StubIntersectionObserver[] = [];

  callback: IntersectionObserverCallback;
  observed: Element[] = [];

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    StubIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.observed.push(element);
  }

  unobserve(element: Element): void {
    this.observed = this.observed.filter((observed) => observed !== element);
  }

  disconnect(): void {
    this.observed = [];
  }
}

const box = (top: number, bottom: number): DOMRect => ({
  x: 0,
  y: top,
  top,
  left: 0,
  right: 440,
  bottom,
  width: 440,
  height: bottom - top,
  toJSON: () => ({}),
}) as DOMRect;

function fireIntersection(
  observer: StubIntersectionObserver,
  target: Element,
  isIntersecting: boolean,
): void {
  act(() => {
    observer.callback(
      [{
        target,
        isIntersecting,
        boundingClientRect: { width: 100, height: 60 },
      } as IntersectionObserverEntry],
      observer as unknown as IntersectionObserver,
    );
  });
}

function Harness({
  onReady,
}: {
  onReady: (container: HTMLDivElement, lazyRows: LazyRowObserver) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const lazyRows = useLazyRowObserver(containerRef, null, false);
  useEffect(() => {
    if (containerRef.current && lazyRows) onReady(containerRef.current, lazyRows);
  }, [lazyRows, onReady]);
  return <div ref={containerRef} className="chat-messages-pane" />;
}

function startTouchCoast(container: HTMLElement): void {
  act(() => {
    container.dispatchEvent(new Event('touchstart'));
    container.dispatchEvent(new Event('touchmove'));
    container.dispatchEvent(new Event('touchend'));
  });
}

describe('lazy row mounts during an iOS touch coast', () => {
  let container: HTMLDivElement;
  let lazyRows: LazyRowObserver;
  let nextRowTop: number;

  beforeEach(() => {
    StubIntersectionObserver.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    render(
      <Harness
        onReady={(readyContainer, readyLazyRows) => {
          container = readyContainer;
          lazyRows = readyLazyRows;
        }}
      />,
    );
    // Pane spans 1000..1600; the band reaches 1200px above and below it.
    Object.defineProperty(container, 'getBoundingClientRect', {
      configurable: true,
      value: () => box(1000, 1600),
    });
    nextRowTop = 1200;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const addRow = (key: string) => {
    const row = document.createElement('div');
    row.dataset.row = key;
    let rect = box(nextRowTop, nextRowTop + 60);
    nextRowTop += 100;
    Object.defineProperty(row, 'getBoundingClientRect', {
      configurable: true,
      value: () => rect,
    });
    container.appendChild(row);
    return {
      row,
      moveTo: (top: number, bottom: number) => {
        rect = box(top, bottom);
      },
    };
  };

  const observeRow = (row: Element, key: string, isMounted: Set<string>) => {
    const onNearViewport = vi.fn();
    const cleanup = lazyRows.observe(row, onNearViewport, {
      rowKey: key,
      isMounted: () => isMounted.has(key),
      setWarm: vi.fn(),
    });
    return { onNearViewport, cleanup };
  };

  it('mounts an unmeasured row only after the coast stops moving', () => {
    const { row } = addRow('unmeasured');
    const { onNearViewport } = observeRow(row, 'unmeasured', new Set());
    const observer = StubIntersectionObserver.instances[0]!;

    startTouchCoast(container);
    fireIntersection(observer, row, true);
    expect(onNearViewport).not.toHaveBeenCalled();

    // Momentum keeps producing scroll events; each one pushes the quiet
    // deadline out so the correction cannot land mid-deceleration.
    act(() => {
      container.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(100);
    });
    container.dispatchEvent(new Event('scroll'));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onNearViewport).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(onNearViewport).toHaveBeenCalledWith(true);
  });

  it('mounts a row with a measured height during the coast', () => {
    lazyRows.writeHeight('measured', 120);
    const { row } = addRow('measured');
    const { onNearViewport } = observeRow(row, 'measured', new Set());
    const observer = StubIntersectionObserver.instances[0]!;

    startTouchCoast(container);
    fireIntersection(observer, row, true);

    // Its placeholder already carries the real height, so mounting it cannot
    // displace anything and needs no scrollTop correction.
    expect(onNearViewport).toHaveBeenCalledWith(true);
  });

  it('drops a row the coast carried out of the band before settling', () => {
    const { row, moveTo } = addRow('passed');
    const { onNearViewport } = observeRow(row, 'passed', new Set());
    const observer = StubIntersectionObserver.instances[0]!;

    startTouchCoast(container);
    fireIntersection(observer, row, true);
    moveTo(4000, 4060);

    act(() => {
      vi.advanceTimersByTime(130);
    });
    expect(onNearViewport).not.toHaveBeenCalled();
  });

  it('flushes a held mount when a non-touch input takes over', () => {
    const { row } = addRow('wheeled');
    const { onNearViewport } = observeRow(row, 'wheeled', new Set());
    const observer = StubIntersectionObserver.instances[0]!;

    startTouchCoast(container);
    fireIntersection(observer, row, true);
    expect(onNearViewport).not.toHaveBeenCalled();

    act(() => {
      container.dispatchEvent(new Event('wheel'));
    });
    expect(onNearViewport).toHaveBeenCalledWith(true);
  });

  it('flushes a held mount when a new touch brakes the coast', () => {
    const { row } = addRow('braked');
    const { onNearViewport } = observeRow(row, 'braked', new Set());
    const observer = StubIntersectionObserver.instances[0]!;

    startTouchCoast(container);
    fireIntersection(observer, row, true);
    expect(onNearViewport).not.toHaveBeenCalled();

    // A finger landing mid-coast halts the platform's deceleration; the pane is
    // stationary from that touch, even though the touch is still down.
    act(() => {
      container.dispatchEvent(new Event('touchstart'));
    });
    expect(onNearViewport).toHaveBeenCalledWith(true);
  });

  it('still mounts immediately when no touch coast is active', () => {
    const { row } = addRow('ordinary');
    const { onNearViewport } = observeRow(row, 'ordinary', new Set());
    const observer = StubIntersectionObserver.instances[0]!;

    fireIntersection(observer, row, true);
    expect(onNearViewport).toHaveBeenCalledWith(true);
  });
});
