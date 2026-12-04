import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { arr, compile, str } from "@earendil-works/pi-schema";
import { readGolden } from "../../../tests/helpers/golden.ts";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

type PanelHandle = {
  render: (width: number) => string[];
  handleInput: (data: string) => void;
  dispose: () => void;
  getActiveSection: () => string;
  hasActiveSearch: () => boolean;
};

type Resolution = { open: boolean; section?: string } | undefined;

type SettingsCommandModule = {
  createZentuiPreferencesComponent: (deps: RuntimeValue, options: RuntimeValue) => PanelHandle;
  resolveZentuiPreferencesArgs: (
    args: string,
    deps: RuntimeValue,
    ctx: RuntimeValue,
  ) => Promise<Resolution>;
};

type StoredConfig = { components: { editor: { enabled: boolean } } };

type ConfigModule = {
  defaultConfig: RuntimeValue;
  refreshConfig: (agentDir: string) => Promise<string | undefined>;
  loadConfig: () => StoredConfig;
  saveFeatureState: (feature: string, action: string, agentDir: string) => Promise<StoredConfig>;
};

type Pending = { readonly call: string; readonly settle: () => Promise<void> };

type SaveLog = { readonly started: Pending[]; readonly waiters: ((save: Pending) => void)[] };

type Deferred = { run: () => void; ms: number; cancelled: boolean };

type Harness = {
  readonly panel: PanelHandle;
  readonly notes: string[];
  readonly outcomes: string[];
  readonly deferred: Deferred[];
  readonly saves: SaveLog;
  switchSession: () => void;
};

const WIDTH = 100;
const RIGHT = "\u001b[C";
const LEFT = "\u001b[D";
const ESC = "\u001b";
const LAYOUT_URL = new URL("./fixtures/settings-panel-layout.golden.json", import.meta.url);
const layoutValidator = compile(arr(str()));

const markupTheme = {
  fg: (color: string, text: string) => `<${color}>${text}`,
  bold: (text: string) => `*${text}*`,
  fgRgb: (text: string) => text,
  bg: (_color: string, text: string) => text,
};

const listTheme = {
  label: (text: string, selected: boolean) => (selected ? `[${text}]` : text),
  value: (text: string, selected: boolean) => (selected ? `{${text}}` : text),
  description: (text: string) => `~${text}`,
  cursor: "> ",
  hint: (text: string) => `?${text}`,
};

const SETTERS = [
  "setEditorComponent",
  "setFeatureState",
  "setWorkingLineComponent",
  "setMinimalist",
  "setUserMessagesComponent",
  "setSelectorBordersComponent",
  "setFooterComponent",
  "setFooterSegments",
  "setFooterFormat",
  "setResponsiveFooter",
  "setIconMode",
  "setContextStyle",
  "setSeparator",
  "setPathDisplay",
  "setGitBranch",
  "setGitCommit",
  "setGitMetrics",
  "setExtensionStatusDefaultPlacement",
  "setExtensionStatusPlacement",
  "clearExtensionStatusPlacement",
  "setExtensionStatusColorMode",
] as const;

function isSettingsCommandModule(
  module: ZentuiModuleRecord,
): module is ZentuiModuleRecord & SettingsCommandModule {
  return exportsFunctions(module, [
    "createZentuiPreferencesComponent",
    "resolveZentuiPreferencesArgs",
  ]);
}

function isConfigModule(module: ZentuiModuleRecord): module is ZentuiModuleRecord & ConfigModule {
  return exportsFunctions(module, ["refreshConfig", "loadConfig", "saveFeatureState"]);
}

async function settingsCommandModule(): Promise<SettingsCommandModule> {
  const module = await loadZentuiModule("settings-command.js");
  assert.ok(isSettingsCommandModule(module), "settings-command.js exports the panel and commands");
  return module;
}

async function configModule(): Promise<ConfigModule> {
  const module = await loadZentuiModule("config.js");
  assert.ok(isConfigModule(module), "config.js exports the settings store");
  return module;
}

function createSaveLog(): SaveLog {
  return { started: [], waiters: [] };
}

function controllableSetter(saves: SaveLog, name: string) {
  return (patch: RuntimeValue) =>
    new Promise<RuntimeValue>((resolve) => {
      const save: Pending = {
        call: `${name} ${JSON.stringify(patch)}`,
        settle: async () => {
          resolve({ applied: true });
          await new Promise((drained) => setImmediate(drained));
        },
      };
      const waiter = saves.waiters.shift();
      if (waiter) waiter(save);
      else saves.started.push(save);
    });
}

