import { randomUUID } from "node:crypto";
import { link, lstat, opendir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join, resolve } from "node:path";
import { isString, type RuntimeValue } from "../../lib/runtime-values.ts";

export const REVIEW_RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const REVIEW_CLEANUP_MAX_ENTRIES = 1000;

export const REVIEW_CLEANUP_MAX_LISTED = 10_000;

export const REVIEW_RECORD_MAX_BYTES = 16 * 1024 * 1024;

const REPOSITORY_DIRECTORY = /^[A-Za-z0-9._-]+-[0-9a-f]{64}$/;
const RECORD_FILE = /^(?:session|session-turn|branch|pr)-[0-9a-f]{64}\.json$/;

export type ReviewCleanupEntryKind = "file" | "directory" | "symlink" | "other";

export type ReviewCleanupEntry = {
  kind: ReviewCleanupEntryKind;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
};

function cleanupEntryKind(stats: Stats): ReviewCleanupEntryKind {
  if (stats.isSymbolicLink()) return "symlink";
  if (stats.isFile()) return "file";
  return stats.isDirectory() ? "directory" : "other";
}

export type ReviewCleanupFileSystem = {
  lstat(path: string): Promise<ReviewCleanupEntry>;
  list(path: string, limit: number): Promise<string[]>;
  readFile(path: string): Promise<string>;
  rename(from: string, to: string): Promise<void>;
  link(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
};

export const nodeReviewCleanupFileSystem: ReviewCleanupFileSystem = {
  async lstat(path) {
    const stats = await lstat(path);
    return {
      kind: cleanupEntryKind(stats),
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  },
  async list(path, limit) {
    const names: string[] = [];
    if (limit <= 0) return names;
    for await (const entry of await opendir(path)) {
      names.push(entry.name);
      if (names.length >= limit) break;
    }
    return names;
  },
  readFile: (path) => readFile(path, "utf8"),
  rename: (from, to) => rename(from, to),
  link: (from, to) => link(from, to),
  unlink: (path) => unlink(path),
  rmdir: (path) => rmdir(path),
};

export type ReviewCleanupResult = {
  removed: number;
  removedDirectories: number;
  young: number;
  protectedRecords: number;
  changed: number;
  vanished: number;
  foreign: number;
  invalid: number;
  errors: number;
  examined: number;
  capped: boolean;
  interrupted: boolean;
  skippedBase?: "missing" | "symlink" | "not-directory" | "error";
};

export type ReviewRecordCheck = (text: string, repository: string, fileName: string) => boolean;

export type ReviewCleanupOptions = {
  baseDirectory: string;
  isRecord: ReviewRecordCheck;
  now?: number | undefined;
  maxEntries?: number | undefined;
  isProtected?: ((repository: string, fileName: string) => boolean) | undefined;
  onQuarantine?: ((repository: string, fileName: string) => () => void) | undefined;
  isCurrent?: (() => boolean) | undefined;
  fileSystem?: ReviewCleanupFileSystem | undefined;
  random?: (() => number) | undefined;
};

function emptyResult(): ReviewCleanupResult {
  return {
    removed: 0,
    removedDirectories: 0,
    young: 0,
    protectedRecords: 0,
    changed: 0,
    vanished: 0,
    foreign: 0,
    invalid: 0,
    errors: 0,
    examined: 0,
    capped: false,
    interrupted: false,
  };
}

function errorCode(error: RuntimeValue): string | undefined {
  return error instanceof Error && "code" in error && isString(error.code) ? error.code : undefined;
}

function sameEntry(left: ReviewCleanupEntry, right: ReviewCleanupEntry): boolean {
  return left.kind === right.kind && left.dev === right.dev && left.ino === right.ino;
}

function shuffle(names: string[], random: () => number): string[] {
  for (let index = names.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const value = names[index];
    names[index] = names[swap]!;
    names[swap] = value;
  }
  return names;
}

class Interrupted extends Error {}

type OpenedRepository = { entry: ReviewCleanupEntry; fileNames: string[] };

class ReviewCleanupPass {
  private readonly result = emptyResult();
  private readonly options: ReviewCleanupOptions;
  private readonly fileSystem: ReviewCleanupFileSystem;
  private readonly isCurrent: () => boolean;
  private readonly isProtected: (repository: string, fileName: string) => boolean;
  private readonly random: () => number;
  private readonly maxEntries: number;
  private readonly now: number;
  private readonly base: string;

  constructor(options: ReviewCleanupOptions) {
    this.options = options;
    this.fileSystem = options.fileSystem ?? nodeReviewCleanupFileSystem;
    this.isCurrent = options.isCurrent ?? (() => true);
    this.isProtected = options.isProtected ?? (() => false);
    this.random = options.random ?? Math.random;
    this.maxEntries = options.maxEntries ?? REVIEW_CLEANUP_MAX_ENTRIES;
    this.now = options.now ?? Date.now();
    this.base = resolve(options.baseDirectory);
  }

  async run(): Promise<ReviewCleanupResult> {
    const { result } = this;
    try {
      this.live();
      const baseEntry = await this.inspectBase();
      const repositories = baseEntry && (await this.listBase());
      if (!baseEntry || !repositories) return result;
      for (const repository of repositories) {
        if (!this.admitEntry()) break;
        await this.cleanRepository(baseEntry, repository);
        if (result.capped) break;
      }
    } catch (error) {
      if (error instanceof Interrupted) result.interrupted = true;
      else result.errors += 1;
    }
    return result;
  }

  private live(): void {
    if (!this.isCurrent()) throw new Interrupted();
  }

  private async settle<Value>(operation: Promise<Value>): Promise<Value> {
    try {
      return await operation;
    } finally {
      this.live();
    }
  }

  private countFailure(error: RuntimeValue): void {
    if (errorCode(error) === "ENOENT") this.result.vanished += 1;
    else this.result.errors += 1;
  }

  private async observe<Value>(operation: Promise<Value>): Promise<Value | undefined> {
    try {
      return await this.settle(operation);
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      this.countFailure(error);
      return undefined;
    }
  }

  private async guarded(path: string, expected: ReviewCleanupEntry): Promise<boolean> {
    try {
      return sameEntry(await this.settle(this.fileSystem.lstat(path)), expected);
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      return false;
    }
  }

  private admitEntry(): boolean {
    if (this.result.examined >= this.maxEntries) {
      this.result.capped = true;
      return false;
    }
    this.result.examined += 1;
    return true;
  }

  private async inspectBase(): Promise<ReviewCleanupEntry | undefined> {
    const { result } = this;
    let baseEntry: ReviewCleanupEntry;
    try {
      baseEntry = await this.settle(this.fileSystem.lstat(this.base));
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      result.skippedBase = errorCode(error) === "ENOENT" ? "missing" : "error";
      return undefined;
    }
    if (baseEntry.kind === "symlink") {
      result.skippedBase = "symlink";
      return undefined;
    }
    if (baseEntry.kind !== "directory") {
      result.skippedBase = "not-directory";
      return undefined;
    }
    return baseEntry;
  }

  private async listBase(): Promise<string[] | undefined> {
    try {
      return shuffle(
        await this.settle(this.fileSystem.list(this.base, REVIEW_CLEANUP_MAX_LISTED)),
        this.random,
      );
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      this.result.skippedBase = "error";
      return undefined;
    }
  }

  private async openRepository(directory: string): Promise<OpenedRepository | undefined> {
    try {
      const entry = await this.settle(this.fileSystem.lstat(directory));
      if (entry.kind !== "directory") {
        this.result.foreign += 1;
        return undefined;
      }
      const fileNames = shuffle(
        await this.settle(this.fileSystem.list(directory, REVIEW_CLEANUP_MAX_LISTED)),
        this.random,
      );
      return { entry, fileNames };
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      this.countFailure(error);
      return undefined;
    }
  }

  private async cleanRepository(baseEntry: ReviewCleanupEntry, repository: string): Promise<void> {
    if (!REPOSITORY_DIRECTORY.test(repository)) {
      this.result.foreign += 1;
      return;
    }
    const opened = await this.openRepository(join(this.base, repository));
    if (!opened) return;
    let removedHere = 0;
    for (const fileName of opened.fileNames) {
      if (!this.admitEntry()) break;
      if (await this.tryRemove(baseEntry, repository, opened.entry, fileName)) removedHere += 1;
    }
    if (removedHere > 0) await this.removeIfEmpty(baseEntry, repository, opened.entry);
  }

  private async tryRemove(
    baseEntry: ReviewCleanupEntry,
    repository: string,
    repositoryEntry: ReviewCleanupEntry,
    fileName: string,
  ): Promise<boolean> {
    try {
      return await this.removeIfExpired(baseEntry, repository, repositoryEntry, fileName);
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      this.result.errors += 1;
      return false;
    }
  }

  private isRemovableEntry(
    listed: ReviewCleanupEntry,
    repository: string,
    fileName: string,
  ): boolean {
    const { result } = this;
    if (listed.kind !== "file") {
      result.foreign += 1;
      return false;
    }
    if (!(this.now - listed.mtimeMs > REVIEW_RECORD_MAX_AGE_MS)) {
      result.young += 1;
      return false;
    }
    if (this.isProtected(repository, fileName)) {
      result.protectedRecords += 1;
      return false;
    }
    if (listed.size > REVIEW_RECORD_MAX_BYTES) {
      result.invalid += 1;
      return false;
    }
    return true;
  }

  private async isUnchangedRecord(
    baseEntry: ReviewCleanupEntry,
    repository: string,
    repositoryEntry: ReviewCleanupEntry,
    fileName: string,
    listed: ReviewCleanupEntry,
  ): Promise<boolean> {
    const { result } = this;
    const directory = join(this.base, repository);
    if (
      !(await this.guarded(this.base, baseEntry)) ||
      !(await this.guarded(directory, repositoryEntry))
    ) {
      result.changed += 1;
      return false;
    }
    const current = await this.observe(this.fileSystem.lstat(join(directory, fileName)));
    if (!current) return false;
    if (!sameEntry(current, listed) || current.mtimeMs !== listed.mtimeMs) {
      result.changed += 1;
      return false;
    }
    if (this.isProtected(repository, fileName)) {
      result.protectedRecords += 1;
      return false;
    }
    return true;
  }

  private async removeIfExpired(
    baseEntry: ReviewCleanupEntry,
    repository: string,
    repositoryEntry: ReviewCleanupEntry,
    fileName: string,
  ): Promise<boolean> {
    if (!RECORD_FILE.test(fileName)) {
      this.result.foreign += 1;
      return false;
    }
    const path = join(this.base, repository, fileName);
    const listed = await this.observe(this.fileSystem.lstat(path));
    if (!listed || !this.isRemovableEntry(listed, repository, fileName)) return false;
    const text = await this.observe(this.fileSystem.readFile(path));
    if (text === undefined) return false;
    if (!this.options.isRecord(text, repository, fileName)) {
      this.result.invalid += 1;
      return false;
    }
    if (!(await this.isUnchangedRecord(baseEntry, repository, repositoryEntry, fileName, listed)))
      return false;
    this.live();
    return this.quarantineAndRemove(repository, fileName, listed);
  }

  private holdQuarantine(repository: string, fileName: string): () => void {
    let release: () => void = () => {};
    try {
      release = this.options.onQuarantine?.(repository, fileName) ?? release;
    } catch {}
    return release;
  }

  private async quarantineAndRemove(
    repository: string,
    fileName: string,
    listed: ReviewCleanupEntry,
  ): Promise<boolean> {
    const directory = join(this.base, repository);
    const path = join(directory, fileName);
    const quarantine = join(directory, `.${fileName}.${randomUUID()}.cleanup`);
    const release = this.holdQuarantine(repository, fileName);
    try {
      try {
        await this.fileSystem.rename(path, quarantine);
      } catch (error) {
        this.countFailure(error);
        this.live();
        return false;
      }
      const removed = await this.removeQuarantined(repository, fileName, path, quarantine, listed);
      this.live();
      return removed;
    } finally {
      try {
        release();
      } catch {}
    }
  }

  private async quarantinedEntry(quarantine: string): Promise<ReviewCleanupEntry | undefined> {
    try {
      return await this.fileSystem.lstat(quarantine);
    } catch {
      return undefined;
    }
  }

  private async unlinkQuarantined(quarantine: string): Promise<boolean> {
    try {
      await this.fileSystem.unlink(quarantine);
      this.result.removed += 1;
      return true;
    } catch {
      this.result.errors += 1;
      return false;
    }
  }

  private async removeQuarantined(
    repository: string,
    fileName: string,
    path: string,
    quarantine: string,
    listed: ReviewCleanupEntry,
  ): Promise<boolean> {
    const { result } = this;
    if (this.isProtected(repository, fileName)) {
      result.protectedRecords += 1;
      await this.restore(path, quarantine);
      return false;
    }
    const moved = await this.quarantinedEntry(quarantine);
    const unchanged =
      moved !== undefined && sameEntry(moved, listed) && moved.mtimeMs === listed.mtimeMs;
    if (this.isProtected(repository, fileName)) result.protectedRecords += 1;
    else if (!unchanged) result.changed += 1;
    else if (await this.unlinkQuarantined(quarantine)) return true;
    await this.restore(path, quarantine);
    return false;
  }

  private async restore(path: string, quarantine: string): Promise<void> {
    try {
      await this.fileSystem.link(quarantine, path);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        this.result.errors += 1;
        return;
      }
    }
    try {
      await this.fileSystem.unlink(quarantine);
    } catch {
      this.result.errors += 1;
    }
  }

  private async removeIfEmpty(
    baseEntry: ReviewCleanupEntry,
    repository: string,
    repositoryEntry: ReviewCleanupEntry,
  ): Promise<void> {
    const directory = join(this.base, repository);
    try {
      if (
        !(await this.guarded(this.base, baseEntry)) ||
        !(await this.guarded(directory, repositoryEntry))
      )
        return;
      const remaining = await this.settle(this.fileSystem.list(directory, 1));
      if (remaining.length > 0) return;
      await this.settle(this.fileSystem.rmdir(directory));
      this.result.removedDirectories += 1;
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") this.result.errors += 1;
    }
  }
}

export async function cleanupReviewRecords(
  options: ReviewCleanupOptions,
): Promise<ReviewCleanupResult> {
  return new ReviewCleanupPass(options).run();
}

export type ReviewQuarantineWatch = {
  names(): readonly string[];
  settled(fileName: string): Promise<void>;
  close(): void;
};

export type ReviewCleanupSession = {
  start(
    baseDirectory: string,
    isProtected: (repository: string, fileName: string) => boolean,
  ): void;
  stop(): void;
  settled(): Promise<ReviewCleanupResult | undefined>;
  watch?(repository: string): ReviewQuarantineWatch;
};

export type ReviewCleanupSessionOptions = {
  isRecord: ReviewRecordCheck;
  now?: (() => number) | undefined;
  maxEntries?: number | undefined;
  fileSystem?: ReviewCleanupFileSystem | undefined;
  random?: (() => number) | undefined;
};

type HeldQuarantine = { settled: Promise<void>; release: () => void };

type QuarantineWatcher = { repository: string; seen: Map<string, Promise<void>> };

type CleanupSessionState = {
  options: ReviewCleanupSessionOptions;
  protections: Set<(repository: string, fileName: string) => boolean>;
  held: Map<string, HeldQuarantine>;
  watchers: Set<QuarantineWatcher>;
  generation: number;
  stopped: boolean;
  started: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  finish: ((result: ReviewCleanupResult | undefined) => void) | undefined;
  pass: Promise<ReviewCleanupResult | undefined> | undefined;
};

function sessionProtects(
  state: CleanupSessionState,
  repository: string,
  fileName: string,
): boolean {
  for (const protection of state.protections) {
    try {
      if (protection(repository, fileName)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function holdSessionQuarantine(
  state: CleanupSessionState,
  repository: string,
  fileName: string,
): () => void {
  if (state.stopped) return () => {};
  let release: () => void = () => {};
  const settled = new Promise<void>((resolveSettled) => {
    release = resolveSettled;
  });
  const key = `${repository}/${fileName}`;
  const entry = { settled, release };
  state.held.set(key, entry);
  for (const watcher of state.watchers) {
    if (watcher.repository === repository) watcher.seen.set(fileName, settled);
  }
  return () => {
    if (state.held.get(key) === entry) state.held.delete(key);
    release();
  };
}

function runScheduledPass(
  state: CleanupSessionState,
  baseDirectory: string,
  isCurrent: () => boolean,
  resolvePass: (result: ReviewCleanupResult | undefined) => void,
): void {
  if (!isCurrent()) {
    resolvePass(undefined);
    return;
  }
  const { options } = state;
  let clock: number;
  try {
    clock = options.now?.() ?? Date.now();
  } catch {
    resolvePass(undefined);
    return;
  }
  cleanupReviewRecords({
    baseDirectory,
    isRecord: options.isRecord,
    now: clock,
    isProtected: (repository, fileName) => sessionProtects(state, repository, fileName),
    onQuarantine: (repository, fileName) => holdSessionQuarantine(state, repository, fileName),
    isCurrent,
    maxEntries: options.maxEntries,
    fileSystem: options.fileSystem,
    random: options.random,
  }).then(resolvePass, () => {
    resolvePass(undefined);
  });
}

function scheduleSessionPass(
  state: CleanupSessionState,
  baseDirectory: string,
): Promise<ReviewCleanupResult | undefined> {
  const owner = state.generation;
  const isCurrent = () => owner === state.generation;
  return new Promise((resolvePass) => {
    state.finish = resolvePass;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      runScheduledPass(state, baseDirectory, isCurrent, resolvePass);
    }, 0);
    state.timer.unref();
  });
}

function stopSession(state: CleanupSessionState): void {
  state.started = true;
  state.stopped = true;
  state.generation += 1;
  for (const entry of state.held.values()) entry.release();
  state.held.clear();
  for (const watcher of state.watchers) {
    for (const name of watcher.seen.keys()) watcher.seen.set(name, Promise.resolve());
  }
  if (state.timer === undefined) return;
  clearTimeout(state.timer);
  state.timer = undefined;
  state.finish?.(undefined);
}

function watchSessionRepository(
  state: CleanupSessionState,
  repository: string,
): ReviewQuarantineWatch {
  const watcher: QuarantineWatcher = { repository, seen: new Map<string, Promise<void>>() };
  const prefix = `${repository}/`;
  for (const [key, entry] of state.held) {
    if (key.startsWith(prefix)) watcher.seen.set(key.slice(prefix.length), entry.settled);
  }
  state.watchers.add(watcher);
  return {
    names: () => [...watcher.seen.keys()],
    settled: (fileName) => watcher.seen.get(fileName) ?? Promise.resolve(),
    close: () => {
      state.watchers.delete(watcher);
    },
  };
}

export function createReviewCleanupSession(
  options: ReviewCleanupSessionOptions,
): ReviewCleanupSession {
  const state: CleanupSessionState = {
    options,
    protections: new Set(),
    held: new Map(),
    watchers: new Set(),
    generation: 0,
    stopped: false,
    started: false,
    timer: undefined,
    finish: undefined,
    pass: undefined,
  };
  return {
    start(baseDirectory, protection) {
      state.protections.add(protection);
      if (state.started) return;
      state.started = true;
      state.pass = scheduleSessionPass(state, baseDirectory);
    },
    stop() {
      stopSession(state);
    },
    settled() {
      return state.pass ?? Promise.resolve(undefined);
    },
    watch(repository) {
      return watchSessionRepository(state, repository);
    },
  };
}
