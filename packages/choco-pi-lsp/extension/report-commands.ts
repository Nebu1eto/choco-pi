import { getDegradationSummary } from "../clients/degradation-ledger.ts";
import * as path from "node:path";
import { getDiagnosticTracker } from "../clients/diagnostic-tracker.ts";
import { loadDispatchIntegration } from "../clients/dispatch/lazy.ts";
import { getAllToolStatuses } from "../clients/installer/index.ts";
import { getLSPService } from "../clients/lsp/index.ts";
import { buildMemorySample, formatMemoryHealthLine } from "../clients/memory-sampler.ts";
import { isDebugHeapEnabled, writeHeapSnapshotNowAsync } from "../clients/debug-heap.ts";
import { countRecentSmellsAsync, formatSmellsHealthLine } from "../clients/smells-rollup.ts";
import { t } from "../i18n.ts";
import { getEventLoopStats } from "../clients/event-loop-monitor.ts";
import type { ExtensionActivation } from "./activation.ts";
import { registerSessionCommand } from "./session-scope.ts";
import { processState } from "./process-state.ts";
import { notifyUi, snapshotSessionOwner } from "./shared.ts";

type ReportCtx = Parameters<
  Parameters<ExtensionActivation["pi"]["registerCommand"]>[1]["handler"]
>[1];
type Runtime = ExtensionActivation["runtime"];
type IsSessionOwner = () => boolean;
type DispatchIntegration = Awaited<ReturnType<typeof loadDispatchIntegration>>;
type DiagnosticStats = ReturnType<ReturnType<typeof getDiagnosticTracker>["getStats"]>;
type ToolStatus = Awaited<ReturnType<typeof getAllToolStatuses>>[number];

function debtSummary(score: number): string {
  if (score <= 30) return "✅ Codebase is healthy!";
  if (score <= 60) return "⚠️ Moderate debt - consider refactoring";
  return "🔴 High debt - run diagnostics_report mode=full for details";
}

async function showTechnicalDebtIndex(ctx: ReportCtx, isOwner: IsSessionOwner): Promise<void> {
  const { loadHistoryAsync, computeTDI } = await import("../clients/metrics-history.ts");
  const history = await loadHistoryAsync();
  if (!isOwner()) return;
  const tdi = computeTDI(history);
  const lines = [
    `📊 TECHNICAL DEBT INDEX: ${tdi.score}/100 (${tdi.grade})`,
    ``,
    `Files analyzed: ${tdi.filesAnalyzed}`,
    `Files with debt: ${tdi.filesWithDebt}`,
    `Avg MI: ${tdi.avgMI}`,
    `Total cognitive complexity: ${tdi.totalCognitive}`,
    ``,
    `Debt breakdown:`,
    `  Maintainability: ${tdi.byCategory.maintainability}% (MI-based)`,
    `  Cognitive: ${tdi.byCategory.cognitive}%`,
    `  Nesting: ${tdi.byCategory.nesting}%`,
    `  Max Cyclomatic: ${tdi.byCategory.maxCyclomatic}% (worst function)`,
    `  Entropy: ${tdi.byCategory.entropy}% (code unpredictability)`,
    ``,
    debtSummary(tdi.score),
  ];
  notifyUi(ctx, lines.join("\n"), "info");
}

