import { safeSpawnAsync } from "../../safe-spawn.ts";
import { hasYamllintConfigAsync } from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { lintResult } from "./utils/lint-result.ts";
import {
  createAvailabilityChecker,
  resolveCheckedToolCommand,
  isExcludedByLinterPolicy,
} from "./utils/runner-helpers.ts";

const yamllint = createAvailabilityChecker("yamllint", ".exe");

function parseYamllintParsable(raw: string, filePath: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^(.*?):(\d+):(\d+):\s*\[(error|warning)\]\s*(.*?)\s*\(([^)]+)\)\s*$/i.exec(line);
    if (!match) continue;

    const severity = match[4].toLowerCase() === "error" ? "error" : "warning";
    diagnostics.push({
      id: `yamllint-${match[2]}-${match[3]}-${match[6]}`,
      message: `[${match[6]}] ${match[5]}`,
      filePath,
      line: Number(match[2]),
      column: Number(match[3]),
      severity,
      semantic: severity === "error" ? "blocking" : "warning",
      tool: "yamllint",
      rule: match[6],
    });
  }
  return diagnostics;
}

const yamllintRunner: RunnerDefinition = {
  id: "yamllint",
  appliesTo: ["yaml"],
  priority: PRIORITY.YAML_LINT,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    if (await isExcludedByLinterPolicy(ctx.filePath, cwd, "yamllint")) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }
    const hasConfig = await hasYamllintConfigAsync(cwd);
    if (!hasConfig) {
      ctx.log("yamllint: no config detected, running with default rules");
    }

    const cmd = await resolveCheckedToolCommand(yamllint, "yamllint", cwd);

    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const result = await safeSpawnAsync(cmd, ["-f", "parsable", ctx.filePath], {
      timeout: 15000,
    });

    const diagnostics = parseYamllintParsable(
      `${result.stdout ?? ""}${result.stderr ?? ""}`,
      ctx.filePath,
    );
    return lintResult(diagnostics);
  },
};

export default yamllintRunner;
