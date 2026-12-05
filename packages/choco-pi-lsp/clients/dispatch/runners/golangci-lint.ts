import * as path from "node:path";
import {
  arr,
  bool,
  compile,
  nullable,
  obj,
  opt,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { getLinterPolicyForCwdAsync, hasGolangciConfigAsync } from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { createAvailabilityChecker, resolveAvailableOrInstall } from "./utils/runner-helpers.ts";

const golangci = createAvailabilityChecker("golangci-lint", ".exe");

const GolangciReplacementSchema = obj(
  {
    NeedOnlyDelete: opt(bool()),
    NewLines: opt(arr(str())),
    Inline: opt(
      obj(
        {
          StartCol: opt(finiteNum()),
          Length: opt(finiteNum()),
          NewString: opt(str()),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);

const GolangciOutputSchema = obj(
  {
    Issues: nullable(
      arr(
        obj(
          {
            FromLinter: str(),
            Text: str(),
            Severity: opt(str()),
            Pos: obj({ Filename: str(), Line: finiteNum(), Column: finiteNum() }, { open: true }),
            Replacement: opt(nullable(GolangciReplacementSchema)),
          },
          { open: true },
        ),
      ),
    ),
  },
  { open: true },
);
const isGolangciOutput = compile(GolangciOutputSchema).check;

type GolangciReplacement = Static<typeof GolangciReplacementSchema>;

function describeReplacement(
  replacement: GolangciReplacement | null | undefined,
): string | undefined {
  if (!replacement) return undefined;
  if (replacement.Inline?.NewString !== undefined) {
    return `Replace with: ${replacement.Inline.NewString}`;
  }
  if (replacement.NeedOnlyDelete) return "Delete this code";
  if (replacement.NewLines && replacement.NewLines.length > 0) {
    const preview = replacement.NewLines[0].trim();
    const hint =
      replacement.NewLines.length > 1 ? ` (+${replacement.NewLines.length - 1} more lines)` : "";
    return `Replace with: ${preview}${hint}`;
  }
  return "Apply golangci-lint suggested fix";
}

function parseGolangciJson(raw: string, filePath: string): Diagnostic[] {
  try {
    const output: unknown = JSON.parse(raw);
    if (!isGolangciOutput(output) || !output.Issues) return [];

    const absFile = path.resolve(filePath);

    return output.Issues.filter((issue) => path.resolve(issue.Pos.Filename) === absFile).map(
      (issue) => {
        const severity = issue.Severity === "error" ? "error" : "warning";
        const fixSuggestion = describeReplacement(issue.Replacement);
        return {
          id: `golangci:${issue.FromLinter}:${issue.Pos.Line}`,
          message: `${issue.FromLinter}: ${issue.Text}`,
          filePath,
          line: issue.Pos.Line,
          column: issue.Pos.Column,
          severity,
          semantic: severity === "error" ? "blocking" : "warning",
          tool: "golangci-lint",
          rule: issue.FromLinter,
          defectClass: "correctness",
          fixable: Boolean(issue.Replacement),
          fixSuggestion,
        } satisfies Diagnostic;
      },
    );
  } catch {
    return [];
  }
}

export { parseGolangciJson };

const golangciRunner: RunnerDefinition = {
  id: "golangci-lint",
  appliesTo: ["go"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  timeoutMs: 90_000,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const policy = await getLinterPolicyForCwdAsync(ctx.filePath, cwd);
    if (policy && !policy.preferredRunners.includes("golangci-lint")) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    if (!(await hasGolangciConfigAsync(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const cmd = await resolveAvailableOrInstall(golangci, "golangci-lint", cwd);
    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const result = await safeSpawnAsync(cmd, ["run", "--out-format=json", ctx.filePath], {
      timeout: 60000,
      cwd,
    });

    if (result.status === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const diagnostics = parseGolangciJson(result.stdout, ctx.filePath);
    let semantic: RunnerResult["semantic"] = "none";
    if (diagnostics.some((d) => d.semantic === "blocking")) {
      semantic = "blocking";
    } else if (diagnostics.length > 0) {
      semantic = "warning";
    }

    if (semantic === "none") {
      return { status: "skipped", diagnostics: [], semantic };
    }

    return {
      status: semantic === "blocking" ? "failed" : "succeeded",
      diagnostics,
      semantic,
    };
  },
};

export default golangciRunner;