async function writeProjectMap(ctx: ReportCtx): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  try {
    const { generateLensMap } = await import("../clients/lsp-map.ts");
    const result = await generateLensMap(cwd);
    const testNote =
      result.testFileCount > 0 ? `, ${result.testFileCount} test files excluded` : "";
    const twinNote =
      result.compiledTwinCount > 0 ? `, ${result.compiledTwinCount} compiled twins merged` : "";
    const ignoredNote =
      result.ignoredFileCount > 0 ? `, ${result.ignoredFileCount} gitignored files excluded` : "";
    const lines = [
      `🗺️ Project map written to ${result.filePath}`,
      `${result.fileCount} files, ${result.edgeCount} edges, ${result.externalCount} external deps excluded${testNote}${twinNote}${ignoredNote}.`,
    ];
    if (result.truncated) {
      lines.push(
        "Graph exceeded the map's node cap — showing the highest-degree files only (see the in-page note).",
      );
    }
    notifyUi(ctx, lines.join("\n"), "info");
  } catch (err) {
    notifyUi(
      ctx,
      `Failed to generate the project map: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
  }
}

function sessionAgeLabel(sessionStartedAt: number): string {
  const sessionMins = Math.floor((Date.now() - sessionStartedAt) / 60_000);
  const sessionHrs = Math.floor(sessionMins / 60);
  return sessionHrs > 0 ? `${sessionHrs}h ${sessionMins % 60}m` : `${sessionMins}m`;
}

function healthHeaderLines(runtime: Runtime, crashEntries: Array<[string, number]>): string[] {
  const totalCrashes = crashEntries.reduce((sum, [, count]) => sum + count, 0);
  const startedAt = new Date(runtime.sessionStartedAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const lines = [
    t("lens.health.title", "🩺 PI-LENS HEALTH"),
    `Session started: ${startedAt} (${sessionAgeLabel(runtime.sessionStartedAt)} ago)`,
    "",
    t("lens.health.crashes", "Pipeline crashes (session): {count}", {
      count: totalCrashes,
    }),
    t("lens.health.files", "Files affected: {count}", {
      count: crashEntries.length,
    }),
  ];
  if (crashEntries.length > 0) {
    lines.push("", t("lens.health.topCrashFiles", "Top crash files:"));
    for (const [file, count] of crashEntries.slice(0, 5)) {
      lines.push(`  ${path.basename(file)}: ${count}`);
    }
  }
  return lines;
}

function lastDispatchLines(dispatchIntegration: DispatchIntegration): string[] {
  const reports = dispatchIntegration.getLatencyReports();
  const last = reports.length > 0 ? reports[reports.length - 1] : undefined;
  if (!last) return ["", t("lens.health.noLatency", "No dispatch latency reports yet.")];
  const lines = [
    "",
    `Last dispatch: ${path.basename(last.filePath)} (${last.totalDurationMs}ms, ${last.totalDiagnostics} diagnostics)`,
  ];
  const slowRunners = [...last.runners].sort((a, b) => b.durationMs - a.durationMs).slice(0, 3);
  if (slowRunners.length > 0) {
    lines.push("Top runners (last dispatch):");
    for (const runner of slowRunners) {
      lines.push(`  ${runner.runnerId}: ${runner.durationMs}ms (${runner.status})`);
    }
  }
  return lines;
}

function diagnosticCounterLines(diagStats: DiagnosticStats): string[] {
  return [
    "",
    t("lens.health.diagnosticsShown", "Diagnostics shown: {count}", {
      count: diagStats.totalShown,
    }),
    t("lens.health.autoFixed", "Auto-fixed: {count}", {
      count: diagStats.totalAutoFixed,
    }),
    t("lens.health.agentFixed", "Agent-fixed: {count}", {
      count: diagStats.totalAgentFixed,
    }),
    t("lens.health.unresolved", "Unresolved carryover: {count}", {
      count: diagStats.totalUnresolved,
    }),
  ];
}

function eventLoopLines(): string[] {
  const elStats = getEventLoopStats();
  if (!elStats) return [];
  const lines = [
    "",
    `Event loop: worst genuine block ${processState.sessionWorstRealBlockMs}ms (session) · p99 ${elStats.p99Ms}ms · mean ${elStats.meanMs}ms (turn)`,
  ];
  if (processState.sessionWorstRealBlockMs > 100) {
    lines.push("  ⚠ a >100ms synchronous block can stutter the TUI — check latency.log (#192)");
  }
  if (processState.sessionSuspectedStalls > 0) {
    lines.push(
      `  ${processState.sessionSuspectedStalls} suspected system stall(s) (sleep/paging) this session — excluded from the block figure above (#1122)`,
    );
  }
  return lines;
}

async function heapSnapshotLines(): Promise<string[]> {
  if (!isDebugHeapEnabled()) return [];
  try {
    const snap = await writeHeapSnapshotNowAsync("lsp_health");
    if (!snap) return [];
    return [
      `Heap snapshot written: ${snap.path} (RSS ${Math.round(snap.rssBytes / (1024 * 1024))}MB, ${snap.durationMs}ms) — open in Chrome DevTools › Memory`,
    ];
  } catch {
    return [];
  }
}

