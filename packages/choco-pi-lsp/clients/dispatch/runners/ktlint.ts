import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import * as path from "node:path";
import { arr, obj, opt, str, union, compile } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { getAutofixCapability, getLinterPolicyForCwdAsync } from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { nonEmpty } from "../utils/falsy-fallback.ts";
import {
  createAvailabilityChecker,
  resolveToolCommandWithInstallFallback,
} from "./utils/runner-helpers.ts";

const ktlint = createAvailabilityChecker("ktlint", ".exe");

interface KtlintError {
  line: number;
  col: number;
  detail: string;
  ruleId: string;
}

interface KtlintResult {
  file?: string;
  errors: KtlintError[];
}

const KtlintResultSchema = obj(
  {
    file: opt(str()),
    errors: arr(
      obj(
        {
          line: finiteNum(),
          col: finiteNum(),
          detail: str(),
          ruleId: str(),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
const KtlintOutputSchema = union([KtlintResultSchema, arr(KtlintResultSchema)]);
const isKtlintOutput = compile(KtlintOutputSchema).check;

function normalizeKtlintResults(parsed: RuntimeValue): KtlintResult[] | null {
  if (!isKtlintOutput(parsed)) return null;
  return Array.isArray(parsed) ? parsed : [parsed];
}

function parseKtlintOutput(raw: string, filePath: string): Diagnostic[] | null {
  try {
    const decoded: unknown = JSON.parse(raw);
    const parsed = normalizeKtlintResults(decoded);
    if (!parsed) return null;

    const autofix = getAutofixCapability("ktlint");
    const diagnostics: Diagnostic[] = [];
    for (const result of parsed) {
      for (const err of result.errors ?? []) {
        diagnostics.push({
          id: `ktlint-${err.ruleId}-${err.line}-${err.col}`,
          message: `[${err.ruleId}] ${err.detail}`,
          filePath,
          line: err.line,
          column: err.col,
          severity: "warning",
          semantic: "warning",
          tool: "ktlint",
          rule: err.ruleId,
          fixable: true,
          autoFixAvailable: autofix?.safePipelineAutofix ?? false,
          fixKind: autofix?.fixKind === "none" ? undefined : autofix?.fixKind,
        });
      }
    }
    return diagnostics;
  } catch {
    return null;
  }
}

function firstOutputLine(result: { stdout?: string; stderr?: string }): string {
  return (nonEmpty(result.stderr) ?? result.stdout ?? "").trim().split(/\r?\n/, 1)[0].slice(0, 200);
}

async function resolveKtlintCommand(cwd: string): Promise<string | null> {
  if (await ktlint.isAvailableAsync(cwd)) return ktlint.getCommand(cwd);
  return resolveToolCommandWithInstallFallback(cwd, "ktlint");
}

function ktlintWarningResult(id: string, message: string, filePath: string): RunnerResult {
  return {
    status: "failed",
    diagnostics: [
      {
        id,
        message,
        filePath,
        severity: "warning",
        semantic: "warning",
        tool: "ktlint",
        fixable: false,
        autoFixAvailable: false,
      },
    ],
    semantic: "warning",
  };
}

function ktlintDiagnosticsResult(
  diagnostics: Diagnostic[],
  result: Awaited<ReturnType<typeof safeSpawnAsync>>,
  filePath: string,
): RunnerResult {
  const exitedNonZero = Boolean(result.status && result.status !== 0);
  if (diagnostics.length > 0) {
    return { status: exitedNonZero ? "failed" : "succeeded", diagnostics, semantic: "warning" };
  }
  if (!exitedNonZero) return { status: "succeeded", diagnostics: [], semantic: "none" };
  return ktlintWarningResult(
    "ktlint-nonzero-no-diagnostics",
    firstOutputLine(result) || "ktlint exited non-zero without JSON diagnostics",
    filePath,
  );
}

const ktlintRunner: RunnerDefinition = {
  id: "ktlint",
  appliesTo: ["kotlin"],
  priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const policy = await getLinterPolicyForCwdAsync(ctx.filePath, cwd);
    if (policy && !policy.preferredRunners.includes("ktlint")) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const cmd = await resolveKtlintCommand(cwd);
    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const absPath = path.resolve(cwd, ctx.filePath);
    const result = await safeSpawnAsync(cmd, ["--reporter=json", absPath], {
      cwd,
      timeout: 30000,
    });

    if (result.error && !result.stdout) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const diagnostics = parseKtlintOutput(result.stdout || "", ctx.filePath);
    if (diagnostics === null) {
      return ktlintWarningResult(
        "ktlint-output-unparseable",
        `Unable to parse ktlint output: ${firstOutputLine(result) || "Unknown ktlint output"}`,
        ctx.filePath,
      );
    }
    return ktlintDiagnosticsResult(diagnostics, result, ctx.filePath);
  },
};

export default ktlintRunner;
