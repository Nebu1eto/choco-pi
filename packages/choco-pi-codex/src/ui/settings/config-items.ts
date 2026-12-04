import type { Theme } from "@earendil-works/pi-coding-agent";
import type { CodexConversionConfig } from "../../adapter/activation/config.ts";
import { normalizeExecutionMode } from "../../adapter/activation/execution-mode.ts";
import { buildAdapterSettings } from "./config-items-adapter.ts";
import { buildDisplaySettings } from "./config-items-display.ts";
import { buildOpenAISettings } from "./config-items-openai.ts";
import type { ConfigSetting } from "./config-items-shared.ts";
import { buildToolsSettings } from "./config-items-tools.ts";
import type { SettingsTab } from "./tabs.ts";

export type { ConfigSetting } from "./config-items-shared.ts";

export const EXECUTION_MODE_ITEM_ID = "executionMode";

export function executionModeSetting(draft: CodexConversionConfig): ConfigSetting {
  return {
    item: {
      id: EXECUTION_MODE_ITEM_ID,
      label: "Execution mode",
      currentValue: draft.executionMode,
      values: ["normal", "code"],
    },
    update: (value: string, current: CodexConversionConfig) => ({
      ...current,
      executionMode: normalizeExecutionMode(value) ?? current.executionMode,
    }),
  };
}

export function buildConfigSettings(
  tab: SettingsTab,
  config: CodexConversionConfig,
  theme: Theme,
  configPath?: string,
): ConfigSetting[] {
  if (tab === "adapter") return buildAdapterSettings(config, theme);
  if (tab === "tools") return buildToolsSettings(config, theme, configPath);
  if (tab === "openai") return buildOpenAISettings(config, theme);
  if (tab === "display") return buildDisplaySettings(config);
  return [];
}
