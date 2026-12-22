import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  InteractiveMode,
  SettingsSelectorComponent,
  initTheme,
  type ExtensionCommandContext,
  type SettingsCallbacks,
  type SettingsConfig,
} from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities, type SettingItem } from "@earendil-works/pi-tui";
import { buildAgentPreferencesSection } from "../profile/extensions/lib/agent-preferences-dialog.ts";
import type { PreferencesExtraSection } from "../profile/extensions/lib/agent-preferences.ts";
import { buildBackgroundCompactionPreferencesSections } from "../profile/extensions/lib/background-compaction-preferences.ts";
import {
  buildNativeSettingsSections,
  installNativeSettingsBridge,
  MODEL_SECTION_ID,
  type NativeSettingsHost,
} from "../profile/extensions/lib/native-settings.ts";
import {
  PREFERENCES_HIDDEN_ROWS,
  PREFERENCES_LAYOUT,
  PROVIDERS_SUBMENU_ID,
} from "../profile/extensions/lib/preferences-layout.ts";
import { isFunction, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  makeExtensionCommandContext,
  makeExtensionUIContext,
  modelRegistryWith,
  plainTheme,
} from "./helpers/host-fixtures.ts";
import { globalPropertyValue, hasFunctions, ownPropertyValue } from "./helpers/runtime-load.ts";
import { resolveLayoutPreferencesArgs } from "../profile/extensions/lib/status-commands/preferences.ts";
import { buildAdvisorPreferencesSection } from "../packages/choco-pi-advisor/src/preferences-section.ts";
import { DEFAULT_SETTINGS } from "../packages/choco-pi-advisor/src/settings.ts";
import { DEFAULT_CODEX_CONVERSION_CONFIG } from "../packages/choco-pi-codex/src/adapter/activation/config.ts";
import { buildCodexPreferencesSections } from "../packages/choco-pi-codex/src/ui/settings/preferences-sections.ts";
import { publishBackgroundCompactionPreferences } from "../packages/choco-pi-compaction/src/preferences-section.ts";
import { resolveSyntheticConfig } from "../packages/choco-pi-provider-synthetic/src/config.ts";
import { buildSyntheticPreferencesSection } from "../packages/choco-pi-provider-synthetic/src/preferences-section.ts";
import { SUBAGENT_SETTING_DEFINITIONS } from "../packages/choco-pi-subagents/src/preferences-section.ts";
import {
  buildWebSearchPreferencesSection,
  readWebSearchPreferencesState,
} from "../packages/choco-pi-web-search/preferences-section.ts";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "./zentui-build.ts";

initTheme("dark", false);

const BRIDGE_SYMBOL = Symbol.for("choco-pi.native-settings-bridge");
const SECTION_PREFIX = "section:";

const ZENTUI_EXPLICIT_ROWS = new Set([
  "iconMode",
  "selectorBordersEnabled",
  "selectorBordersStyle",
  "selectorBordersColorSource",
]);

type HostCall = (this: NativeSettingsHost) => void;

function isHostCall(value: RuntimeValue): value is HostCall {
  return isFunction(value);
}

class FixtureHost implements NativeSettingsHost {
  showSettingsSelector(): void {}

  showSelector(_create: (done: () => void) => RuntimeValue): void {}
}

function hostMember(name: string): RuntimeValue {
  return ownPropertyValue(InteractiveMode.prototype, name);
}

function setHostMember(name: string, value: RuntimeValue): void {
  Reflect.set(InteractiveMode.prototype, name, value);
}

function ignoreSettingChange(): void {}

