import { createSystemClock } from "./clock.ts";
import { readFileBody, type BodyContext } from "./file-body.ts";
import { createGitExecRunner, createPinnedGitRunner } from "./exec.ts";
import { excerptRange, readExcerpt, type ExcerptContext } from "./excerpt.ts";
import { resolveDiffLimits, type DiffLimits } from "./limits.ts";
import type { DiffSource, DiffStore, FileBody, FileExcerpt, RefreshReason } from "./model.ts";
import { sourceKey } from "./snapshot.ts";
import {
  backedOffDebounce,
  clearDebounce,
  clearPoll,
  comparisonOf,
  resolveAll,
  schedule,
  setRefreshing,
  start,
  type CachedBody,
  type CachedExcerpt,
  type RefreshMode,
  type StoreCore,
} from "./store-refresh.ts";
import type { ExecRunner, TurnTreeProvider } from "../types.ts";
import type { DiffClock } from "./clock.ts";

export type DiffStoreOptions = {
  cwd: string;
  exec?: ExecRunner;
  clock?: DiffClock;
  limits?: Partial<DiffLimits>;
  checkpoints?: TurnTreeProvider;
  source?: DiffSource;
};

const MAX_CACHED_EXCERPTS = 64;

function sameSource(left: DiffSource, right: DiffSource): boolean {
  return sourceKey(left) === sourceKey(right);
}

function createStoreCore(options: DiffStoreOptions): StoreCore {
  const clock = options.clock ?? createSystemClock();
  const limits = resolveDiffLimits(options.limits);
  return {
    cwd: options.cwd,
    clock,
    limits,
    checkpoints: options.checkpoints,
    git: createPinnedGitRunner(options.exec ?? createGitExecRunner(limits), clock, limits),
    state: { kind: "idle" },
    listeners: new Set(),
    source: options.source ?? { kind: "uncommitted" },
    generation: 0,
    disposed: false,
    activated: false,
    visible: false,
    debounceTimer: undefined,
    debounceArmed: false,
    debounceMode: "full",
    pollTimer: undefined,
    pollArmed: false,
    running: undefined,
    followUp: undefined,
    followUpImmediate: false,
    nextWaiters: [],
    runSequence: 0,
    appliedSequence: 0,
    backoff: 1,
    applied: undefined,
    lastRevision: 0,
    bodies: new Map(),
    excerpts: new Map(),
  };
}

function loadedRevision(core: StoreCore): number {
  return core.state.kind === "ready" ? core.state.snapshot.revision : 0;
}

async function loadFile(
  core: StoreCore,
  path: string,
): Promise<{ revision: number; body: FileBody }> {
  const current = core.applied;
  const generationAtCall = core.generation;
  if (core.disposed || core.state.kind !== "ready" || !current) {
    return {
      revision: loadedRevision(core),
      body: { kind: "unreadable", reason: "No diff snapshot is loaded." },
    };
  }
  const revision = current.snapshot.revision;
  const listed = current.files.get(path);
  if (!listed) return { revision, body: { kind: "gone" } };
  const cached = core.bodies.get(path);
  const comparison = comparisonOf(current);
  if (
    cached &&
    cached.key === listed.key &&
    cached.comparison === comparison &&
    cached.generation === generationAtCall
  ) {
    return { revision, body: (await cached.read).body };
  }
  const context: BodyContext = {
    runner: core.git.run,
    repoRoot: current.snapshot.repoRoot,
    base: current.compareBase,
    limits: core.limits,
  };
  if (current.compareHead !== undefined) context.head = current.compareHead;
  const entry: CachedBody = {
    key: listed.key,
    comparison,
    generation: generationAtCall,
    read: readFileBody(context, listed),
  };
  core.bodies.set(path, entry);
  const result = await entry.read;
  if (!result.cacheable && core.bodies.get(path) === entry) core.bodies.delete(path);
  return { revision, body: result.body };
}

function trimExcerptCache(excerpts: Map<string, CachedExcerpt>): void {
  for (const stale of excerpts.keys()) {
    if (excerpts.size <= MAX_CACHED_EXCERPTS) break;
    excerpts.delete(stale);
  }
}

