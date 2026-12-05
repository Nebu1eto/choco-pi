import * as path from "node:path";
import { PathKeyedMap } from "../../path-keyed-map.ts";
import { normalizeFilePathLexical } from "../../path-utils.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { findNearestDirWithMarker } from "../../workspace-topology.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { nonEmpty } from "../utils/falsy-fallback.ts";
import { failedResult, isWithin } from "./utils/helm-shared.ts";
import { semanticFromDiagnostics } from "./utils/runner-result.ts";
import {
  createAvailabilityChecker,
  resolveAvailableOrInstall,
  type AvailabilityOutcome,
} from "./utils/runner-helpers.ts";

const helm = createAvailabilityChecker("helm", ".exe");
const inFlightByChartRoot = new PathKeyedMap<Promise<RunnerResult>>(normalizeFilePathLexical);
const HELM_LINT_TIMEOUT_MS = 30_000;

const SKIPPED: RunnerResult = {
  status: "skipped",
  diagnostics: [],
  semantic: "none",
};

interface DiagnosticLocation {
  filePath: string;
  line?: number;
  message: string;
}

function diagnosticLocation(message: string, chartRoot: string): DiagnosticLocation {
  const location = /(?:^|\s)([^:\r\n]+\.(?:ya?ml|tpl|json))(?::(\d+))?(?::\d+)?(?::|\s)/i.exec(
    message,
  );
  if (!location) {
    return { filePath: path.join(chartRoot, "Chart.yaml"), message };
  }
  const candidate = path.resolve(chartRoot, location[1]);
  return {
    filePath: isWithin(chartRoot, candidate) ? candidate : path.join(chartRoot, "Chart.yaml"),
    line: location[2] ? Number(location[2]) : undefined,
    message,
  };
}

export function parseHelmLintOutput(raw: string, chartRoot: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\[(INFO|WARNING|ERROR)\]\s*(.+)$/.exec(line.trim());
    if (!match) {
      const last = diagnostics[diagnostics.length - 1];
      if (last && /^\s+\S/.test(line)) {
        last.message += `
${line.trim()}`;
      }
      continue;
    }
    const level = match[1];
    const location = diagnosticLocation(match[2].trim(), chartRoot);
    const severity = helmLevelSeverity(level);
    diagnostics.push({
      id: `helm-lint-${diagnostics.length + 1}-${level.toLowerCase()}`,
      message: location.message,
      filePath: location.filePath,
      line: location.line,
      column: 1,
      severity,
      semantic: severity === "error" ? "blocking" : "warning",
      tool: "helm-lint",
      rule: level.toLowerCase(),
      fixable: false,
    });
  }
  return diagnostics;
}

function helmLevelSeverity(level: string): Diagnostic["severity"] {
  if (level === "ERROR") return "error";
  if (level === "WARNING") return "warning";
  return "info";
}

type HelmSpawnResult = Awaited<ReturnType<typeof safeSpawnAsync>>;

function typedSpawnFailureKind(
  typedFailure: string,
  failure: HelmSpawnResult["failure"],
): Parameters<typeof failedResult>[0] {
  if (typedFailure === "tool-not-found") return "unavailable";
  if (typedFailure === "timeout") return "timeout";
  if (typedFailure === "killed" && failure === "aborted") return "aborted";
  return "server_error";
}

function helmLintSpawnFailure(result: HelmSpawnResult): RunnerResult | undefined {
  const typedFailure = result.spawnFailure?.kind;
  if (typedFailure) {
    return failedResult(
      typedSpawnFailureKind(typedFailure, result.failure),
      nonEmpty(result.error?.message) ?? `helm lint ${typedFailure}`,
    );
  }
  if (result.failure) {
    return failedResult(
      result.failure === "timeout" ? "timeout" : result.failure,
      nonEmpty(result.error?.message) ?? `helm lint ${result.failure}`,
    );
  }
  if (result.outputTruncated) {
    return failedResult("parser_error", "helm lint output was truncated before parsing completed");
  }
  return undefined;
}

async function lintChart(chartRoot: string, cwd: string): Promise<RunnerResult> {
  const cmd = await resolveAvailableOrInstall(helm, "helm", cwd);
  if (!cmd) {
    const outcome: AvailabilityOutcome | null = helm.getOutcome(cwd);
    return {
      status: "failed",
      diagnostics: [],
      semantic: "warning",
      failureKind: "unavailable",
      failureMessage: `helm unavailable (${outcome ?? "unknown"})`,
    };
  }

  const result = await safeSpawnAsync(cmd, ["lint", chartRoot], {
    cwd,
    timeout: HELM_LINT_TIMEOUT_MS,
    deadlineAt: Date.now() + HELM_LINT_TIMEOUT_MS,
    resourceLabel: "helm-lint",
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
  const diagnostics = parseHelmLintOutput(output, chartRoot);
  const spawnFailure = helmLintSpawnFailure(result);
  if (spawnFailure) return spawnFailure;
  const hasErrorDiagnostic = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  if (result.status !== 0 && !hasErrorDiagnostic) {
    return failedResult(
      output.trim() ? "parser_error" : "server_error",
      output.trim() || "helm lint exited without an error diagnostic",
    );
  }
  return {
    status: "succeeded",
    diagnostics,
    semantic: semanticFromDiagnostics(hasErrorDiagnostic, diagnostics.length),
  };
}

const helmLintRunner: RunnerDefinition = {
  id: "helm-lint",
  appliesTo: ["yaml", "helm-template"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  skipTestFiles: false,
  timeoutMs: 35_000,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const workspaceRoot = path.resolve(ctx.projectRoot ?? ctx.cwd);
    const startDir = path.dirname(path.resolve(ctx.filePath));
    const discovered = await findNearestDirWithMarker(startDir, "chartYamlPath");
    if (!discovered) return SKIPPED;
    const chartRoot = path.resolve(discovered);
    if (!isWithin(workspaceRoot, chartRoot)) return SKIPPED;
    const existing = inFlightByChartRoot.get(chartRoot);
    if (existing) return existing;
    const promise = lintChart(chartRoot, ctx.cwd).finally(() => {
      if (inFlightByChartRoot.get(chartRoot) === promise) inFlightByChartRoot.delete(chartRoot);
    });
    inFlightByChartRoot.set(chartRoot, promise);
    return promise;
  },
};

export default helmLintRunner;