const IGNORED_SETTING_CALLBACKS: SettingsCallbacks = {
  onAutoCompactChange: ignoreSettingChange,
  onShowImagesChange: ignoreSettingChange,
  onImageWidthCellsChange: ignoreSettingChange,
  onAutoResizeImagesChange: ignoreSettingChange,
  onBlockImagesChange: ignoreSettingChange,
  onEnableSkillCommandsChange: ignoreSettingChange,
  onSteeringModeChange: ignoreSettingChange,
  onFollowUpModeChange: ignoreSettingChange,
  onTransportChange: ignoreSettingChange,
  onSessionShareDestinationChange: ignoreSettingChange,
  onHttpIdleTimeoutMsChange: ignoreSettingChange,
  onCacheWarmingModeChange: ignoreSettingChange,
  onModelThinkingLevelChange: ignoreSettingChange,
  onModelThinkingLevelRemove: ignoreSettingChange,
  onThemeChange: ignoreSettingChange,
  onHideThinkingBlockChange: ignoreSettingChange,
  onMermaidRenderingModeChange: ignoreSettingChange,
  onShowLinkUrlsChange: ignoreSettingChange,
  onCollapseChangelogChange: ignoreSettingChange,
  onDoubleEscapeActionChange: ignoreSettingChange,
  onTreeFilterModeChange: ignoreSettingChange,
  onShowHardwareCursorChange: ignoreSettingChange,
  onEditorPaddingXChange: ignoreSettingChange,
  onOutputPadChange: ignoreSettingChange,
  onAutocompleteMaxVisibleChange: ignoreSettingChange,
  onQuietStartupChange: ignoreSettingChange,
  onDefaultProjectTrustChange: ignoreSettingChange,
  onClearOnShrinkChange: ignoreSettingChange,
  onShowTerminalProgressChange: ignoreSettingChange,
  onTuiModeChange: ignoreSettingChange,
  onFullscreenExitOutputChange: ignoreSettingChange,
  onFullscreenScrollbarChange: ignoreSettingChange,
  onFullscreenCopyOnSelectChange: ignoreSettingChange,
  onFullscreenWheelScrollLinesChange: ignoreSettingChange,
  onWarningsChange: ignoreSettingChange,
  onNoticeChange: ignoreSettingChange,
  onCancel: ignoreSettingChange,
};

function explicitEntries(): string[] {
  return PREFERENCES_LAYOUT.flatMap((tab) =>
    [...tab.groups, ...(tab.submenus ?? []).flatMap((submenu) => submenu.groups)].flatMap((group) =>
      group.rows.filter((row) => !row.startsWith(SECTION_PREFIX)),
    ),
  );
}

function providersSubmenu() {
  const submenu = PREFERENCES_LAYOUT.flatMap((tab) => tab.submenus ?? []).find(
    (entry) => entry.id === PROVIDERS_SUBMENU_ID,
  );
  assert.ok(submenu, "the layout declares the Providers submenu");
  return submenu;
}

function realPiSelector(): RuntimeValue {
  const config: SettingsConfig = {
    autoCompact: true,
    defaultModel: "",
    sessionShareDestination: "auto",
    thinkingLevel: "off",
    availableThinkingLevels: [],
    terminalTheme: "dark",
    showImages: true,
    imageWidthCells: 80,
    autoResizeImages: true,
    blockImages: false,
    enableSkillCommands: true,
    steeringMode: "all",
    followUpMode: "all",
    transport: "sse",
    cacheWarmingMode: "off",
    hideThinkingBlock: false,
    mermaidRenderingMode: "final",
    showLinkUrls: false,
    notices: {},
    collapseChangelog: false,
    doubleEscapeAction: "tree",
    treeFilterMode: "default",
    showHardwareCursor: false,
    editorPaddingX: 0,
    outputPad: 1,
    autocompleteMaxVisible: 5,
    quietStartup: false,
    clearOnShrink: false,
    showTerminalProgress: true,
    fullscreenExitOutput: "transcript",
    fullscreenScrollbar: "auto",
    fullscreenCopyOnSelect: true,
    tuiMode: "fullscreen",
    currentTheme: "dark",
    warnings: {},
    modelThinkingLevels: {},
    availableDefaultModels: [],
    availableThemes: ["dark"],
    defaultProjectTrust: "ask",
    httpIdleTimeoutMs: 300_000,
    fullscreenWheelScrollLines: "auto",
  };
  return new SettingsSelectorComponent(config, IGNORED_SETTING_CALLBACKS);
}

interface Providers {
  ctx: ExtensionCommandContext;
  sections: PreferencesExtraSection[];
  rows: Map<string, string[]>;
}

