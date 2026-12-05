import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import type { CacheManager, ModifiedRange } from "./cache-manager.ts";
import type { Diagnostic } from "./dispatch/types.ts";
import { toRunnerDisplayPath, toRunnerDisplayPathAsync } from "./dispatch/runner-context.ts";
import { getProjectDataDirAsync } from "./file-utils.ts";
import { normalizeMapKey } from "./path-utils.ts";

export interface CodeQualityWarningRecord {
  id: string;
  filePath: string;
  displayPath: string;
  line?: number;
  column?: number;
  severity: "warning" | "info" | "hint";
  tool: string;
  rule?: string;
  code?: string;
  message: string;
  category: "maintainability" | "type-safety" | "duplication" | "style" | "other";
  origin: "dispatch";
}

export interface CodeQualityWarningsHistoryEntry {
  timestamp: string;
  sessionId: string;
  turnIndex: number;
  projectSeq?: number;
  filePath: string;
  displayPath: string;
  fileSeq?: number;
  line?: number;
  column?: number;
  severity: "warning" | "info" | "hint";
  tool: string;
  rule?: string;
  code?: string;
  message: string;
  category: CodeQualityWarningRecord["category"];
  warningId: string;
}

export interface CodeQualityWarningsReport {
  generatedAt: string;
  scope: "turn_delta";
  sessionId: string;
  turnIndex: number;
  projectSeqStart?: number;
  projectSeqEnd?: number;
  deltaOnly: true;
  files: Array<{
    filePath: string;
    displayPath: string;
    fileSeq?: number;
    warnings: CodeQualityWarningRecord[];
  }>;
  summary: {
    warnings: number;
    files: number;
    byTier?: { warning: number; info: number; hint: number };
    topRules: Array<{ rule: string; count: number }>;
  };
}

const TIER_BUDGET_ORDER: Array<CodeQualityWarningRecord["severity"]> = ["warning", "info", "hint"];

function normalizeMessage(message: string): string {
  return message.replace(/\s+/g, " ").trim().toLowerCase();
}

function hashText(value: string, length = 10): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function relativeFile(filePath: string, cwd: string): string {
  const rel = path.relative(cwd, filePath).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : normalizeMapKey(filePath);
}

function createCodeQualityWarningId(args: {
  cwd: string;
  filePath: string;
  tool?: string;
  rule?: string;
  code?: string | number;
  message: string;
  line?: number;
}): string {
  const parts = [
    relativeFile(args.filePath, args.cwd),
    args.tool ?? "",
    args.rule ?? "",
    String(args.code ?? ""),
    normalizeMessage(args.message),
    String(args.line ?? ""),
  ];
  return `cq:${hashText(parts.join("|"))}`;
}

function categorize(diagnostic: Diagnostic): CodeQualityWarningRecord["category"] {
  const haystack =
    `${diagnostic.tool} ${diagnostic.rule ?? ""} ${diagnostic.code ?? ""} ${diagnostic.message}`.toLowerCase();
  if (haystack.includes("type") || haystack.includes("any")) return "type-safety";
  if (haystack.includes("complex") || haystack.includes("fan-out") || haystack.includes("fanout"))
    return "maintainability";
  if (haystack.includes("duplicate") || haystack.includes("similar")) return "duplication";
  if (haystack.includes("style") || haystack.includes("format")) return "style";
  return "other";
}

function lineInModifiedRanges(line: number | undefined, ranges: ModifiedRange[]): boolean {
  if (line === undefined) return true;
  if (ranges.length === 0) return true;
  return ranges.some((range) => line >= range.start - 2 && line <= range.end + 2);
}

function isCodeQualityCandidate(diagnostic: Diagnostic): boolean {
  if (diagnostic.semantic !== "warning" && diagnostic.semantic !== "none") return false;
  if (diagnostic.severity === "error") return false;
  if (diagnostic.fixable || diagnostic.fixSuggestion || diagnostic.autoFixAvailable) return false;
  return true;
}

function codeQualityRecordFor(
  diagnostic: Diagnostic,
  cwd: string,
  filePath: string,
  displayPath: string,
): CodeQualityWarningRecord {
  return {
    id: createCodeQualityWarningId({
      cwd,
      filePath,
      tool: diagnostic.tool,
      rule: diagnostic.rule,
      code: diagnostic.code,
      message: diagnostic.message,
      line: diagnostic.line,
    }),
    filePath,
    displayPath,
    line: diagnostic.line,
    column: diagnostic.column,
    severity: codeQualitySeverity(diagnostic.severity),
    tool: diagnostic.tool,
    rule: diagnostic.rule,
    code: diagnostic.code,
    message: diagnostic.message,
    category: categorize(diagnostic),
    origin: "dispatch",
  };
}

