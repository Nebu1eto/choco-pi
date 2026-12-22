import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { refreshConfig } from "./config.ts";
import { invalidateUsageTotalsCache } from "./format.ts";
import {
  type InteractionMetricsTracker,
  renderTurnSummaryEntry,
  TURN_SUMMARY_ENTRY_TYPE,
} from "./interaction-summary.ts";
import { isBoundaryValue } from "./runtime-values.ts";
import { snapshotWorkingLineHighStyle } from "./working-line.ts";
import type { ZentuiRuntime } from "./zentui-runtime.ts";

type SettledTurn = NonNullable<ReturnType<InteractionMetricsTracker["settle"]>>;

function syncWithUsage(runtime: ZentuiRuntime, ctx: ExtensionContext): void {
  invalidateUsageTotalsCache();
  runtime.refreshInteractiveState(ctx, true);
}

export function registerTurnSummaryRenderer(pi: ExtensionAPI, runtime: ZentuiRuntime): void {
  if (!(pi.registerEntryRenderer instanceof Function)) return;
  pi.registerEntryRenderer(TURN_SUMMARY_ENTRY_TYPE, (entry, options, theme) => {
    if (!isBoundaryValue(entry.data)) return undefined;
    return renderTurnSummaryEntry(
      { data: entry.data },
      {
        ...options,
        colorSource: runtime.config.components.workingLine.colorSource,
        workingLineHigh: runtime.config.colors.workingLineHigh,
      },
      theme,
    );
  });
}

export function registerSessionStart(pi: ExtensionAPI, runtime: ZentuiRuntime): void {
  pi.on("session_start", async (_event, ctx) => {
    const generation = runtime.lifecycle.start();
    runtime.liveContext.clear();
    runtime.interactionMetrics.shutdown();
    runtime.state.sessionStartEpoch = Date.now();
    invalidateUsageTotalsCache();
    runtime.agentTimer.reset();
    runtime.project.resetSession();
    const configWarning = await refreshConfig();
    if (!runtime.lifecycle.isCurrent(generation)) return;
    if (configWarning !== undefined && ctx.hasUI) ctx.ui.notify(configWarning, "warning");
    runtime.installUi(ctx);
    runtime.workingLine.startSession(ctx);
    runtime.scheduleEditorReconciliation(ctx);
  });
}

function appendTurnSummary(
  runtime: ZentuiRuntime,
  ctx: ExtensionContext,
  summary: SettledTurn["summary"],
): void {
  const config = runtime.config.components.workingLine;
  if (!config.enabled || !config.turnSummary) return;
  try {
    runtime.pi.appendEntry(TURN_SUMMARY_ENTRY_TYPE, {
      version: 3,
      ...summary,
      stylePrefix: snapshotWorkingLineHighStyle(ctx.ui.theme, config, runtime.config.colors),
    });
  } catch {}
}

function registerAgentEvents(pi: ExtensionAPI, runtime: ZentuiRuntime): void {
  const { interactionMetrics, liveContext, workingLine } = runtime;
  pi.on("agent_start", (_event, ctx) => {
    liveContext.clear();
    const { interactionStarted } = interactionMetrics.agentStart();
    runtime.agentTimer.startTurn(interactionStarted);
    workingLine.startAgent(ctx);
    runtime.refreshInteractiveState(ctx);
  });
  pi.on("turn_start", (_event, ctx) => {
    interactionMetrics.turnStart();
    workingLine.startTurn(ctx);
  });
  pi.on("agent_end", (_event, ctx) => {
    liveContext.clear();
    const displayTokens = interactionMetrics.currentDisplayTokens();
    interactionMetrics.agentEnd();
    runtime.agentTimer.pause();
    workingLine.finishAgent(ctx);
    workingLine.updateMetrics(displayTokens, interactionMetrics.currentThought(), ctx);
    syncWithUsage(runtime, ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    const settled = interactionMetrics.settle(ctx.isIdle());
    if (!settled) return;
    runtime.agentTimer.settle(settled.nextStartedAt);
    workingLine.settle(settled.nextTokens, settled.nextThought, ctx);
    appendTurnSummary(runtime, ctx, settled.summary);
  });
}

function registerMessageEvents(pi: ExtensionAPI, runtime: ZentuiRuntime): void {
  const { interactionMetrics, liveContext, workingLine } = runtime;
  pi.on("message_update", (event, ctx) => {
    liveContext.update(event.message);
    const metrics = interactionMetrics.messageUpdate(
      event.message,
      "assistantMessageEvent" in event ? event.assistantMessageEvent : undefined,
    );
    if (metrics.usageChanged || metrics.thoughtChanged) {
      workingLine.updateStreamedMetrics(
        metrics.displayTokens,
        interactionMetrics.currentThought(),
        ctx,
      );
    }
  });
  pi.on("message_end", (event, ctx) => {
    const result = interactionMetrics.messageEnd(event.message);
    if (result.status === "accepted") {
      workingLine.updateMetrics(result.displayTokens, interactionMetrics.currentThought(), ctx);
    }
    const { message } = event;
    const failedAssistant =
      message.role === "assistant" &&
      (message.stopReason === "error" || message.stopReason === "aborted");
    if (result.status === "accepted" && failedAssistant) liveContext.clear();
    syncWithUsage(runtime, ctx);
  });
}

function registerToolEvents(pi: ExtensionAPI, runtime: ZentuiRuntime): void {
  pi.on("tool_execution_start", (event, ctx) => {
    runtime.liveContext.clear();
    runtime.workingLine.startTool(event.toolCallId, event.toolName, ctx);
    runtime.refreshInteractiveState(ctx);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    runtime.workingLine.finishTool(event.toolCallId, ctx);
    runtime.refreshInteractiveState(ctx, true);
  });
}

function registerSessionStateEvents(pi: ExtensionAPI, runtime: ZentuiRuntime): void {
  pi.on("session_shutdown", (_event, ctx) => {
    runtime.liveContext.clear();
    runtime.interactionMetrics.shutdown();
    runtime.workingLine.dispose(ctx);
    runtime.cleanupUi(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    runtime.liveContext.clear();
    runtime.refreshInteractiveState(ctx);
  });
  pi.on("thinking_level_select", (_event, ctx) => {
    runtime.refreshInteractiveState(ctx);
  });
  pi.on("session_info_changed", (_event, ctx) => {
    runtime.refreshInteractiveState(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    runtime.liveContext.updateAfterCompaction(ctx.sessionManager.buildContextEntries());
    syncWithUsage(runtime, ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    runtime.liveContext.clear();
    syncWithUsage(runtime, ctx);
  });
}

export function registerSessionEvents(pi: ExtensionAPI, runtime: ZentuiRuntime): void {
  registerSessionStateEvents(pi, runtime);
  registerAgentEvents(pi, runtime);
  registerMessageEvents(pi, runtime);
  registerToolEvents(pi, runtime);
}
