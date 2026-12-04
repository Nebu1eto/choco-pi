import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import { loadZentuiModule } from "../../../tests/zentui-build.ts";
import type { FooterState } from "../extensions/zentui/state.ts";
import type { usageTotalsForEntries } from "../extensions/zentui/format.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

export type FooterThemeFixture = Pick<Theme, "fg" | "bold">;

type FooterFactory = (
  tui: { requestRender: () => void },
  theme: FooterThemeFixture,
  footerData: {
    onBranchChange: (callback: () => void) => () => void;
    getExtensionStatuses: () => ReadonlyMap<string, string>;
  },
) => { render: (width: number) => string[] };

export type UsageEntry = Parameters<typeof usageTotalsForEntries>[0][number];

type FooterContextFixture = {
  cwd: string;
  model: { contextWindow: number };
  getContextUsage: () => { percent: number; contextWindow: number };
  sessionManager: { getSessionName: () => string; getEntries?: () => UsageEntry[] };
  ui: { setFooter: (factory: FooterFactory) => void };
};

type ConfigModule = Pick<typeof import("../extensions/zentui/config.ts"), "defaultConfig">;
export type FooterConfig = ConfigModule["defaultConfig"];

type FooterModule = {
  installFooter: (
    ctx: FooterContextFixture,
    state: FooterState,
    getConfig: () => FooterConfig,
    hooks: {
      setRequestRender: (fn: (() => void) | undefined) => void;
      scheduleProjectRefresh: (ctx: FooterContextFixture) => void;
      getLiveContext: () => { tokens: number } | undefined;
    },
  ) => void;
};
type StateModule = Pick<typeof import("../extensions/zentui/state.ts"), "createInitialState">;
type GitModule = Pick<typeof import("../extensions/zentui/git.ts"), "emptyGitStatus">;
type LoadedModule<Module> = ZentuiModuleRecord & Module;

export type FooterModules = FooterModule & ConfigModule & StateModule & GitModule;

export type FooterMountOptions = {
  config: FooterConfig;
  state: FooterState;
  theme: FooterThemeFixture;
  liveTokens?: number;
  sessionName?: string;
  entries?: () => UsageEntry[];
  statuses?: ReadonlyMap<string, string>;
};

export type MountedFooter = { render: (width: number) => string[] };

function isFooterModule(module: ZentuiModuleRecord): module is LoadedModule<FooterModule> {
  return exportsFunctions(module, ["installFooter"]);
}

function isConfigModule(module: ZentuiModuleRecord): module is LoadedModule<ConfigModule> {
  return isRuntimeRecord(module.defaultConfig);
}

function isStateModule(module: ZentuiModuleRecord): module is LoadedModule<StateModule> {
  return exportsFunctions(module, ["createInitialState"]);
}

function isGitModule(module: ZentuiModuleRecord): module is LoadedModule<GitModule> {
  return exportsFunctions(module, ["emptyGitStatus"]);
}

export async function loadFooterModules(): Promise<FooterModules> {
  const [footerRaw, configRaw, stateRaw, gitRaw] = await Promise.all([
    loadZentuiModule("footer.js"),
    loadZentuiModule("config.js"),
    loadZentuiModule("state.js"),
    loadZentuiModule("git.js"),
  ]);
  assert.ok(isFooterModule(footerRaw));
  assert.ok(isConfigModule(configRaw));
  assert.ok(isStateModule(stateRaw));
  assert.ok(isGitModule(gitRaw));
  return {
    installFooter: footerRaw.installFooter,
    defaultConfig: configRaw.defaultConfig,
    createInitialState: stateRaw.createInitialState,
    emptyGitStatus: gitRaw.emptyGitStatus,
  };
}

export function mountFooter(modules: FooterModules, options: FooterMountOptions): MountedFooter {
  let footerFactory: FooterFactory | undefined;
  const sessionName = options.sessionName ?? "Main";
  const context: FooterContextFixture = {
    cwd: "/repo",
    model: { contextWindow: 1_000 },
    getContextUsage: () => ({ percent: 25, contextWindow: 1_000 }),
    sessionManager: { getSessionName: () => sessionName, getEntries: options.entries },
    ui: {
      setFooter: (factory: FooterFactory) => {
        footerFactory = factory;
      },
    },
  };
  const liveTokens = options.liveTokens;
  modules.installFooter(context, options.state, () => options.config, {
    setRequestRender: () => {},
    scheduleProjectRefresh: () => {},
    getLiveContext: () => (liveTokens === undefined ? undefined : { tokens: liveTokens }),
  });
  assert.ok(footerFactory);
  const statuses = options.statuses ?? new Map<string, string>();
  return footerFactory({ requestRender: () => {} }, options.theme, {
    onBranchChange: () => () => {},
    getExtensionStatuses: () => statuses,
  });
}
