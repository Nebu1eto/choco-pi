import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { type Component, Input, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import type { RuntimeValue } from "../../../profile/extensions/lib/runtime-values.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

type SettingItem = {
  id: string;
  label: string;
  currentValue: string;
  values?: string[];
  submenu?: (currentValue: string, done: (value?: string) => void) => Component;
};

type SectionChange =
  | { kind: "update" }
  | { kind: "rebuild" }
  | { kind: "outcome"; outcome: string };

type ExtraSection = {
  id: string;
  label: string;
  buildItems: () => SettingItem[];
  handleChange: (id: string, newValue: string) => SectionChange;
};

type PanelHandle = {
  render: (width: number) => string[];
  handleInput: (data: string) => void;
  handleMouse: (event: TuiMouseEvent) => { handled?: boolean } | undefined;
  dispose: () => void;
  getActiveSection: () => string;
  hasOpenSubmenu: () => boolean;
  hasActiveSearch: () => boolean;
};

type SettingsCommandModule = {
  createZentuiPreferencesComponent: (deps: RuntimeValue, options: RuntimeValue) => PanelHandle;
};

function isSettingsCommandModule(
  module: ZentuiModuleRecord,
): module is ZentuiModuleRecord & SettingsCommandModule {
  return exportsFunctions(module, ["createZentuiPreferencesComponent"]);
}

const WIDTH = 120;
const ESC = "\u001b";
const DOWN = "\u001b[B";
const LEFT = "\u001b[D";
const RIGHT = "\u001b[C";

const noopTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  fgRgb: (text: string) => text,
  bg: (_color: string, text: string) => text,
};

const LAYOUT = [
  {
    id: "main",
    label: "Main",
    groups: [
      { label: "General", rows: ["g1", "g2"] },
      { label: "By provider", rows: ["providers"] },
    ],
    submenus: [
      {
        id: "providers",
        label: "Providers",
        groups: [
          { label: "Alpha", rows: ["a1", "a2", "section:alpha"] },
          { label: "Missing", rows: ["section:missing", "m1"] },
          { label: "Beta", rows: ["b1", "b2"] },
        ],
      },
    ],
  },
  { id: "other", label: "Other", groups: [{ rows: ["o1"] }] },
];

interface Fixture {
  panel: PanelHandle;
  changes: [string, string][];
  outcomes: string[];
}

async function settingsModule(): Promise<{ module: SettingsCommandModule; config: RuntimeValue }> {
  const module = await loadZentuiModule("settings-command.js");
  assert.ok(isSettingsCommandModule(module), "settings-command.js exports the preferences panel");
  const config = (await loadZentuiModule("config.js")).defaultConfig;
  return { module, config };
}

function toggleRow(state: Map<string, string>, id: string, label: string): SettingItem {
  return { id, label, currentValue: state.get(id) ?? "off", values: ["off", "on"] };
}

function proxyRow(state: Map<string, string>): SettingItem {
  return {
    id: "a2",
    label: "Alpha proxy",
    currentValue: state.get("a2") ?? "direct",
    submenu: (current, done) => {
      const input = new Input({ prompt: "URL: " });
      input.setValue(current === "direct" ? "" : current);
      input.onSubmit = (value) => {
        done(value);
      };
      input.onEscape = () => {
        done();
      };
      return input;
    },
  };
}

function providerSections(changes: [string, string][]): ExtraSection[] {
  const state = new Map([
    ["a1", "off"],
    ["a2", "direct"],
    ["a3", "off"],
  ]);
  const alpha: ExtraSection = {
    id: "alpha",
    label: "Alpha",
    buildItems: () => [
      toggleRow(state, "a1", "Alpha one"),
      proxyRow(state),
      toggleRow(state, "a3", "Alpha unlisted"),
    ],
    handleChange: (id, newValue) => {
      changes.push([id, newValue]);
      state.set(id, newValue);
      return { kind: "rebuild" };
    },
  };
  const beta: ExtraSection = {
    id: "beta",
    label: "Beta",
    buildItems: () => [
      { id: "b1", label: "Beta editor", currentValue: "Open", values: ["Open"] },
      toggleRow(state, "b2", "Beta two"),
    ],
    handleChange: (id, newValue) => {
      changes.push([id, newValue]);
      return id === "b1" ? { kind: "outcome", outcome: "beta:edit" } : { kind: "update" };
    },
  };
  return [alpha, beta];
}

function plainSections() {
  const state = new Map<string, string>();
  const general: ExtraSection = {
    id: "general",
    label: "General",
    buildItems: () => [
      toggleRow(state, "g1", "General one"),
      toggleRow(state, "g2", "General two"),
    ],
    handleChange: () => ({ kind: "update" }),
  };
  const other: ExtraSection = {
    id: "other",
    label: "Other",
    buildItems: () => [{ id: "o1", label: "Other row", currentValue: "a", values: ["a", "b"] }],
    handleChange: () => ({ kind: "update" }),
  };
  return { general, other };
}

