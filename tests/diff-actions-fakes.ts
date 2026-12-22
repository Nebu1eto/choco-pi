import assert from "node:assert/strict";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TuiInputListener, TuiMode } from "@earendil-works/pi-tui";
import { Container, ScrollView, VStack, isFocusable } from "@earendil-works/pi-tui";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  loadFixtureExtension,
  type LoadedFixtureExtension,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";
import type {
  DiffHunk,
  DiffLine,
  SessionCheckpointProvider,
} from "../profile/extensions/review/core/types.ts";
import type { TurnCheckpointInfo } from "../profile/extensions/diff/core/checkpoints.ts";
import type { DiffClock } from "../profile/extensions/lib/changes/git/clock.ts";
import type { RecordsReader } from "../profile/extensions/lib/changes/findings.ts";
import type { CommentReader } from "../profile/extensions/lib/changes/review-comments.ts";
import type {
  DiffSnapshot,
  DiffSource,
  DiffStore,
  DiffStoreState,
  FileBody,
  FileExcerpt,
  FileSummary,
  RefreshReason,
} from "../profile/extensions/lib/changes/git/model.ts";
import type { PaneTui } from "../profile/extensions/diff/host/types.ts";
import {
  registerDiffPane,
  type DiffPaneDependencies,
} from "../profile/extensions/diff/ui/controller.ts";
import { plainPaneStyler } from "../profile/extensions/diff/ui/format.ts";
import type { FileBodyRenderer } from "../profile/extensions/diff/ui/pane-view.ts";
import type { PrefsIo } from "../profile/extensions/diff/ui/prefs.ts";
import type { DiffPaneDefault } from "../profile/extensions/lib/agent-preferences.ts";

class Lines implements Component {
  readonly lines: string[];
  constructor(lines: string[]) {
    this.lines = lines;
  }
  render(): string[] {
    return this.lines;
  }
  invalidate(): void {}
}

export class FakeClock implements DiffClock {
  time = 1_000;
  nextId = 0;
  timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number): RuntimeValue {
    this.nextId += 1;
    this.timers.set(this.nextId, { at: this.time + ms, fn });
    return this.nextId;
  }
  clearTimeout(handle: RuntimeValue): void {
    if (Number.isInteger(handle)) this.timers.delete(Number(handle));
  }
}

export class FakeTui implements PaneTui {
  mode: TuiMode = "fullscreen";
  terminal = { columns: 160, rows: 60 };
  children: Component[] = [];
  layoutRoot: RuntimeValue;
  focused: Component | null;
  listeners: TuiInputListener[] = [];
  readonly editor: Component;
  constructor(root: RuntimeValue) {
    this.layoutRoot = root;
    this.editor = new Lines(["editor"]);
    this.focused = this.editor;
  }
  setFocus(component: Component | null): void {
    if (this.focused && isFocusable(this.focused)) this.focused.focused = false;
    this.focused = component;
    if (component && isFocusable(component)) component.focused = true;
  }
  getFocusedComponent(): Component | null {
    return this.focused;
  }
  requestRender(): void {}
  showOverlay(component: Component): OverlayHandle {
    return {
      hide: () => {},
      setHidden: () => {},
      isHidden: () => false,
      focus: () => {
        this.setFocus(component);
      },
      unfocus: () => {
        this.setFocus(this.editor);
      },
      isFocused: () => this.focused === component,
      getBounds: () => undefined,
    };
  }
  addInputListener(listener: TuiInputListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }
  input(data: string): void {
    for (const listener of this.listeners) if (listener(data)?.consume) return;
    this.focused?.handleInput?.(data);
  }
  type(text: string): void {
    for (const character of text) this.input(character);
  }
  paneFocused(): boolean {
    return this.focused !== this.editor;
  }
}

export function file(path: string, overrides: Partial<FileSummary> = {}): FileSummary {
  return {
    path,
    status: "modified",
    additions: 1,
    deletions: 0,
    binary: false,
    staged: false,
    unstaged: true,
    ...overrides,
  };
}

export function snapshot(
  revision: number,
  files: FileSummary[],
  source: DiffSource = { kind: "uncommitted" },
): DiffSnapshot {
  return {
    revision,
    source,
    repoRoot: "/repo",
    head: "abc",
    branch: "main",
    base: "abc",
    capturedAt: 0,
    files,
    totals: { files: files.length, additions: files.length, deletions: 0 },
    omittedFiles: 0,
  };
}

export function hunk(id: string, newStart: number, body: string[]): DiffHunk {
  let oldLine = newStart;
  let newLine = newStart;
  const lines: DiffLine[] = body.map((raw) => {
    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === "+") return { kind: "add", newLine: newLine++, text };
    if (marker === "-") return { kind: "del", oldLine: oldLine++, text };
    return { kind: "context", oldLine: oldLine++, newLine: newLine++, text };
  });
  const newLines = lines.filter((line) => line.newLine !== undefined).length;
  const oldLines = lines.filter((line) => line.oldLine !== undefined).length;
  return {
    id,
    header: `@@ -${newStart},${oldLines} +${newStart},${newLines} @@`,
    oldStart: newStart,
    oldLines,
    newStart,
    newLines,
    lines,
  };
}