async function processResourceLines(runtime: Runtime): Promise<string[]> {
  const lines: string[] = [];
  try {
    lines.push("", formatMemoryHealthLine(buildMemorySample(runtime.wordIndex)));
  } catch {}
  lines.push(...(await heapSnapshotLines()));
  try {
    lines.push(formatSmellsHealthLine(await countRecentSmellsAsync()));
  } catch {}
  return lines;
}

function noisyRuleLines(runtime: Runtime, diagStats: DiagnosticStats): string[] {
  const lines: string[] = [];
  if (diagStats.repeatOffenders.length > 0) {
    lines.push(t("lens.health.repeatOffenders", "Repeat offenders:"));
    for (const offender of diagStats.repeatOffenders.slice(0, 5)) {
      lines.push(
        `  ${path.basename(offender.filePath)}:${offender.line} ${offender.ruleId} (${offender.count}x)`,
      );
    }
  }
  if (diagStats.topViolations.length > 0) {
    lines.push(t("lens.health.topNoisyRules", "Top noisy rules:"));
    for (const v of diagStats.topViolations.slice(0, 5)) {
      const samplePath =
        v.samplePaths.length > 0
          ? path.relative(runtime.projectRoot, v.samplePaths[0]).replace(/\\/g, "/")
          : "";
      const pathSuffix = samplePath ? ` (e.g. ${samplePath})` : "";
      lines.push(`  ${v.ruleId}: ${v.count}${pathSuffix}`);
    }
  }
  return lines;
}

function lspServerLines(runtime: Runtime): string[] {
  const lspClients = getLSPService().getStatus();
  if (lspClients.length === 0) return ["", "LSP servers: none started"];
  const lines = ["", "LSP servers:"];
  for (const { serverId, root, connected } of lspClients) {
    const state = connected ? "✓" : "✗";
    const rootLabel = path.relative(runtime.projectRoot, root) || ".";
    lines.push(`  ${state} ${serverId} (${rootLabel})`);
  }
  return lines;
}

function cascadeLines(dispatchIntegration: DispatchIntegration): string[] {
  const cascadeStats = dispatchIntegration.getCascadeSessionStats();
  if (cascadeStats.runs === 0) return [];
  const lines = [
    "",
    `Cascade runs: ${cascadeStats.runs}`,
    `Cascade diagnostics surfaced: ${cascadeStats.diagnosticsSurfaced}`,
  ];
  if (cascadeStats.coldSnapshotTouches > 0) {
    lines.push(`Cold-snapshot touches: ${cascadeStats.coldSnapshotTouches}`);
  }
  return lines;
}

async function showRuntimeHealth(
  runtime: Runtime,
  ctx: ReportCtx,
  isOwner: IsSessionOwner,
): Promise<void> {
  const crashEntries = runtime.getCrashEntries().sort((a, b) => b[1] - a[1]);
  const dispatchIntegration =
    processState.loadedDispatchIntegration ?? (await loadDispatchIntegration());
  processState.loadedDispatchIntegration = dispatchIntegration;
  const diagStats = getDiagnosticTracker().getStats();
  const headerLines = healthHeaderLines(runtime, crashEntries);
  const slopScoreLine = dispatchIntegration.getDispatchSlopScoreLine();
  const resourceLines = await processResourceLines(runtime);
  if (!isOwner()) return;
  const lines = [
    ...headerLines,
    ...lastDispatchLines(dispatchIntegration),
    ...diagnosticCounterLines(diagStats),
    ...eventLoopLines(),
    ...resourceLines,
    ...noisyRuleLines(runtime, diagStats),
    ...lspServerLines(runtime),
    ...cascadeLines(dispatchIntegration),
  ];
  if (slopScoreLine) {
    lines.push("", slopScoreLine);
  }
  notifyUi(ctx, lines.join("\n"), "info");
}

