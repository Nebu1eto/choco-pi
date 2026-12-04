import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { FooterState } from "../extensions/zentui/state.ts";
import { usageTotalsForEntries } from "../extensions/zentui/format.ts";

const FOCUSED_AGENT_RUNTIME_SYMBOL = Symbol.for("choco-pi.subagents.focused-agent-runtime");

type FocusedRuntime = {
  modelId: string;
  modelName: string;
  provider: string;
  thinking: string;
  costTotal?: number | null;
  contextPercent?: number | null;
  contextWindow?: number | null;
};

type RuntimeRegistry = {
  [FOCUSED_AGENT_RUNTIME_SYMBOL]?: { current: () => FocusedRuntime | undefined };
};

type FooterFactory = (
  tui: { requestRender: () => void },
  theme: Theme,
  footerData: {
    onBranchChange: (callback: () => void) => () => void;
    getExtensionStatuses: () => ReadonlyMap<string, string>;
  },
) => { render: (width: number) => string[] };

type FooterContextFixture = {
  cwd: string;
  model: { contextWindow: number };
  getContextUsage: () => { percent: number; contextWindow: number };
  sessionManager: { getSessionName: () => string; getEntries?: () => UsageEntry[] };
  ui: { setFooter: (factory: FooterFactory) => void };
};
type UsageEntry = Parameters<typeof usageTotalsForEntries>[0][number];
type FooterModule = {
  installFooter: (
    ctx: FooterContextFixture,
    state: FooterState,
    getConfig: () => ConfigModule["defaultConfig"],
    hooks: {
      setRequestRender: (fn: (() => void) | undefined) => void;
      scheduleProjectRefresh: (ctx: FooterContextFixture) => void;
      getLiveContext: () => { tokens: number };
    },
  ) => void;
};
type ConfigModule = Pick<typeof import("../extensions/zentui/config.ts"), "defaultConfig">;
type MinimalBaseEditor = {
  render: (width: number) => string[];
  getText: () => string;
  setText: (text: string) => void;
  handleInput: (data: string) => void;
};
type UiModule = {
  WrappedPolishedEditor: new (
    base: MinimalBaseEditor,
    theme: Theme,
    getConfig: () => ConfigModule["defaultConfig"],
    getModelMeta: () => { modelLabel: string; providerLabel: string },
    getThinkingLevel: () => string,
    getMinimalistMetadata: () => {
      cwd: string;
      costLabel: string;
      contextPercent: number;
      contextWindow: number;
    },
  ) => { render: (width: number) => string[] };
};
type StateModule = Pick<typeof import("../extensions/zentui/state.ts"), "createInitialState">;
type GitModule = Pick<typeof import("../extensions/zentui/git.ts"), "emptyGitStatus">;
type FormatModule = Pick<
  typeof import("../extensions/zentui/format.ts"),
  "__usageTotalsAggregationPassCount"
>;
type ZentuiTestModule =
  | FooterModule
  | ConfigModule
  | UiModule
  | StateModule
  | GitModule
  | FormatModule;
type BuildModule = {
  loadZentuiModule: (file: string) => Promise<ZentuiTestModule>;
  SKIP_WITHOUT_ZENTUI: false | string;
};

async function loadBuild(): Promise<BuildModule> {
  const url = new URL("../../../tests/zentui-build.ts", import.meta.url);
  // SAFETY: The repository helper exports the loader and skip marker declared above.
  return (await import(url.href)) as BuildModule;
}

function registry(): typeof globalThis & RuntimeRegistry {
  // SAFETY: This test mutates only the optional cross-extension symbol seam.
  return globalThis as typeof globalThis & RuntimeRegistry;
}

