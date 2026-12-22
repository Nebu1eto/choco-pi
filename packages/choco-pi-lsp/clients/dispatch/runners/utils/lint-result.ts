import type { Diagnostic, RunnerResult } from "../../types.ts";

export function lintResult(diagnostics: Diagnostic[]): RunnerResult {
  if (diagnostics.length === 0) {
    return { status: "succeeded", diagnostics: [], semantic: "none" };
  }
  const hasBlocking = diagnostics.some((diagnostic) => diagnostic.semantic === "blocking");
  return {
    status: hasBlocking ? "failed" : "succeeded",
    diagnostics,
    semantic: hasBlocking ? "blocking" : "warning",
  };
}