function panelDeps(config: RuntimeValue) {
  return {
    sessionLifecycle: { defer: () => () => {}, currentGeneration: () => 1, isCurrent: () => true },
    getConfig: () => config,
    getActiveExtensionStatuses: () => new Map<string, string>(),
    requestRender: () => {},
    settingsListTheme: {
      label: (text: string) => text,
      value: (text: string) => text,
      description: (text: string) => text,
      cursor: "> ",
      hint: (text: string) => text,
    },
  };
}

async function makePanel(
  options: Record<string, RuntimeValue> = {},
  withProviders = true,
): Promise<Fixture> {
  const { module, config } = await settingsModule();
  const changes: [string, string][] = [];
  const outcomes: string[] = [];
  const { general, other } = plainSections();
  const providers = withProviders ? providerSections(changes) : [];
  const panel = module.createZentuiPreferencesComponent(panelDeps(config), {
    ctx: { hasUI: true, ui: { notify: () => {}, theme: noopTheme } },
    tui: { requestRender: () => {} },
    theme: noopTheme,
    extraSections: [general, ...providers, other],
    layout: LAYOUT,
    onOutcome: (outcome: string) => outcomes.push(outcome),
    ...options,
  });
  return { panel, changes, outcomes };
}

function lines(panel: PanelHandle): string[] {
  return panel.render(WIDTH).map((line) => stripVTControlCharacters(line));
}

function screen(panel: PanelHandle): string {
  return lines(panel).join("\n");
}

function selected(panel: PanelHandle): string {
  return (
    lines(panel)
      .find((line) => line.startsWith("> "))
      ?.slice(2)
      .trim()
      .split(/\s{2,}/)[0] ?? ""
  );
}

function type(panel: PanelHandle, text: string): void {
  for (const char of text) panel.handleInput(char);
}

function openProviders(panel: PanelHandle): void {
  panel.handleInput(DOWN);
  panel.handleInput(DOWN);
  assert.equal(selected(panel), "Providers");
  panel.handleInput("\r");
  assert.equal(panel.hasOpenSubmenu(), true);
}

function mouse(type: TuiMouseEvent["type"], x: number, y: number, wheelDelta?: number) {
  const event: TuiMouseEvent = {
    type,
    button: type === "wheel" ? "none" : "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width: WIDTH,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
  };
  if (wheelDelta !== undefined) event.wheelDelta = wheelDelta;
  return event;
}

function find(panel: PanelHandle, text: string) {
  const shown = lines(panel);
  const y = shown.findIndex((line) => line.includes(text));
  assert.ok(y >= 0, `${text} is on screen`);
  return { x: shown[y]?.indexOf(text) ?? -1, y };
}

test(
  "Providers is one row whose headed groups hold only the rows that exist",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { panel } = await makePanel();
    try {
      const main = screen(panel);
      const strip = lines(panel)[1] ?? "";
      assert.match(strip, /^ {2}Main \/ Other \//);
      assert.doesNotMatch(strip, /Alpha|Beta/, "no nested source falls back to its own tab");
      assert.match(main, /^ {2}By provider\s*\n {2}Providers\s+configure$/m);
      assert.doesNotMatch(main, /Alpha one|Beta two/, "nested rows stay out of the tab");
      openProviders(panel);
      const nested = screen(panel);
      assert.match(nested, /^ {2}Providers\n\n {2}Alpha\s*\n> Alpha one/m);
      assert.match(nested, /Alpha unlisted/, "a source expansion takes rows the layout omits");
      assert.doesNotMatch(nested, /Missing/, "a group without rows has no heading");
      assert.match(nested, /Esc to go back/);
      assert.doesNotMatch(nested, /switch sections/);
      for (const expected of ["Alpha proxy", "Alpha unlisted", "Beta editor", "Beta two"]) {
        panel.handleInput(DOWN);
        assert.equal(selected(panel), expected, "arrows skip the group headings");
      }
      panel.handleInput(DOWN);
      assert.equal(selected(panel), "Alpha one");
    } finally {
      panel.dispose();
    }
    const bare = await makePanel({}, false);
    try {
      assert.doesNotMatch(screen(bare.panel), /By provider|Providers/, "no rows, no opener");
    } finally {
      bare.panel.dispose();
    }
  },
);

test(
  "a rebuild inside Providers keeps it open on the changed row",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { panel, changes, outcomes } = await makePanel();
    try {
      openProviders(panel);
      panel.handleInput("\r");
      assert.deepEqual(changes, [["a1", "on"]]);
      assert.equal(panel.hasOpenSubmenu(), true);
      assert.equal(selected(panel), "Alpha one");
      assert.match(screen(panel), /> Alpha one\s+on/);
      panel.handleInput(DOWN);
      panel.handleInput(DOWN);
      panel.handleInput(" ");
      assert.deepEqual(changes.at(-1), ["a3", "on"]);
      assert.equal(selected(panel), "Alpha unlisted");
      assert.deepEqual(outcomes, []);
    } finally {
      panel.dispose();
    }
  },
);

