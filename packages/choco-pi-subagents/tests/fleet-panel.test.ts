import assert from "node:assert/strict";
import test, { after } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createInteractiveTuiReference } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js";
import { AgentManager } from "../src/agent-manager.ts";
import type { AgentRecord, WidgetMode } from "../src/types.ts";
import type { AgentActivity, Theme } from "../src/ui/agent-widget.ts";
import { FleetPanel, type FleetPanelUICtx } from "../src/ui/fleet-panel.ts";
import type { ShellSectionProvider, ShellSectionRow } from "../src/ui/shell-section-contract.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { abortReasonRejection } from "../src/abortable.ts";
import { makeAgentRecord } from "./fixtures/agents.ts";
import { hostTui } from "./fixtures/tui.ts";
import { makeTerminal } from "../../../tests/helpers/host-fixtures.ts";
import { createModellessSession } from "./sdk-fixture.ts";

initTheme("dark", false);

const sharedSession = await createModellessSession();
after(() => {
  sharedSession.dispose();
});

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const ESC = "\x1b";

const theme: Theme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};
const styledTheme: Theme = {
  fg: (color, text) => `<${color}>${text}</${color}>`,
  bold: (text) => `<bold>${text}</bold>`,
};
const ANSI_DIM = "\u001b[2m";
const ANSI_FOREGROUND_RESET = "\u001b[39m";
const ansiTheme: Theme = {
  fg: (_color, text) => `${ANSI_DIM}${text}${ANSI_FOREGROUND_RESET}`,
  bold: (text) => text,
};

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let started = 0;
function agent(id: string, description = id, options: Partial<AgentRecord> = {}): AgentRecord {
  started++;
  return makeAgentRecord({
    id,
    type: "implementer",
    handle: id,
    description,
    status: "running",
    toolUses: 0,
    startedAt: started,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    session: sharedSession,
    ...options,
  });
}

function shell(id: string, options: Partial<ShellSectionRow> = {}): ShellSectionRow {
  return {
    shellId: id,
    label: options.label ?? id,
    state: "running",
    startedAt: Date.now() - 1_000,
    command: `run ${id}`,
    cwd: "/tmp",
    ...options,
  };
}

class ProviderFixture implements ShellSectionProvider {
  current: ShellSectionRow[] = [];
  listeners = new Set<() => void>();
  stopCalls: string[] = [];
  openCalls: string[] = [];
  stopResult: (id: string) => Promise<void> = async () => {};
  viewerResult: Promise<void> = Promise.resolve();
  closer: (() => void) | undefined;

