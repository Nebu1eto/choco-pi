import { arr, bool, compile, obj, str } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import {
  getAutofixCapability,
  getLinterPolicyForCwdAsync,
  getRubocopCommandAsync,
} from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { resolveCommandArgsWithInstallFallback } from "./utils/runner-helpers.ts";

const RubocopOutputSchema = obj(
  {
    files: arr(
      obj(
        {
          offenses: arr(
            obj(
              {
                severity: str(),
                message: str(),
                cop_name: str(),
                correctable: bool(),
                location: obj({ line: finiteNum(), column: finiteNum() }, { open: true }),
              },
              { open: true },
            ),
          ),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
const isRubocopOutput = compile(RubocopOutputSchema).check;

interface SeverityMap {
  [severity: string]: "error" | "warning" | "info";
}

const SEVERITY_MAP: SeverityMap = {
  fatal: "error",
  error: "error",
  warning: "warning",
  convention: "warning",
  refactor: "info",
};

function parseRubocopJson(raw: string, filePath: string): Diagnostic[] {
  try {
    const output: unknown = JSON.parse(raw);
    if (!isRubocopOutput(output)) return [];
    const autofix = getAutofixCapability("rubocop");
    const diagnostics: Diagnostic[] = [];

    for (const file of output.files) {
      for (const offense of file.offenses) {
        const severity = SEVERITY_MAP[offense.severity] ?? "warning";
        diagnostics.push({
          id: `rubocop:${offense.cop_name}:${offense.location.line}`,
          message: `${offense.cop_name}: ${offense.message}`,
          filePath,
          line: offense.location.line,
          column: offense.location.column,
          severity,
          semantic: severity === "error" ? "blocking" : "warning",
          tool: "rubocop",
          rule: offense.cop_name,
          fixable: offense.correctable,
          autoFixAvailable: offense.correctable && (autofix?.safePipelineAutofix ?? false),
          fixKind:
            offense.correctable && autofix?.fixKind !== "none" ? autofix?.fixKind : undefined,
        });
      }
    }

    return diagnostics;
  } catch {
    return [];
  }
}

const rubocopRunner: RunnerDefinition = {
  id: "rubocop",
  appliesTo: ["ruby"],
  priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
  enabledByDefault: true,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const policy = await getLinterPolicyForCwdAsync(ctx.filePath, cwd);
    if (policy && !policy.preferredRunners.includes("rubocop")) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }
    const resolved = await resolveCommandArgsWithInstallFallback(
      await getRubocopCommandAsync(cwd),
      "rubocop",
      cwd,
      ["--version"],
      10000,
    );
    if (!resolved) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }
    const { cmd, args } = resolved;

    const result = await safeSpawnAsync(
      cmd,
      [...args, "--format", "json", "--no-color", ctx.filePath],
      { timeout: 30000, cwd },
    );

    if (result.status === 2) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    if (result.status === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const diagnostics = parseRubocopJson(result.stdout, ctx.filePath);
    if (diagnostics.length === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const hasErrors = diagnostics.some((d) => d.semantic === "blocking");
    return {
      status: hasErrors ? "failed" : "succeeded",
      diagnostics,
      semantic: hasErrors ? "blocking" : "warning",
    };
  },
};

export default rubocopRunner;