function overrideAgentDir(agentDir: string): () => void {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  };
}

function takeOverSettingsHost(): () => void {
  const originalShow = hostMember("showSettingsSelector");
  const originalSetup = hostMember("setupAutocompleteProvider");
  const originalModelCommand = hostMember("handleModelCommand");
  const originalBridge = globalPropertyValue(BRIDGE_SYMBOL);
  const originalCapabilities = getCapabilities();
  setCapabilities({ ...originalCapabilities, images: "kitty" });
  Reflect.deleteProperty(globalThis, BRIDGE_SYMBOL);
  setHostMember("showSettingsSelector", function showRealSelector(this: NativeSettingsHost): void {
    this.showSelector(() => ({ component: realPiSelector(), focus: undefined }));
  });
  return () => {
    setCapabilities(originalCapabilities);
    setHostMember("showSettingsSelector", originalShow);
    setHostMember("setupAutocompleteProvider", originalSetup);
    setHostMember("handleModelCommand", originalModelCommand);
    if (originalBridge === undefined) Reflect.deleteProperty(globalThis, BRIDGE_SYMBOL);
    else Reflect.set(globalThis, BRIDGE_SYMBOL, originalBridge);
  };
}

function fixtureCommandContext(cwd: string): ExtensionCommandContext {
  return makeExtensionCommandContext({
    cwd,
    hasUI: true,
    mode: "tui",
    model: undefined,
    isProjectTrusted: () => true,
    modelRegistry: modelRegistryWith([]),
    scopedModels: [],
    ui: makeExtensionUIContext({ notify: () => {}, theme: plainTheme() }),
  });
}

function codexSections(ctx: ExtensionCommandContext): PreferencesExtraSection[] {
  let running = DEFAULT_CODEX_CONVERSION_CONFIG;
  return buildCodexPreferencesSections(ctx, {
    effectiveConfig: () => running,
    saveAndApply: (_ctx, _scope, update) => {
      running = update(running);
      return Promise.resolve(true);
    },
    applyEffectiveConfig: () => {},
    getRunningConfig: () => running,
  });
}

function subagentsSection(): PreferencesExtraSection {
  return {
    id: "subagents",
    label: "Subagents",
    buildItems: () =>
      SUBAGENT_SETTING_DEFINITIONS.map((definition) => ({
        id: definition.id,
        label: definition.label,
        currentValue: "on",
        values: ["on", "off"],
      })),
    handleChange: () => ({ kind: "update" }),
  };
}

function allPreferenceSections(
  ctx: ExtensionCommandContext,
  agentDir: string,
): PreferencesExtraSection[] {
  const codex = codexSections(ctx);
  const advisor = buildAdvisorPreferencesSection({
    agentDir,
    settings: { ...DEFAULT_SETTINGS },
    models: [],
  });
  const webSearch = buildWebSearchPreferencesSection({
    state: readWebSearchPreferencesState({}),
    priorityChoices: [],
    summaryModelChoices: [],
    save: async () => {},
  });
  const synthetic = buildSyntheticPreferencesSection({
    agentDir,
    getConfig: () => resolveSyntheticConfig({}),
    getLoadedFeatures: () => new Set(["webSearch", "quotasCommand"] as const),
    onSaved: () => {},
    isActive: () => true,
  });
  return [
    ...buildNativeSettingsSections(),
    ...codex,
    subagentsSection(),
    advisor,
    ...buildBackgroundCompactionPreferencesSections(ctx),
    webSearch,
    synthetic,
    buildAgentPreferencesSection(ctx),
  ];
}

