import { readObjectProperty, type LspBoundaryValue } from "./runtime-guards.ts";
import { logLatency } from "./latency-logger.ts";

export type ToolSetMutationReason = "session_rebuild_restore" | "lazy_activation";

export interface ToolSetMutation {
  addedCount: number;
  removedCount: number;
  reason: ToolSetMutationReason;
  deferralApplies: boolean;
}

export function supportsDeferredTools(model: LspBoundaryValue): boolean {
  return readObjectProperty(readObjectProperty(model, "compat"), "supportsToolReferences") === true;
}

export function isFreshSessionStart(reason: LspBoundaryValue): boolean {
  return reason === undefined || reason === "startup" || reason === "new";
}

export function recordToolSetMutation(mutation: ToolSetMutation): void {
  logLatency({
    type: "phase",
    filePath: "<choco-pi-lsp>",
    phase: "tool_set_mutation",
    durationMs: 0,
    metadata: { ...mutation },
  });
}
