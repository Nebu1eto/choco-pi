import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  ScrollView,
  VStack,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import {
  DIFF_PANE_WRAP_KEY,
  onAgentPreferenceChange,
  parseDiffPaneWrap,
  readAgentPreferencesAsync,
  writeAgentPreferenceIfChanged,
  type DiffPaneWrap,
} from "../profile/extensions/lib/agent-preferences.ts";
import { DIFF_SUBCOMMANDS, parseDiffCommand } from "../profile/extensions/diff/ui/command.ts";
import {
  registerDiffPane,
  type DiffPaneDependencies,
} from "../profile/extensions/diff/ui/controller.ts";
import { plainPaneStyler } from "../profile/extensions/diff/ui/format.ts";
import { prefsPath } from "../profile/extensions/diff/ui/prefs.ts";
import type {
  DiffSnapshot,
  DiffStore,
  DiffStoreState,
  FileBody,
  FileSummary,
} from "../profile/extensions/lib/changes/git/model.ts";
import {
  DISPLAY_SCAN_UNITS,
  renderDiffFile,
  renderDiffFileHunks,
  type DiffStyler,
} from "../profile/extensions/lib/changes/render/diff-render.ts";
import type { DiffFile, DiffHunk, DiffWrapMode } from "../profile/extensions/lib/changes/types.ts";
import {
  bodyBlock,
  type BodyAnnotation,
} from "../profile/extensions/lib/changes/view/body-block.ts";
import {
  ChangesView,
  renderUnifiedBody,
  type PaneActions,
} from "../profile/extensions/lib/changes/view/changes-view.ts";
import { PANE_KEYS, actionFor } from "../profile/extensions/lib/changes/view/keys.ts";
import { renderUnifiedHunks } from "../profile/extensions/lib/changes/view/changes-view-state.ts";
import type { PaneScroller } from "../profile/extensions/lib/changes/view/surface.ts";
import {
  reinterpretHostValue,
  type RuntimeValue,
} from "../profile/extensions/lib/runtime-values.ts";
import { FakeClock, FakeTui } from "./diff-actions-fakes.ts";

const ANSI_REGEX = new RegExp(String.raw`\u001b\[[\d;]*m`, "g");

function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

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

const plainStyler: DiffStyler = {
  fg: (_color, text) => text,
  inverse: (text) => `«${text}»`,
};

const ansiStyler: DiffStyler = {
  fg: (color, text) => {
    const code =
      color === "toolDiffAdded"
        ? "\u001b[38;2;120;220;140m"
        : color === "toolDiffRemoved"
          ? "\u001b[38;2;240;120;120m"
          : "\u001b[38;2;180;180;180m";
    return `${code}${text}\u001b[39m`;
  },
  inverse: (text) => `\u001b[7m${text}\u001b[27m`,
  bg: (color, text) => `${ansiStyler.getBgAnsi?.(color) ?? ""}${text}\u001b[49m`,
  getFgAnsi: (color) =>
    color === "toolDiffAdded"
      ? "\u001b[38;2;120;220;140m"
      : color === "toolDiffRemoved"
        ? "\u001b[38;2;240;120;120m"
        : "\u001b[38;2;180;180;180m",
  getBgAnsi: (color) =>
    color === "toolSuccessBg" ? "\u001b[48;2;20;40;20m" : "\u001b[48;2;50;20;20m",
  getColorMode: () => "truecolor",
};

function makeFile(lines: DiffHunk["lines"]): DiffFile {
  return {
    path: "docs/spec.md",
    kind: "modified",
    additions: lines.filter((line) => line.kind === "add").length,
    deletions: lines.filter((line) => line.kind === "del").length,
    hunks: [
      {
        id: "h1",
        header: "@@ -1,3 +1,4 @@",
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 4,
        lines,
      },
    ],
  };
}