test("footer identity and usage follow one focused snapshot on every render", async (t) => {
  const { loadZentuiModule, SKIP_WITHOUT_ZENTUI } = await loadBuild();
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const [footerRaw, configRaw, stateRaw, gitRaw] = await Promise.all([
    loadZentuiModule("footer.js"),
    loadZentuiModule("config.js"),
    loadZentuiModule("state.js"),
    loadZentuiModule("git.js"),
  ]);
  // SAFETY: footer.js is requested explicitly and exports installFooter.
  const { installFooter } = footerRaw as FooterModule;
  // SAFETY: config.js is requested explicitly and exports defaultConfig.
  const { defaultConfig } = configRaw as ConfigModule;
  // SAFETY: state.js is requested explicitly and exports createInitialState.
  const { createInitialState } = stateRaw as StateModule;
  // SAFETY: git.js is requested explicitly and exports emptyGitStatus.
  const { emptyGitStatus } = gitRaw as GitModule;

  const config = structuredClone(defaultConfig);
  const starship = config.components.footer.styles.starship;
  starship.responsive = false;
  starship.contextStyle = "text+gauge";
  config.colors.contextNormal = "success";
  config.colors.contextWarning = "warning";
  config.colors.contextError = "error";
  starship.segments = {
    cwd: false,
    sessionName: false,
    gitBranch: false,
    gitStatus: false,
    gitCounts: false,
    gitCommit: false,
    gitMetrics: false,
    runtime: false,
    modelInfo: true,
    context: true,
    tokens: true,
    cost: true,
    sessionDuration: false,
    username: false,
    time: false,
    os: false,
    packageVersion: false,
  };

  const state: FooterState = createInitialState(emptyGitStatus());
  state.modelId = "main-model";
  state.modelName = "Main Model";
  state.providerLabel = "Anthropic";
  config.components.footer.modelLabel = "name";
  state.costLabel = "$9.999";
  state.tokenLabel = "↑111 ↓222";
  state.cacheReadLabel = "R333";
  state.cacheWriteLabel = "W444";
  state.subscription = true;
  let footerFactory: FooterFactory | undefined;
  const context = {
    cwd: "/repo",
    model: { contextWindow: 1_000 },
    getContextUsage: () => ({ percent: 25, contextWindow: 1_000 }),
    sessionManager: { getSessionName: () => "Main" },
    ui: {
      setFooter: (factory: FooterFactory) => {
        footerFactory = factory;
      },
    },
  };
  installFooter(context, state, () => config, {
    setRequestRender: () => {},
    scheduleProjectRefresh: () => {},
    getLiveContext: () => ({ tokens: 800 }),
  });
  assert.ok(footerFactory);
  const themeFixture = {
    fg: (role: string, text: string) => `${role}[${text}]`,
    bold: (text: string) => text,
  };
  // SAFETY: Footer rendering exercises only fg/bold in this identity theme fixture.
  const theme = themeFixture as Theme;
  const component = footerFactory({ requestRender: () => {} }, theme, {
    onBranchChange: () => () => {},
    getExtensionStatuses: () => new Map(),
  });
  let snapshotReads = 0;
  const assertRenders = (check: (output: string) => void) => {
    for (const format of [
      "",
      "$model :: $provider :: $context :: $tokens :: $cache_read :: $cache_write :: $cost",
    ]) {
      starship.format = format;
      const readsBefore = snapshotReads;
      const output = component.render(240).map(stripTerminalSequences).join("\n");
      if (registry()[FOCUSED_AGENT_RUNTIME_SYMBOL]) {
        assert.equal(snapshotReads - readsBefore, 1, "read one focused snapshot per render");
      }
      check(output);
    }
  };
  const seam = registry();
  t.after(() => {
    delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
  });

  delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
  const assertMain = (output: string) => {
    assert.match(output, /Main Model/);
    assert.match(output, /Anthropic/);
    assert.match(output, /warning\[.*80\.0%\/1\.0k.*\]/);
    assert.match(output, /\$9\.999/);
    assert.match(output, /↑111 ↓222/);
    assert.match(output, /R333/);
    assert.match(output, /W444/);
    if (!starship.format) assert.match(output, /\(sub\)/);
    assert.doesNotMatch(output, /Child Model|OpenAI|40\.0%|\?\/3\.0k|\$1\.250/);
  };
  assertRenders(assertMain);
  seam[FOCUSED_AGENT_RUNTIME_SYMBOL] = {
    current: () => {
      snapshotReads += 1;
      return undefined;
    },
  };
  assertRenders(assertMain);

  const child: FocusedRuntime = {
    modelId: "child-model",
    modelName: "Child Model",
    provider: "openai",
    thinking: "medium",
    costTotal: 1.25,
    contextPercent: 40,
    contextWindow: 2_000,
  };
  seam[FOCUSED_AGENT_RUNTIME_SYMBOL] = {
    current: () => {
      snapshotReads += 1;
      return child;
    },
  };
  assertRenders((output) => {
    assert.match(output, /Child Model/);
    assert.match(output, /OpenAI/);
    assert.match(output, /success\[.*40\.0%\/2\.0k.*\]/);
    assert.match(output, /\$1\.250/);
    assert.doesNotMatch(output, /Main Model|Anthropic|80\.0%|\$9\.999|↑111|R333|W444|\(sub\)/);
  });

  child.costTotal = Number.NaN;
  child.contextPercent = null;
  child.contextWindow = 3_000;
  assertRenders((output) => {
    assert.match(output, /Child Model/);
    assert.match(output, /OpenAI/);
    assert.match(output, /\?\/3\.0k/);
    assert.doesNotMatch(output, /Main Model|Anthropic|\$1\.250|\$9\.999|80\.0%|↑111|R333|W444/);
  });

  delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
  assertRenders(assertMain);
});

