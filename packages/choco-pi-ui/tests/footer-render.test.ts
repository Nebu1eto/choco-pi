import assert from "node:assert/strict";
import test from "node:test";
import { arr, compile, map, str } from "@earendil-works/pi-schema";
import { SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import type { FooterState } from "../extensions/zentui/state.ts";
import {
  type FooterConfig,
  type FooterModules,
  type FooterThemeFixture,
  loadFooterModules,
  mountFooter,
} from "./footer-fixture.ts";
import { readGolden } from "../../../tests/helpers/golden.ts";

type Scenario = {
  name: string;
  widths: number[];
  configure?: (config: FooterConfig, state: FooterState) => void;
  liveTokens?: number;
  withoutLiveContext?: boolean;
  statuses?: boolean;
  plain?: boolean;
};

const GOLDEN_URL = new URL("./fixtures/footer-render.golden.json", import.meta.url);
const goldenValidator = compile(map(map(arr(str()))));

const MARKUP_THEME: FooterThemeFixture = {
  fg: (role, text) => `${role}[${text}]`,
  bold: (text) => `*${text}*`,
};

const PLAIN_THEME: FooterThemeFixture = {
  fg: (_role, text) => text,
  bold: (text) => text,
};

const EXTENSION_STATUSES: ReadonlyMap<string, string> = new Map([
  ["a-left", "left status"],
  ["b-mid", "mid status"],
  ["c-right", "right status"],
  ["d-orig", "\u001b[31mred\u001b[0m orig"],
  ["e-off", "off"],
]);

const ALL_FORMAT_VARIABLES = [
  "$cwd",
  "$session_name",
  "$git_branch",
  "$git_status",
  "$git_state",
  "$runtime",
  "$model",
  "$provider",
  "$context",
  "$tokens",
  "$cache_read",
  "$cache_write",
  "$cost",
  "$subscription",
  "$auto_compaction",
  "$package",
  "$package_version",
  "$sep",
  "$git_commit",
  "$git_tag",
  "$git_metrics",
  "$git_added",
  "$git_deleted",
  "$unknown",
  "$toString",
].join(" ");

function richState(modules: FooterModules): FooterState {
  return Object.assign(modules.createInitialState(modules.emptyGitStatus()), {
    modelId: "main-model",
    modelName: "Main Model",
    providerLabel: "Anthropic",
    costLabel: "$1.234",
    tokenLabel: "↑10 ↓20",
    cacheReadLabel: "R30",
    cacheWriteLabel: "W40",
    subscription: true,
    autoCompaction: true,
    sessionStartEpoch: undefined,
    branch: "feature/refactor-footer",
    gitStateLabel: "REBASING 1/3",
    commit: { oid: "abcdef1234567", detached: false, tag: "v1.2.0" },
    conflicted: 1,
    stashed: 2,
    deleted: 1,
    renamed: 1,
    modified: 3,
    typechanged: 1,
    staged: 2,
    untracked: 4,
    ahead: 2,
    behind: 1,
    metrics: { added: 10, deleted: 3 },
    runtime: { name: "node", symbol: "N", style: "green", version: "24.1.0" },
    packageVersion: { ecosystem: "npm", version: "1.0.0" },
  });
}

function richConfig(modules: FooterModules): FooterConfig {
  const config = structuredClone(modules.defaultConfig);
  const starship = config.components.footer.styles.starship;
  starship.responsive = false;
  starship.format = "";
  Object.assign(starship.segments, {
    cwd: true,
    sessionName: true,
    gitBranch: true,
    gitStatus: true,
    gitCounts: true,
    gitCommit: true,
    gitMetrics: true,
    runtime: true,
    modelInfo: true,
    context: true,
    tokens: true,
    cost: true,
    sessionDuration: false,
    username: false,
    time: false,
    os: false,
    packageVersion: true,
  });
  return config;
}

function placeStatuses(config: FooterConfig): void {
  const statuses = config.components.footer.styles.starship.extensionStatuses;
  statuses.defaultPlacement = "left";
  statuses.placements = {
    "b-mid": "middle",
    "c-right": "right",
    "d-orig": "right",
    "e-off": "off",
  };
  statuses.colorModes = { "d-orig": "original" };
}

function cleanGitState(state: FooterState): void {
  Object.assign(state, {
    conflicted: 0,
    stashed: 0,
    deleted: 0,
    renamed: 0,
    modified: 0,
    typechanged: 0,
    staged: 0,
    untracked: 0,
    ahead: 0,
    behind: 0,
    gitStateLabel: "",
    metrics: null,
    runtime: undefined,
    packageVersion: undefined,
    commit: undefined,
    subscription: false,
    autoCompaction: false,
  });
}

const SEPARATOR_SCENARIOS: Scenario[] = (["pipe", "dot", "chevron", "none"] as const).map(
  (separator) => ({
    name: `sep-${separator}`,
    widths: [400],
    configure: (config) => {
      config.components.footer.styles.starship.separator = separator;
    },
  }),
);

const BUILT_IN_SCENARIOS: Scenario[] = [
  { name: "builtin", widths: [400, 240, 120, 60, 0, 1, 2] },
  {
    name: "plain-git-counts",
    widths: [400],
    configure: (config, state) => {
      config.components.footer.styles.starship.segments.gitCounts = false;
      state.behind = 0;
    },
  },
  {
    name: "behind-only",
    widths: [400],
    configure: (_config, state) => {
      state.ahead = 0;
    },
  },
  {
    name: "behind-only-plain",
    widths: [400],
    configure: (config, state) => {
      state.ahead = 0;
      config.components.footer.styles.starship.segments.gitCounts = false;
    },
  },
  {
    name: "detached",
    widths: [400],
    configure: (_config, state) => {
      state.branch = undefined;
      state.commit = { oid: "abcdef1234567", detached: true, tag: "v1.2.0" };
    },
  },
  {
    name: "detached-no-tag",
    widths: [400],
    configure: (config, state) => {
      state.branch = undefined;
      state.commit = { oid: "abcdef1234567", detached: true, tag: null };
      config.components.footer.styles.starship.gitCommit.showTag = false;
    },
  },
  {
    name: "detached-no-branch-seg",
    widths: [400],
    configure: (config, state) => {
      state.branch = undefined;
      state.commit = { oid: "abcdef1234567", detached: true, tag: "v1" };
      config.components.footer.styles.starship.segments.gitBranch = false;
    },
  },
  {
    name: "clean",
    widths: [400],
    configure: (_config, state) => {
      cleanGitState(state);
    },
  },
  { name: "context-error", widths: [400], liveTokens: 990 },
  { name: "context-normal", widths: [400], liveTokens: 10 },
  { name: "context-fallback", widths: [400], withoutLiveContext: true },
  ...SEPARATOR_SCENARIOS,
  {
    name: "terminal-colors",
    widths: [400],
    configure: (config) => {
      config.components.footer.colorSource = "terminal";
    },
  },
  {
    name: "model-id-provider-dup",
    widths: [400],
    configure: (config, state) => {
      config.components.footer.modelLabel = "id";
      state.modelId = "anthropic-claude";
    },
  },
  {
    name: "path-full",
    widths: [400],
    configure: (config) => {
      const starship = config.components.footer.styles.starship;
      starship.pathDisplay = { mode: "full", depth: 2 };
      starship.gitBranch.maxLength = 8;
    },
  },
];

function withFormat(format: string, configure?: Scenario["configure"]): Scenario["configure"] {
  return (config, state) => {
    config.components.footer.styles.starship.format = format;
    configure?.(config, state);
  };
}

const FORMAT_SCENARIOS: Scenario[] = [
  { name: "format-all", widths: [400, 120], configure: withFormat(ALL_FORMAT_VARIABLES) },
  {
    name: "format-split",
    widths: [400, 200, 70],
    configure: withFormat("$cwd ($git_branch) $fill $model $fill $context $cost"),
  },
  {
    name: "format-no-git-icon",
    widths: [400],
    configure: withFormat("$git_branch", (config) => {
      config.icons.git = "";
    }),
  },
  {
    name: "format-empty-metrics",
    widths: [400],
    configure: withFormat(
      "$git_added $git_deleted $git_tag $runtime $package_version",
      (_c, state) => {
        state.metrics = null;
        state.runtime = { name: "python", symbol: "P", style: "yellow" };
        state.packageVersion = undefined;
      },
    ),
  },
];

function responsive(configure?: Scenario["configure"]): Scenario["configure"] {
  return (config, state) => {
    config.components.footer.styles.starship.responsive = true;
    configure?.(config, state);
  };
}

const LAYOUT_SCENARIOS: Scenario[] = [
  {
    name: "statuses",
    widths: [300, 200, 150, 120, 100, 80, 60],
    configure: placeStatuses,
    statuses: true,
  },
  {
    name: "statuses-left-only",
    widths: [300, 150, 120],
    configure: (config) => {
      placeStatuses(config);
      config.components.footer.styles.starship.extensionStatuses.placements = {
        "b-mid": "left",
        "c-right": "left",
        "d-orig": "left",
      };
    },
    statuses: true,
  },
  {
    name: "statuses-right-only",
    widths: [300, 150, 120],
    configure: (config) => {
      placeStatuses(config);
      const statuses = config.components.footer.styles.starship.extensionStatuses;
      statuses.defaultPlacement = "right";
      statuses.placements = {};
    },
    statuses: true,
  },
  {
    name: "statuses-format",
    widths: [300, 120],
    configure: withFormat("$cwd $fill $model $fill $cost", placeStatuses),
    statuses: true,
  },
  { name: "responsive", widths: [400, 200, 140, 100, 70, 40, 20], configure: responsive() },
  {
    name: "responsive-statuses",
    widths: [400, 200, 140, 100, 70, 40],
    configure: responsive(placeStatuses),
    statuses: true,
  },
  {
    name: "responsive-compact-format",
    widths: [100, 60, 40, 25],
    configure: responsive((config) => {
      placeStatuses(config);
      const starship = config.components.footer.styles.starship;
      starship.compactFormat =
        "$cwd $session_name $wrap $git_branch $git_status $wrap_sep $extensions $wrap $model $context ($cost)";
      starship.compactMaxLines = 2;
    }),
    statuses: true,
  },
  {
    name: "responsive-unlimited",
    widths: [60, 30],
    configure: responsive((config) => {
      config.components.footer.styles.starship.compactMaxLines = "unlimited";
    }),
  },
];

const PLAIN_SCENARIOS = new Set(LAYOUT_SCENARIOS.map((scenario) => scenario.name));

function renderScenario(modules: FooterModules, scenario: Scenario): Record<string, string[]> {
  const config = richConfig(modules);
  const state = richState(modules);
  scenario.configure?.(config, state);
  const footer = mountFooter(modules, {
    config,
    state,
    theme: PLAIN_SCENARIOS.has(scenario.name) ? PLAIN_THEME : MARKUP_THEME,
    liveTokens: scenario.withoutLiveContext ? undefined : (scenario.liveTokens ?? 800),
    statuses: scenario.statuses ? EXTENSION_STATUSES : undefined,
  });
  return Object.fromEntries(scenario.widths.map((width) => [String(width), footer.render(width)]));
}

test("footer render output matches the recorded layouts", async (t) => {
  if (SKIP_WITHOUT_ZENTUI) {
    t.skip(SKIP_WITHOUT_ZENTUI);
    return;
  }
  const [modules, golden] = await Promise.all([
    loadFooterModules(),
    readGolden(GOLDEN_URL, goldenValidator),
  ]);
  for (const scenario of [...BUILT_IN_SCENARIOS, ...FORMAT_SCENARIOS, ...LAYOUT_SCENARIOS]) {
    assert.deepEqual(renderScenario(modules, scenario), golden[scenario.name], scenario.name);
  }
});