function staticView(file: DiffFile, wrap: () => DiffWrapMode, onToggleWrap?: () => void) {
  const summary: FileSummary = {
    path: file.path,
    status: "modified",
    additions: file.additions,
    deletions: file.deletions,
    binary: false,
    staged: false,
    unstaged: true,
  };
  const body: FileBody = { kind: "text", file };
  const snapshot: DiffSnapshot = {
    revision: 1,
    repoRoot: "/repo",
    branch: "main",
    head: "abc",
    base: "c0ffee",
    capturedAt: 0,
    source: { kind: "session" },
    files: [summary],
    omittedFiles: 0,
    totals: { files: 1, additions: file.additions, deletions: file.deletions },
  };
  const state: DiffStoreState = { kind: "ready", snapshot, refreshing: false };
  let renders = 0;
  const actions: PaneActions = {
    unfocus: () => {},
    close: () => {},
    resizeBy: () => {},
    refresh: () => {},
    requestRender: () => {
      renders += 1;
    },
    isToggleKey: () => false,
    isFocusKey: () => false,
  };
  if (onToggleWrap) actions.toggleWrap = onToggleWrap;
  const styler = {
    ...plainPaneStyler,
    inverse: (text: string) => `«${text}»`,
  };
  const view = new ChangesView({
    store: {
      loadFile: async () => ({ revision: 1, body }),
      peekFile: () => ({ revision: 1, body }),
    },
    styler,
    actions,
    renderFileBody: renderUnifiedBody,
    cursor: "line",
    hunkStops: true,
    freeSelection: true,
    keyHint: "",
    helpLines: [],
    wrap,
  });
  view.setState(state);
  view.expand(file.path);
  return { view, renders: () => renders };
}

test("unified soft-wrap wraps overflowing lines with aligned blank-number continuations", () => {
  const longText =
    "The client authenticates either with HTTP Basic authentication or with client_id and client_secret in the form body.";
  const file = makeFile([
    { kind: "context", oldLine: 1, newLine: 1, text: "short" },
    { kind: "add", newLine: 2, text: longText },
    { kind: "context", oldLine: 2, newLine: 3, text: "tail" },
  ]);

  const ellipsisLines = renderDiffFile(
    file,
    {
      mode: "unified",
      width: 44,
      wrap: "ellipsis",
      highlight: (code) => code.split("\n"),
      fold: () => false,
    },
    plainStyler,
  );
  assert.equal(ellipsisLines.length, 5);
  assert.ok(stripAnsi(ellipsisLines[3] ?? "").endsWith("…"));

  const hunks = renderDiffFileHunks(
    file,
    {
      mode: "unified",
      width: 44,
      wrap: "soft-wrap",
      highlight: (code) => code.split("\n"),
      fold: () => false,
    },
    plainStyler,
  );
  const hunk = hunks[0];
  assert.ok(hunk);
  assert.ok(hunk.lineSpans);
  assert.deepEqual(hunk.lineSpans[0], { start: 1, end: 2 });
  assert.ok((hunk.lineSpans[1]?.end ?? 0) - (hunk.lineSpans[1]?.start ?? 0) >= 3);
  assert.equal(hunk.lineSpans[2]?.start, hunk.lineSpans[1]?.end);
  assert.equal(hunk.lineSpans[2]?.end, hunk.lines.length);

  const wrappedRows = hunk.lines.slice(hunk.lineSpans[1].start, hunk.lineSpans[1].end);
  assert.match(wrappedRows[0] ?? "", /^  2 │ \+ /);
  for (const row of wrappedRows.slice(1)) {
    assert.match(row, /^    │   \S/u);
  }
  const joined = wrappedRows.map((row) => row.replace(/^.{3} │ [ +] /, "")).join(" ");
  assert.equal(joined, longText);
  for (const row of hunk.lines) {
    assert.ok(visibleWidth(row) <= 44, `row exceeded width: ${row}`);
  }
});

test("soft-wrap preserves ANSI line backgrounds and intraline emphasis without bleeding into padding", () => {
  const file = makeFile([
    {
      kind: "del",
      oldLine: 10,
      text: "const endpoint = https://example.invalid/v1/alpha/token_value_that_is_very_long_indeed;",
    },
    {
      kind: "add",
      newLine: 10,
      text: "const endpoint = https://example.invalid/v2/beta/token_value_that_is_very_long_indeed;",
    },
  ]);
  const hunks = renderDiffFileHunks(
    file,
    {
      mode: "unified",
      width: 42,
      wrap: "soft-wrap",
      highlight: (code) =>
        code.split("\n").map((line) => `\u001b[38;2;200;220;255m${line}\u001b[39m`),
      fold: () => false,
    },
    ansiStyler,
  );
  const hunk = hunks[0];
  assert.ok(hunk?.lineSpans);
  const addRows = hunk.lines.slice(hunk.lineSpans[1].start, hunk.lineSpans[1].end);
  assert.ok(addRows.length >= 2);
  const normalBg = ansiStyler.getBgAnsi?.("toolSuccessBg") ?? "";
  for (const row of addRows) {
    assert.equal(visibleWidth(row), 42);
    assert.ok(row.startsWith(normalBg));
    assert.ok(row.endsWith("\u001b[49m"));
    assert.ok(!row.includes("\u001b[0m"));
  }
  const plainAdded = addRows.map((row) => stripAnsi(row).slice(10).trimEnd()).join("");
  assert.ok(plainAdded.includes("v2/beta"));
  assert.ok(plainAdded.includes("indeed;"));
});