test("wrapped minimalist editor selects focused usage on each render", async (t) => {
  const { loadZentuiModule, SKIP_WITHOUT_ZENTUI } = await loadBuild();
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const [uiRaw, configRaw] = await Promise.all([
    loadZentuiModule("ui.js"),
    loadZentuiModule("config.js"),
  ]);
  // SAFETY: ui.js is requested explicitly and exports WrappedPolishedEditor.
  const { WrappedPolishedEditor } = uiRaw as UiModule;
  // SAFETY: config.js is requested explicitly and exports defaultConfig.
  const { defaultConfig } = configRaw as ConfigModule;
  const config = structuredClone(defaultConfig);
  config.components.editor.style = "minimalist";
  config.components.editor.styles.minimalist.contextFormat = "percent-total";
  const themeFixture = {
    fg: (_role: string, text: string) => text,
    bold: (text: string) => text,
  };
  // SAFETY: Minimalist rendering exercises only fg/bold in this identity theme fixture.
  const theme = themeFixture as Theme;
  let text = "message";
  const base: MinimalBaseEditor = {
    render: (width) => ["─".repeat(width), text, "─".repeat(width)],
    getText: () => text,
    setText: (value) => {
      text = value;
    },
    handleInput: () => {},
  };
  const editor = new WrappedPolishedEditor(
    base,
    theme,
    () => config,
    () => ({ modelLabel: "main", providerLabel: "Main" }),
    () => "high",
    () => ({
      cwd: "/repo",
      costLabel: "$9.999",
      contextPercent: 80,
      contextWindow: 1_000,
    }),
  );
  const render = () => editor.render(100).map(stripTerminalSequences).join("\n");
  const seam = registry();
  t.after(() => {
    delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
  });

  delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
  assert.match(render(), /\$9\.999.*80%\/1\.0k/);

  const child: FocusedRuntime = {
    modelId: "child",
    modelName: "Child",
    provider: "openai",
    thinking: "low",
    costTotal: 0.5,
    contextPercent: 30,
    contextWindow: 2_000,
  };
  seam[FOCUSED_AGENT_RUNTIME_SYMBOL] = { current: () => child };
  assert.match(render(), /\$0\.500.*30%\/2\.0k/);

  child.costTotal = null;
  child.contextPercent = null;
  assert.doesNotMatch(render(), /\$9\.999|80%\/1\.0k|\$0\.500/);

  delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
  assert.match(render(), /\$9\.999.*80%\/1\.0k/);
});

test("footer usage totals count usage entries without moving the latest cache hit rate", () => {
  const usage = (input: number, cacheRead: number, cacheWrite: number, total: number) => ({
    input,
    output: 1,
    cacheRead,
    cacheWrite,
    cost: { total },
  });
  const totals = usageTotalsForEntries([
    { type: "message", id: "a", message: { role: "assistant", usage: usage(10, 30, 0, 0.5) } },
    { type: "usage", id: "w", usage: usage(0, 0, 100, 0.25) },
    { type: "usage", id: "s", usage: usage(200, 600, 200, 2) },
  ]);
  assert.deepEqual(totals, {
    input: 210,
    output: 3,
    cacheRead: 630,
    cacheWrite: 300,
    latestCacheHitRate: 75,
    cost: 2.75,
  });
});

