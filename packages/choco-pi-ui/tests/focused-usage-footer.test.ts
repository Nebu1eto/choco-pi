import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import type { FooterState } from "../extensions/zentui/state.ts";
import { usageTotalsForEntries } from "../extensions/zentui/format.ts";
import {
  type FooterConfig,
  type FooterModules,
  loadFooterModules,
  type MountedFooter,
  mountFooter,
  type UsageEntry,
} from "./footer-fixture.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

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
    theme: Pick<Theme, "fg" | "bold">,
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
type FormatModule = Pick<
  typeof import("../extensions/zentui/format.ts"),
  "__usageTotalsAggregationPassCount"
>;
type LoadedModule<Module> = ZentuiModuleRecord & Module;

type FocusedSeam = {
  focus: (runtime: FocusedRuntime | undefined) => void;
  clear: () => void;
  installed: () => boolean;
  reads: () => number;
};

type FocusedFooter = {
  footer: MountedFooter;
  config: FooterConfig;
};

type RenderCheck = (output: string, format: string) => void;

const FOCUSED_FORMATS = [
  "",
  "$model :: $provider :: $context :: $tokens :: $cache_read :: $cache_write :: $cost",
];

const ROLE_THEME = {
  fg: (role: string, text: string) => `${role}[${text}]`,
  bold: (text: string) => text,
};

const PLAIN_THEME = {
  fg: (_role: string, text: string) => text,
  bold: (text: string) => text,
};

function registry(): typeof globalThis & RuntimeRegistry {
  // SAFETY: This test mutates only the optional cross-extension symbol seam.
  return globalThis;
}

function createFocusedSeam(t: TestContext): FocusedSeam {
  const seam = registry();
  let reads = 0;
  t.after(() => {
    delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
  });
  return {
    focus: (runtime) => {
      seam[FOCUSED_AGENT_RUNTIME_SYMBOL] = {
        current: () => {
          reads += 1;
          return runtime;
        },
      };
    },
    clear: () => {
      delete seam[FOCUSED_AGENT_RUNTIME_SYMBOL];
    },
    installed: () => Boolean(seam[FOCUSED_AGENT_RUNTIME_SYMBOL]),
    reads: () => reads,
  };
}

function focusedUsageConfig(modules: FooterModules): FooterConfig {
  const config = structuredClone(modules.defaultConfig);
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
  config.components.footer.modelLabel = "name";
  return config;
}

function mainSessionState(modules: FooterModules): FooterState {
  return Object.assign(modules.createInitialState(modules.emptyGitStatus()), {
    modelId: "main-model",
    modelName: "Main Model",
    providerLabel: "Anthropic",
    costLabel: "$9.999",
    tokenLabel: "↑111 ↓222",
    cacheReadLabel: "R333",
    cacheWriteLabel: "W444",
    subscription: true,
  });
}

function mountFocusedUsageFooter(modules: FooterModules): FocusedFooter {
  const config = focusedUsageConfig(modules);
  const footer = mountFooter(modules, {
    config,
    state: mainSessionState(modules),
    theme: ROLE_THEME,
    liveTokens: 800,
  });
  return { footer, config };
}

function assertEachFormat(subject: FocusedFooter, seam: FocusedSeam, check: RenderCheck): void {
  const starship = subject.config.components.footer.styles.starship;
  for (const format of FOCUSED_FORMATS) {
    starship.format = format;
    const readsBefore = seam.reads();
    const output = subject.footer.render(240).map(stripTerminalSequences).join("\n");
    if (seam.installed()) {
      assert.equal(seam.reads() - readsBefore, 1, "read one focused snapshot per render");
    }
    check(output, format);
  }
}

function assertMainUsage(output: string, format: string): void {
  assert.match(output, /Main Model/);
  assert.match(output, /Anthropic/);
  assert.match(output, /warning\[.*80\.0%\/1\.0k.*\]/);
  assert.match(output, /\$9\.999/);
  assert.match(output, /↑111 ↓222/);
  assert.match(output, /R333/);
  assert.match(output, /W444/);
  if (!format) assert.match(output, /\(sub\)/);
  assert.doesNotMatch(output, /Child Model|OpenAI|40\.0%|\?\/3\.0k|\$1\.250/);
}

function assertChildUsage(output: string): void {
  assert.match(output, /Child Model/);
  assert.match(output, /OpenAI/);
  assert.match(output, /success\[.*40\.0%\/2\.0k.*\]/);
  assert.match(output, /\$1\.250/);
  assert.doesNotMatch(output, /Main Model|Anthropic|80\.0%|\$9\.999|↑111|R333|W444|\(sub\)/);
}

function assertChildWithoutUsage(output: string): void {
  assert.match(output, /Child Model/);
  assert.match(output, /OpenAI/);
  assert.match(output, /\?\/3\.0k/);
  assert.doesNotMatch(output, /Main Model|Anthropic|\$1\.250|\$9\.999|80\.0%|↑111|R333|W444/);
}