function nextSave(saves: SaveLog): Promise<Pending> {
  const started = saves.started.shift();
  if (started) return Promise.resolve(started);
  return new Promise((resolve) => saves.waiters.push(resolve));
}

function sessionFake(deferred: Deferred[]) {
  let generation = 1;
  return {
    lifecycle: {
      currentGeneration: () => generation,
      isCurrent: (candidate = generation) => candidate === generation,
      defer: (run: () => void, ms = 0) => {
        const entry: Deferred = { run, ms, cancelled: false };
        deferred.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    },
    switchSession: () => {
      generation += 1;
    },
  };
}

async function mountPanel(): Promise<Harness> {
  const module = await settingsCommandModule();
  const config = structuredClone((await configModule()).defaultConfig);
  const notes: string[] = [];
  const outcomes: string[] = [];
  const deferred: Deferred[] = [];
  const saves = createSaveLog();
  const session = sessionFake(deferred);
  const deps = {
    ...Object.fromEntries(SETTERS.map((name) => [name, controllableSetter(saves, name)])),
    sessionLifecycle: session.lifecycle,
    getConfig: () => config,
    getActiveExtensionStatuses: () => new Map([["build", "ok"]]),
    requestRender: () => {},
    settingsListTheme: listTheme,
  };
  const panel = module.createZentuiPreferencesComponent(deps, {
    ctx: {
      hasUI: true,
      ui: {
        notify: (message: string, level: string) => notes.push(`${level}: ${message}`),
        theme: markupTheme,
      },
    },
    tui: { requestRender: () => {} },
    theme: markupTheme,
    onOutcome: (outcome: string) => outcomes.push(outcome),
  });
  return { panel, notes, outcomes, deferred, saves, switchSession: session.switchSession };
}

function screen(panel: PanelHandle): string[] {
  return panel.render(WIDTH).map((line) => stripVTControlCharacters(line));
}

function liveTimers(harness: Harness): number {
  return harness.deferred.filter((entry) => !entry.cancelled).length;
}

function withPanel(name: string, body: (harness: Harness) => Promise<void> | void): void {
  test(name, { skip: SKIP_WITHOUT_ZENTUI }, async () => {
    const harness = await mountPanel();
    try {
      await body(harness);
    } finally {
      harness.panel.dispose();
    }
  });
}

withPanel("the panel opens on Appearance with the recorded layout", async ({ panel }) => {
  const layout = await readGolden(LAYOUT_URL, layoutValidator);
  assert.equal(panel.getActiveSection(), "appearance");
  assert.deepEqual(screen(panel), layout);
});

withPanel("arrow keys walk the section tabs in order", ({ panel }) => {
  const visited: string[] = [];
  for (let step = 0; step < 5; step += 1) {
    panel.handleInput(RIGHT);
    visited.push(panel.getActiveSection());
  }
  assert.deepEqual(visited, ["editor", "userMessages", "workingLine", "footer", "segments"]);
  panel.handleInput(LEFT);
  assert.equal(panel.getActiveSection(), "footer");
});

withPanel("search filters rows from every section and Esc leaves it", ({ panel }) => {
  for (const key of ["/", "b", "o", "r"]) panel.handleInput(key);
  assert.equal(panel.hasActiveSearch(), true);
  assert.ok(screen(panel).some((line) => line.includes("Selector borders")));
  panel.handleInput(ESC);
  assert.equal(panel.hasActiveSearch(), false);
});

withPanel("Esc closes the panel with the close outcome", ({ panel, outcomes }) => {
  panel.handleInput(ESC);
  assert.deepEqual(outcomes, ["close"]);
});

withPanel("a changed row is saved once and reported after the save settles", async (harness) => {
  harness.panel.handleInput(" ");
  const pending = await nextSave(harness.saves);
  assert.equal(pending.call, 'setSelectorBordersComponent {"enabled":false}');
  assert.deepEqual(harness.notes, [], "nothing is reported before the save settles");
  await pending.settle();
  assert.deepEqual(harness.notes, ["info: Selector borders: disabled"]);
  assert.deepEqual(harness.saves.started, [], "the change was saved once");
});

withPanel(
  "a save that settles after the session ended leaves the old session untouched",
  async (harness) => {
    harness.panel.handleInput(" ");
    const pending = await nextSave(harness.saves);
    const before = screen(harness.panel);
    harness.switchSession();
    await pending.settle();
    assert.deepEqual(harness.notes, []);
    assert.deepEqual(screen(harness.panel), before, "the stale change does not touch the panel");
  },
);

withPanel(
  "a save that settles after the panel closed still reports but does not restart the preview",
  async (harness) => {
    for (let step = 0; step < 3; step += 1) harness.panel.handleInput(RIGHT);
    assert.equal(harness.panel.getActiveSection(), "workingLine");
    harness.panel.handleInput(" ");
    const pending = await nextSave(harness.saves);
    harness.panel.dispose();
    assert.equal(liveTimers(harness), 0, "disposal stops the preview");
    await pending.settle();
    assert.equal(liveTimers(harness), 0, "the settled save does not restart the preview");
    assert.equal(harness.notes.length, 1, "the live session still hears about its change");
  },
);

async function startDeferredEditorToggle(harness: Harness): Promise<Pending> {
  harness.panel.handleInput(RIGHT);
  harness.panel.handleInput(" ");
  assert.deepEqual(harness.outcomes, ["close"], "the editor toggle closes the panel first");
  const queued = harness.deferred.filter((entry) => !entry.cancelled && entry.ms === 0);
  assert.equal(queued.length, 1, "the editor save waits for the panel to close");
  for (const entry of queued) entry.run();
  return nextSave(harness.saves);
}

withPanel("the deferred editor toggle reports once its save settles", async (harness) => {
  const pending = await startDeferredEditorToggle(harness);
  assert.equal(pending.call, 'setEditorComponent {"enabled":false}');
  await pending.settle();
  assert.deepEqual(harness.notes, ["info: Editor: disabled"]);
});

withPanel(
  "the deferred editor toggle stays quiet when the session switches before its save settles",
  async (harness) => {
    const pending = await startDeferredEditorToggle(harness);
    harness.switchSession();
    await pending.settle();
    assert.deepEqual(harness.notes, []);
  },
);

function storedEditorEnabled(config: ConfigModule): boolean {
  return config.loadConfig().components.editor.enabled;
}

function directDeps(config: ConfigModule, agentDir: string) {
  return {
    sessionLifecycle: { defer: () => () => {}, currentGeneration: () => 1, isCurrent: () => true },
    getConfig: () => config.loadConfig(),
    setFeatureState: async (feature: string, action: string) => {
      const stored = await config.saveFeatureState(feature, action, agentDir);
      return { enabled: stored.components.editor.enabled, result: { applied: true } };
    },
    requestRender: () => {},
  };
}

test(
  "two overlapping editor toggles restore the original state",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), "zentui-direct-toggle-"));
    try {
      const [module, config] = await Promise.all([settingsCommandModule(), configModule()]);
      await config.refreshConfig(agentDir);
      const original = storedEditorEnabled(config);
      const notes: string[] = [];
      const ctx = { hasUI: true, ui: { notify: (message: string) => notes.push(message) } };
      const deps = directDeps(config, agentDir);
      const resolutions = await Promise.all([
        module.resolveZentuiPreferencesArgs("editor toggle", deps, ctx),
        module.resolveZentuiPreferencesArgs("editor toggle", deps, ctx),
      ]);
      assert.deepEqual(resolutions, [{ open: false }, { open: false }]);
      assert.equal(storedEditorEnabled(config), original);
      assert.deepEqual(notes, [
        `Editor: ${original ? "disabled" : "enabled"}`,
        `Editor: ${original ? "enabled" : "disabled"}`,
      ]);
    } finally {
      await rm(agentDir, { recursive: true, force: true });
    }
  },
);

test(
  "the direct command resolver reports completion only after the write",
  {
    skip: SKIP_WITHOUT_ZENTUI,
  },
  async () => {
    const module = await settingsCommandModule();
    const saves = createSaveLog();
    const setFeatureState = controllableSetter(saves, "setFeatureState");
    const deps = {
      sessionLifecycle: {
        defer: () => () => {},
        currentGeneration: () => 1,
        isCurrent: () => true,
      },
      getConfig: () => undefined,
      setFeatureState: (feature: string) =>
        setFeatureState(feature).then(() => ({ enabled: false, result: { applied: true } })),
      requestRender: () => {},
    };
    let settled = false;
    const resolution = module
      .resolveZentuiPreferencesArgs("footer off", deps, { hasUI: false })
      .then((value) => {
        settled = true;
        return value;
      });
    const write = await nextSave(saves);
    await new Promise((drained) => setImmediate(drained));
    assert.equal(settled, false, "the resolver waits for the write");
    await write.settle();
    assert.deepEqual(await resolution, { open: false });
  },
);