export function recordFromCodeQualityDiagnostic(
  diagnostic: Diagnostic,
  cwd: string,
): CodeQualityWarningRecord | undefined {
  if (!isCodeQualityCandidate(diagnostic)) return undefined;
  const filePath = path.resolve(cwd, diagnostic.filePath);
  return codeQualityRecordFor(diagnostic, cwd, filePath, toRunnerDisplayPath(cwd, filePath));
}

export async function recordFromCodeQualityDiagnosticAsync(
  diagnostic: Diagnostic,
  cwd: string,
): Promise<CodeQualityWarningRecord | undefined> {
  if (!isCodeQualityCandidate(diagnostic)) return undefined;
  const filePath = path.resolve(cwd, diagnostic.filePath);
  const displayPath = await toRunnerDisplayPathAsync(cwd, filePath);
  return codeQualityRecordFor(diagnostic, cwd, filePath, displayPath);
}

function codeQualitySeverity(severity: string | undefined): "hint" | "info" | "warning" {
  if (severity === "hint") return "hint";
  return severity === "info" ? "info" : "warning";
}

interface CodeQualityWarningsReportArgs {
  cwd: string;
  sessionId: string;
  turnIndex: number;
  warnings: CodeQualityWarningRecord[];
  modifiedRangesByFile: Map<string, ModifiedRange[]>;
  projectSeqStart?: number;
  projectSeqEnd?: number;
  fileSeqByPath?: Map<string, number>;
  maxWarnings?: number;
}

type CodeQualityReportFile = CodeQualityWarningsReport["files"][number];

function selectCodeQualityWarnings(
  args: CodeQualityWarningsReportArgs,
): CodeQualityWarningRecord[] {
  const maxWarnings = Math.max(1, args.maxWarnings ?? 50);
  const byId = new Map<string, CodeQualityWarningRecord>();
  for (const warning of args.warnings) {
    const ranges = args.modifiedRangesByFile.get(normalizeMapKey(warning.filePath)) ?? [];
    if (!lineInModifiedRanges(warning.line, ranges)) continue;
    byId.set(warning.id, warning);
  }
  const byDisplayOrder = (a: CodeQualityWarningRecord, b: CodeQualityWarningRecord): number =>
    a.displayPath.localeCompare(b.displayPath) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.message.localeCompare(b.message);

  const candidates = [...byId.values()].sort(byDisplayOrder);
  const merged: CodeQualityWarningRecord[] = [];
  for (const tier of TIER_BUDGET_ORDER) {
    for (const warning of candidates) {
      if (merged.length >= maxWarnings) break;
      if (warning.severity === tier) merged.push(warning);
    }
  }
  merged.sort(byDisplayOrder);
  return merged;
}

function groupWarningsByFile(
  merged: readonly CodeQualityWarningRecord[],
): Array<[string, CodeQualityWarningRecord[]]> {
  const byFile = new Map<string, CodeQualityWarningRecord[]>();
  for (const warning of merged) {
    const arr = byFile.get(warning.filePath) ?? [];
    arr.push(warning);
    byFile.set(warning.filePath, arr);
  }
  return [...byFile.entries()];
}

function reportFileFor(
  args: CodeQualityWarningsReportArgs,
  [filePath, warnings]: [string, CodeQualityWarningRecord[]],
  displayPath: string,
): CodeQualityReportFile {
  return {
    filePath,
    displayPath,
    fileSeq: args.fileSeqByPath?.get(normalizeMapKey(filePath)),
    warnings,
  };
}

function assembleCodeQualityWarningsReport(
  args: CodeQualityWarningsReportArgs,
  merged: readonly CodeQualityWarningRecord[],
  files: CodeQualityReportFile[],
): CodeQualityWarningsReport {
  const ruleCounts = new Map<string, number>();
  for (const warning of merged) {
    const rule = warning.rule ?? warning.tool;
    ruleCounts.set(rule, (ruleCounts.get(rule) ?? 0) + 1);
  }
  const topRules = [...ruleCounts.entries()]
    .map(([rule, count]) => ({ rule, count }))
    .sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule))
    .slice(0, 8);

  return {
    generatedAt: new Date().toISOString(),
    scope: "turn_delta",
    sessionId: args.sessionId,
    turnIndex: args.turnIndex,
    projectSeqStart: args.projectSeqStart,
    projectSeqEnd: args.projectSeqEnd,
    deltaOnly: true,
    files,
    summary: {
      warnings: merged.length,
      files: files.length,
      byTier: {
        warning: merged.filter((w) => w.severity === "warning").length,
        info: merged.filter((w) => w.severity === "info").length,
        hint: merged.filter((w) => w.severity === "hint").length,
      },
      topRules,
    },
  };
}