test("soft-wrap handles CJK, unbreakable tokens, tiny widths, and caps lines over DISPLAY_SCAN_UNITS", () => {
  const cjk = "한글테스트문장이충분히길어서여러줄로나뉘어야합니다";
  const huge = "x".repeat(DISPLAY_SCAN_UNITS + 200);
  const file = makeFile([
    { kind: "add", newLine: 1, text: cjk },
    { kind: "add", newLine: 2, text: huge },
  ]);
  const hunks = renderDiffFileHunks(
    file,
    {
      mode: "unified",
      width: 24,
      wrap: "soft-wrap",
      highlight: (code) => code.split("\n"),
      fold: () => false,
    },
    plainStyler,
  );
  const hunk = hunks[0];
  assert.ok(hunk?.lineSpans);
  const cjkRows = hunk.lines.slice(hunk.lineSpans[0].start, hunk.lineSpans[0].end);
  assert.ok(cjkRows.length >= 3);
  for (const row of cjkRows) assert.ok(visibleWidth(row) <= 24);
  const hugeRows = hunk.lines.slice(hunk.lineSpans[1].start, hunk.lineSpans[1].end);
  assert.ok(hugeRows.at(-1)?.endsWith("…"));

  const tiny = renderDiffFile(
    file,
    {
      mode: "unified",
      width: 8,
      wrap: "soft-wrap",
      highlight: (code) => code.split("\n"),
      fold: () => false,
    },
    plainStyler,
  );
  for (const row of tiny) assert.ok(visibleWidth(row) <= 8);
});

test("split soft-wrap aligns uneven left and right sides and shares row spans", () => {
  const file = makeFile([
    { kind: "del", oldLine: 1, text: "short old" },
    {
      kind: "add",
      newLine: 1,
      text: "a much longer replacement line that definitely wraps across multiple rows in split mode",
    },
  ]);
  const hunks = renderDiffFileHunks(
    file,
    {
      mode: "split",
      width: 96,
      wrap: "soft-wrap",
      highlight: (code) => code.split("\n"),
      fold: () => false,
    },
    plainStyler,
  );
  const hunk = hunks[0];
  assert.ok(hunk?.lineSpans);
  assert.deepEqual(hunk.lineSpans[0], hunk.lineSpans[1]);
  assert.ok((hunk.lineSpans[1]?.end ?? 0) - (hunk.lineSpans[1]?.start ?? 0) >= 2);
  for (const row of hunk.lines.slice(1)) {
    assert.ok(row.includes(" │ "));
    assert.ok(visibleWidth(row) <= 96);
  }
});

test("bodyBlock places afterLine annotations after the final wrapped visual row", () => {
  const file = makeFile([
    {
      kind: "add",
      newLine: 1,
      text: "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi",
    },
    { kind: "context", oldLine: 1, newLine: 2, text: "after" },
  ]);
  const rows = renderUnifiedHunks(file, 38, plainPaneStyler, {
    mode: "unified",
    wrap: "soft-wrap",
    fold: () => false,
    foldReason: () => undefined,
  });
  const annotations: BodyAnnotation[] = [
    { hunkId: "h1", place: { afterLine: 0 }, lines: ["  COMMENT"] },
  ];
  const block = bodyBlock({
    hunks: file.hunks,
    rows,
    width: 40,
    styler: plainStyler,
    annotations,
  });
  const span0 = block.rowSpanOfLine("h1", 0);
  const span1 = block.rowSpanOfLine("h1", 1);
  assert.ok(span0 && span1);
  assert.ok(span0.end - span0.start >= 2);
  assert.equal(block.rowOfLine("h1", 0), span0.start);
  assert.equal(block.annotationRows[0], span0.end);
  assert.equal(block.lines[block.annotationRows[0]], "  COMMENT");
  assert.equal(span1.start, span0.end + 1);
});