async function showPerformance(runtime: Runtime, ctx: ReportCtx): Promise<void> {
  try {
    const { collectLatencyPerformance, renderLatencyPerformanceReport } =
      await import("../clients/performance-report.ts");
    const report = await collectLatencyPerformance({
      sessionStartedAt: runtime.sessionStartedAt,
    });
    const degradations = getDegradationSummary();
    const degradationText = degradations.length
      ? `\n\nDegradations:\n${degradations.map((group) => `  ${group.kind}: ${group.count} (${group.latestReasons.at(-1)?.subject}: ${group.latestReasons.at(-1)?.reason})`).join("\n")}`
      : "";
    notifyUi(ctx, `${renderLatencyPerformanceReport(report)}${degradationText}`, "info");
  } catch (err) {
    notifyUi(
      ctx,
      `Failed to read performance telemetry: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
  }
}

interface ToolSourceSection {
  source: ToolStatus["source"];
  heading: (count: number) => string;
  line: (tool: ToolStatus) => string;
}

const INSTALLED_TOOL_SECTIONS: readonly ToolSourceSection[] = [
  {
    source: "global-path",
    heading: (count) => `📍 Global PATH (${count}):`,
    line: (tool) => `  ✓ ${tool.name}${tool.version ? ` (${tool.version})` : ""}`,
  },
  {
    source: "npm-global",
    heading: (count) => `📦 npm global (${count}):`,
    line: (tool) => `  ✓ ${tool.name}`,
  },
  {
    source: "pip-user",
    heading: (count) => `🐍 pip user (${count}):`,
    line: (tool) => `  ✓ ${tool.name}`,
  },
  {
    source: "github-release",
    heading: (count) => `⬇️ GitHub releases (${count}):`,
    line: (tool) => `  ✓ ${tool.name}`,
  },
  {
    source: "choco-pi-lsp-auto",
    heading: (count) => `🤖 Auto-installed (${count}):`,
    line: (tool) => `  ✓ ${tool.name}`,
  },
  {
    source: "npx-fallback",
    heading: (count) => `📦 npx fallback (${count} - on-demand install):`,
    line: (tool) => `  ⬜ ${tool.name}`,
  },
];

function missingToolLines(statuses: ToolStatus[]): string[] {
  const trulyMissing = statuses.filter((s) => s.source === "not-installed" && s.strategy !== "npm");
  if (trulyMissing.length === 0) return [];
  return [
    "",
    `❌ Missing (${trulyMissing.length}):`,
    ...trulyMissing.map((tool) => `  ✗ ${tool.name} (${tool.strategy})`),
    "",
    "Note: GitHub-release tools auto-install when you open files of those languages",
  ];
}

async function showToolStatus(ctx: ReportCtx): Promise<void> {
  const statuses = await getAllToolStatuses();
  const lines: string[] = [
    "🔧 PI-LENS TOOLS STATUS",
    "",
    `Installed: ${statuses.filter((s) => s.installed).length}/${statuses.length}`,
  ];
  for (const section of INSTALLED_TOOL_SECTIONS) {
    const tools = statuses.filter((s) => s.source === section.source);
    if (tools.length === 0) continue;
    lines.push("", section.heading(tools.length), ...tools.map(section.line));
  }
  lines.push(...missingToolLines(statuses));
  notifyUi(ctx, lines.join("\n"), "info");
}

export function registerReportCommands(activation: ExtensionActivation): void {
  const { pi, runtime, activationState } = activation;
  registerSessionCommand(pi, "lens-tdi", {
    description: "Show Technical Debt Index (TDI) and project health trend. Usage: /lens-tdi",
    handler: async (_args, ctx) =>
      showTechnicalDebtIndex(ctx, snapshotSessionOwner(activationState)),
  });

  registerSessionCommand(pi, "lens-map", {
    description:
      "Render the review graph as a self-contained interactive HTML project map (pan/zoom/hover/click) and write it to disk. Usage: /lens-map",
    handler: async (_args, ctx) => writeProjectMap(ctx),
  });

  registerSessionCommand(pi, "lens-health", {
    description:
      "Show choco-pi-lsp runtime health: pipeline crashes, slow runners, and last dispatch latency. Usage: /lens-health",
    handler: async (_args, ctx) =>
      showRuntimeHealth(runtime, ctx, snapshotSessionOwner(activationState)),
  });

  registerSessionCommand(pi, "lens-perf", {
    description:
      "Show the slowest latency-log phases by p50 and p99 for the current process session and machine-wide active log window. Usage: /lens-perf",
    handler: async (_args, ctx) => showPerformance(runtime, ctx),
  });

  registerSessionCommand(pi, "lens-tools", {
    description:
      "Show choco-pi-lsp tool installation status: globally installed, auto-installed, or npx fallback. Usage: /lens-tools",
    handler: async (_args, ctx) => showToolStatus(ctx),
  });
}
