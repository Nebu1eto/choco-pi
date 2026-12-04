import type { RuntimeValue } from "../../runtime-values.ts";
import type { TurnTreeProvider } from "../types.ts";
import type { DiffClock } from "./clock.ts";
import { shortErrorMessage, type PinnedGitRunner } from "./exec.ts";
import type { BodyRead } from "./file-body.ts";
import type { DiffLimits } from "./limits.ts";
import type { DiffSnapshot, DiffSource, DiffStoreState, FileExcerpt } from "./model.ts";
import {
  readSnapshot,
  type ListedFile,
  type RefreshOutcome,
  type SnapshotRead,
} from "./snapshot.ts";

export type RefreshMode = "full" | "probe";

export type Run = {
  id: number;
  generation: number;
  mode: RefreshMode;
  startedAt: number;
  waiters: Array<() => void>;
};

export type Applied = {
  snapshot: DiffSnapshot;
  compareBase: string;
  compareHead?: string;
  files: Map<string, ListedFile>;
  fingerprint: string;
  contentKey: string;
  generation: number;
};

export type CachedBody = {
  key: string;
  comparison: string;
  generation: number;
  read: Promise<BodyRead>;
};

export type CachedExcerpt = { revision: number; generation: number; read: Promise<FileExcerpt> };

type Outcome = RefreshOutcome | { kind: "error"; message: string } | { kind: "superseded" };

export type StoreCore = {
  cwd: string;
  clock: DiffClock;
  limits: DiffLimits;
  checkpoints: TurnTreeProvider | undefined;
  git: PinnedGitRunner;
  state: DiffStoreState;
  listeners: Set<(state: DiffStoreState) => void>;
  source: DiffSource;
  generation: number;
  disposed: boolean;
  activated: boolean;
  visible: boolean;
  debounceTimer: RuntimeValue;
  debounceArmed: boolean;
  debounceMode: RefreshMode;
  pollTimer: RuntimeValue;
  pollArmed: boolean;
  running: Run | undefined;
  followUp: RefreshMode | undefined;
  followUpImmediate: boolean;
  nextWaiters: Array<() => void>;
  runSequence: number;
  appliedSequence: number;
  backoff: number;
  applied: Applied | undefined;
  lastRevision: number;
  bodies: Map<string, CachedBody>;
  excerpts: Map<string, CachedExcerpt>;
};

class SupersededError extends Error {
  constructor() {
    super("Refresh superseded.");
    this.name = "SupersededError";
  }
}

export function comparisonOf(target: { compareBase: string; compareHead?: string }): string {
  return JSON.stringify([target.compareBase, target.compareHead ?? null]);
}

export function setState(core: StoreCore, next: DiffStoreState): void {
  core.state = next;
  for (const listener of Array.from(core.listeners)) {
    try {
      listener(core.state);
    } catch {}
  }
}

export function setRefreshing(core: StoreCore, refreshing: boolean): void {
  const state = core.state;
  if (state.kind === "ready" && state.refreshing !== refreshing) {
    setState(core, { kind: "ready", snapshot: state.snapshot, refreshing });
  }
}

export function clearDebounce(core: StoreCore): void {
  if (!core.debounceArmed) return;
  core.clock.clearTimeout(core.debounceTimer);
  core.debounceArmed = false;
  core.debounceTimer = undefined;
}

export function clearPoll(core: StoreCore): void {
  if (!core.pollArmed) return;
  core.clock.clearTimeout(core.pollTimer);
  core.pollArmed = false;
  core.pollTimer = undefined;
}

export function resolveAll(waiters: Array<() => void>): void {
  for (const resolve of waiters.splice(0)) resolve();
}

export function backedOffDebounce(core: StoreCore): number {
  return core.limits.debounceMs * core.backoff;
}

export function schedule(core: StoreCore, mode: RefreshMode, delay: number): void {
  if (core.disposed) return;
  if (core.running) {
    core.followUp = core.followUp === "full" || mode === "full" ? "full" : "probe";
    return;
  }
  clearPoll(core);
  if (core.debounceArmed) {
    if (mode === "full") core.debounceMode = "full";
    return;
  }
  core.debounceMode = mode;
  core.debounceArmed = true;
  core.debounceTimer = core.clock.setTimeout(() => {
    core.debounceArmed = false;
    core.debounceTimer = undefined;
    if (core.disposed || core.running) return;
    start(core, core.debounceMode);
  }, delay);
}

function schedulePoll(core: StoreCore): void {
  if (core.disposed || !core.visible || !core.activated || core.running) return;
  if (core.debounceArmed || core.pollArmed) return;
  core.pollArmed = true;
  core.pollTimer = core.clock.setTimeout(() => {
    core.pollArmed = false;
    core.pollTimer = undefined;
    if (core.disposed || core.running || core.debounceArmed) return;
    start(core, "probe");
  }, core.limits.pollIntervalMs * core.backoff);
}

export function start(core: StoreCore, mode: RefreshMode): void {
  clearDebounce(core);
  clearPoll(core);
  core.runSequence += 1;
  const run: Run = {
    id: core.runSequence,
    generation: core.generation,
    mode,
    startedAt: core.clock.now(),
    waiters: core.nextWaiters,
  };
  core.nextWaiters = [];
  core.running = run;
  if (mode === "full") setRefreshing(core, true);
  void execute(core, run);
}

