import { compactRenderResult } from "./render-compact.ts";
import { isRuntimeString } from "./runtime-values.ts";
import { scanningSummaryLine } from "./scan-progress.ts";

interface DiagnosticsRenderDetails {
  mode?: string;
  phase?: string;
  completed?: number;
  total?: number;
  actionableWarnings?: number;
  qualityIssues?: number;
  projectDiagnostics?: number;
  filesWithIssues?: number;
  filesChecked?: number;
  totalBlocking?: number;
  totalErrors?: number;
  totalWarnings?: number;
  coldRunners?: string[];
  failedAnalyzers?: { id: string; summary: string }[];
}

function runnerHealthSuffix(details: DiagnosticsRenderDetails | undefined): string {
  const coldSuffix =
    details?.coldRunners && details.coldRunners.length > 0
      ? ` (${details.coldRunners.length} cold: ${details.coldRunners.join(", ")})`
      : "";
  const failedSuffix =
    details?.failedAnalyzers && details.failedAnalyzers.length > 0
      ? ` (${details.failedAnalyzers.length} failed: ${details.failedAnalyzers.map((item) => item.id).join(", ")})`
      : "";
  return `${coldSuffix}${failedSuffix}`;
}

function deltaSummary(details: DiagnosticsRenderDetails | undefined, healthSuffix: string): string {
  const aw = details?.actionableWarnings ?? 0;
  const cq = details?.qualityIssues ?? 0;
  const pd = details?.projectDiagnostics ?? 0;
  if (aw + cq + pd === 0) return `diagnostics_report delta — clean${healthSuffix}`;
  return `diagnostics_report delta — ${aw} actionable · ${cq} quality · ${pd} project${healthSuffix}`;
}

function sweepSummary(
  mode: string,
  details: DiagnosticsRenderDetails | undefined,
  healthSuffix: string,
): string {
  const b = details?.totalBlocking ?? 0;
  const e = details?.totalErrors ?? 0;
  const w = details?.totalWarnings ?? 0;
  const files = details?.filesWithIssues ?? details?.filesChecked ?? 0;
  if (b + e + w === 0) {
    return `diagnostics_report ${mode} — clean (${files} files)${healthSuffix}`;
  }
  return `diagnostics_report ${mode} — ${b} blocking · ${e} errors · ${w} warnings (${files} files)${healthSuffix}`;
}

export const renderDiagnosticsReportResult = compactRenderResult<DiagnosticsRenderDetails>(
  ({ details, args, isError, text }) => {
    const scanning = scanningSummaryLine(details, text);
    if (scanning) return scanning;
    const mode = details?.mode ?? (isRuntimeString(args.mode) ? args.mode : "delta");
    if (isError) {
      return `diagnostics_report ${mode} — ${text.split("\n")[0] ?? "error"}`;
    }
    const healthSuffix = runnerHealthSuffix(details);
    if (mode === "delta") return deltaSummary(details, healthSuffix);
    return sweepSummary(mode, details, healthSuffix);
  },
);