  rows(): readonly ShellSectionRow[] {
    return this.current;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stop(id: string): Promise<void> {
    this.stopCalls.push(id);
    return this.stopResult(id);
  }

  openViewer(
    id: string,
    _ui: FleetPanelUICtx,
    onOpened: (close: () => void) => void,
  ): Promise<void> {
    this.openCalls.push(id);
    this.closer = () => {};
    onOpened(this.closer);
    return this.viewerResult;
  }

  changed(): void {
    for (const listener of this.listeners) listener();
  }
}

interface MountOptions {
  records?: AgentRecord[];
  shells?: ShellSectionRow[];
  activity?: Map<string, AgentActivity>;
  mode?: WidgetMode;
  renderTheme?: Theme;
  width?: number;
  focusedComponent?: Component;
  overlay?: boolean;
  editorText?: string;
  openSideConversation?: boolean;
}

interface PanelComponent {
  render(width: number): string[];
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}

type PanelInputHandler = (data: string) => { consume?: boolean } | undefined;

interface PanelSurface {
  component?: PanelComponent;
  handler?: PanelInputHandler;
  statuses: Array<string | undefined>;
  notices: Array<{ message: string; type?: "info" | "warning" | "error" }>;
}

function fleetManager(records: AgentRecord[]): AgentManager {
  const running = () => records.filter((record) => record.status === "running").length;
  const manager = new AgentManager();
  manager.listAgents = () => records.toReversed();
  manager.getScheduledActiveCount = running;
  manager.getActiveCount = running;
  manager.getMaxConcurrent = () => 8;
  return manager;
}

function surfaceUi(options: MountOptions, surface: PanelSurface): FleetPanelUICtx {
  const tui = hostTui(
    [],
    options.focusedComponent ?? null,
    makeTerminal({ columns: options.width ?? 120 }),
  );
  tui.hasOverlay = () => options.overlay === true;
  const reference = createInteractiveTuiReference(() => tui);
  return {
    setStatus(_key, value) {
      surface.statuses.push(value);
    },
    setWidget(_key, factory) {
      surface.component = factory?.(reference, options.renderTheme ?? theme);
    },
    onTerminalInput(next) {
      surface.handler = next;
      return () => {
        surface.handler = undefined;
      };
    },
    getEditorText: () => options.editorText ?? "",
    notify(message, type) {
      surface.notices.push({ message, type });
    },
    custom<T>(): Promise<T> {
      return Promise.reject(new Error("no fleet panel test opens a custom viewer"));
    },
  };
}

function clickAt(
  y: number,
  width: number,
  clickCount: number,
  type: "click" | "press",
): TuiMouseEvent {
  return {
    type,
    button: "left",
    x: 4,
    y,
    screenX: 4,
    screenY: y,
    width,
    height: 12,
    shift: false,
    alt: false,
    ctrl: false,
    clickCount,
  };
}

function mount(options: MountOptions = {}) {
  const records = options.records ?? [];
  const width = options.width ?? 120;
  const provider = new ProviderFixture();
  provider.current = options.shells ?? [];
  let mode = options.mode ?? "all";
  let widgetModeCalls = 0;
  let focusedId: string | undefined;
  let unfocusCalls = 0;
  const focusCalls: string[] = [];
  const openedBtw: string[] = [];
  const surface: PanelSurface = { statuses: [], notices: [] };
  const panel = new FleetPanel(
    fleetManager(records),
    options.activity ?? new Map<string, AgentActivity>(),
    {
      focusAgent(record) {
        focusedId = record.id;
        focusCalls.push(record.id);
        return true;
      },
      focusedAgentId: () => focusedId,
      unfocusAgent() {
        focusedId = undefined;
        unfocusCalls++;
      },
      openSideConversation(record) {
        openedBtw.push(record.id);
        return options.openSideConversation ?? true;
      },
    },
    {
      widgetMode: () => {
        widgetModeCalls++;
        return mode;
      },
    },
  );
  panel.setUICtx(surfaceUi(options, surface));
  panel.setShellSection(provider);
  panel.update();
  const render = (renderWidth: number) => surface.component?.render(renderWidth) ?? [];
  return {
    panel,
    provider,
    records,
    focusCalls,
    openedBtw,
    notices: surface.notices,
    statuses: surface.statuses,
    press: (key: string) => surface.handler?.(key),
    click(text: string, clickCount = 1, type: "click" | "press" = "click") {
      const y = render(width).findIndex((line) => stripTerminalSequences(line).includes(text));
      assert.ok(y >= 0, `no panel line shows ${text}`);
      return surface.component?.handleMouse?.(clickAt(y, width, clickCount, type));
    },
    lines: (renderWidth = width) => render(renderWidth),
    text: (renderWidth = width) => render(renderWidth).join("\n"),
    focused: () => focusedId,
    unfocusCalls: () => unfocusCalls,
    widgetModeCalls: () => widgetModeCalls,
    setMode(next: WidgetMode) {
      mode = next;
      panel.update();
    },
  };
}

test("custom editors retain arrow navigation", () => {
  const customEditor = {
    getText() {},
    setText() {},
    handleInput() {},
    render: () => [],
    invalidate() {},
  };
  const view = mount({ records: [agent("a1")], focusedComponent: customEditor });
  try {
    assert.deepEqual(view.press(DOWN), { consume: true });
    view.press(DOWN);
    assert.equal(view.focused(), "a1");
  } finally {
    view.panel.dispose();
  }
});

test("focused agent row omits the redundant focused badge text", () => {
  const view = mount({ records: [agent("a1")] });
  try {
    view.press(DOWN);
    const rendered = view.text();
    assert.ok(rendered.includes("a1"), "focused-row name is still rendered");
    assert.ok(
      !rendered.includes("focused"),
      "focused row shows no literal 'focused' badge (cursor already carries focus)",
    );
  } finally {
    view.panel.dispose();
  }
});

test("non-editor overlays retain arrow keys", () => {
  const view = mount({
    records: [agent("a1")],
    focusedComponent: { handleInput() {}, render: () => [], invalidate() {} },
  });
  try {
    assert.equal(view.press(DOWN), undefined);
    assert.equal(view.panel.isActive(), false);
  } finally {
    view.panel.dispose();
  }
});

test("a menu in place of the editor keeps every key through Pi's TUI reference", () => {
  const view = mount({
    records: [agent("a1")],
    shells: [shell("s")],
    focusedComponent: { handleInput() {}, render: () => [], invalidate() {} },
  });
  try {
    for (const key of [DOWN, RIGHT, "x", LEFT, UP, "\r", ESC])
      assert.equal(view.press(key), undefined);
    assert.equal(view.panel.isActive(), false);
    assert.equal(view.focused(), undefined);
  } finally {
    view.panel.dispose();
  }
});

test("agent navigation focuses rows and main restores orchestrator without popup", () => {
  const view = mount({ records: [agent("a1"), agent("a2")] });
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.press(DOWN);
    assert.deepEqual(view.focusCalls, ["a1", "a2"]);
    assert.equal(view.focused(), "a2");
    assert.deepEqual(view.press(ESC), { consume: true });
    assert.equal(view.focused(), "a2");
    view.press(DOWN);
    view.press(UP);
    view.press(UP);
    assert.equal(view.focused(), undefined);
    view.press(DOWN);
    assert.deepEqual(view.press("\r"), { consume: true });
    assert.equal(view.focused(), "a1");
  } finally {
    view.panel.dispose();
  }
});