function isCurrent(core: StoreCore, run: Run): boolean {
  return !core.disposed && run.generation === core.generation && run.id > core.appliedSequence;
}

async function execute(core: StoreCore, run: Run): Promise<void> {
  const runSource = core.source;
  const previous =
    core.applied && core.applied.generation === run.generation ? core.applied : undefined;
  let outcome: Outcome;
  try {
    outcome = await readSnapshot({
      runner: core.git.run,
      cwd: core.cwd,
      limits: core.limits,
      source: runSource,
      checkpoints: core.checkpoints,
      previousFingerprint: previous?.fingerprint,
      mode: run.mode,
      assertCurrent: () => {
        if (!isCurrent(core, run)) throw new SupersededError();
      },
      onEscalate: () => {
        if (core.running === run && isCurrent(core, run)) setRefreshing(core, true);
      },
    });
  } catch (error) {
    outcome =
      error instanceof SupersededError
        ? { kind: "superseded" }
        : {
            kind: "error",
            message: shortErrorMessage(error instanceof Error ? error : String(error)),
          };
  }
  finish(core, run, runSource, outcome);
}

function startFollowUp(core: StoreCore, mode: RefreshMode): void {
  const immediate = core.followUpImmediate || core.nextWaiters.length > 0;
  core.followUp = undefined;
  core.followUpImmediate = false;
  if (immediate) start(core, mode);
  else schedule(core, mode, backedOffDebounce(core));
}

function finish(core: StoreCore, run: Run, runSource: DiffSource, outcome: Outcome): void {
  const duration = core.clock.now() - run.startedAt;
  const current = isCurrent(core, run) && outcome.kind !== "superseded";
  if (core.running === run) core.running = undefined;
  if (current) {
    core.appliedSequence = run.id;
    apply(core, run, runSource, outcome);
    adjustBackoff(core, run.mode, outcome, duration);
  }
  resolveAll(run.waiters);
  if (core.disposed || core.running) return;
  if (core.followUp !== undefined) {
    startFollowUp(core, core.followUp);
    return;
  }
  schedulePoll(core);
}

function adjustBackoff(
  core: StoreCore,
  mode: RefreshMode,
  outcome: Outcome,
  duration: number,
): void {
  if (duration >= core.limits.slowRefreshMs) {
    core.backoff = Math.min(core.backoff * 2, core.limits.maxBackoffFactor);
  } else if (mode === "full" || outcome.kind === "snapshot") {
    core.backoff = 1;
  }
}

function applyWithoutSnapshot(
  core: StoreCore,
  outcome: Exclude<Outcome, { kind: "snapshot" }>,
): void {
  switch (outcome.kind) {
    case "superseded":
      return;
    case "error":
      if (core.applied) core.applied = { ...core.applied, fingerprint: "" };
      setState(core, { kind: "error", message: outcome.message });
      return;
    case "not-a-repository":
      core.applied = undefined;
      core.bodies.clear();
      core.excerpts.clear();
      setState(core, { kind: "not-a-repository", cwd: core.cwd });
      return;
    case "unchanged":
      setRefreshing(core, false);
      return;
  }
}

function snapshotFromRead(
  read: SnapshotRead,
  revision: number,
  source: DiffSource,
  capturedAt: number,
): DiffSnapshot {
  const snapshot: DiffSnapshot = {
    revision,
    source,
    repoRoot: read.repoRoot,
    head: read.head,
    branch: read.branch,
    base: read.base,
    capturedAt,
    files: read.files.map((file) => file.summary),
    totals: read.totals,
    omittedFiles: read.omittedFiles,
  };
  if (read.baseline) snapshot.baseline = read.baseline;
  return snapshot;
}

function dropStaleBodies(
  core: StoreCore,
  files: ReadonlyMap<string, ListedFile>,
  comparison: string,
  generation: number,
): void {
  for (const [path, cached] of core.bodies) {
    const next = files.get(path);
    const stale =
      !next ||
      next.key !== cached.key ||
      cached.comparison !== comparison ||
      cached.generation !== generation;
    if (stale) core.bodies.delete(path);
  }
}

function applySnapshot(core: StoreCore, run: Run, runSource: DiffSource, read: SnapshotRead): void {
  const files = new Map(read.files.map((file) => [file.summary.path, file]));
  const previous = core.applied;
  if (
    previous &&
    previous.generation === run.generation &&
    previous.contentKey === read.contentKey
  ) {
    core.applied = { ...previous, fingerprint: read.fingerprint, files };
    setState(core, { kind: "ready", snapshot: previous.snapshot, refreshing: false });
    return;
  }
  core.lastRevision += 1;
  core.excerpts.clear();
  const snapshot = snapshotFromRead(read, core.lastRevision, runSource, run.startedAt);
  dropStaleBodies(core, files, comparisonOf(read), run.generation);
  const applied: Applied = {
    snapshot,
    compareBase: read.compareBase,
    files,
    fingerprint: read.fingerprint,
    contentKey: read.contentKey,
    generation: run.generation,
  };
  if (read.compareHead !== undefined) applied.compareHead = read.compareHead;
  core.applied = applied;
  setState(core, { kind: "ready", snapshot, refreshing: false });
}

function apply(core: StoreCore, run: Run, runSource: DiffSource, outcome: Outcome): void {
  if (outcome.kind === "snapshot") applySnapshot(core, run, runSource, outcome.read);
  else applyWithoutSnapshot(core, outcome);
}
