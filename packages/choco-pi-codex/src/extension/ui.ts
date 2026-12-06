import { memoizedImport } from "@choco-pi/code-mode/memoized-import";
import { isString } from "@choco-pi/code-mode/value-guards";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { CodexConversionConfig } from "../adapter/activation/config.ts";
import {
  NATIVE_COMPACTION_DISPLAY_MESSAGE_TYPE,
  NATIVE_COMPACTION_DISPLAY_TEXT,
  type NativeCompactionDisplayEntry,
} from "../adapter/compaction/types.ts";
import type { CodexExtensionRuntime } from "./runtime.ts";
import { renderCodexStatus } from "../ui/status.ts";
import { withLiveCtx } from "./live-context.ts";
import {
  isAdapterRuntime,
  resolveCodexRuntimePlanForState,
} from "../adapter/activation/runtime-plan.ts";

const loadCodexUsageClient = memoizedImport(() => import("../codex-usage/client.ts"));

export interface CodexUiController {
  invalidateUsageStatus(): void;
  applyConfig(
    config: CodexConversionConfig,
    ctx: ExtensionContext,
    previousConfig: CodexConversionConfig,
  ): void;
  refreshUsageStatus(ctx: ExtensionContext): Promise<void>;
}

export function registerCodexUi(
  pi: ExtensionAPI,
  runtime: CodexExtensionRuntime,
): CodexUiController {
  let usageGeneration = 0;
  const renderNativeCompaction = (
    content: string,
    kind: NativeCompactionDisplayEntry["kind"],
    theme: Parameters<Parameters<ExtensionAPI["registerEntryRenderer"]>[1]>[2],
  ) => {
    if (kind === "usage") return new Text(theme.fg("dim", `  ${content}`), 0, 0);
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("customMessageLabel", theme.bold("[compaction]")), 0, 0));
    box.addChild(new Text(`\n${theme.fg("customMessageText", content)}`, 0, 0));
    const render = box.render.bind(box);
    box.render = (width) => render(width).map((line) => truncateToWidth(line, width, ""));
    return box;
  };
  pi.registerMessageRenderer<{ kind?: "usage" | undefined }>(
    NATIVE_COMPACTION_DISPLAY_MESSAGE_TYPE,
    (message, _options, theme) => {
      const content = isString(message.content) ? message.content : NATIVE_COMPACTION_DISPLAY_TEXT;
      return renderNativeCompaction(content, message.details?.kind, theme);
    },
  );
  pi.registerEntryRenderer<NativeCompactionDisplayEntry>(
    NATIVE_COMPACTION_DISPLAY_MESSAGE_TYPE,
    (entry, _options, theme) => {
      return renderNativeCompaction(
        isString(entry.data?.content) ? entry.data.content : NATIVE_COMPACTION_DISPLAY_TEXT,
        entry.data?.kind,
        theme,
      );
    },
  );
  const invalidateUsageStatus = () => {
    usageGeneration += 1;
    runtime.state.weeklyUsageLeft = undefined;
  };
  const refreshUsageStatus = async (ctx: ExtensionContext) => {
    const generation = ++usageGeneration;
    const usageStatusHidden = (): boolean =>
      !ctx.hasUI || runtime.state.config.voiceFeaturesOnly || !runtime.state.config.ui.statusLine;
    if (usageStatusHidden()) {
      runtime.state.weeklyUsageLeft = undefined;
      return;
    }
    if (!isAdapterRuntime(resolveCodexRuntimePlanForState(ctx, runtime.state))) return;
    const { fetchCodexWeeklyUsageLeft } = await loadCodexUsageClient();
    if (generation !== usageGeneration) return;
    const weeklyUsageLeft = await fetchCodexWeeklyUsageLeft(ctx);
    const plan = resolveCodexRuntimePlanForState(ctx, runtime.state);
    if (generation !== usageGeneration || usageStatusHidden() || !isAdapterRuntime(plan)) return;
    runtime.state.weeklyUsageLeft = weeklyUsageLeft;
    renderCodexStatus(ctx, runtime.state, plan);
  };

  return {
    invalidateUsageStatus,
    refreshUsageStatus,
    applyConfig(config, ctx, previousConfig) {
      if (config.voiceFeaturesOnly || !config.ui.statusLine) {
        invalidateUsageStatus();
      } else if (previousConfig.voiceFeaturesOnly || !previousConfig.ui.statusLine) {
        void withLiveCtx(() => refreshUsageStatus(ctx));
      }
    },
  };
}
