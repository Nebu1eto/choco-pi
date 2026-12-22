import { safeSpawnAsync } from "../../safe-spawn.ts";
import { hasMypyConfigAsync } from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { resolveReportedPath } from "./utils/diagnostic-parsers.ts";
import { lintResult } from "./utils/lint-result.ts";
import { createAvailabilityChecker, resolveCheckedToolCommand } from "./utils/runner-helpers.ts";

const mypy = createAvailabilityChecker("mypy", "");

export function parseMypyOutput(raw: string, fallbackPath: string, cwd: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const linePattern =
    /^(.+?):(\d+)(?::(\d+))?:\s*(error|warning|note):\s*(.+?)(?:\s+\[([^\]]+)\])?$/gm;
  for (const match of raw.matchAll(linePattern)) {
    const [, file, lineNum, col, level, message, errorCode] = match;
    if (!lineNum || !level || !message) continue;
    if (level === "note") continue;
    const severity = level === "error" ? "error" : "warning";
    const rule = errorCode ?? "mypy";
    const filePath = resolveReportedPath(file, cwd, fallbackPath);
    diagnostics.push({
      id: `mypy-${lineNum}-${rule}`,
      message: errorCode ? `[${errorCode}] ${message}` : message,
      filePath,
      line: Number(lineNum),
      column: col ? Number(col) : 1,
      severity,
      semantic: severity === "error" ? "blocking" : "warning",
      tool: "mypy",
      rule,
      defectClass: "correctness",
    });
  }
  return diagnostics;
}

const mypyRunner: RunnerDefinition = {
  id: "mypy",
  appliesTo: ["python"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();

    if (!(await hasMypyConfigAsync(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const cmd = await resolveCheckedToolCommand(mypy, "mypy", cwd);

    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const result = await safeSpawnAsync(
      cmd,
      ["--no-error-summary", "--show-column-numbers", ctx.filePath],
      { timeout: 30000, cwd },
    );

    const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const diagnostics = parseMypyOutput(raw, ctx.filePath, cwd);
    return lintResult(diagnostics);
  },
};

export default mypyRunner;
