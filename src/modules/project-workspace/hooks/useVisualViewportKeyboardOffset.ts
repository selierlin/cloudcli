import { useEffect } from 'react';
import { Keyboard } from '@capacitor/keyboard';

const isCapacitorShell = (): boolean => {
  if (typeof window === 'undefined') {
    return false;
  }
  return Boolean(
    (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } })
      .Capacitor?.isNativePlatform?.(),
  );
};

/**
 * How long a rising keyboard-height reading must survive before it is
 * committed to `--keyboard-height`.
 *
 * iOS reconciles `window.innerHeight` and `visualViewport.height`
 * asynchronously around keyboard dismissal, and a later layout change (a
 * session switch swapping the transcript, for instance) can trigger that
 * deferred reconciliation: for a frame or two the pair reads as if the
 * keyboard had returned, then the next resize corrects it. Committing those
 * readings instantly used to be a one-frame flicker; now that the workspace
 * shell animates its bottom edge, each blip would play a full keyboard
 * open-and-close animation. Falling readings commit immediately so the UI
 * never lags the keyboard's own descent.
 */
const KEYBOARD_RISE_STABILIZATION_MS = 100;

/**
 * How long after a focus change the keyboard is read again. Focus moves before
 * the keyboard has finished sliding, so the first reading is of a viewport that
 * is still changing; the last delay outlasts the animation on iOS and Android.
 */
const KEYBOARD_SETTLE_DELAYS_MS = [250, 600];

/** How often a lifted shell checks that there is still a keyboard under it. */
const LIFTED_RECHECK_INTERVAL_MS = 500;

/** Input types that take no typed text, so focusing them raises no keyboard. */
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
]);

/**
 * Whether the focused element can have a virtual keyboard under it. A frame
 * counts, because what holds focus inside it cannot be seen from here.
 */
function canHoldKeyboard(element: Element | null): boolean {
  // Focus inside a shadow tree is reported as its host.
  let focused = element;
  while (focused?.shadowRoot?.activeElement) {
    focused = focused.shadowRoot.activeElement;
  }
  if (!focused) return false;

  if (focused instanceof HTMLIFrameElement) return true;
  if (focused instanceof HTMLTextAreaElement) return !focused.disabled;
  if (focused instanceof HTMLInputElement) {
    return !focused.disabled && !NON_TEXT_INPUT_TYPES.has(focused.type);
  }
  return focused instanceof HTMLElement && focused.isContentEditable;
}

/**
 * Keeps the fixed workspace shell above the virtual keyboard.
 * - In the Capacitor native shell, the @capacitor/keyboard plugin fires
 *   keyboardWillShow/Hide synchronously with the exact height, so we drive
 *   `--keyboard-height` from those.
 * - In a plain browser / PWA we use the Visual Viewport API instead.
 */