function isFooterModule(value: ZentuiTestModule): value is FooterModule {
  return "installFooter" in value;
}

function isConfigModule(value: ZentuiTestModule): value is ConfigModule {
  return "defaultConfig" in value;
}

function isStateModule(value: ZentuiTestModule): value is StateModule {
  return "createInitialState" in value;
}

function isGitModule(value: ZentuiTestModule): value is GitModule {
  return "emptyGitStatus" in value;
}

function isFormatModule(value: ZentuiTestModule): value is FormatModule {
  return "__usageTotalsAggregationPassCount" in value;
}

type FooterThemeFixture = {
  fg: (role: string, text: string) => string;
  bold: (text: string) => string;
};

function isFooterTheme(value: FooterThemeFixture | Theme): value is Theme {
  return "fg" in value && "bold" in value;
}

test("footer render picks up usage entries appended without an extension event", async (t) => {
  const { loadZentuiModule, SKIP_WITHOUT_ZENTUI } = await loadBuild();
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const [footerRaw, configRaw, stateRaw, gitRaw, formatRaw] = await Promise.all([
    loadZentuiModule("footer.js"),
    loadZentuiModule("config.js"),
    loadZentuiModule("state.js"),
    loadZentuiModule("git.js"),
    loadZentuiModule("format.js"),
  ]);
  assert.ok(isFooterModule(footerRaw));
  assert.ok(isConfigModule(configRaw));
  assert.ok(isStateModule(stateRaw));
  assert.ok(isGitModule(gitRaw));
  assert.ok(isFormatModule(formatRaw));
  const { installFooter } = footerRaw;
  const { defaultConfig } = configRaw;
  const { createInitialState } = stateRaw;
  const { emptyGitStatus } = gitRaw;
  const { __usageTotalsAggregationPassCount } = formatRaw;
  const config = structuredClone(defaultConfig);
  config.components.footer.styles.starship.responsive = false;
  config.components.footer.styles.starship.format = "$tokens :: $cost";
  const usage = (input: number, total: number) => ({
    input,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { total },
  });
  const entries: UsageEntry[] = [
    { type: "message", id: "a", message: { role: "assistant", usage: usage(10, 0.5) } },
  ];
  let footerFactory: FooterFactory | undefined;
  const context: FooterContextFixture = {
    cwd: "/repo",
    model: { contextWindow: 1_000 },
    getContextUsage: () => ({ percent: 25, contextWindow: 1_000 }),
    sessionManager: { getSessionName: () => "Main", getEntries: () => [...entries] },
    ui: {
      setFooter: (factory: FooterFactory) => {
        footerFactory = factory;
      },
    },
  };
  installFooter(context, createInitialState(emptyGitStatus()), () => config, {
    setRequestRender: () => {},
    scheduleProjectRefresh: () => {},
    getLiveContext: () => ({ tokens: 250 }),
  });
  assert.ok(footerFactory);
  const theme: FooterThemeFixture | Theme = {
    fg: (_role: string, text: string) => text,
    bold: (text: string) => text,
  };
  assert.ok(isFooterTheme(theme));
  const component = footerFactory({ requestRender: () => {} }, theme, {
    onBranchChange: () => () => {},
    getExtensionStatuses: () => new Map(),
  });
  const render = () => component.render(240).map(stripTerminalSequences).join("\n");

  assert.match(render(), /↑10 ↓1 :: \$0\.500/);
  const passes = __usageTotalsAggregationPassCount();
  assert.match(render(), /\$0\.500/);
  assert.equal(__usageTotalsAggregationPassCount(), passes, "unchanged entries skip aggregation");

  entries.push({ type: "usage", id: "s", usage: usage(200, 2) });
  assert.match(render(), /↑210 ↓2 :: \$2\.500/);
});
