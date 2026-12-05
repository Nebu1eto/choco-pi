import * as path from "node:path";
import { arr, compile, nullable, obj, opt, str } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import {
  biomeConfigArgsAsync,
  getAutofixCapability,
  getJstsLintPolicyForCwdAsync,
} from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";

import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.ts";
import { semanticFromDiagnostics } from "./utils/runner-result.ts";

const BiomePositionSchema = obj({ line: finiteNum(), column: finiteNum() }, { open: true });

const BiomeOutputSchema = obj(
  {
    diagnostics: opt(
      nullable(
        arr(
          obj(
            {
              severity: str(),
              category: str(),
              message: str(),
              location: obj({ start: BiomePositionSchema }, { open: true }),
              tags: opt(arr(str())),
            },
            { open: true },
          ),
        ),
      ),
    ),
  },
  { open: true },
);
const isBiomeOutput = compile(BiomeOutputSchema).check;

interface BiomeParseResult {
  diagnostics: Diagnostic[];
  parseError?: string;
}

export function parseBiomeJson(raw: string, filePath: string): BiomeParseResult {
  try {
    const result: unknown = JSON.parse(raw);
    if (!isBiomeOutput(result)) {
      return { diagnostics: [], parseError: "unexpected Biome JSON output shape" };
    }
    const diagnostics = result.diagnostics ?? [];
    const autofix = getAutofixCapability("biome");

    return {
      diagnostics: diagnostics.map((d) => ({
        id: `biome:${d.category}:${d.location.start.line}`,
        message: d.message,
        filePath,
        line: d.location.start.line,
        column: d.location.start.column,
        severity: d.severity === "error" ? "error" : "warning",
        semantic: d.severity === "error" ? "blocking" : ("warning" as const),
        tool: "biome",
        rule: d.category,
        fixable: d.tags?.includes("fixable") ?? false,
        autoFixAvailable:
          (d.tags?.includes("fixable") ?? false) && (autofix?.safePipelineAutofix ?? false),
        fixKind:
          d.tags?.includes("fixable") && autofix?.fixKind !== "none" ? autofix?.fixKind : undefined,
      })),
    };
  } catch (err) {
    return {
      diagnostics: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

function biomeParseFailureResult(
  parseError: string,
  checkResult: { stdout: string; stderr: string },
  filePath: string,
): RunnerResult {
  const raw = checkResult.stdout || checkResult.stderr || "";
  const preview = raw.replace(/\s+/g, " ").slice(0, 160);
  return {
    status: "failed",
    diagnostics: [
      {
        id: "biome:parse-error:1",
        message:
          "Biome JSON parse failed: " +
          parseError +
          (preview ? " (output preview: " + preview + ")" : ""),
        filePath,
        line: 1,
        column: 1,
        severity: "warning",
        semantic: "warning",
        tool: "biome",
      },
    ],
    semantic: "warning",
  };
}

function biomeDiagnosticsResult(diagnostics: Diagnostic[]): RunnerResult {
  const semantic = semanticFromDiagnostics(
    diagnostics.some((d) => d.semantic === "blocking"),
    diagnostics.length,
  );
  return {
    status: semantic === "blocking" ? "failed" : "succeeded",
    diagnostics,
    semantic,
  };
}

const biomeCheckJsonRunner: RunnerDefinition = {
  id: "biome-check-json",
  appliesTo: ["jsts"],
  priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
  enabledByDefault: true,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || path.dirname(ctx.filePath);
    const policy = await getJstsLintPolicyForCwdAsync(cwd);

    if (!policy.hasBiomeConfig && policy.hasExplicitNonBiomeLinter) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const cmd = await resolveToolCommandWithInstallFallback(cwd, "biome");
    if (!cmd) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const configArg = await biomeConfigArgsAsync(cwd);

    const checkResult = await safeSpawnAsync(
      cmd,
      ["lint", "--reporter=json", "--no-errors-on-unmatched", ...configArg, ctx.filePath],
      { timeout: 30000, cwd },
    );

    if (checkResult.error) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const parsed =
      checkResult.status === 0 || checkResult.status === 1
        ? parseBiomeJson(checkResult.stdout || "", ctx.filePath)
        : { diagnostics: [] };

    if (parsed.parseError) {
      return biomeParseFailureResult(parsed.parseError, checkResult, ctx.filePath);
    }

    return biomeDiagnosticsResult(parsed.diagnostics);
  },
};

export default biomeCheckJsonRunner;