test("roster loss unfocuses and deactivates", () => {
  const view = mount({ records: [agent("a1")] });
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.records.length = 0;
    view.panel.update();
    assert.equal(view.focused(), undefined);
    assert.equal(view.panel.isActive(), false);
    assert.equal(view.unfocusCalls(), 1);
  } finally {
    view.panel.dispose();
  }
});

test("focused agent loss unfocuses while shell rows remain", () => {
  const view = mount({ records: [agent("a1")], shells: [shell("s")] });
  try {
    view.press(DOWN);
    view.press(DOWN);
    assert.equal(view.focused(), "a1");
    view.records.length = 0;
    view.panel.update();
    assert.equal(view.focused(), undefined);
    assert.equal(view.unfocusCalls(), 1);
    assert.match(view.text(), /s/);
  } finally {
    view.panel.dispose();
  }
});

test("btw rows never focus and Enter opens their overlay", () => {
  const view = mount({
    records: [agent("a1"), agent("btw", "side", { sideConversation: true })],
  });
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.press(DOWN);
    assert.equal(view.focused(), undefined);
    assert.match(view.text(), /\[btw\]/);
    view.press("\r");
    assert.deepEqual(view.openedBtw, ["btw"]);
  } finally {
    view.panel.dispose();
  }
});

test("session-less btw Enter reports unavailable session", () => {
  const record = agent("btw", "side", {
    sideConversation: true,
    session: undefined,
    status: "completed",
    completedAt: Date.now(),
  });
  const view = mount({ records: [record], openSideConversation: false });
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.press("\r");
    assert.deepEqual(view.notices, [
      { message: "Agent is completed — no session available.", type: "info" },
    ]);
  } finally {
    view.panel.dispose();
  }
});

test("finished rows obey either linger clock and render sanitized errors", () => {
  const failed = agent("failed", "failed task", {
    status: "error",
    completedAt: Date.now(),
    error: `boom\x1b[31m\n${"x".repeat(100)}`,
  });
  const completed = agent("completed", "completed task", {
    status: "completed",
    completedAt: Date.now(),
  });
  const view = mount({ records: [failed, completed] });
  try {
    view.panel.markFinished(failed.id);
    view.panel.markFinished(completed.id);
    view.panel.update();
    assert.match(view.text(), /failed task error: boom/);
    assert.equal(view.text().includes("\x1b[31m"), false);
    assert.match(view.text(), /completed task/);

    view.panel.onTurnStart();
    assert.match(view.text(), /failed task/);
    assert.match(view.text(), /completed task/);

    view.panel.onTurnStart();
    assert.match(view.text(), /failed task/);

    failed.completedAt = Date.now() - 4_000;
    completed.completedAt = Date.now() - 4_000;
    view.panel.update();
    assert.doesNotMatch(view.text(), /failed task/);
    assert.doesNotMatch(view.text(), /completed task/);
  } finally {
    view.panel.dispose();
  }
});

