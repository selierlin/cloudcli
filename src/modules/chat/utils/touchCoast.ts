/**
 * Quiet time after the last scroll before a lifted touch's coast is over.
 * iOS keeps decelerating the transcript with no touch events for hundreds of
 * milliseconds after the finger lifts; any programmatic `scrollTop` write during
 * that animation is discarded by WebKit or ends the deceleration, which reads
 * as the content flashing/jumping.
 */
const TOUCH_COAST_IDLE_MS = 120;

/**
 * Tracks a lifted touch's deceleration on one transcript scroll container.
 * Shared by the lazy-row observer (which holds unmeasured row mounts and any
 * `scrollTop` correction until the pane is stationary) and session scroll
 * state (which holds page/prepend restores for the same reason).
 */
export type TouchCoastMonitor = {
  /** True while the transcript is still coasting after a dragged touch. */
  isCoasting: () => boolean;
  /** Resolves once the current coast settles; immediately when none is running. */
  whenSettled: () => Promise<void>;
  /** Ends the current coast immediately and notifies `onSettle`. */
  stop: () => void;
  /** Removes listeners and releases any pending `whenSettled` waiters. */
  dispose: () => void;
};

type TouchCoastOptions = {
  /** Called once when a dragged touch lifts and its coast begins. */
  onStart?: () => void;
  /** Called once the coast stops moving, or is ended by another input. */
  onSettle: () => void;
};

/**
 * Observes touch, scroll and competing-input events on a transcript container.
 * Only a touch that actually moved starts a coast, so a plain tap does not hold
 * mounts back; desktop wheel/keyboard input, or a new touch braking the
 * deceleration, ends one early because it takes the viewport over from the
 * platform.
 */
export function createTouchCoastMonitor(
  container: HTMLElement,
  options: TouchCoastOptions,
): TouchCoastMonitor {
  let touching = false;
  let touchDragged = false;
  let coasting = false;
  let timer: number | undefined;
  let disposed = false;
  const settleWaiters = new Set<() => void>();

  const notifySettled = () => {
    const waiters = [...settleWaiters];
    settleWaiters.clear();
    waiters.forEach((resolve) => resolve());
  };

  const scheduleStop = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (touching) {
        scheduleStop();
        return;
      }
      stop();
    }, TOUCH_COAST_IDLE_MS);
  };

  const startCoast = () => {
    if (disposed) return;
    if (!coasting) {
      coasting = true;
      options.onStart?.();
    }
    scheduleStop();
  };

  const stop = () => {
    window.clearTimeout(timer);
    timer = undefined;
    if (!coasting) return;
    coasting = false;
    notifySettled();
    options.onSettle();
  };

  const onInput = (event: Event) => {
    if (event.type === 'touchstart') {
      touching = true;
      touchDragged = false;
      // A finger landing on the glass brakes the platform's deceleration, so
      // the coast is over from this touch even though it is still down.
      stop();
    } else if (event.type === 'touchmove') {
      touchDragged = true;
    } else if (event.type === 'touchend' || event.type === 'touchcancel') {
      touching = false;
      if (touchDragged) {
        touchDragged = false;
        startCoast();
      }
    } else if (event.type === 'wheel' || event.type === 'keydown') {
      stop();
    }
  };

  const onScroll = () => {
    // Every momentum frame pushes the quiet deadline out, so the coast only
    // settles once the platform's scroll events actually stop.
    if (coasting) scheduleStop();
  };

  const inputEvents = ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'wheel', 'keydown'] as const;
  for (const type of inputEvents) container.addEventListener(type, onInput, { passive: true });
  container.addEventListener('scroll', onScroll, { passive: true });

  return {
    isCoasting: () => coasting,
    whenSettled: () => (
      coasting
        ? new Promise<void>((resolve) => { settleWaiters.add(resolve); })
        : Promise.resolve()
    ),
    stop,
    dispose: () => {
      disposed = true;
      window.clearTimeout(timer);
      timer = undefined;
      coasting = false;
      notifySettled();
      for (const type of inputEvents) container.removeEventListener(type, onInput);
      container.removeEventListener('scroll', onScroll);
    },
  };
}
