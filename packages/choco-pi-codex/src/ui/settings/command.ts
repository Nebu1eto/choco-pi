import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CodexConversionConfig } from "../../adapter/activation/config.ts";
import {
  clearFolderCodexConversionConfig,
  getCodexConversionSettingsPath,
  getProjectCodexConversionConfigPath,
  hasFolderCodexConversionConfig,
  materializeFolderCodexConversionConfig,
  readCodexConversionConfig,
  readEffectiveCodexConversionConfig,
  readLayeredCodexConversionConfig,
  refreshCodexConversionConfig,
  setProjectCodexCacheKeepalive,
  type CodexConversionConfigCommit,
  type CodexConversionConfigScope,
  type CodexConversionConfigUpdate,
  updateFolderCodexConversionConfig,
  updateGlobalCodexConversionConfig,
} from "../../adapter/activation/config-store.ts";
import { syncAdapter } from "../../adapter/activation/activation.ts";
import type { AdapterState } from "../../adapter/activation/state.ts";
import { ROUTABLE_SETTINGS_TABS, parseSettingsTab, type SettingsTab } from "./tabs.ts";
import {
  type CodexPreferencesDeps,
  registerCodexPreferencesProvider,
} from "./preferences-sections.ts";
import type { CodexSettingsScreenOptions } from "./screen.ts";
import { inSubagentChildLoad } from "../../extension/child-load.ts";
import {
  captureSessionOwner,
  ownsSession,
  type SessionOwner,
} from "../../extension/live-context.ts";

const loadSettingsScreen = memoizedImport(() => import("./screen.ts"));

const CODEX_COMMAND_COMPLETIONS = ROUTABLE_SETTINGS_TABS.map(({ id }) => id);
const CODEX_USAGE = "Usage: /codex [tools|openai|display|usage|about]";

type ConfigAppliedListener = (
  config: CodexConversionConfig,
  ctx: ExtensionContext,
  previousConfig: CodexConversionConfig,
) => void;

interface CodexCommandHost {
  readonly pi: ExtensionAPI;
  readonly state: AdapterState;
  readonly onConfigApplied: ConfigAppliedListener | undefined;
}

interface ConfigScopeSelection {
  scope: CodexConversionConfigScope;
}

export function registerCodexCommand(
  pi: ExtensionAPI,
  state: AdapterState,
  onConfigApplied?: ConfigAppliedListener,
): void {
  const host: CodexCommandHost = { pi, state, onConfigApplied };

  pi.registerCommand("codex", {
    description: "Configure Codex adapter settings",
    getArgumentCompletions: (prefix) =>
      CODEX_COMMAND_COMPLETIONS.filter((item) => item.startsWith(prefix.trim().toLowerCase())).map(
        (value) => ({ label: value, value }),
      ),
    handler: async (args, ctx) => {
      state.config = effectiveConfig(ctx);
      const arg = args.trim().toLowerCase();

      const tab = arg ? parseSettingsTab(arg) : "adapter";
      if (tab) {
        await openSettings(host, ctx, tab);
        return;
      }
      ctx.ui.notify(CODEX_USAGE, "warning");
    },
  });

  if (!inSubagentChildLoad()) {
    registerCodexPreferencesProvider(codexPreferencesDeps(pi, state, onConfigApplied));
  }
}

export function codexPreferencesDeps(
  pi: ExtensionAPI,
  state: AdapterState,
  onConfigApplied?: ConfigAppliedListener,
): CodexPreferencesDeps {
  const host: CodexCommandHost = { pi, state, onConfigApplied };
  return {
    effectiveConfig,
    saveAndApply: (ctx, scope, update) => saveAndApply(host, ctx, scope, update),
    applyEffectiveConfig: (ctx, previousConfig) => {
      applyEffectiveConfig(host, ctx, previousConfig);
    },
    getRunningConfig: () => state.config,
  };
}

function effectiveConfig(ctx: ExtensionContext): CodexConversionConfig {
  return readEffectiveCodexConversionConfig({
    cwd: ctx.cwd,
    projectTrusted: ctx.isProjectTrusted(),
  });
}

