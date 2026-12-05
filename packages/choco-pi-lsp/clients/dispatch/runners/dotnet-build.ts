import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { createAvailabilityChecker } from "./utils/runner-helpers.ts";

const dotnet = createAvailabilityChecker("dotnet", ".exe");

async function findProjectTarget(cwd: string): Promise<string | undefined> {
  const entries = await readdir(cwd);
  const solution = entries.find((entry) => /\.(sln|slnx)$/i.test(entry));
  if (solution) return solution;
  return entries.find((entry) => /\.(csproj)$/i.test(entry));
}

interface DotnetDiagnosticLine {
  reportedFile: string;
  lineStr: string;
  colStr: string;
  severityLabel: "error" | "warning";
  rule: string;
  message: string;
}

function isDotnetRuleId(value: string): boolean {
  if (value.length < 2) return false;
  let sawDigit = false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isDigit = code >= 48 && code <= 57;
    if (isDigit) {
      sawDigit = true;
      continue;
    }
    if (!isLetter || sawDigit) return false;
  }
  return sawDigit;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function scanDigitsEnd(line: string, start: number): number {
  let cursor = start;
  while (cursor < line.length && isAsciiDigit(line.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

const DOTNET_SEVERITY_PREFIXES = [
  ["error ", "error"],
  ["warning ", "warning"],
] as const;

function readDotnetSeverity(
  tailLower: string,
): { label: "error" | "warning"; length: number } | undefined {
  for (const [prefix, label] of DOTNET_SEVERITY_PREFIXES) {
    if (tailLower.startsWith(prefix)) return { label, length: prefix.length };
  }
  return undefined;
}

function stripProjectSuffix(message: string): string {
  if (!message.endsWith("]")) return message;
  const projectSuffix = message.lastIndexOf(" [");
  return projectSuffix >= 0 ? message.slice(0, projectSuffix).trimEnd() : message;
}

function parseDotnetDiagnosticLine(line: string): DotnetDiagnosticLine | null {
  const fileEnd = line.toLowerCase().lastIndexOf(".cs(");
  if (fileEnd < 0) return null;
  const reportedFile = line.slice(0, fileEnd + 3).trim();

  const lineStart = fileEnd + 4;
  const lineEnd = scanDigitsEnd(line, lineStart);
  if (lineEnd === lineStart || line[lineEnd] !== ",") return null;

  const colStart = lineEnd + 1;
  const colEnd = scanDigitsEnd(line, colStart);
  if (colEnd === colStart || line.slice(colEnd, colEnd + 3) !== "): ") return null;

  const severityStart = colEnd + 3;
  const severity = readDotnetSeverity(line.slice(severityStart).toLowerCase());
  if (!severity) return null;

  const ruleStart = severityStart + severity.length;
  const colon = line.indexOf(":", ruleStart);
  if (colon < 0) return null;
  const rule = line.slice(ruleStart, colon).trim();
  if (!isDotnetRuleId(rule)) return null;

  return {
    reportedFile,
    lineStr: line.slice(lineStart, lineEnd),
    colStr: line.slice(colStart, colEnd),
    severityLabel: severity.label,
    rule,
    message: stripProjectSuffix(line.slice(colon + 1).trim()),
  };
}

function parseDotnetBuildOutput(raw: string, filePath: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const parsed = parseDotnetDiagnosticLine(line);
    if (!parsed) continue;

    const { reportedFile, lineStr, colStr, severityLabel, rule, message } = parsed;
    const resolvedReported = path.resolve(reportedFile);
    const resolvedTarget = path.resolve(filePath);
    if (resolvedReported !== resolvedTarget) continue;

    const severity = severityLabel.toLowerCase() === "error" ? "error" : "warning";
    const lineNum = Number.parseInt(lineStr, 10) || 1;
    const colNum = Number.parseInt(colStr, 10) || 1;
    diagnostics.push({
      id: `dotnet-build-${rule}-${lineNum}-${colNum}`,
      message: `[${rule}] ${message.trim()}`,
      filePath,
      line: lineNum,
      column: colNum,
      severity,
      semantic: severity === "error" ? "blocking" : "warning",
      tool: "dotnet-build",
      rule,
      fixable: false,
    });
  }

  return diagnostics;
}

const dotnetBuildRunner: RunnerDefinition = {
  id: "dotnet-build",
  appliesTo: ["csharp"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  timeoutMs: 90_000,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    if (!(await dotnet.isAvailableAsync(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const cmd = dotnet.getCommand(cwd);
    if (!cmd) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const target = await findProjectTarget(cwd);
    if (!target) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const result = await safeSpawnAsync(
      cmd,
      ["build", target, "--nologo", "--verbosity", "minimal"],
      {
        cwd,
        timeout: 60000,
      },
    );
    const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();

    if (result.status === 0 && !raw) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const diagnostics = parseDotnetBuildOutput(raw, ctx.filePath);
    if (diagnostics.length === 0) {
      return {
        status: result.status === 0 ? "succeeded" : "failed",
        diagnostics: [],
        semantic: "warning",
        rawOutput: raw,
      };
    }

    const hasErrors = diagnostics.some((d) => d.severity === "error");
    return {
      status: hasErrors ? "failed" : "succeeded",
      diagnostics,
      semantic: hasErrors ? "blocking" : "warning",
    };
  },
};

export default dotnetBuildRunner;
