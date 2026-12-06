import {
  getDefaultMaxTurns,
  getGraceTurns,
  getRememberAgents,
  setDefaultMaxTurns,
  setGraceTurns,
  setRememberAgents,
} from "../runner/turn-limit.ts";
import { isScopeModelsEnabled, setScopeModelsEnabled } from "../model-scope.ts";
import { isRequireExplicitModel } from "../invocation-config.ts";
import {
  isDefaultsDisabled,
  getFallbackSubagent,
  getAvailableTypes,
  NO_FALLBACK,
  setFallbackSubagent,
} from "../agent-types.ts";
import { getOutputTranscriptDefault, setOutputTranscriptDefault } from "../output-file.ts";
import { isWorktreeIsolationEnabled, setWorktreeIsolationEnabled } from "../worktree.ts";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "../nested-tools.ts";
import {
  type SubagentSettingKey,
  type SubagentsSettings,
  saveAndEmitChanged,
} from "../settings.ts";
import {
  type ExtensionContext,
  type ExtensionCommandContext,
  getSettingsListTheme,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  type SubagentSettingsController,
  buildSubagentSettingItems,
  applySubagentSetting,
  SUBAGENT_NUMERIC_SETTING_IDS,
  getSubagentNumericSettingRange,
} from "../preferences-section.ts";
import {
  type Component,
  type SettingItem,
  SettingsList,
  Container,
  Text,
  Spacer,
  matchesKey,
  Key,
} from "@earendil-works/pi-tui";
import { editSettingsWithDialogs } from "../ui/headless-menus.ts";
import type { SubagentsRuntime } from "./runtime.ts";

function snapshotSettings(rt: SubagentsRuntime) {
  return {
    maxConcurrent: rt.core.manager.getMaxConcurrent(),
    defaultMaxTurns: getDefaultMaxTurns() ?? 0,
    graceTurns: getGraceTurns(),
    defaultJoinMode: rt.preferences.getDefaultJoinMode(),
    schedulingEnabled: rt.preferences.isSchedulingEnabled(),
    scopeModels: isScopeModelsEnabled(),
    strictAgentFiles: rt.state.strictAgentFiles,
    requireExplicitModel: isRequireExplicitModel(),
    disableDefaultAgents: isDefaultsDisabled(),
    fleetView: rt.views.isFleetViewEnabled(),
    agentMentions: rt.preferences.getAgentMentionMode(),
    rememberAgents: getRememberAgents(),
    widgetMode: rt.views.getWidgetMode(),
    outputTranscript: getOutputTranscriptDefault(),
    worktreeIsolation: isWorktreeIsolationEnabled(),
    maxSubagentDepth: getMaxSubagentDepth(),
    fallbackSubagent: getFallbackSubagent(),
  } satisfies SubagentsSettings;
}

type _NoMissingSettingsKeys =
  Exclude<keyof SubagentsSettings, keyof ReturnType<typeof snapshotSettings>> extends never
    ? true
    : ["snapshotSettings() is missing a SubagentsSettings key"];
const _settingsSnapshotIsComplete: _NoMissingSettingsKeys = true;

type ApplySetting = (id: string, value: string) => void;

function sessionOwnership(rt: SubagentsRuntime): () => boolean {
  const generation = rt.state.revivalGeneration;
  return () => generation === rt.state.revivalGeneration && rt.state.currentCtx !== undefined;
}

function notifySettingsApplied(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
  setting: SubagentSettingKey,
  successMsg: string,
): void {
  const current = sessionOwnership(rt);
  void saveAndEmitChanged(setting, snapshotSettings(rt), successMsg, (event, payload) => {
    if (current()) pi.events.emit(event, payload);
  })
    .then(({ message, level }) => {
      if (current()) ctx.ui.notify(message, level);
    })
    .catch((cause: unknown) => {
      console.warn("[choco-pi-subagents] Settings change notification failed:", cause);
    });
}