test("agent rows preserve alias-only and unnamed role labels", () => {
  const parent = agent("parent", "plan", { alias: "alpha" });
  const child = agent("child", "inspect", { alias: "beta", parentAgentId: parent.id });
  const unnamed = agent("unnamed", "review", { parentAgentId: child.id });
  const view = mount({ records: [unnamed, parent, child], renderTheme: styledTheme, width: 400 });
  try {
    const text = view.text();
    assert.match(text, /<bold>@alpha<\/bold>/);
    assert.match(text, /<bold>@beta<\/bold>/);
    assert.doesNotMatch(text, /implementer.*@alpha|@alpha.*implementer/);
    assert.match(text, /Agent/);
    assert.ok(text.indexOf("plan") < text.indexOf("inspect"));
    assert.ok(text.indexOf("inspect") < text.indexOf("review"));
  } finally {
    view.panel.dispose();
  }
});

test("running detail row keeps alias and compact activity stats", () => {
  const record = agent("api", "Find hook", { alias: "explorer-api", toolUses: 5 });
  const activity: AgentActivity = {
    activeTools: new Map(),
    toolUses: 5,
    responseText: "",
    turnCount: 5,
    maxTurns: 10,
    lifetimeUsage: { input: 50_000, output: 8_500, cacheWrite: 0 },
    session: {
      getSessionStats: () => ({
        tokens: { input: 50_000, output: 8_500, cacheWrite: 0 },
        contextUsage: { percent: 9 },
      }),
    },
  };
  const view = mount({
    records: [record],
    activity: new Map([[record.id, activity]]),
    renderTheme: styledTheme,
    width: 400,
  });
  try {
    const text = view.text();
    assert.match(text, /<bold>@explorer-api<\/bold>/);
    assert.match(text, /thinking… · 5 tool uses · 58\.5k \(<dim>9%<\/dim>\)/);
    assert.doesNotMatch(text, /↻|\b(?:token|tokens)\b/);
  } finally {
    view.panel.dispose();
  }
});

