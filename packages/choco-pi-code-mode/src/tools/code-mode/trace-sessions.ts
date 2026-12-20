import type { BoundaryValue } from "../boundary.ts";
import { isNumberValue, isObjectValue } from "../boundary.ts";
import type { RuntimeToolTrace } from "./types.ts";

export function numericSessionId(value: BoundaryValue): number | undefined {
  if (isObjectValue(value) && isNumberValue(value.session_id)) return value.session_id;
  return undefined;
}

export function runningExecSessionIds(traces: readonly RuntimeToolTrace[]): number[] {
  const sessionIds = new Set<number>();
  for (const trace of traces) {
    if (trace.status !== "done") continue;
    const details = trace.result?.details;
    const resultSessionId = numericSessionId(details);
    if (trace.name === "exec_command" && resultSessionId !== undefined) {
      sessionIds.add(resultSessionId);
      continue;
    }
    if (trace.name !== "write_stdin") continue;
    const inputSessionId = numericSessionId(trace.input);
    if (inputSessionId === undefined) continue;
    if (resultSessionId === undefined) sessionIds.delete(inputSessionId);
    else sessionIds.add(resultSessionId);
  }
  return [...sessionIds];
}