test("ChangesView inverts, clicks, drags, and scrolls across all wrapped rows of a line", () => {
  let mode: DiffWrapMode = "soft-wrap";
  let toggles = 0;
  const file = makeFile([
    { kind: "context", oldLine: 1, newLine: 1, text: "first" },
    {
      kind: "add",
      newLine: 2,
      text: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen",
    },
    { kind: "context", oldLine: 2, newLine: 3, text: "last" },
  ]);
  const { view } = staticView(
    file,
    () => mode,
    () => {
      toggles += 1;
      mode = mode === "soft-wrap" ? "ellipsis" : "soft-wrap";
      view.invalidate();
      view.revealSelection();
    },
  );
  let scrollTop = 0;
  const scroller: PaneScroller = {
    top: () => scrollTop,
    viewportHeight: () => 5,
    scrollTo: (row) => {
      scrollTop = Math.max(0, row);
    },
    scrollBy: (delta) => {
      scrollTop = Math.max(0, scrollTop + delta);
    },
  };
  view.attachScroller(scroller);
  view.renderBody(42, true);
  view.setCursor({ path: file.path, hunkId: "h1", lineIndex: 1 });
  const wrappedBody = view.renderBody(42, true);
  const invertedIndices = wrappedBody
    .map((row, index) => (row.includes("«") ? index : -1))
    .filter((index) => index >= 0);
  assert.ok(invertedIndices.length >= 3);
  const firstWrappedRow = invertedIndices[0];
  const lastWrappedRow = invertedIndices.at(-1);
  assert.ok(firstWrappedRow !== undefined && lastWrappedRow !== undefined);
  assert.ok(lastWrappedRow < scrollTop + 5);

  view.setCursor({ path: file.path, hunkId: "h1", lineIndex: 0 });
  view.renderBody(42, true);
  assert.equal(view.pointer({ kind: "press", row: lastWrappedRow, extend: false }), true);
  assert.equal(view.cursorLine, 1);
  assert.equal(view.pointer({ kind: "drag", row: lastWrappedRow + 1 }), true);
  assert.equal(view.cursorLine, 2);
  assert.equal(view.anchorLine, 1);

  assert.equal(actionFor(PANE_KEYS, "w"), "toggleWrap");
  view.handleKey("w");
  assert.equal(toggles, 1);
  assert.equal(mode, "ellipsis");
  const ellipsisBody = view.renderBody(42, true);
  assert.ok(ellipsisBody.length < wrappedBody.length);
});

test("parseDiffCommand and DIFF_SUBCOMMANDS support wrap ellipsis and wrap soft-wrap", () => {
  assert.deepEqual(parseDiffCommand("wrap"), { kind: "wrap", mode: undefined });
  assert.deepEqual(parseDiffCommand("wrap ellipsis"), { kind: "wrap", mode: "ellipsis" });
  assert.deepEqual(parseDiffCommand("wrap soft-wrap"), { kind: "wrap", mode: "soft-wrap" });
  assert.equal(parseDiffCommand("wrap hard").kind, "invalid");
  assert.equal(parseDiffCommand("wrap soft-wrap extra").kind, "invalid");
  const values: string[] = DIFF_SUBCOMMANDS.map((item) => item.value);
  assert.ok(values.includes("wrap ellipsis"));
  assert.ok(values.includes("wrap soft-wrap"));
});

