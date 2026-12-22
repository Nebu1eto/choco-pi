import fs from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isStaleContextError, rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { HookSource } from "./types.ts";
import { fileNames, namesFile } from "./matcher.ts";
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
  platform?: NodeJS.Platform;
}

const CONFIG_DIRECTORIES = [".claude", ".agents", ".pi"];
const CONFIG_FILES = ["settings.json", "settings.local.json"];

function watchedNames(sources: HookSource[]): Set<string> {
  return new Set(
    sources.flatMap((source) =>
      (source.hooks.FileChanged ?? []).flatMap((group) => fileNames(group.matcher)),
    ),
  );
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
    CONFIG_DIRECTORIES.some(
      (directory) => normalized === path.join(cwd, directory, "settings.json"),
    )
  )
    return "project_settings";
  if (
    CONFIG_DIRECTORIES.some(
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

interface OpenWatcher {
  readonly watcher: fs.FSWatcher;
  readonly recursive: boolean;
}

interface WatcherState {
  disposed: boolean;
  limited: boolean;
  names: Set<string>;
  dynamicPaths: Set<string>;
  readonly recursive: boolean;
  readonly directories: Map<string, OpenWatcher>;
  readonly files: Map<string, fs.FSWatcher>;
  fileChanges: Promise<void>;
  queuedFileChanges: number;
}

type ChangeListener = (eventType: string, name: string | Buffer | null) => void;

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
    if (result.watchPaths) replaceDynamicPaths(options, state, result.watchPaths);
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

function reportLimit(
  options: HookWatcherOptions,
  state: WatcherState,
  target: string,
  code: string,
): void {
  if (state.disposed || state.limited) return;
  state.limited = true;
  const message = `Hook file watching is incomplete: ${code} while watching ${target}. FileChanged and ConfigChange hooks may miss changes.`;
  try {
    if (options.ctx.hasUI) options.ctx.ui.notify(message, "warning");
    else console.error(message);
  } catch (error) {
    if (!isStaleContextError(error)) throw error;
  }
}

function errorCode(error: RuntimeValue): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

function openWatcher(
  options: HookWatcherOptions,
  state: WatcherState,
  directory: string,
  recursive: boolean,
  onChange: ChangeListener,
  onClosed: () => void,
): fs.FSWatcher | undefined {
  try {
    const watcher = fs.watch(directory, { recursive }, onChange);
    watcher.on("error", (error) => {
      watcher.close();
      onClosed();
      reportLimit(options, state, directory, errorCode(error) ?? error.message);
    });
    return watcher;
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined) throw error;
    if (code !== "ENOENT" && code !== "ENOTDIR") reportLimit(options, state, directory, code);
    return undefined;
  }
}

function watchDirectory(
  options: HookWatcherOptions,
  state: WatcherState,
  directory: string,
  recursive: boolean,
  onChange?: ChangeListener,
): void {
  if (state.disposed || state.directories.has(directory)) return;
  const watcher = openWatcher(
    options,
    state,
    directory,
    recursive,
    (eventType, name) => {
      handleWatchedChange(options, state, directory, eventType, name);
      onChange?.(eventType, name);
    },
    () => state.directories.delete(directory),
  );
  if (watcher) state.directories.set(directory, { watcher, recursive });
}

function closeDirectory(state: WatcherState, directory: string): void {
  state.directories.get(directory)?.watcher.close();
  state.directories.delete(directory);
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
  const named = state.recursive
    ? [...state.names].some((name) => namesFile(name, absolute, options.cwd))
    : staticFiles(options.cwd, state).has(absolute);
  if (!named && !state.dynamicPaths.has(absolute)) return;
  dispatchFileChanged(options, state, absolute, eventType);
}

function staticFiles(cwd: string, state: WatcherState): Set<string> {
  return new Set([...state.names].map((name) => path.resolve(cwd, name)));
}

function isInside(directory: string, file: string): boolean {
  return file.startsWith(directory.endsWith(path.sep) ? directory : directory + path.sep);
}

async function watchSkills(
  options: HookWatcherOptions,
  state: WatcherState,
  configDirectory: string,
): Promise<void> {
  const skills = path.join(configDirectory, "skills");
  if (isInside(options.cwd, configDirectory)) {
    const [project, target] = await Promise.all([
      realpath(options.cwd).catch(() => undefined),
      realpath(skills).catch(() => undefined),
    ]);
    if (!project || !target || !isInside(project, target)) return;
  }
  watchDirectory(options, state, skills, true);
}

function watchConfigDirectory(
  options: HookWatcherOptions,
  state: WatcherState,
  directory: string,
): void {
  const openSkills = () => {
    void watchSkills(options, state, directory).catch(rethrowUnlessStaleContext);
  };
  watchDirectory(options, state, directory, false, (eventType, name) => {
    if (eventType !== "rename" || String(name) !== "skills") return;
    closeDirectory(state, path.join(directory, "skills"));
    openSkills();
  });
  openSkills();
}

async function announceConfigFiles(
  options: HookWatcherOptions,
  state: WatcherState,
  directory: string,
): Promise<void> {
  const present = await readdir(directory).catch((): string[] => []);
  for (const name of CONFIG_FILES)
    if (present.includes(name)) handleWatchedChange(options, state, directory, "rename", name);
}

function reopenConfigDirectory(
  options: HookWatcherOptions,
  state: WatcherState,
  directory: string,
): void {
  closeDirectory(state, directory);
  closeDirectory(state, path.join(directory, "skills"));
  watchConfigDirectory(options, state, directory);
  void announceConfigFiles(options, state, directory).catch(rethrowUnlessStaleContext);
}

function watchHookRoots(options: HookWatcherOptions, state: WatcherState): void {
  const { cwd } = options;
  const userRoots = [
    path.join(os.homedir(), ".claude"),
    path.join(os.homedir(), ".agents"),
    process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"),
  ];
  if (state.recursive) {
    for (const root of [cwd, ...userRoots]) watchDirectory(options, state, root, true);
  } else {
    watchDirectory(options, state, cwd, false, (eventType, name) => {
      const changed = String(name);
      if (eventType === "rename" && CONFIG_DIRECTORIES.includes(changed))
        reopenConfigDirectory(options, state, path.join(cwd, changed));
    });
    const projectRoots = CONFIG_DIRECTORIES.map((directory) => path.join(cwd, directory));
    for (const root of [...projectRoots, ...userRoots]) watchConfigDirectory(options, state, root);
  }
  for (const source of options.sources)
    if (source.kind === "managed") watchDirectory(options, state, path.dirname(source.id), false);
}

function isCovered(state: WatcherState, file: string): boolean {
  if (state.directories.has(path.dirname(file))) return true;
  return [...state.directories].some(
    ([directory, { recursive }]) => recursive && isInside(directory, file),
  );
}

function syncFileWatchers(options: HookWatcherOptions, state: WatcherState): void {
  const wanted = new Set(state.dynamicPaths);
  if (!state.recursive) for (const file of staticFiles(options.cwd, state)) wanted.add(file);
  for (const [file, watcher] of state.files) {
    if (wanted.has(file)) continue;
    watcher.close();
    state.files.delete(file);
  }
  for (const file of wanted) {
    if (state.files.has(file) || isCovered(state, file)) continue;
    const directory = path.dirname(file);
    const watcher = openWatcher(
      options,
      state,
      directory,
      false,
      (eventType, name) => {
        if (name && path.resolve(directory, String(name)) === file)
          handleWatchedChange(options, state, directory, eventType, name);
      },
      () => state.files.delete(file),
    );
    if (watcher) state.files.set(file, watcher);
  }
}

function replaceDynamicPaths(
  options: HookWatcherOptions,
  state: WatcherState,
  paths: string[],
): void {
  if (state.disposed) return;
  state.dynamicPaths = new Set(paths.map((file) => path.resolve(file)));
  syncFileWatchers(options, state);
}

export function createHookWatchers(options: HookWatcherOptions): HookWatchers {
  const platform = options.platform ?? process.platform;
  const state: WatcherState = {
    disposed: false,
    limited: false,
    names: watchedNames(options.sources),
    dynamicPaths: new Set<string>(),
    recursive: platform === "darwin" || platform === "win32",
    directories: new Map<string, OpenWatcher>(),
    files: new Map<string, fs.FSWatcher>(),
    fileChanges: Promise.resolve(),
    queuedFileChanges: 0,
  };
  watchHookRoots(options, state);
  syncFileWatchers(options, state);
  return {
    replaceSources(nextSources) {
      if (state.disposed) return;
      state.names = watchedNames(nextSources);
      syncFileWatchers(options, state);
    },
    replaceDynamicPaths(paths) {
      replaceDynamicPaths(options, state, paths);
    },
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      for (const { watcher } of state.directories.values()) watcher.close();
      for (const watcher of state.files.values()) watcher.close();
      state.directories.clear();
      state.files.clear();
    },
  };
}

export type { HookWatchers };