async function withProviders(run: (providers: Providers) => void | Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "preferences-layout-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(path.join(cwd, ".pi"), { recursive: true });
  const restoreAgentDir = overrideAgentDir(agentDir);
  const restoreHost = takeOverSettingsHost();
  const unpublish = publishBackgroundCompactionPreferences({
    enabled: () => false,
    setEnabled: async () => {},
    anthropic: { mode: () => "server-side", set: async () => {} },
    xai: { mode: () => "server-side", set: async () => {} },
  });
  try {
    installNativeSettingsBridge(() => {});
    const patchedShow = hostMember("showSettingsSelector");
    assert.ok(isHostCall(patchedShow), "the bridge patches showSettingsSelector");
    patchedShow.call(new FixtureHost());

    const ctx = fixtureCommandContext(cwd);
    const sections = allPreferenceSections(ctx, agentDir);
    const rows = new Map(
      sections.map((section) => [section.id, section.buildItems().map((item) => item.id)]),
    );
    await run({ ctx, sections, rows });
  } finally {
    unpublish();
    restoreHost();
    restoreAgentDir();
    await rm(root, { recursive: true, force: true });
  }
}

test("the layout names each row once and never both places and hides it", () => {
  const entries = explicitEntries();
  const duplicates = entries.filter((id, index) => entries.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], "a row id is placed in more than one group");
  const hidden = new Set(PREFERENCES_HIDDEN_ROWS);
  assert.equal(hidden.size, PREFERENCES_HIDDEN_ROWS.length, "a hidden row is listed twice");
  assert.deepEqual(
    entries.filter((id) => hidden.has(id)),
    [],
    "a row is both placed and hidden",
  );
  assert.deepEqual(
    PREFERENCES_LAYOUT.map((tab) => tab.label),
    [
      "Agent",
      "Model",
      "Session",
      "Appearance",
      "Editor",
      "Statusline",
      "Terminal",
      "Tools",
      "Advanced",
    ],
  );
});

test("every provider row is placed in exactly one group or explicitly hidden", async () => {
  await withProviders(({ rows }) => {
    const entries = explicitEntries();
    const hidden = new Set(PREFERENCES_HIDDEN_ROWS);
    const providerIds = [...rows.values()].flat();
    assert.equal(new Set(providerIds).size, providerIds.length, "two providers build one row id");
    for (const [provider, ids] of rows) {
      for (const id of ids) {
        const placed = entries.filter((entry) => entry === id).length;
        assert.equal(
          placed + (hidden.has(id) ? 1 : 0),
          1,
          `${provider} row ${id} must be placed once or hidden`,
        );
      }
    }
    const known = new Set([...providerIds, ...ZENTUI_EXPLICIT_ROWS, PROVIDERS_SUBMENU_ID]);
    assert.deepEqual(
      [...entries, ...PREFERENCES_HIDDEN_ROWS].filter((id) => !known.has(id)),
      [],
    );
    assert.ok(!rows.has("contextCapPolicy"));
    assert.ok(!providerIds.includes("contextCap"));
    assert.ok(!entries.includes("contextCap"));
    assert.deepEqual(rows.get("backgroundCompaction"), [
      "backgroundCompaction.enabled",
      "compactionAnthropic",
      "compactionXai",
    ]);
  });
});

test("the Session tab groups context limits and the provider-neutral compaction rows", () => {
  const session = PREFERENCES_LAYOUT.find((tab) => tab.id === "session");
  assert.ok(session, "the layout has a Session tab");
  const group = (label: string) => session.groups.find((entry) => entry.label === label)?.rows;
  assert.deepEqual(group("Context"), ["contextSoftCap", "notices"]);
  assert.deepEqual(group("Compaction"), [
    "autocompact",
    "autoCompactionPoint",
    "backgroundCompaction.enabled",
  ]);
});

