import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { resumeAgent } from "../agent-runner.ts";
import { resolveAgentMaxTurns } from "../runner/turn-limit.ts";
import type { AgentRecord } from "../types.ts";
import { addUsage } from "../usage.ts";
import { dependencyCompletionGuard } from "./dependency-guard.ts";
import type { ManagerState, ResumeOptions, RunBudgetState } from "./contracts.ts";
import { isBudgetedToolActivity } from "./state.ts";
import type { RunUsageReport } from "./usage-report.ts";

export type SessionRecord = AgentRecord & { session: AgentSession };

export function hasSession(record: AgentRecord | undefined): record is SessionRecord {
  return record?.session !== undefined;
}

export interface ResumeRunnerInputs {
  mgr: ManagerState;
  record: AgentRecord;
  generation: number;
  runBudget: RunBudgetState;
  runUsage: RunUsageReport;
  options: ResumeOptions | undefined;
  signal: AbortSignal;
}

export function resumeRunnerOptions(
  inputs: ResumeRunnerInputs,
): NonNullable<Parameters<typeof resumeAgent>[2]> {
  const { mgr, record, generation, runBudget, runUsage, options } = inputs;
  return {
    onFinishAttempt: dependencyCompletionGuard(mgr, record, generation),
    maxTurns: resolveAgentMaxTurns(record.type, options?.maxTurns),
    onToolActivity: (activity) => {
      if (isBudgetedToolActivity(activity)) {
        runBudget.controller?.noteToolActivity(activity.type);
      }
      if (activity.type === "end") record.toolUses++;
      options?.onToolActivity?.(activity);
    },
    onAssistantUsage: (usage) => {
      runBudget.controller?.noteUsage(usage);
      addUsage(record.lifetimeUsage, usage);
      runUsage.note(usage);
      options?.onAssistantUsage?.(usage);
    },
    onCompaction: (info) => {
      record.compactionCount++;
      mgr.onCompact?.(record, info);
      options?.onCompaction?.(info);
    },
    signal: inputs.signal,
  };
}