async function loadContext(
  core: StoreCore,
  path: string,
  from: number,
  to: number,
): Promise<{ revision: number; excerpt: FileExcerpt }> {
  const current = core.applied;
  const generationAtCall = core.generation;
  if (core.disposed || core.state.kind !== "ready" || !current) {
    return {
      revision: loadedRevision(core),
      excerpt: { kind: "unavailable", reason: "No diff snapshot is loaded." },
    };
  }
  const revision = current.snapshot.revision;
  if (!current.files.has(path)) {
    return { revision, excerpt: { kind: "unavailable", reason: "Not in this diff." } };
  }
  const { first, last } = excerptRange(from, to);
  const key = JSON.stringify([revision, path, first, last]);
  const cached = core.excerpts.get(key);
  if (cached?.generation === generationAtCall) {
    core.excerpts.delete(key);
    core.excerpts.set(key, cached);
    return { revision, excerpt: await cached.read };
  }
  const context: ExcerptContext = {
    runner: core.git.run,
    repoRoot: current.snapshot.repoRoot,
    limits: core.limits,
  };
  if (current.compareHead !== undefined) context.head = current.compareHead;
  const entry: CachedExcerpt = {
    revision,
    generation: generationAtCall,
    read: readExcerpt(context, path, first, last),
  };
  core.excerpts.set(key, entry);
  trimExcerptCache(core.excerpts);
  const excerpt = await entry.read;
  if (excerpt.kind === "unavailable" && core.excerpts.get(key) === entry) core.excerpts.delete(key);
  return { revision, excerpt };
}

function requestRefresh(core: StoreCore, reason: RefreshReason): void {
  if (core.disposed) return;
  core.activated = true;
  const mode: RefreshMode = reason === "poll" && core.applied ? "probe" : "full";
  schedule(core, mode, backedOffDebounce(core));
}

function refreshNow(core: StoreCore): Promise<void> {
  if (core.disposed) return Promise.resolve();
  core.activated = true;
  return new Promise<void>((resolve) => {
    core.nextWaiters.push(resolve);
    if (core.running) {
      core.followUp = "full";
      core.followUpImmediate = true;
      return;
    }
    start(core, "full");
  });
}

function setSource(core: StoreCore, next: DiffSource): void {
  if (core.disposed || sameSource(core.source, next)) return;
  core.source = next;
  core.generation += 1;
  core.bodies.clear();
  core.excerpts.clear();
  const superseded = core.running;
  core.running = undefined;
  if (superseded) core.nextWaiters.push(...superseded.waiters.splice(0));
  if (!core.activated) return;
  setRefreshing(core, true);
  const immediate = core.followUpImmediate || core.nextWaiters.length > 0;
  core.followUp = undefined;
  core.followUpImmediate = false;
  clearDebounce(core);
  if (immediate) start(core, "full");
  else schedule(core, "full", backedOffDebounce(core));
}

function setVisible(core: StoreCore, next: boolean): void {
  if (core.disposed) return;
  core.visible = next;
  if (!next) {
    clearPoll(core);
    return;
  }
  core.activated = true;
  if (core.applied) schedule(core, "probe", 0);
  else schedule(core, "full", backedOffDebounce(core));
}

function disposeStore(core: StoreCore): void {
  if (core.disposed) return;
  core.disposed = true;
  core.generation += 1;
  clearDebounce(core);
  clearPoll(core);
  core.git.cancelAll();
  core.listeners.clear();
  core.bodies.clear();
  core.excerpts.clear();
  const superseded = core.running;
  core.running = undefined;
  if (superseded) resolveAll(superseded.waiters);
  resolveAll(core.nextWaiters);
}

export function createDiffStore(options: DiffStoreOptions): DiffStore {
  const core = createStoreCore(options);
  return {
    getState: () => core.state,
    subscribe(listener) {
      if (core.disposed) return () => {};
      core.listeners.add(listener);
      return () => {
        core.listeners.delete(listener);
      };
    },
    requestRefresh(reason) {
      requestRefresh(core, reason);
    },
    refreshNow: () => refreshNow(core),
    loadFile: (path) => loadFile(core, path),
    loadContext: (path, from, to) => loadContext(core, path, from, to),
    setSource(next) {
      setSource(core, next);
    },
    setVisible(next) {
      setVisible(core, next);
    },
    dispose() {
      disposeStore(core);
    },
  };
}