test("Providers gathers every Codex and Synthetic row and the provider compaction modes", async () => {
  const submenu = providersSubmenu();
  const model = PREFERENCES_LAYOUT.find((tab) => tab.id === MODEL_SECTION_ID);
  assert.ok(model, "the layout has a Model tab");
  assert.ok(model.submenus?.includes(submenu), "Providers opens from the Model tab");
  assert.ok(model.groups.some((group) => group.rows.includes(PROVIDERS_SUBMENU_ID)));
  assert.deepEqual(
    submenu.groups.map((group) => group.label),
    ["OpenAI Codex", "Anthropic", "xAI", "Synthetic"],
  );
  const nested = (label: string) =>
    submenu.groups
      .find((group) => group.label === label)
      ?.rows.filter((row) => !row.startsWith(SECTION_PREFIX)) ?? [];
  assert.deepEqual(nested("Anthropic"), ["compactionAnthropic"]);
  assert.deepEqual(nested("xAI"), ["compactionXai"]);
  const topLevel = new Set(
    PREFERENCES_LAYOUT.flatMap((tab) => tab.groups.flatMap((group) => group.rows)),
  );
  await withProviders(({ rows }) => {
    const hidden = new Set(PREFERENCES_HIDDEN_ROWS);
    const shown = (source: string) => (rows.get(source) ?? []).filter((id) => !hidden.has(id));
    assert.deepEqual(new Set(nested("OpenAI Codex")), new Set(shown("codex")));
    assert.deepEqual(nested("Synthetic"), shown("synthetic"));
    const moved = [
      ...shown("codex"),
      ...shown("synthetic"),
      "compactionAnthropic",
      "compactionXai",
    ];
    assert.deepEqual(
      moved.filter((id) => topLevel.has(id)),
      [],
      "a moved row is still on a top-level tab",
    );
    return Promise.resolve();
  });
});

test("the Model tab's Defaults group holds only the model thinking default", () => {
  const model = PREFERENCES_LAYOUT.find((tab) => tab.id === MODEL_SECTION_ID);
  assert.ok(model, "the layout has a Model tab");
  assert.deepEqual(model.groups.find((entry) => entry.label === "Defaults")?.rows, [
    "model-thinking",
  ]);
});

test("with the installed Pi's rows nothing falls back to the Pi tab", async () => {
  await withProviders(({ rows }) => {
    const pi = rows.get("pi") ?? [];
    for (const id of [
      "cache-warming-mode",
      "fullscreen-copy-on-select",
      "fullscreen-wheel-scroll-lines",
      "show-images",
      "theme",
    ]) {
      assert.ok(pi.includes(id), `the installed Pi builds ${id}`);
    }
    const claimed = new Set([...explicitEntries(), ...PREFERENCES_HIDDEN_ROWS]);
    assert.deepEqual(
      pi.filter((id) => !claimed.has(id)),
      [],
      "an unclaimed Pi row would open a stray Pi tab",
    );
  });
});

type PanelHandle = {
  render: (width: number) => string[];
  handleInput: (data: string) => void;
  dispose: () => void;
  getActiveSection: () => string;
  hasActiveSearch: () => boolean;
  hasOpenSubmenu: () => boolean;
};

type SettingsCommandModule = {
  createZentuiPreferencesComponent: (deps: RuntimeValue, options: RuntimeValue) => PanelHandle;
  resolveZentuiPreferencesArgs: (
    args: string,
    deps: RuntimeValue,
    ctx: RuntimeValue,
  ) => Promise<{ open: boolean; section?: string } | undefined>;
};

const noopTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  fgRgb: (text: string) => text,
  bg: (_color: string, text: string) => text,
};

const SETTINGS_COMMAND_EXPORTS = [
  "createZentuiPreferencesComponent",
  "resolveZentuiPreferencesArgs",
] as const;

function isSettingsCommandModule(value: RuntimeValue): value is SettingsCommandModule {
  return hasFunctions(value, SETTINGS_COMMAND_EXPORTS);
}

async function zentui(): Promise<{ module: SettingsCommandModule; config: RuntimeValue }> {
  const module = await loadZentuiModule("settings-command.js");
  assert.ok(isSettingsCommandModule(module), "settings-command.js exports the preferences panel");
  const config = (await loadZentuiModule("config.js")).defaultConfig;
  return { module, config };
}

