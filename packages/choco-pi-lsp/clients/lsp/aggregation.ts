export interface PromiseDescriptor {
  role?: "primary" | "auxiliary";
  budgetMs?: number;
}

interface RaceOptions {
  timeoutMs: number;
  graceMs?: number;
  descriptors?: PromiseDescriptor[];
  auxGraceMs?: number;
}

interface RaceState<T> {
  results: (T | undefined)[];
  completed: boolean;
  remaining: number;
  primaryRemaining: number;
  auxIndices: Set<number>;
  auxGraceStarted: boolean;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  auxGraceTimer: ReturnType<typeof setTimeout> | undefined;
  descriptors: PromiseDescriptor[];
  options: RaceOptions;
  shouldComplete: (results: T[]) => boolean;
  resolve: (results: T[]) => void;
}

function collectedResults<T>(state: RaceState<T>): T[] {
  return state.results.filter((r): r is T => r !== undefined);
}

function finalizeRace<T>(state: RaceState<T>): void {
  if (state.completed) return;
  state.completed = true;
  clearTimeout(state.timeoutTimer);
  if (state.graceTimer) clearTimeout(state.graceTimer);
  if (state.auxGraceTimer) clearTimeout(state.auxGraceTimer);
  state.resolve(collectedResults(state));
}

function auxGraceDurationMs<T>(state: RaceState<T>): number {
  const ceilingMs = state.options.auxGraceMs ?? 500;
  const pendingAuxBudgets = [...state.auxIndices]
    .filter((i) => state.results[i] === undefined)
    .map((i) => state.descriptors[i]?.budgetMs)
    .filter((budget): budget is number => budget !== undefined && budget >= 0);
  if (pendingAuxBudgets.length === 0) return ceilingMs;
  return Math.min(ceilingMs, Math.max(...pendingAuxBudgets));
}

function startAuxGrace<T>(state: RaceState<T>): void {
  if (state.auxGraceStarted || state.completed) return;
  state.auxGraceStarted = true;
  const graceMs = auxGraceDurationMs(state);
  if (graceMs <= 0) {
    finalizeRace(state);
    return;
  }
  state.auxGraceTimer = setTimeout(() => {
    finalizeRace(state);
  }, graceMs);
}

function checkRaceProgress<T>(state: RaceState<T>): void {
  if (state.completed) return;
  if (state.remaining === 0) {
    finalizeRace(state);
    return;
  }
  const hasAuxiliaries = state.auxIndices.size > 0;
  if (hasAuxiliaries && state.primaryRemaining === 0 && !state.auxGraceStarted) {
    startAuxGrace(state);
  }
  if (!state.shouldComplete(collectedResults(state))) return;
  const { graceMs } = state.options;
  if (graceMs !== undefined && graceMs > 0 && !state.graceTimer) {
    state.graceTimer = setTimeout(() => {
      finalizeRace(state);
    }, graceMs);
    return;
  }
  if (state.auxGraceStarted) return;
  if (!hasAuxiliaries || state.primaryRemaining === 0) finalizeRace(state);
}

function settleRaceEntry<T>(state: RaceState<T>, index: number): void {
  state.remaining--;
  if (!state.auxIndices.has(index)) state.primaryRemaining--;
  checkRaceProgress(state);
}

function auxiliaryIndices(descriptors: PromiseDescriptor[]): Set<number> {
  return new Set(
    descriptors.map((d, i) => (d.role === "auxiliary" ? i : -1)).filter((i) => i >= 0),
  );
}

export async function raceToCompletion<T>(
  promises: Promise<T>[],
  shouldComplete: (results: T[]) => boolean,
  options: RaceOptions = { timeoutMs: 1500 },
): Promise<T[]> {
  const descriptors = options.descriptors ?? [];
  const auxIndices = auxiliaryIndices(descriptors);
  return new Promise((resolve) => {
    const state: RaceState<T> = {
      results: Array.from({ length: promises.length }),
      completed: false,
      remaining: promises.length,
      primaryRemaining: promises.length - auxIndices.size,
      auxIndices,
      auxGraceStarted: false,
      timeoutTimer: undefined,
      graceTimer: undefined,
      auxGraceTimer: undefined,
      descriptors,
      options,
      shouldComplete,
      resolve,
    };
    state.timeoutTimer = setTimeout(() => {
      finalizeRace(state);
    }, options.timeoutMs);
    for (const [index, promise] of promises.entries()) {
      promise
        .then((result) => {
          if (state.completed) return;
          state.results[index] = result;
          settleRaceEntry(state, index);
        })
        .catch(() => {
          if (!state.completed) settleRaceEntry(state, index);
        });
    }
  });
}
