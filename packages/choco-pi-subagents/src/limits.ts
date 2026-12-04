import {
  type BeforeAgentStartEventResult,
  defineTool,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { int, obj, opt } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { promiseFrom } from "./promise-from.ts";

export const MAX_CONCURRENT_SANITY_CAP = 1024;
export const SUBAGENT_DEPTH_CEILING = 16;

export interface SubagentLimitController {
  getMaxConcurrent(): number;
  setMaxConcurrent(value: number): void;
  getMaxSubagentDepth(): number;
  setMaxSubagentDepth(value: number): void;
  getActiveCount(): number;
  getScheduledActiveCount(): number;
}

export interface SubagentReminderSource {
  getMaxConcurrent(): number;
  getMaxSubagentDepth(): number;
  getActiveCount(): number;
  getScheduledActiveCount(): number;
  depth?: number;
}

export interface SubagentLimitUpdate {
  maxConcurrent?: number;
  maxSubagentDepth?: number;
}

export function normalizeMaxConcurrent(value: number): number {
  if (value === 0) return 0;
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_CONCURRENT_SANITY_CAP, Math.max(1, Math.floor(value)));
}

export function schedulingMaxConcurrent(value: number): number {
  return value === 0 ? MAX_CONCURRENT_SANITY_CAP : value;
}

export function formatConcurrencyCap(value: number): string {
  return value === 0 ? "unlimited" : String(value);
}

function formatActivityCounts(scheduled: number, tree: number, maxConcurrent: number): string {
  return `${scheduled} scheduled / cap ${formatConcurrencyCap(maxConcurrent)}; ${tree} in tree`;
}

export function formatSubagentLimits(controller: SubagentLimitController): string {
  const maxConcurrent = controller.getMaxConcurrent();
  const concurrency =
    maxConcurrent === 0
      ? `unlimited (sanity cap ${MAX_CONCURRENT_SANITY_CAP})`
      : String(maxConcurrent);
  return (
    `subagent limits: max_concurrent=${concurrency}, ` +
    `max_subagent_depth=${controller.getMaxSubagentDepth()}; ` +
    formatActivityCounts(
      controller.getScheduledActiveCount(),
      controller.getActiveCount(),
      maxConcurrent,
    )
  );
}

export function applySubagentLimits(
  update: SubagentLimitUpdate,
  controller: SubagentLimitController,
): string {
  if (update.maxConcurrent !== undefined) {
    controller.setMaxConcurrent(update.maxConcurrent);
  }
  if (update.maxSubagentDepth !== undefined) {
    controller.setMaxSubagentDepth(update.maxSubagentDepth);
  }
  return formatSubagentLimits(controller);
}

export function buildSubagentReminder(source: SubagentReminderSource): string | undefined {
  const tree = source.getActiveCount();
  if (tree === 0) return undefined;
  const maxDepth = source.getMaxSubagentDepth();
  const position =
    source.depth === undefined ? "" : `; current depth ${source.depth} of ${maxDepth}`;
  return (
    `<system-reminder>Turn-start subagent snapshot (historical after this turn): ${formatActivityCounts(
      source.getScheduledActiveCount(),
      tree,
      source.getMaxConcurrent(),
    )}; inherited depth ceiling ${maxDepth}` + `${position}</system-reminder>`
  );
}

export function subagentStatusMessage(
  source: SubagentReminderSource,
): BeforeAgentStartEventResult | undefined {
  const reminder = buildSubagentReminder(source);
  if (reminder === undefined) return undefined;
  return {
    message: {
      customType: "subagent-status",
      content: reminder,
      display: false,
    },
  };
}

export function registerSubagentStatusMessage(
  pi: Pick<ExtensionAPI, "on">,
  source: SubagentReminderSource,
): void {
  pi.on("before_agent_start", () => subagentStatusMessage(source));
}

export function createSubagentLimitsTool(controller: SubagentLimitController): ToolDefinition {
  return defineTool({
    name: "subagent_limits",
    label: "Manage subagent limits",
    description:
      "Read or adjust subagent limits only when the user asks for a different limit. " +
      "Values apply to this session only and are not persisted. " +
      "max_concurrent=0 means unlimited concurrency (with a sanity cap of 1024).",
    promptSnippet: "Inspect or adjust this session's subagent limits.",
    parameters: hostParams(
      obj(
        {
          max_concurrent: opt(
            int({
              minimum: 0,
              maximum: Number.MAX_SAFE_INTEGER,
              description: "Maximum concurrency; 0 means unlimited.",
            }),
          ),
          max_subagent_depth: opt(
            int({
              minimum: 0,
              maximum: SUBAGENT_DEPTH_CEILING,
              description: "Maximum nesting depth; 0 or 1 disables nesting.",
            }),
          ),
        },
        { open: false },
      ),
    ),
    execute: (_toolCallId, params) =>
      promiseFrom(() => ({
        content: [
          {
            type: "text" as const,
            text: applySubagentLimits(
              { maxConcurrent: params.max_concurrent, maxSubagentDepth: params.max_subagent_depth },
              controller,
            ),
          },
        ],
        details: {},
      })),
  });
}