function panelDeps(config: RuntimeValue, footerChanges: string[] = []) {
  return {
    sessionLifecycle: { defer: () => () => {}, currentGeneration: () => 1, isCurrent: () => true },
    getConfig: () => config,
    setEditorComponent: () => ({ applied: true }),
    setMinimalist: () => {},
    setUserMessagesComponent: () => {},
    setWorkingLineComponent: () => ({ applied: true }),
    setSelectorBordersComponent: () => {},
    setFooterComponent: (patch: { style?: string }) => footerChanges.push(patch.style ?? ""),
    setFeatureState: (feature: string) => {
      footerChanges.push(feature);
      return Promise.resolve({ enabled: true, result: { applied: true } });
    },
    setFooterSegments: () => {},
    setFooterFormat: () => {},
    setResponsiveFooter: () => {},
    setIconMode: () => {},
    setContextStyle: () => {},
    setSeparator: () => {},
    setPathDisplay: () => {},
    setGitBranch: () => {},
    setGitCommit: () => {},
    setGitMetrics: () => {},
    getActiveExtensionStatuses: () => new Map<string, string>(),
    setExtensionStatusDefaultPlacement: () => {},
    setExtensionStatusPlacement: () => {},
    clearExtensionStatusPlacement: () => {},
    setExtensionStatusColorMode: () => {},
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

function openPanel(
  module: SettingsCommandModule,
  config: RuntimeValue,
  sections: PreferencesExtraSection[],
  extra: Record<string, RuntimeValue> = {},
): PanelHandle {
  return module.createZentuiPreferencesComponent(panelDeps(config), {
    ctx: { hasUI: true, ui: { notify: () => {}, theme: noopTheme } },
    tui: { requestRender: () => {} },
    theme: noopTheme,
    extraSections: sections,
    layout: PREFERENCES_LAYOUT,
    hiddenRows: PREFERENCES_HIDDEN_ROWS,
    onOutcome: () => {},
    ...extra,
  });
}

const WIDTH = 160;

function cursorRow(panel: PanelHandle): string {
  const row = panel.render(WIDTH).find((line) => line.startsWith("> "));
  assert.ok(row, "a row holds the cursor");
  return row.slice(2).trim();
}

function type(panel: PanelHandle, text: string): void {
  for (const char of text) panel.handleInput(char);
}

test(
  "the panel renders the approved tabs with headed, unfocusable groups",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { module, config } = await zentui();
    await withProviders(({ sections }) => {
      const panel = openPanel(module, config, sections);
      try {
        const tabs = panel.render(400)[1] ?? "";
        assert.equal(
          tabs.trim(),
          "Agent / Model / Session / Appearance / Editor / Statusline / Terminal / Tools / Advanced",
          "no stray Pi, Codex, or source tab",
        );
        assert.equal(panel.getActiveSection(), "agent");
        const body = panel.render(WIDTH).join("\n");
        assert.match(body, /^ {2}Behavior/m, "groups open with a heading row");
        assert.match(cursorRow(panel), /^Agent language/);
        panel.handleInput("\x1b[B");
        panel.handleInput("\x1b[B");
        assert.match(cursorRow(panel), /^Agent persona/);
        panel.handleInput("\x1b[B");
        assert.match(cursorRow(panel), /^On usage limit/);
        panel.handleInput("\x1b[A");
        assert.match(cursorRow(panel), /^Agent persona/);
        panel.handleInput("\x1b[A");
        panel.handleInput("\x1b[A");
        panel.handleInput("\x1b[A");
        assert.match(cursorRow(panel), /^Remember agents/);

        for (let step = 0; step < 5; step += 1) panel.handleInput("\x1b[C");
        assert.equal(panel.getActiveSection(), "statusline");
        const statusline = panel.render(WIDTH).join("\n");
        assert.match(statusline, /Footer style/);
        assert.match(cursorRow(panel), /^Footer style/);
        panel.handleInput("\x1b[D");
        panel.handleInput("\x1b[D");
        assert.equal(panel.getActiveSection(), "appearance");
        assert.match(cursorRow(panel), /^Theme/);
      } finally {
        panel.dispose();
      }
    });
  },
);

test(
  "search finds nested Providers rows but never hidden ones",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { module, config } = await zentui();
    await withProviders(({ sections }) => {
      const panel = openPanel(module, config, sections);
      try {
        panel.handleInput("/");
        type(panel, "Proxy Responses");
        assert.match(
          panel.render(WIDTH).join("\n"),
          /Providers › OpenAI Codex: Proxy Responses Lite/,
        );
        panel.handleInput("\x1b");

        for (const label of [
          "TUI mode",
          "Fullscreen exit output",
          "Install telemetry",
          "Collapse changelog",
          "Transport",
          "HTTP idle timeout",
          "Cache warming",
          "Execution mode",
          "For compatibility with custom Rust binaries",
        ]) {
          panel.handleInput("/");
          type(panel, label);
          const results = panel.render(WIDTH).slice(4);
          assert.ok(
            results.every((line) => !line.includes(`: ${label}  `)),
            `${label} must stay hidden`,
          );
          panel.handleInput("\x1b");
        }
        for (let step = 0; step < 9; step += 1) {
          const shown = panel.render(400).join("\n");
          assert.doesNotMatch(shown, /TUI mode|Execution mode|Transport\s{2}/);
          panel.handleInput("\x1b[C");
        }
      } finally {
        panel.dispose();
      }
    });
  },
);