test("footer identity and usage follow one focused snapshot on every render", async (t) => {
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const subject = mountFocusedUsageFooter(await loadFooterModules());
  const seam = createFocusedSeam(t);

  seam.clear();
  assertEachFormat(subject, seam, assertMainUsage);
  seam.focus(undefined);
  assertEachFormat(subject, seam, assertMainUsage);

  const child: FocusedRuntime = {
    modelId: "child-model",
    modelName: "Child Model",
    provider: "openai",
    thinking: "medium",
    costTotal: 1.25,
    contextPercent: 40,
    contextWindow: 2_000,
  };
  seam.focus(child);
  assertEachFormat(subject, seam, assertChildUsage);

  child.costTotal = Number.NaN;
  child.contextPercent = null;
  child.contextWindow = 3_000;
  assertEachFormat(subject, seam, assertChildWithoutUsage);

  seam.clear();
  assertEachFormat(subject, seam, assertMainUsage);
});

async function loadUiModules(): Promise<UiModule & ConfigModule> {
  const [uiRaw, configRaw] = await Promise.all([
    loadZentuiModule("ui.js"),
    loadZentuiModule("config.js"),
  ]);
  assert.ok(isUiModule(uiRaw));
  assert.ok(isConfigModule(configRaw));
  return {
    WrappedPolishedEditor: uiRaw.WrappedPolishedEditor,
    defaultConfig: configRaw.defaultConfig,
  };
}

function mountMinimalistEditor(modules: UiModule & ConfigModule): () => string {
  const config = structuredClone(modules.defaultConfig);
  config.components.editor.style = "minimalist";
  config.components.editor.styles.minimalist.contextFormat = "percent-total";
  let text = "message";
  const base: MinimalBaseEditor = {
    render: (width) => ["─".repeat(width), text, "─".repeat(width)],
    getText: () => text,
    setText: (value) => {
      text = value;
    },
    handleInput: () => {},
  };
  const editor = new modules.WrappedPolishedEditor(
    base,
    PLAIN_THEME,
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
  return () => editor.render(100).map(stripTerminalSequences).join("\n");
}

test("wrapped minimalist editor selects focused usage on each render", async (t) => {
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const render = mountMinimalistEditor(await loadUiModules());
  const seam = createFocusedSeam(t);

  seam.clear();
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
  seam.focus(child);
  assert.match(render(), /\$0\.500.*30%\/2\.0k/);

  child.costTotal = null;
  child.contextPercent = null;
  assert.doesNotMatch(render(), /\$9\.999|80%\/1\.0k|\$0\.500/);

  seam.clear();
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

function isConfigModule(module: ZentuiModuleRecord): module is LoadedModule<ConfigModule> {
  return isRuntimeRecord(module.defaultConfig);
}

function isFormatModule(module: ZentuiModuleRecord): module is LoadedModule<FormatModule> {
  return exportsFunctions(module, ["__usageTotalsAggregationPassCount"]);
}

function isUiModule(module: ZentuiModuleRecord): module is LoadedModule<UiModule> {
  return exportsFunctions(module, ["WrappedPolishedEditor"]);
}

function usageEntry(id: string, input: number, total: number): UsageEntry {
  return {
    type: "usage",
    id,
    usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total } },
  };
}

test("footer render picks up usage entries appended without an extension event", async (t) => {
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const [modules, formatRaw] = await Promise.all([
    loadFooterModules(),
    loadZentuiModule("format.js"),
  ]);
  assert.ok(isFormatModule(formatRaw));
  const { __usageTotalsAggregationPassCount } = formatRaw;
  const config = structuredClone(modules.defaultConfig);
  config.components.footer.styles.starship.responsive = false;
  config.components.footer.styles.starship.format = "$tokens :: $cost";
  const assistantUsage = usageEntry("a", 10, 0.5).usage;
  const entries: UsageEntry[] = [
    { type: "message", id: "a", message: { role: "assistant", usage: assistantUsage } },
  ];
  const footer = mountFooter(modules, {
    config,
    state: modules.createInitialState(modules.emptyGitStatus()),
    theme: PLAIN_THEME,
    liveTokens: 250,
    entries: () => [...entries],
  });
  const render = () => footer.render(240).map(stripTerminalSequences).join("\n");

  assert.match(render(), /↑10 ↓1 :: \$0\.500/);
  const passes = __usageTotalsAggregationPassCount();
  assert.match(render(), /\$0\.500/);
  assert.equal(__usageTotalsAggregationPassCount(), passes, "unchanged entries skip aggregation");

  entries.push(usageEntry("s", 200, 2));
  assert.match(render(), /↑210 ↓2 :: \$2\.500/);
});
