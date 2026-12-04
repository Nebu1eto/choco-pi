import type {
  DiffSnapshot,
  DiffSource,
  DiffStore,
  DiffStoreState,
  FileBody,
  FileSummary,
  SnapshotBaseline,
} from "./git/model.ts";
import type { DiffFile, DiffModel } from "./types.ts";

export type RevealedFile = { file?: DiffFile; notice?: string };

export type ModelStoreOptions = {
  model: DiffModel;
  source: DiffSource;
  repoRoot: string;
  branch?: string | null;
  baseline?: SnapshotBaseline;
  reveal?: (path: string) => Promise<RevealedFile>;
  reload?: () => Promise<DiffModel>;
  now?: () => number;
};

export type ModelStore = Pick<DiffStore, "getState" | "subscribe" | "loadFile" | "dispose"> & {
  peekFile(path: string): { revision: number; body: FileBody } | undefined;
  model(): DiffModel;
  readonly canRefresh: boolean;
  refresh(): Promise<"changed" | "unchanged" | "stale">;
};

function fileStatus(file: DiffFile, untracked: boolean): FileSummary["status"] {
  if (untracked) return "untracked";
  return file.kind === "binary" ? "modified" : file.kind;
}

function fileSummaryOf(file: DiffFile, untracked: boolean): FileSummary {
  const binary = file.kind === "binary";
  const summary: FileSummary = {
    path: file.path,
    status: fileStatus(file, untracked),
    additions: binary ? null : file.additions,
    deletions: binary ? null : file.deletions,
    binary,
    staged: false,
    unstaged: false,
  };
  if (file.oldPath !== undefined) summary.oldPath = file.oldPath;
  return summary;
}

function fingerprint(model: DiffModel): string {
  return JSON.stringify([
    model.baseSha,
    model.headSha,
    model.files.map((file) => [
      file.path,
      file.oldPath ?? "",
      file.kind,
      file.hunks.map((hunk) => [
        hunk.id,
        hunk.oldStart,
        hunk.oldLines,
        hunk.newStart,
        hunk.newLines,
      ]),
    ]),
    model.hidden ?? [],
    model.notices ?? [],
    model.omittedFiles ?? 0,
    model.untracked ?? [],
  ]);
}

function modelSnapshot(
  options: ModelStoreOptions,
  current: DiffModel,
  revision: number,
  now: () => number,
): DiffSnapshot {
  const untracked = new Set(current.untracked ?? []);
  const files = current.files.map((file) => fileSummaryOf(file, untracked.has(file.path)));
  const snapshot: DiffSnapshot = {
    revision,
    source: options.source,
    repoRoot: options.repoRoot,
    head: current.headSha.length > 0 ? current.headSha : null,
    branch: options.branch ?? null,
    base: current.baseSha,
    capturedAt: now(),
    files,
    totals: {
      files: files.length,
      additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
      deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    },
    omittedFiles: current.omittedFiles ?? 0,
  };
  if (options.baseline) snapshot.baseline = options.baseline;
  return snapshot;
}

function notShownReason(notice: string): string {
  return notice.replace(/^Not shown: /u, "");
}

function heldBody(
  model: DiffModel,
  revealed: ReadonlyMap<string, DiffFile>,
  path: string,
): FileBody | undefined {
  const file = model.files.find((entry) => entry.path === path);
  if (!file) return { kind: "gone" };
  if (model.hidden?.includes(path)) {
    const shown = revealed.get(path);
    return shown ? { kind: "text", file: shown } : undefined;
  }
  const notice = model.notices?.find((entry) => entry.path === path)?.message;
  if (notice !== undefined) return { kind: "unreadable", reason: notShownReason(notice) };
  if (file.kind === "binary") return { kind: "binary" };
  return { kind: "text", file };
}

function withRevealedFiles(model: DiffModel, revealed: ReadonlyMap<string, DiffFile>): DiffModel {
  if (revealed.size === 0) return model;
  return { ...model, files: model.files.map((file) => revealed.get(file.path) ?? file) };
}

type ModelStoreCore = {
  options: ModelStoreOptions;
  now: () => number;
  listeners: Set<(state: DiffStoreState) => void>;
  model: DiffModel;
  print: string;
  revision: number;
  generation: number;
  disposed: boolean;
  revealed: Map<string, DiffFile>;
  state: DiffStoreState;
};

function publish(core: ModelStoreCore, next: DiffStoreState): void {
  core.state = next;
  for (const listener of core.listeners) listener(next);
}

function markRefreshing(core: ModelStoreCore, refreshing: boolean): void {
  if (core.state.kind === "ready") publish(core, { ...core.state, refreshing });
}

async function loadBody(core: ModelStoreCore, path: string): Promise<FileBody> {
  const held = heldBody(core.model, core.revealed, path);
  if (held) return held;
  const reveal = core.options.reveal;
  if (!reveal) return { kind: "unreadable", reason: "this review cannot read the file's contents" };
  const at = core.revision;
  const result = await reveal(path);
  if (core.disposed || at !== core.revision) return { kind: "gone" };
  if (result.file) {
    core.revealed.set(path, result.file);
    return { kind: "text", file: result.file };
  }
  if (result.notice !== undefined) {
    return { kind: "unreadable", reason: notShownReason(result.notice) };
  }
  return { kind: "gone" };
}

async function refreshModel(core: ModelStoreCore): Promise<"changed" | "unchanged" | "stale"> {
  const reload = core.options.reload;
  if (!reload || core.disposed) return "unchanged";
  core.generation += 1;
  const mine = core.generation;
  markRefreshing(core, true);
  let next: DiffModel;
  try {
    next = await reload();
  } catch (error) {
    if (!core.disposed && mine === core.generation) markRefreshing(core, false);
    throw error;
  }
  if (core.disposed || mine !== core.generation) return "stale";
  const nextPrint = fingerprint(next);
  if (nextPrint === core.print) {
    markRefreshing(core, false);
    return "unchanged";
  }
  core.model = next;
  core.print = nextPrint;
  core.revision += 1;
  core.revealed.clear();
  publish(core, {
    kind: "ready",
    snapshot: modelSnapshot(core.options, core.model, core.revision, core.now),
    refreshing: false,
  });
  return "changed";
}

export function createModelStore(options: ModelStoreOptions): ModelStore {
  const now = options.now ?? Date.now;
  const core: ModelStoreCore = {
    options,
    now,
    listeners: new Set(),
    model: options.model,
    print: fingerprint(options.model),
    revision: 1,
    generation: 0,
    disposed: false,
    revealed: new Map(),
    state: {
      kind: "ready",
      snapshot: modelSnapshot(options, options.model, 1, now),
      refreshing: false,
    },
  };
  return {
    canRefresh: options.reload !== undefined,
    getState: () => core.state,
    peekFile: (path) => {
      const body = heldBody(core.model, core.revealed, path);
      return body ? { revision: core.revision, body } : undefined;
    },
    subscribe: (listener) => {
      core.listeners.add(listener);
      return () => core.listeners.delete(listener);
    },
    loadFile: async (path) => {
      const at = core.revision;
      return { revision: at, body: await loadBody(core, path) };
    },
    model: () => withRevealedFiles(core.model, core.revealed),
    refresh: () => refreshModel(core),
    dispose: () => {
      core.disposed = true;
      core.generation += 1;
      core.listeners.clear();
    },
  };
}
