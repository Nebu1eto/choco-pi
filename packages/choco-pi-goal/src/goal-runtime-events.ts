import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { GoalRuntimeEventHandlers } from "./goal-runtime-event-handler-types.ts";

let installedHandlers: GoalRuntimeEventHandlers | undefined;

export function replayGoalSessionStart(
  event: Parameters<GoalRuntimeEventHandlers["onSessionStart"]>[0],
  ctx: Parameters<GoalRuntimeEventHandlers["onSessionStart"]>[1],
): ReturnType<GoalRuntimeEventHandlers["onSessionStart"]> | undefined {
  return installedHandlers?.onSessionStart(event, ctx);
}

export function replayGoalBeforeAgentStart(
  event: Parameters<GoalRuntimeEventHandlers["onBeforeAgentStart"]>[0],
  ctx: Parameters<GoalRuntimeEventHandlers["onBeforeAgentStart"]>[1],
): ReturnType<GoalRuntimeEventHandlers["onBeforeAgentStart"]> | undefined {
  return installedHandlers?.onBeforeAgentStart(event, ctx);
}

export function registerGoalRuntimeEvents(
  pi: ExtensionAPI,
  controller: GoalRuntimeEventHandlers,
): void {
  installedHandlers = controller;
  pi.on("input", (event, ctx) => controller.onInput(event, ctx));
  pi.on("context", (event, ctx) => controller.onContext(event, ctx));
  pi.on("session_start", (event, ctx) => controller.onSessionStart(event, ctx));
  pi.on("session_tree", (event, ctx) => controller.onSessionTree(event, ctx));
  pi.on("before_agent_start", (event, ctx) => controller.onBeforeAgentStart(event, ctx));
  pi.on("agent_start", (event, ctx) => controller.onAgentStart(event, ctx));
  pi.on("message_start", (event, ctx) => controller.onMessageStart(event, ctx));
  pi.on("turn_start", (event, ctx) => controller.onTurnStart(event, ctx));
  pi.on("tool_execution_end", (event, ctx) => controller.onToolExecutionEnd(event, ctx));
  pi.on("turn_end", (event, ctx) => controller.onTurnEnd(event, ctx));
  pi.on("agent_end", (event, ctx) => controller.onAgentEnd(event, ctx));
  pi.on("session_before_compact", (event, ctx) => controller.onSessionBeforeCompact(event, ctx));
  pi.on("session_compact", (event, ctx) => controller.onSessionCompact(event, ctx));
  pi.on("session_shutdown", (event, ctx) => controller.onSessionShutdown(event, ctx));
}