export function textBody(path: string, hunks: DiffHunk[]): FileBody {
  return {
    kind: "text",
    file: { path, kind: "modified", hunks, additions: 1, deletions: 0 },
  };
}

export class FakeStore implements DiffStore {
  state: DiffStoreState = { kind: "idle" };
  listeners = new Set<(state: DiffStoreState) => void>();
  reasons: RefreshReason[] = [];
  sources: DiffSource[] = [];
  loads: string[] = [];
  bodies = new Map<string, FileBody>();
  contents = new Map<string, string[]>();
  contextLoads: Array<{ path: string; from: number; to: number }> = [];
  holdLoads = false;
  held: Array<{ path: string; revision: number; release(): void }> = [];
  readonly checkpoints: SessionCheckpointProvider | undefined;
  constructor(checkpoints: SessionCheckpointProvider | undefined) {
    this.checkpoints = checkpoints;
  }
  getState(): DiffStoreState {
    return this.state;
  }
  subscribe(listener: (state: DiffStoreState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(state: DiffStoreState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }
  ready(revision: number, files: FileSummary[], source?: DiffSource): void {
    this.emit({ kind: "ready", snapshot: snapshot(revision, files, source), refreshing: false });
  }
  requestRefresh(reason: RefreshReason): void {
    this.reasons.push(reason);
  }
  async refreshNow(): Promise<void> {}
  async loadFile(path: string): Promise<{ revision: number; body: FileBody }> {
    this.loads.push(path);
    const revision = this.state.kind === "ready" ? this.state.snapshot.revision : 0;
    const result = { revision, body: this.bodies.get(path) ?? { kind: "gone" as const } };
    if (!this.holdLoads) return result;
    return new Promise((resolve) => {
      this.held.push({
        path,
        revision,
        release: () => {
          resolve(result);
        },
      });
    });
  }
  loadContext(
    path: string,
    from: number,
    to: number,
  ): Promise<{ revision: number; excerpt: FileExcerpt }> {
    this.contextLoads.push({ path, from, to });
    const revision = this.state.kind === "ready" ? this.state.snapshot.revision : 0;
    const lines = this.contents.get(path);
    if (!lines)
      return Promise.resolve({ revision, excerpt: { kind: "unavailable", reason: "no contents" } });
    return Promise.resolve({
      revision,
      excerpt: { kind: "lines", from, lines: lines.slice(from - 1, to) },
    });
  }
  setSource(source: DiffSource): void {
    this.sources.push(source);
    const state = this.state;
    if (state.kind !== "ready") return;
    this.ready(state.snapshot.revision + 1, state.snapshot.files, source);
  }
  setVisible(): void {}
  dispose(): void {
    this.listeners.clear();
  }
}

export type HarnessOptions = {
  mode?: ExtensionContext["mode"];
  turns?: TurnCheckpointInfo[];
  readRecords?: RecordsReader;
  scratchDir?: string;
  changeTimes?: Map<string, number | null>;
  editorText?: string;
  notesIo?: PrefsIo;
  renderFileBody?: FileBodyRenderer;
  clipboardError?: string;
  noClipboard?: boolean;
  readComments?: CommentReader;
  sessionId?: string;
};

export function renderPlain(diffFile: { hunks: DiffHunk[] }): string[] {
  return diffFile.hunks.flatMap((entry) => [
    entry.header,
    ...entry.lines.map((line) => `${line.newLine ?? "-"}|${line.text}`),
  ]);
}

export type DiffPaneProbe = ReturnType<typeof registerDiffPane>;

export async function loadDiffPane(
  deps: DiffPaneDependencies,
): Promise<{ probe: DiffPaneProbe; fixture: LoadedFixtureExtension }> {
  let registered: DiffPaneProbe | undefined;
  const fixture = await loadFixtureExtension((api) => {
    registered = registerDiffPane(api, deps);
  });
  assert.ok(registered, "the diff pane registers");
  return { probe: registered, fixture };
}

export function noticeCommandContext(
  cwd: string,
  notices: string[],
  mode: ExtensionContext["mode"] = "tui",
): ExtensionCommandContext {
  return makeExtensionCommandContext({
    mode,
    hasUI: true,
    cwd,
    ui: makeExtensionUIContext({
      notify: (message) => {
        notices.push(message);
      },
    }),
  });
}

export type DefaultStatusOptions = Pick<
  DiffPaneDependencies,
  "readDefaultStatus" | "writeDefaultStatus" | "onDefaultStatusChange"
> & { defaultStatus?: DiffPaneDefault };

function readDefaultStatusFrom(
  options: DefaultStatusOptions,
): DiffPaneDependencies["readDefaultStatus"] {
  if (options.readDefaultStatus) return options.readDefaultStatus;
  const status = options.defaultStatus;
  if (status === undefined) return undefined;
  return () => Promise.resolve(status);
}

export function defaultStatusDependencies(
  options: DefaultStatusOptions,
): Partial<DiffPaneDependencies> {
  const dependencies: Partial<DiffPaneDependencies> = {};
  const readDefaultStatus = readDefaultStatusFrom(options);
  if (readDefaultStatus) dependencies.readDefaultStatus = readDefaultStatus;
  if (options.writeDefaultStatus) dependencies.writeDefaultStatus = options.writeDefaultStatus;
  if (options.onDefaultStatusChange) {
    dependencies.onDefaultStatusChange = options.onDefaultStatusChange;
  }
  return dependencies;
}

export function paneCommandContext(
  mode: ExtensionContext["mode"],
  notices: string[],
): ExtensionCommandContext {
  return makeExtensionCommandContext({
    mode,
    hasUI: mode !== "print",
    cwd: "/repo",
    ui: makeExtensionUIContext({
      notify: (message) => {
        notices.push(message);
      },
    }),
  });
}

function harnessContext(
  options: HarnessOptions,
  notices: string[],
  editor: { text: string; sets: number },
): ExtensionCommandContext {
  return makeExtensionCommandContext({
    mode: options.mode ?? "tui",
    hasUI: true,
    cwd: "/repo",
    ui: makeExtensionUIContext({
      notify: (message) => {
        notices.push(message);
      },
      getEditorText: () => editor.text,
      setEditorText: (text) => {
        editor.text = text;
        editor.sets += 1;
      },
    }),
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => options.sessionId ?? "session-1",
    }),
  });
}