test("running detail row keeps the closing paren styled after nested token colors", () => {
  const record = agent("api", "Find hook", {
    alias: "explorer-api",
    toolUses: 3,
    compactionCount: 1,
  });
  const activity: AgentActivity = {
    activeTools: new Map(),
    toolUses: 3,
    responseText: "",
    turnCount: 0,
    lifetimeUsage: { input: 12_000, output: 900, cacheWrite: 0 },
    session: {
      getSessionStats: () => ({
        tokens: { input: 12_000, output: 900, cacheWrite: 0 },
        contextUsage: { percent: 2 },
      }),
    },
  };
  const view = mount({
    records: [record],
    activity: new Map([[record.id, activity]]),
    renderTheme: ansiTheme,
    width: 400,
  });
  try {
    const text = view.text();
    assert.match(text, /12\.9k \(/);
    assert.ok(text.includes(`2%${ANSI_FOREGROUND_RESET}${ANSI_DIM} `));
    assert.ok(text.includes(`⇊1${ANSI_FOREGROUND_RESET}${ANSI_DIM})`));
  } finally {
    view.panel.dispose();
  }
});

test("activation requires empty editor focus and yields to visible overlay", () => {
  const draft = mount({ shells: [shell("s")], editorText: "draft" });
  const overlay = mount({ shells: [shell("s")], overlay: true });
  try {
    assert.equal(draft.press(DOWN), undefined);
    assert.equal(overlay.press(DOWN), undefined);
  } finally {
    draft.panel.dispose();
    overlay.panel.dispose();
  }
});

test("mixed arrows cross agent and shell section boundaries", () => {
  const view = mount({ records: [agent("a")], shells: [shell("s")] });
  try {
    view.press(DOWN);
    view.press(DOWN);
    assert.equal(view.focused(), "a");
    view.press(DOWN);
    assert.equal(view.focused(), undefined);
    assert.match(view.text(), /●.*s/);
    view.press(UP);
    assert.equal(view.focused(), "a");
  } finally {
    view.panel.dispose();
  }
});

test("right and left jump to first shell and agent", () => {
  const view = mount({ records: [agent("a1"), agent("a2")], shells: [shell("s1")] });
  try {
    view.press(DOWN);
    view.press(RIGHT);
    assert.match(view.text(), /●.*s1/);
    view.press(LEFT);
    assert.match(view.text(), /●.*a1/);
    assert.equal(view.focused(), "a1");
  } finally {
    view.panel.dispose();
  }
});

test("shell-only roster reports no agent rows and still navigates", () => {
  const view = mount({ shells: [shell("s")] });
  try {
    assert.equal(view.panel.hasAgentRows(), false);
    assert.match(view.text(), /↓ to manage shells/);
    assert.deepEqual(view.press(DOWN), { consume: true });
    view.press(DOWN);
    assert.match(view.text(), /●.*s/);
  } finally {
    view.panel.dispose();
  }
});

test("fleetView false removes agents but retains shells", () => {
  const view = mount({ records: [agent("a")], shells: [shell("s")] });
  try {
    view.panel.setAgentSectionEnabled(false);
    assert.equal(view.panel.hasAgentRows(), false);
    assert.doesNotMatch(view.text(), / a\b/);
    assert.match(view.text(), /s/);
    assert.equal(view.press(LEFT), undefined);
    assert.deepEqual(view.press(DOWN), { consume: true });
  } finally {
    view.panel.dispose();
  }
});

test("Enter opens shell viewer and yields all keys until close", async () => {
  const view = mount({ shells: [shell("s")] });
  const pending = deferred<void>();
  view.provider.viewerResult = pending.promise;
  try {
    view.press(DOWN);
    view.press(DOWN);
    assert.deepEqual(view.press("\r"), { consume: true });
    assert.deepEqual(view.provider.openCalls, ["s"]);
    assert.equal(view.press("x"), undefined);
    pending.resolve();
    await pending.promise;
    await Promise.resolve();
    assert.deepEqual(view.press("x"), { consume: true });
  } finally {
    view.panel.dispose();
  }
});

test("shell viewer rejection notifies and clears viewer state", async () => {
  const view = mount({ shells: [shell("s")] });
  view.provider.viewerResult = Promise.reject(new Error("Viewer \x1b[31mfailed\n"));
  try {
    view.press(DOWN);
    view.press(DOWN);
    assert.deepEqual(view.press("\r"), { consume: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(view.notices, [{ message: "Viewer failed", type: "error" }]);
    assert.deepEqual(view.press("x"), { consume: true });
  } finally {
    view.panel.dispose();
  }
});

test("non-Error shell viewer rejection uses a safe notification", async () => {
  const view = mount({ shells: [shell("s")] });
  view.provider.viewerResult = abortReasonRejection(AbortSignal.abort("not an Error"));
  try {
    view.press(DOWN);
    view.press(DOWN);
    assert.deepEqual(view.press("\r"), { consume: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(view.notices, [{ message: "Shell viewer failed.", type: "error" }]);
  } finally {
    view.panel.dispose();
  }
});

test("x stops selected shell once and renders pending state", async () => {
  const view = mount({ shells: [shell("nested")] });
  const pending = deferred<void>();
  view.provider.stopResult = () => pending.promise;
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.press("x");
    view.press("x");
    assert.deepEqual(view.provider.stopCalls, ["nested"]);
    assert.match(view.text(), /stopping…/);
    pending.resolve();
    await pending.promise;
    await Promise.resolve();
    assert.doesNotMatch(view.text(), /stopping…/);
  } finally {
    view.panel.dispose();
  }
});

test("stop rejection is sanitized, bounded, rendered, and notified", async () => {
  const view = mount({ shells: [shell("s")] });
  view.provider.stopResult = () =>
    promiseFrom(() => {
      throw new Error(`denied\x1b[31m\n${"e".repeat(100)}`);
    });
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.press("x");
    await Promise.resolve();
    await Promise.resolve();
    assert.match(view.text(), /stop failed: denied/);
    assert.equal(stripTerminalSequences(view.text()).includes("\x1b"), false);
    assert.equal(view.notices.at(-1)?.type, "error");
    assert.ok((view.notices.at(-1)?.message.length ?? 100) <= 60);
  } finally {
    view.panel.dispose();
  }
});

test("settled x is non-destructive", () => {
  const view = mount({ shells: [shell("done", { state: "exited", endedAt: Date.now() })] });
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.press("x");
    assert.deepEqual(view.provider.stopCalls, []);
    assert.deepEqual(view.notices, [
      { message: "Shell already settled; nothing to stop.", type: "info" },
    ]);
  } finally {
    view.panel.dispose();
  }
});

test("shell selection remains keyed across insertion and clamps after removal", () => {
  const view = mount({ shells: [shell("first"), shell("second")] });
  try {
    view.press(DOWN);
    view.press(DOWN);
    view.press(DOWN);
    assert.match(view.text(), /●.*second/);
    view.provider.current.unshift(shell("zero"));
    view.provider.changed();
    assert.match(view.text(), /●.*second/);
    view.provider.current = view.provider.current.filter((row) => row.shellId !== "second");
    view.provider.changed();
    assert.match(view.text(), /●.*first/);
  } finally {
    view.panel.dispose();
  }
});

test("widget modes affect details but never agent membership", () => {
  const foreground = agent("fg", "foreground", { isBackground: false });
  const background = agent("bg", "background", { isBackground: true });
  const view = mount({ records: [foreground, background], mode: "all" });
  try {
    assert.equal(view.lines().filter((line) => line.includes("⎿")).length, 2);
    view.setMode("background");
    assert.equal(view.lines().filter((line) => line.includes("⎿")).length, 1);
    assert.match(view.text(), /foreground/);
    view.setMode("off");
    assert.equal(view.lines().filter((line) => line.includes("⎿")).length, 0);
    assert.match(view.text(), /foreground/);
    assert.match(view.text(), /background/);
  } finally {
    view.panel.dispose();
  }
});

test("rendering reads only the injected widget-mode getter", () => {
  const view = mount({ records: [agent("a")] });
  try {
    assert.equal(view.widgetModeCalls(), 0);
    view.lines();
    assert.ok(view.widgetModeCalls() > 0);
  } finally {
    view.panel.dispose();
  }
});

test("twelve-line budget drops details before compact rows", () => {
  const records = Array.from({ length: 5 }, (_, index) => agent(`a${index}`));
  const shells = Array.from({ length: 3 }, (_, index) => shell(`s${index}`));
  const view = mount({ records, shells, mode: "all" });
  try {
    const lines = view.lines();
    assert.ok(lines.length <= 12);
    assert.equal(
      lines.some((line) => line.includes("⎿")),
      false,
    );
    for (const record of records) assert.match(lines.join("\n"), new RegExp(record.id));
    for (const row of shells) assert.match(lines.join("\n"), new RegExp(row.shellId));
  } finally {
    view.panel.dispose();
  }
});

test("one unref timer ticks while rows exist and stops when roster empties", async () => {
  const view = mount({ shells: [shell("s")] });
  try {
    const before = view.lines().join("\n");
    await new Promise((resolve) => setTimeout(resolve, 120));
    const after = view.lines().join("\n");
    assert.notEqual(after, before, "spinner advances on the shared timer");
    view.provider.current = [];
    view.provider.changed();
    assert.deepEqual(view.lines(), []);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(view.lines(), []);
  } finally {
    view.panel.dispose();
  }
});

test("status line appends the failed-descendant count", () => {
  const view = mount({
    records: [
      agent("lead"),
      agent("worker", "worker", { parentAgentId: "lead", depth: 2, status: "error" }),
      agent("budget", "budget", { parentAgentId: "lead", depth: 2, status: "budget_exceeded" }),
      agent("done", "done", { parentAgentId: "lead", depth: 2, status: "completed" }),
    ],
  });
  try {
    assert.equal(view.statuses.at(-1), "1 scheduled / cap 8 · 2 failed");
  } finally {
    view.panel.dispose();
  }
});

test("a click selects a subagent, a shell or main as the arrow keys do", () => {
  const view = mount({
    records: [agent("a1", "first job"), agent("a2", "second job")],
    shells: [shell("s", { label: "build" })],
  });
  try {
    assert.deepEqual(
      view.click("second job", 1, "press"),
      { handled: true, render: false },
      "the press is taken so that a double click arrives",
    );
    assert.equal(view.focused(), undefined);
    assert.deepEqual(view.click("second job"), { handled: true, render: true });
    assert.equal(view.focused(), "a2", "the clicked subagent is focused");
    view.click("first job");
    assert.equal(view.focused(), "a1");
    view.click("build");
    assert.equal(view.focused(), undefined, "a shell row is not a conversation");
    assert.match(view.text(), /enter output · x stop/, "keys now go to the selected shell");
    assert.deepEqual(view.press("x"), { consume: true });
    assert.deepEqual(view.provider.stopCalls, ["s"]);
    view.click("first job");
    view.click("○ main");
    assert.equal(view.focused(), undefined, "main returns to the orchestrator");
    assert.equal(view.click("esc back"), undefined, "the hint line is not a row");
  } finally {
    view.panel.dispose();
  }
});

test("a double click opens a shell's output; a click with text in the editor leaves the keys to it", async () => {
  const view = mount({ shells: [shell("s", { label: "build" })], editorText: "x marks" });
  const pending = deferred<void>();
  view.provider.viewerResult = pending.promise;
  try {
    view.click("build");
    assert.equal(view.press("x"), undefined, "typing continues: nothing is stopped");
    assert.deepEqual(view.provider.stopCalls, []);
    view.click("build", 2);
    assert.deepEqual(view.provider.openCalls, ["s"]);
    assert.equal(view.click("build"), undefined, "the open viewer owns the screen");
    pending.resolve();
    await pending.promise;
    await Promise.resolve();
  } finally {
    view.panel.dispose();
  }
});

test("workflow rows omit repeated step ids and focus footer falls back to handle", () => {
  const view = mount({
    records: [
      agent("wf-1", "Workflow: novaid-docs", {
        type: "general",
        handle: "general",
        alias: "write-sfh",
        workflowId: "wf",
        workflowStepId: "write-sfh",
      }),
      agent("wf-2", "Workflow step: facts-code", {
        type: "general",
        handle: "general-2",
        alias: "facts-code",
        workflowId: "wf",
        workflowStepId: "facts-code",
      }),
      agent("wf-legacy", "Workflow step: legacy-step", {
        type: "general",
        handle: "general-3",
        workflowId: "wf",
        workflowStepId: "legacy-step",
      }),
      agent("unaliased", "plain task", {
        type: "general",
        handle: "general-4",
      }),
    ],
  });
  try {
    const rendered = view.lines().map((line) => stripTerminalSequences(line));
    const sfhRow = rendered.find((line) => line.includes("@write-sfh"));
    assert.ok(sfhRow, rendered.join("\n"));
    assert.match(sfhRow, /\[wf\] @write-sfh\s+novaid-docs/);
    assert.equal(sfhRow.split("write-sfh").length - 1, 1, sfhRow);
    assert.doesNotMatch(sfhRow, /Workflow:/);

    const factsRow = rendered.find((line) => line.includes("@facts-code"));
    assert.ok(factsRow, rendered.join("\n"));
    assert.match(factsRow, /\[wf\] @facts-code/);
    assert.equal(factsRow.split("facts-code").length - 1, 1, factsRow);
    assert.doesNotMatch(factsRow, /Workflow step:/);

    const legacyRow = rendered.find((line) => line.includes("[wf:legacy-step]"));
    assert.ok(legacyRow, rendered.join("\n"));
    assert.equal(legacyRow.split("legacy-step").length - 1, 1, legacyRow);
    assert.doesNotMatch(legacyRow, /Workflow step:/);

    view.click("plain task");
    view.press(ESC);
    assert.match(view.text(), /prompt targets @general-4/);
    view.click("@write-sfh");
    view.press(ESC);
    assert.match(view.text(), /prompt targets @write-sfh/);
  } finally {
    view.panel.dispose();
  }
});