test(
  "an Input inside Providers takes text and Esc steps back one level at a time",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { panel, changes, outcomes } = await makePanel();
    try {
      openProviders(panel);
      panel.handleInput(DOWN);
      assert.equal(selected(panel), "Alpha proxy");
      panel.handleInput("\r");
      type(panel, "a/1");
      panel.handleInput(LEFT);
      type(panel, "2");
      panel.handleInput(RIGHT);
      type(panel, "3");
      assert.match(screen(panel), /URL: a\/213/);
      assert.equal(panel.getActiveSection(), "main", "Left and Right stay in the Input");
      assert.equal(panel.hasActiveSearch(), false, "/ is text, not search");
      panel.handleInput("\r");
      assert.deepEqual(changes, [["a2", "a/213"]]);
      assert.equal(panel.hasOpenSubmenu(), true, "submitting returns to Providers");
      assert.equal(selected(panel), "Alpha proxy");
      assert.match(screen(panel), /Alpha proxy\s+a\/213/);

      panel.handleInput("\r");
      type(panel, "9");
      panel.handleInput(ESC);
      assert.equal(changes.length, 1, "Esc in the Input discards it");
      assert.equal(panel.hasOpenSubmenu(), true);
      assert.equal(selected(panel), "Alpha proxy");
      panel.handleInput(ESC);
      assert.equal(panel.hasOpenSubmenu(), false, "the second Esc leaves Providers");
      assert.equal(selected(panel), "Providers");
      assert.deepEqual(outcomes, []);
      panel.handleInput(ESC);
      assert.deepEqual(outcomes, ["close"]);
    } finally {
      panel.dispose();
    }
  },
);

test(
  "the mouse inside Providers addresses the nested rows",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { panel, changes } = await makePanel();
    try {
      openProviders(panel);
      const heading = find(panel, "Beta");
      assert.equal(panel.handleMouse(mouse("press", heading.x, heading.y)), undefined);
      const row = find(panel, "Beta two");
      assert.deepEqual(panel.handleMouse(mouse("press", row.x, row.y)), { handled: true });
      panel.render(WIDTH);
      assert.deepEqual(panel.handleMouse(mouse("click", row.x, row.y)), { handled: true });
      assert.deepEqual(changes, [["b2", "on"]]);
      assert.equal(selected(panel), "Beta two");
      panel.handleMouse(mouse("wheel", row.x, row.y, -1));
      assert.equal(selected(panel), "Beta editor", "the wheel steps over headings");
      panel.handleMouse(mouse("wheel", row.x, row.y, -1));
      assert.equal(selected(panel), "Alpha unlisted");
      assert.equal(panel.hasOpenSubmenu(), true);
    } finally {
      panel.dispose();
    }
  },
);

test(
  "search lists nested rows under the Providers path and opens the chosen one",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { panel, changes } = await makePanel();
    try {
      panel.handleInput("/");
      type(panel, "beta two");
      assert.match(screen(panel), /Providers › Beta: Beta two/);
      panel.handleInput("\r");
      assert.equal(panel.hasActiveSearch(), false);
      assert.equal(panel.hasOpenSubmenu(), true);
      assert.equal(panel.getActiveSection(), "main");
      assert.equal(selected(panel), "Beta two");
      assert.deepEqual(changes, [], "choosing a hit only reveals the row");
      panel.handleInput(ESC);
      assert.equal(selected(panel), "Providers");
    } finally {
      panel.dispose();
    }
  },
);

test(
  "a nested outcome leaves through the dialog and its focus reopens Providers without rerunning it",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const first = await makePanel();
    try {
      openProviders(first.panel);
      for (let step = 0; step < 3; step += 1) first.panel.handleInput(DOWN);
      assert.equal(selected(first.panel), "Beta editor");
      first.panel.handleInput("\r");
      assert.deepEqual(first.outcomes, ["beta:edit"]);
    } finally {
      first.panel.dispose();
    }
    const restored = await makePanel({ initialSection: "beta", initialFocusId: "b1" });
    try {
      assert.equal(restored.panel.getActiveSection(), "main");
      assert.equal(restored.panel.hasOpenSubmenu(), true);
      assert.equal(selected(restored.panel), "Beta editor");
      assert.deepEqual(restored.outcomes, []);
      assert.deepEqual(restored.changes, []);
    } finally {
      restored.panel.dispose();
    }
    const opened = await makePanel({ initialFocusId: "providers", openInitialSubmenu: true });
    try {
      assert.equal(opened.panel.hasOpenSubmenu(), true);
      assert.equal(selected(opened.panel), "Alpha one");
    } finally {
      opened.panel.dispose();
    }
  },
);
