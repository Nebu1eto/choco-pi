export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** A wall-clock deadline timer that accepts delays longer than Node timers support. */
export interface LongTimer {
  /** Prevents any later call. Safe to call repeatedly. */
  cancel(): void;
  /** Lets the process exit while this timer is pending. */
  unref(): LongTimer;
}

/** Calls `callback` once after `delayMs`. Throws `RangeError` for a negative or non-finite delay. */
export function setLongTimeout(callback: () => void, delayMs: number): LongTimer {
  return schedule(callback, checkDelay(delayMs), undefined);
}

/**
 * Calls `callback` every `intervalMs`, at least 1 ms apart. Periods missed while the process could
 * not run are skipped. Throws `RangeError` for a negative or non-finite interval.
 */
export function setLongInterval(callback: () => void, intervalMs: number): LongTimer {
  const periodMs = Math.max(1, checkDelay(intervalMs));
  return schedule(callback, periodMs, periodMs);
}

function checkDelay(delayMs: number): number {
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError(`Timer delay must be a non-negative finite number, got ${delayMs}`);
  }
  return delayMs;
}

function schedule(callback: () => void, delayMs: number, periodMs: number | undefined): LongTimer {
  let deadline = Date.now() + delayMs;
  let handle: ReturnType<typeof setTimeout> | undefined;
  let referenced = true;

  const arm = (waitMs: number): void => {
    handle = setTimeout(wake, Math.min(waitMs, MAX_TIMER_DELAY_MS));
    if (!referenced) handle.unref();
  };
  const wake = (): void => {
    const now = Date.now();
    if (now < deadline) {
      arm(deadline - now);
      return;
    }
    if (periodMs !== undefined) {
      deadline += (Math.floor((now - deadline) / periodMs) + 1) * periodMs;
      arm(deadline - now);
    }
    callback();
  };

  arm(delayMs);
  const timer: LongTimer = {
    cancel() {
      clearTimeout(handle);
    },
    unref() {
      referenced = false;
      handle?.unref();
      return timer;
    },
  };
  return timer;
}