function chatTui(): FakeTui {
  const transcript = new ScrollView(new Container(), { follow: "end", primary: true });
  const dock = new VStack([{ component: new Lines(["editor"]), shrink: 1, minSize: 3 }]);
  const root = new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);
  return new FakeTui(root);
}

function clipboard(options: HarnessOptions, copied: string[]): Partial<DiffPaneDependencies> {
  if (options.noClipboard) return {};
  return {
    copyText: (text) => {
      if (options.clipboardError) return Promise.reject(new Error(options.clipboardError));
      copied.push(text);
      return Promise.resolve();
    },
  };
}

function optionalReaders(options: HarnessOptions): Partial<DiffPaneDependencies> {
  const readers: Partial<DiffPaneDependencies> = {};
  if (options.readRecords) readers.readRecords = options.readRecords;
  if (options.readComments) readers.readComments = options.readComments;
  if (options.notesIo) readers.notesIo = options.notesIo;
  return readers;
}

function harnessDependencies(
  options: HarnessOptions,
  world: { stores: FakeStore[]; clock: FakeClock; tui: FakeTui; copied: string[] },
): DiffPaneDependencies {
  return {
    createStore: (_cwd, checkpoints) => {
      const store = new FakeStore(checkpoints);
      world.stores.push(store);
      return store;
    },
    clock: world.clock,
    prefsIo: { read: () => Promise.resolve(undefined), write: async () => {} },
    agentDir: () => "/agent",
    probe: () => world.tui,
    styler: () => plainPaneStyler,
    renderFileBody: options.renderFileBody ?? renderPlain,
    listTurns: () => options.turns ?? [],
    scratchDir: () => options.scratchDir,
    fileChangedAt: (path) => {
      const relative = path.startsWith("/repo/") ? path.slice("/repo/".length) : path;
      return Promise.resolve(options.changeTimes?.get(relative) ?? null);
    },
    notesFile: () => "/scratch/diff-notes/session.json",
    ...clipboard(options, world.copied),
    ...optionalReaders(options),
  };
}

export async function harness(options: HarnessOptions = {}) {
  const notices: string[] = [];
  const stores: FakeStore[] = [];
  const copied: string[] = [];
  const clock = new FakeClock();
  const editor = { text: options.editorText ?? "", sets: 0 };
  const tui = chatTui();
  const ctx = harnessContext(options, notices, editor);
  const deps = harnessDependencies(options, { stores, clock, tui, copied });
  const { probe, fixture } = await loadDiffPane(deps);
  const fakePi = fixture.pi;
  const fire = async (event: string, payload: RuntimeValue = {}) => {
    await fixture.emit(event, payload, ctx);
  };
  const run = async (args = "") => {
    await fixture.command("diff").handler(args, ctx);
  };
  const store = (): FakeStore => {
    const value = stores[0];
    assert.ok(value, "a store exists");
    return value;
  };
  const view = () => {
    const value = probe.session()?.view;
    assert.ok(value, "a view exists");
    return value;
  };
  const header = () => view().renderHeader(150, true).join("\n");
  const body = () => view().renderBody(150, true).join("\n");
  return {
    fire,
    run,
    fakePi,
    ctx,
    tui,
    clock,
    stores,
    store,
    view,
    header,
    body,
    notices,
    editor,
    probe,
    copied,
  };
}

export async function until(condition: () => boolean, label = "condition"): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

export async function flush(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export type DiffHarness = Awaited<ReturnType<typeof harness>>;