function applyEffectiveConfig(
  host: CodexCommandHost,
  ctx: ExtensionContext,
  previousConfig: CodexConversionConfig,
): void {
  const config = effectiveConfig(ctx);
  host.state.config = config;
  host.state.executionMode = config.executionMode;
  host.onConfigApplied?.(config, ctx, previousConfig);
  syncAdapter(host.pi, ctx, host.state);
}

function commitConfig(
  ctx: ExtensionContext,
  scope: CodexConversionConfigScope,
  update: CodexConversionConfigUpdate,
): Promise<CodexConversionConfigCommit> {
  return scope === "folder"
    ? updateFolderCodexConversionConfig(ctx.cwd, ctx.isProjectTrusted(), update)
    : updateGlobalCodexConversionConfig(update);
}

async function saveAndApply(
  host: CodexCommandHost,
  ctx: ExtensionContext,
  scope: CodexConversionConfigScope,
  update: CodexConversionConfigUpdate,
): Promise<boolean> {
  const owner = captureSessionOwner(ctx);
  const commit = await commitConfig(ctx, scope, update);
  if (!ownsSession(owner)) return false;
  if (!commit.ok) {
    notifySaveFailure(ctx, commit.error);
    return false;
  }
  applyEffectiveConfig(host, ctx, host.state.config);
  return true;
}

async function openSettings(
  host: CodexCommandHost,
  ctx: ExtensionContext,
  tab: SettingsTab,
): Promise<void> {
  if (ctx.mode !== "tui") {
    await notifySettingsOutsideTui(host.state, ctx, tab);
    return;
  }
  const owner = captureSessionOwner(ctx);
  await refreshCodexConversionConfig();
  if (!ownsSession(owner)) return;
  const selection = await selectInitialConfigScope(owner);
  if (!selection) return;
  const { openCodexSettingsScreen } = await loadSettingsScreen();
  if (!ownsSession(owner)) return;
  await openCodexSettingsScreen(ctx, buildSettingsScreenOptions(host, owner, tab, selection));
}

async function notifySettingsOutsideTui(
  state: AdapterState,
  ctx: ExtensionContext,
  tab: SettingsTab,
): Promise<void> {
  if (tab === "usage") {
    await notifyCodexUsage(ctx);
    return;
  }
  ctx.ui.notify(formatCodexSettings(state.config), "info");
}

