import type { RunnerResult } from "../../types.ts";

export function semanticFromDiagnostics(
  hasBlocking: boolean,
  diagnosticCount: number,
): RunnerResult["semantic"] {
  if (hasBlocking) return "blocking";
  return diagnosticCount > 0 ? "warning" : "none";
}
