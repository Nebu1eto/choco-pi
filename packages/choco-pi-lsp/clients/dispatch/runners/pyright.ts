import { arr, compile, nullable, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { logExtension } from "../../extension-log.ts";
import { getLSPService } from "../../lsp/index.ts";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { nonEmpty, nonZero } from "../utils/falsy-fallback.ts";
import { createAvailabilityChecker, resolveAvailableOrInstall } from "./utils/runner-helpers.ts";
import { semanticFromDiagnostics } from "./utils/runner-result.ts";

const pyright = createAvailabilityChecker("pyright", ".exe");

const PyrightOutputSchema = obj(
  {
    generalDiagnostics: opt(
      nullable(
        arr(
          obj(
            {
              rule: opt(str()),
              message: opt(str()),
              file: opt(str()),
              severity: opt(str()),
              start: opt(obj({ line: opt(finiteNum()), column: opt(finiteNum()) }, { open: true })),
            },
            { open: true },
          ),
        ),
      ),
    ),
  },
  { open: true },
);
const isPyrightOutput = compile(PyrightOutputSchema).check;

async function resolvePyrightCommand(cwd: string): Promise<string | null> {
  const availableCmd = (await pyright.isAvailableAsync(cwd)) ? pyright.getCommand(cwd) : null;
  if (availableCmd) return availableCmd;
  const installedPath = await resolveAvailableOrInstall(pyright, "pyright", cwd);
  if (installedPath) return installedPath;
  const { findCommandAsync } = await import("../../safe-spawn.ts");
  return findCommandAsync("pyright");
}

function pyrightResult(diagnostics: Diagnostic[]): RunnerResult {
  if (diagnostics.length === 0) {
    return { status: "succeeded", diagnostics: [], semantic: "none" };
  }
  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return {
    status: hasErrors ? "failed" : "succeeded",
    diagnostics,
    semantic: semanticFromDiagnostics(hasErrors, diagnostics.length),
  };
}

const pyrightRunner: RunnerDefinition = {
  id: "pyright",
  appliesTo: ["python"],
  priority: PRIORITY.LSP_FALLBACK,
  enabledByDefault: true,
  timeoutMs: 75_000,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    if (!ctx.pi.getFlag("no-lsp")) {
      const lspService = getLSPService();
      await lspService.getClientForFile(ctx.filePath);
    }

    const cwd = ctx.cwd || process.cwd();
    const cmd = await resolvePyrightCommand(cwd);
    if (!cmd) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const result = await safeSpawnAsync(cmd, ["--outputjson", ctx.filePath], {
      timeout: 60000,
      cwd,
    });

    if (result.error) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const output = result.stdout.trim();
    if (!output) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    try {
      const data: unknown = JSON.parse(output);
      if (!isPyrightOutput(data)) throw new Error("unexpected pyright JSON output shape");
      return pyrightResult(parsePyrightOutput(data, ctx.filePath));
    } catch {
      logExtension({
        subsystem: "runner:pyright",
        message: `JSON parse failed for ${ctx.filePath} — raw output: ${output.slice(0, 200)}`,
        metadata: { filePath: ctx.filePath },
      });
      return {
        status: "failed",
        diagnostics: [],
        semantic: "none",
        rawOutput: output.slice(0, 500),
      };
    }
  },
};

function parsePyrightOutput(
  data: Static<typeof PyrightOutputSchema>,
  _filePath: string,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  const generalDiags = data.generalDiagnostics ?? [];

  for (const diag of generalDiags) {
    diagnostics.push({
      id: `pyright-${nonEmpty(diag.rule) ?? nonZero(diag.start?.line) ?? "unknown"}`,
      message: nonEmpty(diag.message) ?? "Type error",
      filePath: nonEmpty(diag.file) ?? _filePath,
      line: nonZero(diag.start?.line) ?? 0,
      column: nonZero(diag.start?.column) ?? 0,
      severity: diag.severity === "error" ? "error" : "warning",
      semantic: diag.severity === "error" ? "blocking" : "warning",
      tool: "pyright",
      rule: diag.rule,
    });
  }

  return diagnostics;
}

export default pyrightRunner;