test("controller /diff wrap, w key, live preference changes, and startup persistence work end to end", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "diff-wrap-ctrl-"));
  try {
    const longLine =
      "The client authenticates either with HTTP Basic authentication or with client_id and client_secret in the form body.";
    const diffFile = makeFile([{ kind: "add", newLine: 1, text: longLine }]);
    const summary: FileSummary = {
      path: diffFile.path,
      status: "added",
      additions: 1,
      deletions: 0,
      binary: false,
      staged: false,
      unstaged: true,
    };
    const snapshot: DiffSnapshot = {
      revision: 1,
      repoRoot: "/repo",
      branch: "main",
      head: "abc",
      base: "c0ffee",
      capturedAt: 0,
      source: { kind: "session" },
      files: [summary],
      omittedFiles: 0,
      totals: { files: 1, additions: 1, deletions: 0 },
    };
    const storeState: DiffStoreState = { kind: "ready", snapshot, refreshing: false };
    const fakeStore: DiffStore & {
      peekFile: () => { revision: number; body: FileBody };
    } = {
      getState: () => storeState,
      subscribe: () => () => {},
      setVisible: () => {},
      setSource: () => {},
      requestRefresh: () => {},
      refreshNow: async () => {},
      loadFile: async () => ({ revision: 1, body: { kind: "text", file: diffFile } }),
      loadContext: async () => ({
        revision: 1,
        excerpt: { kind: "unavailable", reason: "unused" },
      }),
      peekFile: () => ({ revision: 1, body: { kind: "text", file: diffFile } }),
      dispose: () => {},
    };
    const clock = new FakeClock();
    const transcript = new ScrollView(new Container(), { follow: "end", primary: true });
    const dock = new VStack([{ component: new Lines(["editor"]), shrink: 1, minSize: 3 }]);
    const root = new VStack([
      { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
    ]);
    const tui = new FakeTui(root);
    const commands = new Map<string, Omit<RegisteredCommand, "name">>();
    const handlers = new Map<
      string,
      Array<(event: RuntimeValue, ctx: ExtensionContext) => RuntimeValue>
    >();
    const pi = reinterpretHostValue<ExtensionAPI>({
      on: (name: string, fn: (event: RuntimeValue, ctx: ExtensionContext) => RuntimeValue) => {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
      },
      events: { on: () => () => {}, emit: () => {} },
      registerCommand: (name: string, command: Omit<RegisteredCommand, "name">) => {
        commands.set(name, command);
      },
      registerShortcut: () => {},
    });
    const notices: Array<{ text: string; level: string }> = [];
    const ctx = reinterpretHostValue<ExtensionCommandContext>({
      mode: "tui",
      cwd: "/repo",
      ui: {
        theme: plainPaneStyler,
        notify: (text: string, level = "info") => notices.push({ text, level }),
        getEditorText: () => "",
        setEditorText: () => {},
      },
      sessionManager: {
        getSessionId: () => "sess-1",
        getEntries: () => [],
        getBranch: () => [],
      },
    });
    const savedPrefs = new Map<string, string>([
      [prefsPath(agentDir), JSON.stringify({ version: 1, width: 46 })],
    ]);
    const deps: DiffPaneDependencies = {
      createStore: () => fakeStore,
      clock,
      prefsIo: {
        read: async (filePath) => savedPrefs.get(filePath),
        write: async (filePath, contents) => {
          savedPrefs.set(filePath, contents);
        },
      },
      agentDir: () => agentDir,
      probe: () => tui,
      styler: () => plainPaneStyler,
      readDefaultStatus: async () => "off",
      readWrapMode: async () => (await readAgentPreferencesAsync(agentDir)).diffPaneWrap,
      writeWrapMode: async (mode: DiffPaneWrap) => {
        await writeAgentPreferenceIfChanged(DIFF_PANE_WRAP_KEY, mode, agentDir);
      },
      onWrapModeChange: (listener) =>
        onAgentPreferenceChange((change) => {
          if (change.key !== DIFF_PANE_WRAP_KEY) return;
          const parsed = parseDiffPaneWrap(change.value);
          if (parsed !== undefined) listener(parsed);
        }),
    };
    const probe = registerDiffPane(pi, deps);
    const fire = async (event: string, payload: RuntimeValue) => {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    };
    const run = async (args: string) => {
      const cmd = commands.get("diff");
      assert.ok(cmd);
      await cmd.handler(args, ctx);
    };

    await fire("session_start", { reason: "startup" });
    await run("open");
    const session = probe.session();
    assert.ok(session?.host);
    assert.ok(session?.view);
    assert.equal(session.wrapMode, "ellipsis");
    session.view.expand(diffFile.path);
    const ellipsisRows = session.view.renderBody(44, true);
    assert.ok(ellipsisRows.some((row) => row.includes("…")));

    await run("wrap soft-wrap");
    assert.equal(session.wrapMode, "soft-wrap");
    assert.equal((await readAgentPreferencesAsync(agentDir)).diffPaneWrap, "soft-wrap");
    const softWrapRows = session.view.renderBody(44, true);
    assert.ok(softWrapRows.length > ellipsisRows.length);
    assert.ok(!softWrapRows.slice(2).some((row) => row.includes("…")));

    session.view.handleKey("w");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(session.wrapMode, "ellipsis");
    assert.equal((await readAgentPreferencesAsync(agentDir)).diffPaneWrap, "ellipsis");

    await writeAgentPreferenceIfChanged(DIFF_PANE_WRAP_KEY, "soft-wrap", agentDir);
    assert.equal(session.wrapMode, "soft-wrap");
    assert.ok(session.view.renderBody(44, true).length > ellipsisRows.length);

    await fire("session_shutdown", { reason: "new" });
    await fire("session_start", { reason: "new" });
    assert.equal(probe.session()?.wrapMode, "soft-wrap");
    await fire("session_shutdown", { reason: "quit" });
    assert.ok(notices.length >= 0);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