function createSettingsController(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionContext,
): SubagentSettingsController {
  return {
    getMaxConcurrent: () => rt.core.manager.getMaxConcurrent(),
    setMaxConcurrent: (value) => {
      rt.core.manager.setMaxConcurrent(value);
    },
    getDefaultMaxTurns: () => getDefaultMaxTurns() ?? 0,
    setDefaultMaxTurns,
    getGraceTurns,
    setGraceTurns,
    getMaxSubagentDepth,
    setMaxSubagentDepth,
    getDefaultJoinMode: rt.preferences.getDefaultJoinMode,
    setDefaultJoinMode: rt.preferences.setDefaultJoinMode,
    isSchedulingEnabled: rt.preferences.isSchedulingEnabled,
    setSchedulingEnabled: rt.preferences.setSchedulingEnabled,
    stopScheduler: rt.scheduling.stopScheduler,
    isScopeModelsEnabled,
    setScopeModelsEnabled,
    isStrictAgentFiles: () => rt.state.strictAgentFiles,
    setStrictAgentFiles: (value) => {
      rt.state.strictAgentFiles = value;
    },
    isDefaultsDisabled,
    setDisableDefaultAgents: rt.preferences.setDisableDefaultAgents,
    getFallbackSubagent,
    getAvailableTypes,
    noFallbackValue: NO_FALLBACK,
    setFallbackSubagent,
    getOutputTranscriptDefault,
    setOutputTranscriptDefault,
    isWorktreeIsolationEnabled,
    setWorktreeIsolationEnabled,
    isFleetViewEnabled: rt.views.isFleetViewEnabled,
    setFleetViewEnabled: rt.views.setFleetViewEnabled,
    getAgentMentionMode: rt.preferences.getAgentMentionMode,
    setAgentMentionMode: rt.preferences.setAgentMentionMode,
    getRememberAgents,
    setRememberAgents,
    getWidgetMode: rt.views.getWidgetMode,
    setWidgetMode: rt.views.setWidgetMode,
    notifyApplied: (setting, message) => {
      notifySettingsApplied(pi, rt, ctx, setting, message);
    },
    notifyInfo: (message) => {
      ctx.ui.notify(message, "info");
    },
  };
}

function settingsListComponent(
  items: SettingItem[],
  applyValue: ApplySetting,
  done: (result: string | undefined) => void,
): Component {
  let currentIndex = 0;
  const list = new SettingsList(
    items,
    items.length + 2,
    getSettingsListTheme(),
    (id, newValue) => {
      applyValue(id, newValue);
    },
    () => {
      done(undefined);
    },
  );

  const container = new Container();
  container.addChild(new Text("⚙  Subagent Settings", 0, 0));
  container.addChild(new Spacer(1));
  container.addChild(list);

  return {
    render: (w: number) => container.render(w),
    invalidate: () => {
      container.invalidate();
    },
    handleInput: (data: string) => {
      if (matchesKey(data, "up")) {
        currentIndex = Math.max(0, currentIndex - 1);
      } else if (matchesKey(data, "down")) {
        currentIndex = Math.min(items.length - 1, currentIndex + 1);
      }

      if (matchesKey(data, Key.enter) && SUBAGENT_NUMERIC_SETTING_IDS.has(items[currentIndex].id)) {
        done(items[currentIndex].id);
        return;
      }
      list.handleInput?.(data);
    },
  };
}

async function promptNumericSetting(
  ctx: ExtensionCommandContext,
  id: string,
  items: SettingItem[],
  applyValue: ApplySetting,
  isCurrent: () => boolean,
): Promise<boolean> {
  const definition = items.find((item) => item.id === id);
  const current = definition?.values?.[0] ?? "";
  const label = getSubagentNumericSettingRange(id)?.inputLabel ?? definition?.label ?? id;

  let input: string | undefined = await ctx.ui.input(label, current);
  while (input != null && isCurrent()) {
    const trimmed = input.trim();
    const n = Number(trimmed);
    if (trimmed !== "" && Number.isInteger(n)) {
      applyValue(id, String(n));
      return true;
    }
    input = await ctx.ui.input(label, trimmed);
  }
  return false;
}

async function showSettings(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionCommandContext,
): Promise<void> {
  await openSettings(pi, rt, ctx, sessionOwnership(rt));
}

async function openSettings(
  pi: ExtensionAPI,
  rt: SubagentsRuntime,
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
): Promise<void> {
  const controller = createSettingsController(pi, rt, ctx);
  const buildItems = (): SettingItem[] => buildSubagentSettingItems(controller);
  const applyValue: ApplySetting = (id, value) => {
    if (isCurrent()) applySubagentSetting(id, value, controller);
  };

  if (ctx.mode !== "tui") {
    await editSettingsWithDialogs(
      ctx.ui,
      buildItems,
      applyValue,
      {
        ids: SUBAGENT_NUMERIC_SETTING_IDS,
        label: (item) => getSubagentNumericSettingRange(item.id)?.inputLabel ?? item.label,
      },
      isCurrent,
    );
    return;
  }

  const result = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) =>
    settingsListComponent(buildItems(), applyValue, done),
  );

  if (!isCurrent() || !result || !SUBAGENT_NUMERIC_SETTING_IDS.has(result)) return;
  if (await promptNumericSetting(ctx, result, buildItems(), applyValue, isCurrent)) {
    await openSettings(pi, rt, ctx, isCurrent);
  }
}

export function installSettingsMenu(pi: ExtensionAPI, rt: SubagentsRuntime) {
  return {
    createSettingsController: (ctx: ExtensionContext): SubagentSettingsController =>
      createSettingsController(pi, rt, ctx),
    showSettings: (ctx: ExtensionCommandContext): Promise<void> => showSettings(pi, rt, ctx),
  };
}