export function useVisualViewportKeyboardOffset() {
  useEffect(() => {
    const setKeyboardHeight = (px: number) => {
      document.documentElement.style.setProperty('--keyboard-height', `${px}px`);
    };

    if (isCapacitorShell()) {
      let disposed = false;
      const handles: Array<{ remove: () => Promise<void> }> = [];
      const onShow = (info: { keyboardHeight: number }) => setKeyboardHeight(info.keyboardHeight);
      const onHide = () => {
        // WKWebView keeps DOM focus on the dismissed input, and the next tap
        // anywhere then re-presents the keyboard for that still-focused
        // element before the tap's own focus change collapses it again — a
        // visible keyboard flash (tapping a sidebar session right after
        // dismissing the keyboard, for example). Blurring whatever editable
        // still holds focus keeps keyboard visibility and DOM focus
        // consistent, so no later tap can resurrect the keyboard.
        const active = document.activeElement as HTMLElement | null;
        if (
          active
          && (active.tagName === 'INPUT'
            || active.tagName === 'TEXTAREA'
            || active.isContentEditable)
        ) {
          active.blur();
        }
        setKeyboardHeight(0);
      };

      void Keyboard.addListener('keyboardWillShow', onShow).then((handle) => {
        if (disposed) void handle.remove(); else handles.push(handle);
      });
      void Keyboard.addListener('keyboardWillHide', onHide).then((handle) => {
        if (disposed) void handle.remove(); else handles.push(handle);
      });

      return () => {
        disposed = true;
        handles.forEach((handle) => void handle.remove());
        setKeyboardHeight(0);
      };
    }

    const visualViewport = window.visualViewport;
    if (!visualViewport) {
      return undefined;
    }

    let committedHeight = 0;
    let pendingRiseTimer: ReturnType<typeof setTimeout> | null = null;
    const settleTimers = new Set<number>();
    let liftedRecheckTimer: number | null = null;

    const commitHeight = (px: number) => {
      committedHeight = px;
      setKeyboardHeight(px);
      // The viewport's values stay right when its resize events go missing
      // (sending a message hides the keyboard without one; a focused field
      // removed or disabled fires none either), so keep re-reading while the
      // shell is lifted. Nothing runs while the keyboard is closed.
      if (px > 0 && liftedRecheckTimer === null) {
        liftedRecheckTimer = window.setInterval(updateKeyboardHeight, LIFTED_RECHECK_INTERVAL_MS);
      } else if (px === 0 && liftedRecheckTimer !== null) {
        window.clearInterval(liftedRecheckTimer);
        liftedRecheckTimer = null;
      }
    };

    const updateKeyboardHeight = () => {
      // Only resize matters — keyboard open/close changes vv.height.
      // Do NOT listen to scroll: on iOS Safari, scrolling content changes
      // vv.offsetTop which would make --keyboard-height fluctuate during
      // normal scrolling, causing the container to bounce up and down.
      //
      // Without a focused text field there is no keyboard, whatever the
      // viewport last reported, so the shell is never left lifted over nothing.
      const keyboardHeight = canHoldKeyboard(document.activeElement)
        ? Math.max(0, window.innerHeight - visualViewport.height)
        : 0;
      if (pendingRiseTimer !== null) {
        clearTimeout(pendingRiseTimer);
        pendingRiseTimer = null;
      }
      if (keyboardHeight <= committedHeight) {
        commitHeight(keyboardHeight);
        return;
      }
      // Rising: commit only if the reading survives the stabilization window,
      // and commit the geometry as it reads when the timer fires — a blip
      // cancels itself via its correcting resize, and a real keyboard keeps
      // its final value.
      pendingRiseTimer = setTimeout(() => {
        pendingRiseTimer = null;
        const nextHeight = canHoldKeyboard(document.activeElement)
          ? Math.max(0, window.innerHeight - visualViewport.height)
          : 0;
        commitHeight(nextHeight);
      }, KEYBOARD_RISE_STABILIZATION_MS);
    };

    const updateAfterFocusChange = () => {
      updateKeyboardHeight();
      settleTimers.forEach((timer) => window.clearTimeout(timer));
      settleTimers.clear();
      for (const delay of KEYBOARD_SETTLE_DELAYS_MS) {
        const timer = window.setTimeout(() => {
          settleTimers.delete(timer);
          updateKeyboardHeight();
        }, delay);
        settleTimers.add(timer);
      }
    };

    visualViewport.addEventListener('resize', updateKeyboardHeight);
    document.addEventListener('focusin', updateAfterFocusChange);
    document.addEventListener('focusout', updateAfterFocusChange);

    return () => {
      visualViewport.removeEventListener('resize', updateKeyboardHeight);
      document.removeEventListener('focusin', updateAfterFocusChange);
      document.removeEventListener('focusout', updateAfterFocusChange);
      settleTimers.forEach((timer) => window.clearTimeout(timer));
      settleTimers.clear();
      if (pendingRiseTimer !== null) {
        clearTimeout(pendingRiseTimer);
        pendingRiseTimer = null;
      }
      if (liftedRecheckTimer !== null) {
        window.clearInterval(liftedRecheckTimer);
      }
    };
  }, []);
}
