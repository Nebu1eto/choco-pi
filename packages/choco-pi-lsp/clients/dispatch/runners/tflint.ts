import * as path from "node:path";
import { arr, obj, str, compile } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { getLinterPolicyForCwdAsync } from "../../tool-policy.ts";
import { findNearestDirWithAnyBasename } from "../../workspace-topology.ts";
import { createAvailabilityChecker, resolveAvailableOrInstall } from "./utils/runner-helpers.ts";
import { spawnFailedWithNoOutput } from "./utils/spawn-outcome.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { PRIORITY } from "../priorities.ts";

const tflint = createAvailabilityChecker("tflint", ".exe");

const TFLINT_CONFIG = ".tflint.hcl";

async function findTflintConfig(fileDir: string): Promise<string | null> {
  if (process.env.TFLINT_CONFIG_FILE) return null;
  const dir = await findNearestDirWithAnyBasename(fileDir, [TFLINT_CONFIG]);
  return dir ? path.join(dir, TFLINT_CONFIG) : null;
}

const TflintOutputSchema = obj(
  {
    issues: arr(
      obj(
        {
          rule: obj({ name: str(), severity: str() }, { open: true }),
          message: str(),
          range: obj(
            {
              filename: str(),
              start: obj({ line: finiteNum(), column: finiteNum() }, { open: true }),
            },
            { open: true },
          ),
        },
        { open: true },
      ),
    ),
    errors: arr(obj({ message: str() }, { open: true })),
  },
  { open: true },
);
const isTflintOutput = compile(TflintOutputSchema).check;

function parseTflintOutput(raw: string, filePath: string): Diagnostic[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isTflintOutput(parsed)) return [];
    const issues = parsed.issues;

    return issues.map((issue) => {
      const severity = issue.rule.severity === "error" ? "error" : "warning";
      return {
        id: `tflint-${issue.rule.name}-${issue.range.start.line}`,
        message: `[${issue.rule.name}] ${issue.message}`,
        filePath,
        line: issue.range.start.line,
        column: issue.range.start.column,
        severity,
        semantic: severity === "error" ? "blocking" : "warning",
        tool: "tflint",
        rule: issue.rule.name,
        fixable: false,
      };
    });
  } catch {
    return [];
  }
}

const tflintRunner: RunnerDefinition = {
  id: "tflint",
  appliesTo: ["terraform"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const policy = await getLinterPolicyForCwdAsync(ctx.filePath, cwd);
    if (policy && !policy.preferredRunners.includes("tflint")) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    let cmd: string | null = null;
    if (await tflint.isAvailableAsync(cwd)) {
      cmd = tflint.getCommand(cwd);
    } else {
      const managed = await resolveAvailableOrInstall(tflint, "tflint", cwd);
      if (managed) cmd = managed;
    }

    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const absPath = path.resolve(cwd, ctx.filePath);
    const fileDir = path.dirname(absPath);
    const args = ["--format=json", "--no-color", `--filter=${path.basename(absPath)}`];
    const configPath = await findTflintConfig(fileDir);
    if (configPath) args.push(`--config=${configPath}`);

    const result = await safeSpawnAsync(cmd, args, {
      cwd: fileDir,
      timeout: 30000,
    });

    if (spawnFailedWithNoOutput(result)) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const diagnostics = parseTflintOutput(result.stdout || "", ctx.filePath);
    if (diagnostics.length === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const hasErrors = diagnostics.some((d) => d.severity === "error");
    return {
      status: hasErrors ? "failed" : "succeeded",
      diagnostics,
      semantic: hasErrors ? "blocking" : "warning",
    };
  },
};

export default tflintRunner;
