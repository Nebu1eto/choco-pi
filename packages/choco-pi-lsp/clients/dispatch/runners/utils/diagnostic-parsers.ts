import * as path from "node:path";
import { getAutofixCapability } from "../../../tool-policy.ts";
import type { DefectClass, Diagnostic } from "../../types.ts";

const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function resolveReportedPath(
  reported: string | undefined,
  cwd: string,
  fallbackPath: string,
): string {
  if (!reported?.trim()) return fallbackPath;
  return path.isAbsolute(reported) ? reported : path.resolve(cwd, reported);
}

type AutofixCapability = ReturnType<typeof getAutofixCapability>;

export function toolAutofixFields(toolFixable: boolean, autofix: AutofixCapability) {
  return {
    fixable: toolFixable,
    autoFixAvailable: toolFixable && (autofix?.safePipelineAutofix ?? false),
    fixKind: toolFixable && autofix?.fixKind !== "none" ? autofix?.fixKind : undefined,
  };
}

export interface LineParserConfig {
  tool: string;
  regex: RegExp;
  extractMessage: (match: RegExpMatchArray) => string;
  extractRule?: (match: RegExpMatchArray) => string | undefined;
  generateId: (match: RegExpMatchArray) => string;
  getSeverity?: (line: string, match: RegExpMatchArray) => "error" | "warning" | "info";
  fixable?: boolean | ((match: RegExpMatchArray) => boolean);
  autoFixAvailable?: boolean | ((match: RegExpMatchArray) => boolean);
  fixKind?: Diagnostic["fixKind"] | ((match: RegExpMatchArray) => Diagnostic["fixKind"]);
  defectClass?: DefectClass;
  stripAnsi?: boolean;
}

export function createLineParser(config: LineParserConfig) {
  return (raw: string, filePath: string): Diagnostic[] => {
    const diagnostics: Diagnostic[] = [];

    const clean = config.stripAnsi !== false ? raw.replace(ANSI_ESCAPE_PATTERN, "") : raw;

    const lines = clean.split("\n").filter((l) => l.trim());

    for (const line of lines) {
      const match = line.match(config.regex);
      if (!match) continue;

      const lineNum = parseInt(match[2], 10);
      const colNum = parseInt(match[3], 10);

      const severity = config.getSeverity ? config.getSeverity(line, match) : "warning";

      const fixable =
        config.fixable instanceof Function ? config.fixable(match) : (config.fixable ?? false);
      const autoFixAvailable =
        config.autoFixAvailable instanceof Function
          ? config.autoFixAvailable(match)
          : (config.autoFixAvailable ?? false);
      const fixKind = config.fixKind instanceof Function ? config.fixKind(match) : config.fixKind;

      diagnostics.push({
        id: config.generateId(match),
        message: config.extractMessage(match),
        filePath,
        line: lineNum,
        column: colNum,
        severity,
        semantic: severity === "error" ? "blocking" : "warning",
        tool: config.tool,
        rule: config.extractRule?.(match),
        defectClass: config.defectClass,
        fixable,
        autoFixAvailable,
        fixKind,
      });
    }

    return diagnostics;
  };
}

const ruffAutofix = getAutofixCapability("ruff");

export const parseRuffOutput = createLineParser({
  tool: "ruff",
  regex: /^(.+?):(\d+):(\d+):\s*(\w+)\s*(.+)/,
  extractMessage: (m) => `${m[4]}: ${m[5]}`,
  extractRule: (m) => m[4],
  generateId: (m) => `ruff-${m[4]}`,
  fixable: true,
  autoFixAvailable: ruffAutofix?.safePipelineAutofix ?? false,
  fixKind: ruffAutofix?.fixKind === "none" ? undefined : ruffAutofix?.fixKind,
});

export const parseGoVetOutput = createLineParser({
  tool: "go-vet",
  regex: /^(.+?):(\d+):(\d+):\s*(.+)/,
  extractMessage: (m) => m[4],
  generateId: (m) => `go-vet-${m[2]}`,
  defectClass: "correctness",
});