async function notifyCodexUsage(ctx: ExtensionContext): Promise<void> {
  const [{ fetchCodexUsage }, { formatCodexUsage }] = await Promise.all([
    import("../../codex-usage/client.ts"),
    import("../../codex-usage/format.ts"),
  ]);
  try {
    ctx.ui.notify(formatCodexUsage(await fetchCodexUsage(ctx)), "info");
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

async function selectInitialConfigScope(
  owner: SessionOwner,
): Promise<ConfigScopeSelection | undefined> {
  const { ctx } = owner;
  if (!hasFolderCodexConversionConfig(ctx.cwd, ctx.isProjectTrusted())) return { scope: "global" };
  const materialized = await materializeFolderCodexConversionConfig(ctx.cwd, true);
  if (!ownsSession(owner)) return undefined;
  if (!materialized.ok) {
    ctx.ui.notify(`Could not materialize folder Codex settings: ${materialized.error}`, "error");
    return undefined;
  }
  return { scope: "folder" };
}

function readSelectedConfig(
  ctx: ExtensionContext,
  selection: ConfigScopeSelection,
): CodexConversionConfig {
  const selected =
    selection.scope === "folder"
      ? readLayeredCodexConversionConfig({ cwd: ctx.cwd, projectTrusted: true })
      : readCodexConversionConfig();
  return {
    ...selected,
    openai: {
      ...selected.openai,
      cacheKeepalive: effectiveConfig(ctx).openai.cacheKeepalive,
    },
  };
}

function buildSettingsScreenOptions(
  host: CodexCommandHost,
  owner: SessionOwner,
  tab: SettingsTab,
  selection: ConfigScopeSelection,
): CodexSettingsScreenOptions {
  const { ctx } = owner;
  return {
    initialConfig: readSelectedConfig(ctx, selection),
    initialTab: tab,
    onChange: (update) => saveAndApply(host, ctx, selection.scope, update),
    onProjectCacheKeepalive: (enabled) => saveProjectCacheKeepalive(host, ctx, selection, enabled),
    onExternalEdit: () => applyExternalEdit(host, owner, selection),
    configScope: {
      current: () => selection.scope,
      canUseFolder: ctx.isProjectTrusted(),
      path: () => configScopePath(ctx, selection.scope),
      reload: () => readSelectedConfig(ctx, selection),
      set: (scope) => switchConfigScope(host, ctx, selection, scope),
    },
  };
}

async function saveProjectCacheKeepalive(
  host: CodexCommandHost,
  ctx: ExtensionContext,
  selection: ConfigScopeSelection,
  enabled: boolean,
): Promise<CodexConversionConfig | undefined> {
  const owner = captureSessionOwner(ctx);
  const result = await setProjectCodexCacheKeepalive(ctx.cwd, ctx.isProjectTrusted(), enabled);
  if (!ownsSession(owner)) return undefined;
  if (!result.ok) {
    ctx.ui.notify(`Failed to save project cache keepalive: ${result.error}`, "error");
    return undefined;
  }
  applyEffectiveConfig(host, ctx, host.state.config);
  return readSelectedConfig(ctx, selection);
}

function applyExternalEdit(
  host: CodexCommandHost,
  owner: SessionOwner,
  selection: ConfigScopeSelection,
): CodexConversionConfig | undefined {
  if (!ownsSession(owner)) return undefined;
  applyEffectiveConfig(host, owner.ctx, host.state.config);
  return readSelectedConfig(owner.ctx, selection);
}

function configScopePath(ctx: ExtensionContext, scope: CodexConversionConfigScope): string {
  return scope === "folder"
    ? getProjectCodexConversionConfigPath(ctx.cwd)
    : getCodexConversionSettingsPath();
}

async function switchConfigScope(
  host: CodexCommandHost,
  ctx: ExtensionContext,
  selection: ConfigScopeSelection,
  scope: CodexConversionConfigScope,
): Promise<CodexConversionConfig | undefined> {
  const owner = captureSessionOwner(ctx);
  const result =
    scope === "folder"
      ? await materializeFolderCodexConversionConfig(ctx.cwd, ctx.isProjectTrusted())
      : await clearFolderCodexConversionConfig(ctx.cwd, ctx.isProjectTrusted());
  if (!ownsSession(owner)) return undefined;
  if (!result.ok) {
    ctx.ui.notify(`Could not change Codex settings scope: ${result.error}`, "error");
    return undefined;
  }
  selection.scope = scope;
  applyEffectiveConfig(host, ctx, host.state.config);
  return readSelectedConfig(ctx, selection);
}

function formatAllProvidersMode(value: CodexConversionConfig["scope"]["allProviders"]): string {
  return value === "extras" ? "only extras" : value;
}

function notifySaveFailure(ctx: ExtensionContext, error: string): void {
  ctx.ui.notify(`Failed to save Codex settings: ${error}`, "error");
}

function formatCodexSettings(config: CodexConversionConfig): string {
  return `Codex settings: extension ${config.voiceFeaturesOnly ? "extra tools only" : "full adapter"}, execution ${config.executionMode}, providers ${formatAllProvidersMode(config.scope.allProviders)}, Rust binaries ${config.tools.customRustBinariesDir || "bundled"}, heavy prompt overwrite ${config.prompt.heavySystemPromptOverwrite ? "on" : "off"}, Proxy Responses Lite ${config.openai.proxyResponsesLite ? "on" : "off"}, compaction V2 ${config.compaction.responsesCompaction ? "on" : "off"}, cache diagnostics ${config.openai.cacheDiagnostics}, fast ${config.openai.fast ? "on" : "off"}, verbosity ${config.openai.verbosity}`;
}
