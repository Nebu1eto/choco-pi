export type StopProjectRefreshInterval = () => void;

export type ScheduleProjectRefreshOptions = {
  force?: boolean;
};

export type ProjectRefreshRun = {
  isCurrent: () => boolean;
};

export type ProjectRefreshScheduler<T> = {
  schedule: (target: T, options?: ScheduleProjectRefreshOptions) => void;
  invalidate: () => void;
  stop: () => void;
};

export const PROJECT_REFRESH_THROTTLE_MS = 5_000;

export function startProjectRefreshInterval(
  intervalMs: number,
  refresh: () => void,
): StopProjectRefreshInterval {
  if (intervalMs <= 0) return () => {};

  const timer = setInterval(refresh, intervalMs);
  timer.unref?.();

  return () => {
    clearInterval(timer);
  };
}

class ThrottledProjectRefresh<T> {
  readonly #refresh: (target: T, run: ProjectRefreshRun) => Promise<void>;
  readonly #afterRefresh: () => void;
  readonly #throttleMs: number;
  #refreshInFlight = false;
  #refreshPending = false;
  #pendingForce = false;
  #pendingTarget: T | undefined;
  #delayedRefresh: ReturnType<typeof setTimeout> | undefined;
  #lastRefreshStartedAt: number | undefined;
  #generation = 0;

  constructor(
    refresh: (target: T, run: ProjectRefreshRun) => Promise<void>,
    afterRefresh: () => void,
    throttleMs: number,
  ) {
    this.#refresh = refresh;
    this.#afterRefresh = afterRefresh;
    this.#throttleMs = throttleMs;
  }

  schedule(target: T, options: ScheduleProjectRefreshOptions = {}): void {
    if (options.force || this.#throttleMs <= 0 || this.#lastRefreshStartedAt === undefined) {
      this.#runRefresh(target, options);
      return;
    }

    const delayMs = Math.max(0, this.#throttleMs - (Date.now() - this.#lastRefreshStartedAt));
    if (delayMs === 0) {
      this.#runRefresh(target);
      return;
    }

    this.#pendingTarget = target;
    if (this.#delayedRefresh) return;
    this.#delayedRefresh = setTimeout(() => {
      this.#delayedRefresh = undefined;
      const nextTarget = this.#pendingTarget ?? target;
      this.#pendingTarget = undefined;
      this.#runRefresh(nextTarget);
    }, delayMs);
    this.#delayedRefresh.unref?.();
  }

  invalidate(): void {
    this.#generation += 1;
    this.#clearDelayedRefresh();
    this.#refreshInFlight = false;
    this.#refreshPending = false;
    this.#pendingForce = false;
    this.#pendingTarget = undefined;
    this.#lastRefreshStartedAt = undefined;
  }

  #clearDelayedRefresh(): void {
    if (!this.#delayedRefresh) return;
    clearTimeout(this.#delayedRefresh);
    this.#delayedRefresh = undefined;
  }

  #runRefresh(target: T, options: ScheduleProjectRefreshOptions = {}): void {
    this.#clearDelayedRefresh();
    if (this.#refreshInFlight) {
      this.#refreshPending = true;
      this.#pendingForce ||= options.force === true;
      this.#pendingTarget = target;
      return;
    }

    const runGeneration = this.#generation;
    const run: ProjectRefreshRun = { isCurrent: () => runGeneration === this.#generation };
    this.#refreshInFlight = true;
    this.#lastRefreshStartedAt = Date.now();
    void this.#refresh(target, run)
      .catch(() => undefined)
      .finally(() => {
        this.#finishRefresh(runGeneration, target);
      });
  }

  #finishRefresh(runGeneration: number, target: T): void {
    if (runGeneration !== this.#generation) return;
    this.#refreshInFlight = false;
    this.#afterRefresh();
    if (!this.#refreshPending) return;
    this.#refreshPending = false;
    const nextForce = this.#pendingForce;
    this.#pendingForce = false;
    const nextTarget = this.#pendingTarget ?? target;
    this.#pendingTarget = undefined;
    this.schedule(nextTarget, { force: nextForce });
  }
}

export function createProjectRefreshScheduler<T>(
  refresh: (target: T, run: ProjectRefreshRun) => Promise<void>,
  afterRefresh: () => void,
  throttleMs = PROJECT_REFRESH_THROTTLE_MS,
): ProjectRefreshScheduler<T> {
  const scheduler = new ThrottledProjectRefresh(refresh, afterRefresh, throttleMs);
  return {
    schedule: (target, options) => {
      scheduler.schedule(target, options);
    },
    invalidate: () => {
      scheduler.invalidate();
    },
    stop: () => {
      scheduler.invalidate();
    },
  };
}