test(
  "a requested section or row opens the tab that now holds it",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { module, config } = await zentui();
    await withProviders(({ sections }) => {
      for (const [initial, expected] of [
        [{ initialSection: "footer" }, "statusline"],
        [{ initialSection: "workingLine" }, "statusline"],
        [{ initialSection: "userMessages" }, "appearance"],
        [{ initialSection: "codex", initialFocusId: "editConfig" }, "model"],
        [{ initialSection: "codex" }, "model"],
        [{ initialSection: "synthetic" }, "model"],
        [{ initialSection: "model", initialFocusId: "piModel" }, "model"],
        [{ initialSection: "appearance", initialFocusId: "diffPaneDefault" }, "appearance"],
        [{ initialSection: "appearance", initialFocusId: "diffPaneWrap" }, "appearance"],
        [{ initialSection: "advanced" }, "advanced"],
      ] as const) {
        const panel = openPanel(module, config, sections, initial);
        try {
          assert.equal(panel.getActiveSection(), expected, JSON.stringify(initial));
        } finally {
          panel.dispose();
        }
      }
      const outcomes: string[] = [];
      const focused = openPanel(module, config, sections, {
        initialSection: "codex",
        initialFocusId: "editConfig",
        onOutcome: (outcome: string) => outcomes.push(outcome),
      });
      try {
        assert.equal(focused.hasOpenSubmenu(), true, "the Codex focus opens Providers");
        assert.match(cursorRow(focused), /^Edit config/);
        assert.match(focused.render(WIDTH).join("\n"), /^ {2}Providers$/m);
        assert.deepEqual(outcomes, [], "restoring the focus does not reopen the editor");
        focused.handleInput("\r");
        assert.deepEqual(outcomes, ["codex:edit-config"]);
      } finally {
        focused.dispose();
      }
      const diffFocused = openPanel(module, config, sections, {
        initialSection: "appearance",
        initialFocusId: "diffPaneDefault",
      });
      try {
        assert.match(cursorRow(diffFocused), /^Diff panel/);
      } finally {
        diffFocused.dispose();
      }
      const wrapFocused = openPanel(module, config, sections, {
        initialSection: "appearance",
        initialFocusId: "diffPaneWrap",
      });
      try {
        assert.match(cursorRow(wrapFocused), /^Diff panel wrap/);
      } finally {
        wrapFocused.dispose();
      }
    });
  },
);

