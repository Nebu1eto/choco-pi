import { arr, compile, nullable, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { getAutofixCapability, hasEslintConfigAsync } from "../../tool-policy.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { createCwdCachedProbe, resolveToolCommandAsync } from "./utils/runner-helpers.ts";
import { toolAutofixFields } from "./utils/diagnostic-parsers.ts";

const ESLINT_PROBE_BUDGET_MS = 5000;

function makeEslintProbe(cmd: string) {
  return createCwdCachedProbe(
    (cwd) =>
      safeSpawnAsync(cmd, ["--version"], {
        timeout: ESLINT_PROBE_BUDGET_MS,
        cwd,
      }),
    { tool: "eslint", budgetMs: ESLINT_PROBE_BUDGET_MS },
  );
}
const eslintAvailabilityByCmd = new Map<string, ReturnType<typeof makeEslintProbe>>();
function getEslintProbe(cmd: string) {
  const existing = eslintAvailabilityByCmd.get(cmd);
  if (existing) return existing;
  const created = makeEslintProbe(cmd);
  eslintAvailabilityByCmd.set(cmd, created);
  return created;
}

const EslintOutputSchema = arr(
  obj(
    {
      filePath: str(),
      messages: arr(
        obj(
          {
            ruleId: opt(nullable(str())),
            severity: oneOf([1, 2]),
            message: str(),
            line: opt(finiteNum()),
            column: opt(finiteNum()),
            fix: opt(unknown()),
          },
          { open: true },
        ),
      ),
    },
    { open: true },
  ),
);
const isEslintOutput = compile(EslintOutputSchema).check;

interface EslintParseResult {
  diagnostics: Diagnostic[];
  parseError?: string;
}

function parseEslintJson(raw: string, filePath: string): EslintParseResult {
  try {
    const results: unknown = JSON.parse(raw);
    if (!isEslintOutput(results)) {
      return { diagnostics: [], parseError: "unexpected ESLint JSON output shape" };
    }
    const autofix = getAutofixCapability("eslint");
    const diagnostics: Diagnostic[] = [];

    for (const fileResult of results) {
      for (const msg of fileResult.messages) {
        const severity = msg.severity === 2 ? "error" : "warning";
        diagnostics.push({
          id: `eslint:${msg.ruleId ?? "unknown"}:${String(msg.line)}`,
          message: msg.ruleId ? `${msg.ruleId}: ${msg.message}` : msg.message,
          filePath,
          line: msg.line ?? 1,
          column: msg.column ?? 1,
          severity,
          semantic: severity === "error" ? "blocking" : "warning",
          tool: "eslint",
          rule: msg.ruleId ?? undefined,
          ...toolAutofixFields(!!msg.fix, autofix),
        });
      }
    }

    return { diagnostics };
  } catch (err) {
    return {
      diagnostics: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

const eslintRunner: RunnerDefinition = {
  id: "eslint",
  appliesTo: ["jsts"],
  priority: PRIORITY.LINT_SECONDARY,
  enabledByDefault: true,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const userHasConfig = await hasEslintConfigAsync(cwd);

    if (!userHasConfig) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const cmd = (await resolveToolCommandAsync(cwd, "eslint")) ?? "eslint";

    if (!(await getEslintProbe(cmd)(cwd))) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const result = await safeSpawnAsync(
      cmd,
      ["--format", "json", "--no-error-on-unmatched-pattern", ctx.filePath],
      { timeout: 30000, cwd },
    );

    if (result.status === 2) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const raw = result.stdout || result.stderr || "";

    if (result.status === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const parsed = parseEslintJson(raw, ctx.filePath);
    if (parsed.parseError && raw.trim().length > 0) {
      const preview = raw.replace(/\s+/g, " ").slice(0, 160);
      return {
        status: "failed",
        diagnostics: [
          {
            id: "eslint:parse-error:1",
            message:
              "ESLint JSON parse failed: " +
              parsed.parseError +
              (preview ? " (output preview: " + preview + ")" : ""),
            filePath: ctx.filePath,
            line: 1,
            column: 1,
            severity: "warning",
            semantic: "warning",
            tool: "eslint",
          },
        ],
        semantic: "warning",
      };
    }

    const diagnostics = parsed.diagnostics;
    if (diagnostics.length === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const hasErrors = diagnostics.some((d) => d.semantic === "blocking");
    return {
      status: "failed",
      diagnostics,
      semantic: hasErrors ? "blocking" : "warning",
    };
  },
};

export default eslintRunner;
