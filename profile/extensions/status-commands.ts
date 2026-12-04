import { errorMessage } from "@choco-pi/shared/value-guards";
import {
  InteractiveMode,
  type AgentSession,
  type CacheWarmingMode,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  agentPreferencesCompletions,
  resolveAgentPreferencesArgs,
} from "./lib/agent-preferences-dialog.ts";
import { getPreferencesProvider } from "./lib/agent-preferences.ts";
import { createProcessSources } from "./lib/host-bridge/sources.ts";
import { isStaleContextError } from "./lib/lifecycle.ts";
import {
  createHostCommandContext,
  hostThinkingLevel,
  installNativeSettingsBridge,
  openNativeSettingsMenu,
  type NativeSettingsFocus,
  type NativeSettingsHost,
} from "./lib/native-settings.ts";
import { isFunction, isString, type RuntimeValue } from "./lib/runtime-values.ts";
import { showTab } from "./lib/status-commands/dialog.ts";
import {
  closeOpenDialogs,
  setCacheWarmingSource,
  setToolInventory,
} from "./lib/status-commands/host-state.ts";
import {
  layoutPreferencesCompletions,
  PREFERENCES_USAGE,
  preferencesSummary,
  resolveLayoutPreferencesArgs,
  type PreferencesFocus,
} from "./lib/status-commands/preferences.ts";
import { registerReportAutoPublish } from "./lib/status-commands/reports.ts";
import type { TextTabId } from "./lib/status-commands/tabs.ts";

export {
  clampScrollTop,
  createTabController,
  isExpandableTab,
  renderTabBody,
  STATS_VIEWPORT_ROWS,
  STATUS_TABS,
  statusTabAt,
  statsViewportRows,
  USAGE_REFRESH_MS,
  type StatusTabId,
  type TabBody,
  type TabController,
  type TextTabId,
} from "./lib/status-commands/tabs.ts";
export {
  buildStatusReport,
  registerReportAutoPublish,
  REPORT_DEBOUNCE_MS,
  statusBody,
  tabBody,
  USAGE_REPORT_INTERVAL_MS,
  type ReportAutoPublishOptions,
} from "./lib/status-commands/reports.ts";

function preferencesCompletions(prefix: string) {
  const agent = [...agentPreferencesCompletions(prefix), ...layoutPreferencesCompletions(prefix)];
  if (agent.length > 0) return agent;
  const fromPanel = getPreferencesProvider()?.completions(prefix);
  return Array.isArray(fromPanel) && fromPanel.length > 0 ? fromPanel : null;
}

async function resolvePanelPreferencesFocus(
  text: string,
  ctx: ExtensionCommandContext,
): Promise<PreferencesFocus | undefined> {
  const provider = getPreferencesProvider();
  if (!provider) {
    ctx.ui.notify(
      text.trim()
        ? PREFERENCES_USAGE
        : "The choco-pi-ui package is not loaded; Preferences is unavailable.",
      "warning",
    );
    return undefined;
  }
  const resolved = await provider.resolveArgs(text, ctx);
  if (resolved === undefined) {
    ctx.ui.notify(PREFERENCES_USAGE, "warning");
    return undefined;
  }
  if (!resolved.open) return undefined;
  const focus: PreferencesFocus = {};
  if (resolved.section !== undefined) focus.section = resolved.section;
  if (resolved.focusId !== undefined) focus.focusId = resolved.focusId;
  return focus;
}

async function resolvePreferencesFocus(
  text: string,
  ctx: ExtensionCommandContext,
): Promise<PreferencesFocus | undefined> {
  const layoutFocus = resolveLayoutPreferencesArgs(text);
  if (layoutFocus !== undefined) return layoutFocus;
  const agentResolution = resolveAgentPreferencesArgs(text, ctx);
  if (!agentResolution) return resolvePanelPreferencesFocus(text, ctx);
  if (!agentResolution.open) return undefined;
  const focus: PreferencesFocus = {};
  if (agentResolution.section !== undefined) focus.section = agentResolution.section;
  if (agentResolution.focusId !== undefined) focus.focusId = agentResolution.focusId;
  return focus;
}