test(
  "a row the layout does not know falls back to its source's tab",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { module, config } = await zentui();
    const row = (id: string, label: string): SettingItem => ({
      id,
      label,
      currentValue: "off",
      values: ["off", "on"],
    });
    const section = (
      id: string,
      label: string,
      items: SettingItem[],
      mergeInto?: string,
    ): PreferencesExtraSection => {
      const built: PreferencesExtraSection = {
        id,
        label,
        buildItems: () => items,
        handleChange: () => ({ kind: "update" }),
      };
      if (mergeInto !== undefined) built.mergeInto = mergeInto;
      return built;
    };
    const panel = openPanel(module, config, [
      section("pi", "Pi", [row("theme", "Theme"), row("future-pi-row", "Future Pi row")]),
      section("agent", "Agent", [row("agentLanguage", "Agent language")]),
      section("helper", "Helper", [row("helperRow", "Helper row")], "agent"),
    ]);
    try {
      const tabs = panel.render(400)[1] ?? "";
      assert.match(tabs, /Statusline \/ Pi$/, "an unplaced Pi row keeps a Pi tab after the rest");
      assert.doesNotMatch(tabs, /Model|Session|Terminal|Tools/, "empty tabs are left out");
      const agent = panel.render(WIDTH).join("\n");
      assert.match(agent, /^ {2}Helper\s*\n {2}Helper row/m, "merged leftovers get a heading");
    } finally {
      panel.dispose();
    }
  },
);

test(
  "unlisted provider rows stay in Providers and absent providers get no group",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { module, config } = await zentui();
    const row = (id: string, label: string): SettingItem => ({
      id,
      label,
      currentValue: "off",
      values: ["off", "on"],
    });
    const section = (id: string, label: string, items: SettingItem[]): PreferencesExtraSection => ({
      id,
      label,
      buildItems: () => items,
      handleChange: () => ({ kind: "update" }),
    });
    const panel = openPanel(module, config, [
      section("agent", "Agent", [row("agentLanguage", "Agent language")]),
      section("codex", "Codex", [
        row("fast", "Fast mode"),
        row("futureCodexRow", "Future Codex row"),
      ]),
    ]);
    try {
      const tabs = panel.render(400)[1] ?? "";
      assert.match(tabs, /Agent \/ Model/);
      assert.doesNotMatch(tabs, /Codex/, "an unlisted Codex row stays inside Providers");
      panel.handleInput("\x1b[C");
      assert.equal(panel.getActiveSection(), MODEL_SECTION_ID);
      assert.match(cursorRow(panel), /^Providers\s+configure/);
      panel.handleInput("\r");
      const nested = panel.render(WIDTH).join("\n");
      assert.match(nested, /OpenAI Codex[\s\S]*Fast mode[\s\S]*Future Codex row/);
      assert.doesNotMatch(nested, /Anthropic|xAI|Synthetic/, "absent providers have no group");
    } finally {
      panel.dispose();
    }
  },
);

test(
  "/preferences providers opens the Providers submenu",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const focus = resolveLayoutPreferencesArgs(" Providers ");
    assert.deepEqual(focus, {
      section: MODEL_SECTION_ID,
      focusId: PROVIDERS_SUBMENU_ID,
      openSubmenu: true,
    });
    assert.equal(resolveLayoutPreferencesArgs("providers extra"), undefined);
    assert.ok(focus);
    await withProviders(async ({ sections }) => {
      const { module, config } = await zentui();
      const panel = openPanel(module, config, sections, {
        initialSection: focus.section,
        initialFocusId: focus.focusId,
        openInitialSubmenu: true,
      });
      try {
        assert.equal(panel.getActiveSection(), MODEL_SECTION_ID);
        assert.equal(panel.hasOpenSubmenu(), true);
        assert.match(cursorRow(panel), /^Mid-turn Steering/);
      } finally {
        panel.dispose();
      }
    });
  },
);

test(
  "bare statusline opens the Statusline tab and the toggle form still applies",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { module, config } = await zentui();
    const footerChanges: string[] = [];
    const deps = panelDeps(config, footerChanges);
    const ctx = { hasUI: true, ui: { notify: () => {}, theme: noopTheme } };
    assert.deepEqual(await module.resolveZentuiPreferencesArgs("statusline", deps, ctx), {
      open: true,
      section: "footer",
    });
    assert.deepEqual(await module.resolveZentuiPreferencesArgs("statusline toggle", deps, ctx), {
      open: false,
    });
    assert.equal(footerChanges.length, 1, "the toggle applies without opening the dialog");
    const panel = openPanel(module, config, [], { initialSection: "footer" });
    try {
      assert.equal(panel.getActiveSection(), "statusline");
    } finally {
      panel.dispose();
    }
  },
);
