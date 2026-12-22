import { rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import type { AssistantUsage } from "../runner/result-collection.ts";
import type { AgentRecord } from "../types.ts";
import { addModelUsage, type ModelUsage } from "../usage.ts";
import type { ManagerState, SubagentUsageSink } from "./contracts.ts";

export const SUBAGENT_USAGE_KIND = "subagent";

export interface RunUsageReport {
  readonly owner: string | undefined;
  note(usage: AssistantUsage): void;
  report(): void;
}

export function setUsageSink(mgr: ManagerState, sink: SubagentUsageSink | undefined): void {
  mgr.usageSink = sink;
}

export function beginRunUsage(mgr: ManagerState, record: AgentRecord): RunUsageReport {
  const owner = mgr.usageSink?.rootSessionId;
  const ledger = new Map<string, ModelUsage>();
  let reported = false;
  return {
    owner,
    note(usage) {
      if (!reported && usage.attribution !== undefined) addModelUsage(ledger, usage.attribution);
    },
    report() {
      if (reported) return;
      reported = true;
      const sink = mgr.usageSink;
      if (owner === undefined || sink === undefined || sink.rootSessionId !== owner) return;
      const note = record.alias ?? record.handle ?? record.type;
      try {
        for (const { provider, model, usage } of ledger.values()) {
          sink.append({ kind: SUBAGENT_USAGE_KIND, provider, model, usage, note });
        }
      } catch (error) {
        rethrowUnlessStaleContext(error);
      }
    },
  };
}