function preferencesCommand(pi: ExtensionAPI) {
  return {
    description: "Adjust choco-ui and agent preferences (Preferences tab of /status)",
    getArgumentCompletions: (prefix: string) => preferencesCompletions(prefix),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const text = isString(args) ? args : "";
      if (ctx.mode !== "tui") {
        preferencesSummary(ctx);
        return;
      }
      const focus = await resolvePreferencesFocus(text, ctx);
      if (focus === undefined) return;
      await showTab(ctx, pi.getThinkingLevel(), "preferences", focus);
    },
  };
}

function openSettingsFromNativeMenu(host: NativeSettingsHost, focus?: NativeSettingsFocus): void {
  const ctx = createHostCommandContext(host);
  const thinkingLevel = hostThinkingLevel(host);
  if (ctx === undefined || thinkingLevel === undefined || !getPreferencesProvider()) {
    openNativeSettingsMenu(host);
    return;
  }
  void showTab(ctx, thinkingLevel, "preferences", focus ?? {}).catch((cause: unknown) => {
    if (isStaleContextError(cause)) return;
    ctx.ui.notify(`Could not open settings: ${errorMessage(cause)}`, "error");
  });
}

export default function statusCommands(pi: ExtensionAPI): void {
  const sources = createProcessSources();
  if (!sources.inChildLoad()) setToolInventory(pi);
  registerReportAutoPublish(pi, {
    host: process.env.CHOCO_PI_HOST,
    inChildLoad: sources.inChildLoad(),
    isChildSession: (sessionId) => sources.isChildSession(sessionId),
  });
  pi.on("session_start", closeOpenDialogs);
  pi.on("session_shutdown", closeOpenDialogs);
  pi.registerCommand("status", {
    description:
      "Show session info, cost, model, context, MCP, and environment (Status/Context/Usage/Statistics tabs)",
    handler: async (_args, ctx) => showTab(ctx, pi.getThinkingLevel(), "status"),
  });
  overrideSessionCommand();
  const usageCommand = {
    description:
      "Show connected Claude, ChatGPT, Google, Grok, and Synthetic usage (Status/Context/Usage/Statistics tabs)",
    handler: async (_args: string, ctx: ExtensionCommandContext) =>
      showTab(ctx, pi.getThinkingLevel(), "usage"),
  };
  pi.registerCommand("usage", usageCommand);
  pi.registerCommand("quota", usageCommand);

  const preferences = preferencesCommand(pi);
  pi.registerCommand("preferences", preferences);
  pi.registerCommand("pref", preferences);

  installNativeSettingsBridge(openSettingsFromNativeMenu, { inChildLoad: sources.inChildLoad() });
}

type SessionCommandHost = {
  session: Pick<AgentSession, "cacheWarmingStatus"> & {
    prompt: (text: string) => Promise<void>;
  };
  settingsManager: { getCacheWarmingMode(): CacheWarmingMode };
};

type InteractiveRun = (this: SessionCommandHost) => Promise<void>;

const SESSION_COMMAND_APPLIED = "__chocoPiSessionCommandApplied";

function isInteractiveRun(value: RuntimeValue): value is InteractiveRun {
  return isFunction(value);
}

function ownPrototypeValue(key: string): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, key)?.value;
  return value;
}

function overrideSessionCommand(): void {
  const prototype = InteractiveMode.prototype;
  if (ownPrototypeValue(SESSION_COMMAND_APPLIED) === true) return;
  const run = ownPrototypeValue("run");
  if (!isInteractiveRun(run)) return;
  const captureStatusHost: InteractiveRun = function captureStatusHost() {
    setCacheWarmingSource(this);
    return run.call(this);
  };
  const openStatusDialog = function openStatusDialog(this: SessionCommandHost): void {
    setCacheWarmingSource(this);
    void this.session.prompt("/status");
  };
  Object.defineProperty(prototype, "run", { value: captureStatusHost });
  Object.defineProperty(prototype, "handleSessionCommand", { value: openStatusDialog });
  Object.defineProperty(prototype, SESSION_COMMAND_APPLIED, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: true,
  });
}

export async function openPreferencesPicker(
  ctx: ExtensionCommandContext,
  thinkingLevel: string,
  focus: NativeSettingsFocus,
): Promise<boolean> {
  if (ctx.mode !== "tui" || !getPreferencesProvider()) return false;
  await showTab(ctx, thinkingLevel, "preferences", focus);
  return true;
}

export async function openStatusTab(
  ctx: ExtensionCommandContext,
  thinkingLevel: string,
  tab: TextTabId,
  expanded = false,
): Promise<void> {
  await showTab(ctx, thinkingLevel, tab, {}, expanded);
}
