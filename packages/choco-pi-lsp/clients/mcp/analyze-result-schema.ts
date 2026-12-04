import { arr, bool, compile, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { RuntimeGuard } from "../../tools/runtime-values.ts";
import type { McpAnalyzeResult } from "./analyze.ts";

const McpAnalyzeDiagnosticSchema = obj(
  {
    line: opt(num()),
    column: opt(num()),
    severity: oneOf(["error", "warning", "info", "hint"]),
    semantic: oneOf(["blocking", "warning", "fixed", "silent", "none"]),
    tool: str(),
    rule: opt(str()),
    code: opt(str()),
    message: str(),
    fixable: opt(bool()),
    fixSuggestion: opt(str()),
  },
  { open: true },
);

const McpRunnerLatencySchema = obj(
  { runnerId: str(), durationMs: num(), status: str(), diagnosticCount: num() },
  { open: true },
);

const McpAnalyzeResultSchema = obj(
  {
    filePath: str(),
    cwd: str(),
    fileKind: opt(str()),
    durationMs: num(),
    hasBlockers: bool(),
    counts: obj(
      { diagnostics: num(), blockers: num(), warnings: num(), fixed: num() },
      { open: true },
    ),
    diagnostics: arr(McpAnalyzeDiagnosticSchema),
    lsp: opt(
      obj(
        { ran: bool(), status: str(), diagnosticCount: num(), durationMs: num() },
        { open: true },
      ),
    ),
    latency: opt(
      obj(
        { totalDurationMs: num(), stoppedEarly: bool(), runners: arr(McpRunnerLatencySchema) },
        { open: true },
      ),
    ),
  },
  { open: true },
);

export const isMcpAnalyzeResult: RuntimeGuard<McpAnalyzeResult> =
  compile(McpAnalyzeResultSchema).check;
