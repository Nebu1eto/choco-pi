import * as path from "node:path";
import { pathExists } from "../../path-exists.ts";
import { arr, compile, nullable, obj, opt, str } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { PRIORITY } from "../priorities.ts";
import { createCwdCachedProbe } from "./utils/runner-helpers.ts";
import { resolveReportedPath } from "./utils/diagnostic-parsers.ts";

const CREDO_PROBE_BUDGET_MS = 10_000;

const probeCredo = createCwdCachedProbe(
  (cwd) =>
    safeSpawnAsync("mix", ["credo", "--version"], {
      timeout: CREDO_PROBE_BUDGET_MS,
      cwd,
    }),
  { tool: "credo", budgetMs: CREDO_PROBE_BUDGET_MS },
);

const CredoOutputSchema = obj(
  {
    issues: opt(
      nullable(
        arr(
          obj(
            {
              filename: opt(nullable(str())),
              line_no: finiteNum(),
              column: opt(nullable(finiteNum())),
              message: str(),
              check: str(),
              priority: finiteNum(),
            },
            { open: true },
          ),
        ),
      ),
    ),
  },
  { open: true },
);
const isCredoOutput = compile(CredoOutputSchema).check;

export function parseCredoJson(
  raw: string,
  fallbackPath: string,
  cwd: string,
): Diagnostic[] | undefined {
  let output: unknown;
  try {
    output = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isCredoOutput(output)) return undefined;
  return (output.issues ?? []).map((issue) => ({
    id: `credo:${issue.check}:${issue.line_no}`,
    message: `[${issue.check}] ${issue.message}`,
    filePath: resolveReportedPath(issue.filename ?? undefined, cwd, fallbackPath),
    line: issue.line_no,
    column: issue.column ?? 1,
    severity: issue.priority <= 10 ? ("error" as const) : ("warning" as const),
    semantic: issue.priority <= 10 ? ("blocking" as const) : ("warning" as const),
    tool: "credo",
    rule: issue.check,
    fixable: false,
  }));
}

function hasMixExs(cwd: string): Promise<boolean> {
  return pathExists(path.join(cwd, "mix.exs"));
}

const credoRunner: RunnerDefinition = {
  id: "credo",
  appliesTo: ["elixir"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();

    if (!(await hasMixExs(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    if (!(await probeCredo(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const absPath = path.resolve(cwd, ctx.filePath);
    const result = await safeSpawnAsync("mix", ["credo", "--format", "json", "--strict", absPath], {
      timeout: 30000,
      cwd,
    });

    if (result.status === null || result.error !== undefined) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const diagnostics = parseCredoJson(result.stdout ?? "", ctx.filePath, cwd);
    if (diagnostics === undefined) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }
    if (diagnostics.length === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
    return {
      status: hasBlocking ? "failed" : "succeeded",
      diagnostics,
      semantic: hasBlocking ? "blocking" : "warning",
    };
  },
};

export default credoRunner;
