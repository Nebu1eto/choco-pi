import * as path from "node:path";
import { arr, bool, compile, map, nullable, obj, str } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { getLinterPolicyForCwdAsync, hasPhpstanConfigAsync } from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { createAvailabilityChecker, resolveVendorToolCommand } from "./utils/runner-helpers.ts";
import { resolveReportedPath } from "./utils/diagnostic-parsers.ts";

const phpstan = createAvailabilityChecker("phpstan", ".phar");

const PhpstanOutputSchema = obj(
  {
    files: map(
      obj(
        {
          errors: arr(
            obj({ message: str(), line: nullable(finiteNum()), ignorable: bool() }, { open: true }),
          ),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
const isPhpstanOutput = compile(PhpstanOutputSchema).check;

export function parsePhpstanJson(raw: string, fallbackPath: string, cwd: string): Diagnostic[] {
  try {
    const output: unknown = JSON.parse(raw);
    if (!isPhpstanOutput(output)) return [];
    const diagnostics: Diagnostic[] = [];

    for (const [file, fileErrors] of Object.entries(output.files)) {
      const filePath = resolveReportedPath(file, cwd, fallbackPath);
      for (const err of fileErrors.errors) {
        diagnostics.push({
          id: `phpstan:${err.line ?? 1}:${err.message.slice(0, 40)}`,
          message: err.message,
          filePath,
          line: err.line ?? 1,
          column: 1,
          severity: "error",
          semantic: "blocking",
          tool: "phpstan",
          rule: "phpstan",
          fixable: false,
        });
      }
    }

    return diagnostics;
  } catch {
    return [];
  }
}

async function resolvePhpstan(cwd: string): Promise<string | null> {
  if (await phpstan.isAvailableAsync(cwd)) return phpstan.getCommand(cwd);
  return resolveVendorToolCommand(cwd, "phpstan", ".bat");
}

const phpstanRunner: RunnerDefinition = {
  id: "phpstan",
  appliesTo: ["php"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const policy = await getLinterPolicyForCwdAsync(ctx.filePath, cwd);
    if (policy && !policy.preferredRunners.includes("phpstan")) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    if (!(await hasPhpstanConfigAsync(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const cmd = await resolvePhpstan(cwd);
    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const absPath = path.resolve(cwd, ctx.filePath);
    const result = await safeSpawnAsync(
      cmd,
      ["analyse", "--error-format=json", "--no-progress", absPath],
      { timeout: 30000, cwd },
    );

    if (result.status === 2 || result.error) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }
    if (result.status === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const diagnostics = parsePhpstanJson(result.stdout ?? "", ctx.filePath, cwd);
    if (diagnostics.length === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    return { status: "failed", diagnostics, semantic: "blocking" };
  },
};

export default phpstanRunner;
