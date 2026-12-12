/**
 * Control auto-hide rules for the movie player.
 *
 * Kept free of React and DOM so the timing rules can be tested directly:
 * controls only disappear while the video is actually playing, never while the
 * viewer is dragging the seek bar/volume or navigating with the keyboard.
 */

export const IDLE_HIDE_MS = 2000;

export function canAutoHide(state) {
  if (!state) return false;
  return Boolean(state.playing) && !state.ended && !state.interacting && !state.focusVisible;
}

/**
 * Creates a restartable inactivity timer. `start()` cancels any pending hide and
 * begins a fresh countdown; `stop()` cancels it (used when the player unmounts,
 * pauses or a control gains focus), so no stray timers leak.
 */
export function createIdleTimer({ delay = IDLE_HIDE_MS, canHide, onHide } = {}) {
  let handle = null;

  const stop = () => {
    if (handle !== null) {
      clearTimeout(handle);
      handle = null;
    }
  };

  const start = () => {
    stop();
    if (typeof canHide === 'function' && !canHide()) return false;
    handle = setTimeout(() => {
      handle = null;
      if (typeof canHide === 'function' && !canHide()) return;
      if (typeof onHide === 'function') onHide();
    }, delay);
    return true;
  };

  return { start, stop, isPending: () => handle !== null };
}
