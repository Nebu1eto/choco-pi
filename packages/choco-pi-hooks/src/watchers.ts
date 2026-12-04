import fs from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import type { HookSource } from "./types.ts";
import type { HookDispatch } from "./supplemental-events.ts";

interface HookWatchers {
  replaceSources(sources: HookSource[]): void;
  replaceDynamicPaths(paths: string[]): void;
  dispose(): void;
}

interface HookWatcherOptions {
  cwd: string;
  ctx: ExtensionContext;
  sources: HookSource[];
  dispatch: HookDispatch;
  onAllowedConfigChange: () => void;
}

function watchedNames(sources: HookSource[]): Set<string> {
  const names = sources.flatMap((source) =>
    (source.hooks.FileChanged ?? []).flatMap((group) => group.matcher?.split("|") ?? []),
  );
  return new Set(names.filter(Boolean));
}

function configSource(cwd: string, file: string): string | undefined {
  const normalized = path.resolve(file);
  const home = os.homedir();
  const piAgentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent");
  if (
    [
      path.join(home, ".claude", "settings.json"),
      path.join(home, ".agents", "settings.json"),
      path.join(piAgentDir, "settings.json"),
    ].includes(normalized)
  )
    return "user_settings";
  if (
    [".claude", ".agents", ".pi"].some(
      (directory) => normalized === path.join(cwd, directory, "settings.json"),
    )
  )
    return "project_settings";
  if (
    [".claude", ".agents", ".pi"].some(
      (directory) => normalized === path.join(cwd, directory, "settings.local.json"),
    )
  )
    return "local_settings";
  if (
    normalized.includes(`${path.sep}.claude${path.sep}skills${path.sep}`) ||
    normalized.includes(`${path.sep}.agents${path.sep}skills${path.sep}`) ||
    normalized.includes(`${path.sep}.pi${path.sep}skills${path.sep}`)
  )
    return "skills";
  return undefined;
}

interface WatcherState {
  disposed: boolean;
  names: Set<string>;
  dynamicPaths: Set<string>;
  readonly dynamicWatchers: Map<string, fs.FSWatcher>;
  fileChanges: Promise<void>;
  queuedFileChanges: number;
}

type ChangeListener = (
  base: string,
  eventType: string,
  relativeName: string | Buffer | null,
) => void;

function dispatchConfigChange(
  options: HookWatcherOptions,
  state: WatcherState,
  source: string,
  absolute: string,
): void {
  void options
    .dispatch("ConfigChange", options.ctx, { source, file_path: absolute })
    .then((result) => {
      if (state.disposed) return;
      if (!result.blocked) options.onAllowedConfigChange();
    }, rethrowUnlessStaleContext);
}

async function renameEvent(absolute: string): Promise<string> {
  try {
    await stat(absolute);
    return "add";
  } catch {
    return "unlink";
  }
}

function dispatchFileChangedEvent(
  options: HookWatcherOptions,
  state: WatcherState,
  absolute: string,
  event: string,
): void {
  const { ctx } = options;
  void options.dispatch("FileChanged", ctx, { file_path: absolute, event }).then((result) => {
    if (state.disposed) return;
    if (ctx.hasUI) for (const message of result.systemMessages) ctx.ui.notify(message, "warning");
    if (result.watchPaths)
      state.dynamicPaths = new Set(result.watchPaths.map((file) => path.resolve(file)));
  }, rethrowUnlessStaleContext);
}

function dispatchFileChanged(
  options: HookWatcherOptions,
  state: WatcherState,
  absolute: string,
  eventType: string,
): void {
  if (eventType !== "rename" && state.queuedFileChanges === 0) {
    dispatchFileChangedEvent(options, state, absolute, "change");
    return;
  }
  state.queuedFileChanges += 1;
  const classified = state.fileChanges.then(async () => {
    const event = eventType === "rename" ? await renameEvent(absolute) : "change";
    state.queuedFileChanges -= 1;
    if (state.disposed) return;
    dispatchFileChangedEvent(options, state, absolute, event);
  });
  void classified.catch(rethrowUnlessStaleContext);
  state.fileChanges = classified.catch(() => undefined);
}

