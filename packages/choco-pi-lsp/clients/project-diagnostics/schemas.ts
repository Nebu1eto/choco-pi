import { arr, bool, compile, lit, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { RuntimeGuard } from "../../tools/runtime-values.ts";
import type { ProjectDiagnosticsDeltaReport, ProjectDiagnosticsSnapshot } from "./types.ts";

const ProjectDiagnosticSchema = obj(
  {
    filePath: str(),
    line: opt(num()),
    column: opt(num()),
    severity: oneOf(["error", "warning", "info", "hint"]),
    semantic: opt(oneOf(["blocking", "warning", "none"])),
    tool: str(),
    runner: str(),
    rule: opt(str()),
    code: opt(str()),
    message: str(),
    source: oneOf(["lsp", "dispatch", "project-scan"]),
  },
  { open: true },
);

export const isProjectDiagnosticsSnapshot: RuntimeGuard<ProjectDiagnosticsSnapshot> = compile(
  obj(
    {
      version: num(),
      cwd: str(),
      tier: oneOf(["cheap", "all"]),
      scannedAt: str(),
      diagnostics: arr(ProjectDiagnosticSchema),
      filesScanned: num(),
      runners: arr(str()),
      treeSitterStatus: opt(lit("wasm_aborted_restart_required")),
      unsafeRoot: opt(bool()),
      scanTruncated: opt(bool()),
      generatedFileSkips: opt(num()),
      generatedNameOnlySkips: opt(num()),
      generatedDirSkips: opt(num()),
    },
    { open: true },
  ),
).check;

export const isProjectDiagnosticsDeltaReport: RuntimeGuard<ProjectDiagnosticsDeltaReport> = compile(
  obj(
    {
      version: num(),
      cwd: str(),
      generatedAt: str(),
      sessionId: str(),
      turnIndex: num(),
      projectSeqStart: opt(num()),
      projectSeqEnd: opt(num()),
      diagnostics: arr(ProjectDiagnosticSchema),
      sources: arr(str()),
    },
    { open: true },
  ),
).check;