export function buildCodeQualityWarningsReport(
  args: CodeQualityWarningsReportArgs,
): CodeQualityWarningsReport {
  const cwd = path.resolve(args.cwd);
  const merged = selectCodeQualityWarnings(args);
  const files = groupWarningsByFile(merged).map((entry) =>
    reportFileFor(args, entry, toRunnerDisplayPath(cwd, entry[0])),
  );
  return assembleCodeQualityWarningsReport(args, merged, files);
}

export async function buildCodeQualityWarningsReportAsync(
  args: CodeQualityWarningsReportArgs,
): Promise<CodeQualityWarningsReport> {
  const cwd = path.resolve(args.cwd);
  const merged = selectCodeQualityWarnings(args);
  const files = await mapBounded(groupWarningsByFile(merged), FS_FAN_OUT_LIMIT, async (entry) =>
    reportFileFor(args, entry, await toRunnerDisplayPathAsync(cwd, entry[0])),
  );
  return assembleCodeQualityWarningsReport(args, merged, files);
}

export function writeCodeQualityWarningsReportAsync(
  cacheManager: CacheManager,
  cwd: string,
  report: CodeQualityWarningsReport,
): Promise<void> {
  return cacheManager.writeCacheAsync("code-quality-warnings", report, cwd);
}

const CODE_QUALITY_HISTORY_FILE = "code-quality-warnings.jsonl";

function codeQualityHistoryLines(report: CodeQualityWarningsReport): string | undefined {
  const warnings = report.files.flatMap((file) =>
    file.warnings.map((warning): CodeQualityWarningsHistoryEntry => ({
      timestamp: report.generatedAt,
      sessionId: report.sessionId,
      turnIndex: report.turnIndex,
      projectSeq: report.projectSeqEnd,
      filePath: warning.filePath,
      displayPath: warning.displayPath,
      fileSeq: file.fileSeq,
      line: warning.line,
      column: warning.column,
      severity: warning.severity,
      tool: warning.tool,
      rule: warning.rule,
      code: warning.code,
      message: warning.message,
      category: warning.category,
      warningId: warning.id,
    })),
  );
  if (warnings.length === 0) return undefined;
  return `${warnings.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

export async function appendCodeQualityWarningsHistoryAsync(
  cwd: string,
  report: CodeQualityWarningsReport,
): Promise<void> {
  const lines = codeQualityHistoryLines(report);
  if (lines === undefined) return;
  try {
    const historyPath = path.join(await getProjectDataDirAsync(cwd), CODE_QUALITY_HISTORY_FILE);
    await fsp.mkdir(path.dirname(historyPath), { recursive: true });
    await fsp.appendFile(historyPath, lines, "utf8");
  } catch {}
}

export function formatCodeQualityWarningsAdvisory(
  report: CodeQualityWarningsReport,
): string | undefined {
  if (report.summary.warnings === 0) return undefined;
  const topRules = report.summary.topRules
    .slice(0, 3)
    .map((entry) => `${entry.rule}×${entry.count}`)
    .join(", ");
  const byTier = report.summary.byTier ?? { warning: 0, info: 0, hint: 0 };
  const tiers =
    byTier.hint || byTier.info
      ? [
          byTier.warning ? `${byTier.warning} warning` : undefined,
          byTier.info ? `${byTier.info} info` : undefined,
          byTier.hint ? `${byTier.hint} hint` : undefined,
        ]
          .filter(Boolean)
          .join(", ")
      : "";
  return [
    `Code-quality warnings introduced/touched this turn: ${report.summary.warnings} across ${report.summary.files} file(s).`,
    tiers ? `By tier: ${tiers}. Hint and info are style opinions, not defects.` : undefined,
    topRules ? `Top rules: ${topRules}` : undefined,
    "Details written to .choco-pi-lsp/cache/code-quality-warnings.json",
    "No action required unless you are already refactoring these areas.",
  ]
    .filter(Boolean)
    .join("\n");
}