function watchIfPresent(
  directory: string,
  start: (directory: string) => fs.FSWatcher,
): fs.FSWatcher | undefined {
  try {
    return start(directory);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return undefined;
    throw error;
  }
}

function handleWatchedChange(
  options: HookWatcherOptions,
  state: WatcherState,
  base: string,
  eventType: string,
  relativeName: string | Buffer | null,
): void {
  if (state.disposed || !relativeName) return;
  const absolute = path.resolve(base, String(relativeName));
  const source = configSource(options.cwd, absolute);
  if (source) dispatchConfigChange(options, state, source, absolute);
  if (!state.names.has(path.basename(absolute)) && !state.dynamicPaths.has(absolute)) return;
  dispatchFileChanged(options, state, absolute, eventType);
}

function watchHookRoots(
  cwd: string,
  sources: HookSource[],
  onChange: ChangeListener,
): fs.FSWatcher[] {
  const watchers = [
    fs.watch(cwd, { recursive: true }, (event, file) => {
      onChange(cwd, event, file);
    }),
  ];
  const userRoots = [
    path.join(os.homedir(), ".claude"),
    path.join(os.homedir(), ".agents"),
    process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"),
  ];
  for (const root of userRoots) {
    const watcher = watchIfPresent(root, (directory) =>
      fs.watch(directory, { recursive: true }, (event, file) => {
        onChange(directory, event, file);
      }),
    );
    if (watcher) watchers.push(watcher);
  }
  const watchedRoots = new Set([path.resolve(cwd), ...userRoots.map((root) => path.resolve(root))]);
  for (const source of sources) {
    if (source.kind !== "managed") continue;
    const directory = path.dirname(source.id);
    if (watchedRoots.has(directory)) continue;
    const watcher = watchIfPresent(directory, (watched) =>
      fs.watch(watched, (event, file) => {
        if (file) onChange(watched, event, file);
      }),
    );
    if (!watcher) continue;
    watchedRoots.add(directory);
    watchers.push(watcher);
  }
  return watchers;
}

function watchDynamicFile(file: string, onChange: ChangeListener): fs.FSWatcher {
  const directory = path.dirname(file);
  return fs.watch(directory, (event, changed) => {
    if (changed && path.resolve(directory, changed) === file) onChange(directory, event, changed);
  });
}

function replaceDynamicPaths(
  cwd: string,
  state: WatcherState,
  paths: string[],
  onChange: ChangeListener,
): void {
  if (state.disposed) return;
  const next = new Set(paths.map((file) => path.resolve(file)));
  for (const [file, watcher] of state.dynamicWatchers) {
    if (next.has(file)) continue;
    watcher.close();
    state.dynamicWatchers.delete(file);
  }
  for (const file of next) {
    if (state.dynamicWatchers.has(file) || file.startsWith(`${cwd}${path.sep}`)) continue;
    const watcher = watchIfPresent(file, (watched) => watchDynamicFile(watched, onChange));
    if (watcher) state.dynamicWatchers.set(file, watcher);
  }
  state.dynamicPaths = next;
}

export function createHookWatchers(options: HookWatcherOptions): HookWatchers {
  const state: WatcherState = {
    disposed: false,
    names: watchedNames(options.sources),
    dynamicPaths: new Set<string>(),
    dynamicWatchers: new Map<string, fs.FSWatcher>(),
    fileChanges: Promise.resolve(),
    queuedFileChanges: 0,
  };
  const onChange: ChangeListener = (base, eventType, relativeName) => {
    handleWatchedChange(options, state, base, eventType, relativeName);
  };
  const watchers = watchHookRoots(options.cwd, options.sources, onChange);
  return {
    replaceSources(nextSources) {
      if (state.disposed) return;
      state.names = watchedNames(nextSources);
    },
    replaceDynamicPaths(paths) {
      replaceDynamicPaths(options.cwd, state, paths, onChange);
    },
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      for (const watcher of watchers) watcher.close();
      for (const watcher of state.dynamicWatchers.values()) watcher.close();
      state.dynamicWatchers.clear();
    },
  };
}

export type { HookWatchers };
