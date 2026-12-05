import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDirAsync } from "../../file-utils.ts";
import { pathExists } from "../../path-exists.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { createAvailabilityChecker } from "./utils/runner-helpers.ts";

const mix = createAvailabilityChecker("mix", ".bat");
const elixirc = createAvailabilityChecker("elixirc", ".bat");

function hasMixExs(cwd: string): Promise<boolean> {
  return pathExists(path.join(cwd, "mix.exs"));
}

const ELIXIR_SNIPPET_LOCATION = /└─\s+(.+?):(\d+)(?::(\d+))?(?::|$)/;

const ELIXIR_SYNTAX_ERROR = /^\*\* \(([^)]+)\)\s+(.+?):(\d+):(?:(\d+):)?\s*(.+)$/;
const ELIXIR_DIAGNOSTIC_HEADER = /^\s*(error|warning):\s+(.+)$/;
const ELIXIR_NEXT_HEADER = /^\s*(error|warning):\s+/;
const ELIXIR_TRAILING_LOCATION = /^\s+(.+?):(\d+):(?:(\d+):)?$/;
const ELIXIR_SNIPPET_LOOKAHEAD_LINES = 12;
const ELIXIR_MAX_LINE_LENGTH = 2000;

interface ElixirLocation {
  sourcePath: string;
  lineStr: string;
  colStr: string | undefined;
}

function createTargetMatcher(cwd: string, filePath: string): (sourcePath: string) => boolean {
  const resolvedTarget = path.resolve(cwd, filePath);
  return (sourcePath) => {
    const resolved = path.resolve(cwd, sourcePath.trim());
    return process.platform === "win32"
      ? resolved.toLowerCase() === resolvedTarget.toLowerCase()
      : resolved === resolvedTarget;
  };
}

function elixirPosition(lineStr: string, colStr: string | undefined) {
  return {
    line: Number.parseInt(lineStr, 10) || 1,
    column: Number.parseInt(colStr ?? "1", 10) || 1,
  };
}

function toElixirLocation(match: RegExpExecArray): ElixirLocation {
  const [, sourcePath, lineStr, colStr] = match;
  return { sourcePath, lineStr, colStr };
}

function syntaxErrorDiagnostic(match: RegExpExecArray, filePath: string): Diagnostic {
  const [, kind, , lineStr, colStr, message] = match;
  return {
    id: `elixir-check-${kind}-${lineStr}-${colStr || "1"}`,
    message: `[${kind}] ${message.trim()}`,
    filePath,
    ...elixirPosition(lineStr, colStr),
    severity: "error",
    semantic: "blocking",
    tool: "elixir-check",
    rule: kind,
    fixable: false,
  };
}

function headerDiagnostic(
  severity: "error" | "warning",
  message: string,
  location: ElixirLocation,
  filePath: string,
): Diagnostic {
  const isError = severity === "error";
  return {
    id: `elixir-check-${severity}-${location.lineStr}-${location.colStr ?? "1"}`,
    message: isError ? `[error] ${message.trim()}` : message.trim(),
    filePath,
    ...elixirPosition(location.lineStr, location.colStr),
    severity,
    semantic: isError ? "blocking" : "warning",
    tool: "elixir-check",
    rule: isError ? "error" : "warning",
    fixable: false,
  };
}

function findSnippetLocation(lines: string[], headerIndex: number): ElixirLocation | undefined {
  const lastLookahead = Math.min(lines.length - 1, headerIndex + ELIXIR_SNIPPET_LOOKAHEAD_LINES);
  for (let lookahead = headerIndex + 1; lookahead <= lastLookahead; lookahead++) {
    const next = lines[lookahead];
    if (ELIXIR_NEXT_HEADER.test(next)) return undefined;
    const snippet = ELIXIR_SNIPPET_LOCATION.exec(next);
    if (snippet) return toElixirLocation(snippet);
  }
  return undefined;
}

function locateHeader(lines: string[], headerIndex: number): ElixirLocation | undefined {
  const snippet = findSnippetLocation(lines, headerIndex);
  if (snippet) return snippet;
  const trailing = ELIXIR_TRAILING_LOCATION.exec(lines[headerIndex + 1]);
  return trailing ? toElixirLocation(trailing) : undefined;
}

function parseElixirOutput(
  raw: string,
  filePath: string,
  cwd: string = process.cwd(),
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const matchesTarget = createTargetMatcher(cwd, filePath);
  const lines = raw.split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.length > ELIXIR_MAX_LINE_LENGTH) continue;

    const syntax = ELIXIR_SYNTAX_ERROR.exec(line);
    if (syntax) {
      if (matchesTarget(syntax[2])) diagnostics.push(syntaxErrorDiagnostic(syntax, filePath));
      continue;
    }

    const header = ELIXIR_DIAGNOSTIC_HEADER.exec(line);
    if (!header) continue;
    const location = locateHeader(lines, index);
    if (!location || !matchesTarget(location.sourcePath)) continue;
    const [, severityLabel, message] = header;
    const severity = severityLabel === "error" ? "error" : "warning";
    diagnostics.push(headerDiagnostic(severity, message, location, filePath));
  }
  return diagnostics;
}

function firstOutputLine(result: { stdout?: string; stderr?: string }): string {
  return `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim().split(/\r?\n/, 1)[0].slice(0, 200);
}

interface ElixirInvocation {
  command: string;
  args: string[];
}

async function resolveElixirInvocation(
  cwd: string,
  absPath: string,
): Promise<ElixirInvocation | undefined> {
  if ((await hasMixExs(cwd)) && (await mix.isAvailableAsync(cwd))) {
    return { command: "mix", args: ["compile", "--warnings-as-errors"] };
  }
  if (!(await elixirc.isAvailableAsync(cwd))) return undefined;
  const outDir = path.join(await getProjectDataDirAsync(cwd), "elixir-check");
  await fs.promises.mkdir(outDir, { recursive: true });
  return { command: "elixirc", args: ["-o", outDir, absPath] };
}

function elixirCheckResult(
  diagnostics: Diagnostic[],
  result: Awaited<ReturnType<typeof safeSpawnAsync>>,
  command: string,
  filePath: string,
): RunnerResult {
  if (diagnostics.length > 0) {
    const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
    return {
      status: hasBlocking ? "failed" : "succeeded",
      diagnostics,
      semantic: hasBlocking ? "blocking" : "warning",
    };
  }
  if (!result.status || result.status === 0) {
    return { status: "succeeded", diagnostics: [], semantic: "none" };
  }
  return {
    status: "failed",
    diagnostics: [
      {
        id: "elixir-check-nonzero-no-diagnostics",
        message:
          firstOutputLine(result) || `${command} exited non-zero without structured diagnostics`,
        filePath,
        severity: "error",
        semantic: "blocking",
        tool: "elixir-check",
        rule: command,
        fixable: false,
      },
    ],
    semantic: "blocking",
  };
}

const elixirCheckRunner: RunnerDefinition = {
  id: "elixir-check",
  appliesTo: ["elixir"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const absPath = path.resolve(cwd, ctx.filePath);

    const invocation = await resolveElixirInvocation(cwd, absPath);
    if (!invocation) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const result = await safeSpawnAsync(invocation.command, invocation.args, {
      cwd,
      timeout: 30000,
    });
    if (result.error && !result.stdout && !result.stderr) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const raw = `${result.stderr || ""}\n${result.stdout || ""}`;
    const diagnostics = parseElixirOutput(raw, ctx.filePath, cwd);
    return elixirCheckResult(diagnostics, result, invocation.command, ctx.filePath);
  },
};

export default elixirCheckRunner;
export { parseElixirOutput };
