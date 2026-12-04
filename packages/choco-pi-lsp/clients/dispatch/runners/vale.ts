import * as fs from "node:fs";
import * as path from "node:path";
import { arr, obj, opt, str, unknown, compile, type Static } from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { PRIORITY } from "../priorities.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import {
  createAvailabilityChecker,
  resolveToolCommandWithInstallFallback,
} from "./utils/runner-helpers.ts";

const vale = createAvailabilityChecker("vale", ".exe");

function findValeConfig(cwd: string): string | undefined {
  const local = path.join(cwd, ".vale.ini");
  if (fs.existsSync(local)) return local;

  let current = path.resolve(cwd);
  while (true) {
    const candidate = path.join(current, ".vale.ini");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return undefined;
}

const ValeAlertSchema = obj(
  {
    Line: opt(finiteNum()),
    Column: opt(finiteNum()),
    Severity: opt(str()),
    Message: opt(str()),
    Check: opt(str()),
    Action: opt(unknown()),
  },
  { open: true },
);
type ValeAlert = Static<typeof ValeAlertSchema>;

const ValeOutputSchema = obj(
  {
    Data: opt(
      obj(
        {
          Files: opt(
            arr(obj({ Path: opt(str()), Alerts: opt(arr(ValeAlertSchema)) }, { open: true })),
          ),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
const isValeOutput = compile(ValeOutputSchema).check;

interface SeverityMap {
  [severity: string]: "error" | "warning" | "info";
}

const VALE_SEVERITY: SeverityMap = {
  error: "error",
  warning: "warning",
  info: "info",
  suggestion: "info",
};

function valeDiagnostic(alert: ValeAlert, message: string, filePath: string): Diagnostic {
  const severity = VALE_SEVERITY[alert.Severity?.toLowerCase() ?? ""] ?? "warning";
  return {
    id: `vale-${alert.Line}-${alert.Check ?? "unknown"}`,
    message: `[${alert.Check ?? "vale"}] ${message}`,
    filePath,
    line: alert.Line ?? 1,
    column: alert.Column ?? 1,
    severity,
    semantic: severity === "error" ? "blocking" : "warning",
    tool: "vale",
    rule: alert.Check ?? "vale",
    fixable: false,
  };
}

function parseValeOutput(raw: string, filePath: string): Diagnostic[] {
  if (!raw.trim()) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isValeOutput(parsed)) return [];
    return (parsed.Data?.Files ?? []).flatMap((file) =>
      (file.Alerts ?? []).flatMap((alert) =>
        alert.Message ? [valeDiagnostic(alert, alert.Message, filePath)] : [],
      ),
    );
  } catch {
    return [];
  }
}

const valeRunner: RunnerDefinition = {
  id: "vale",
  appliesTo: ["markdown"],
  priority: PRIORITY.DOC_QUALITY,
  enabledByDefault: true,
  skipTestFiles: false,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();

    if (!findValeConfig(cwd)) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    let cmd: string | null = null;
    if (await vale.isAvailableAsync(cwd)) {
      cmd = vale.getCommand(cwd);
    } else {
      cmd = await resolveToolCommandWithInstallFallback(cwd, "vale");
    }

    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const result = await safeSpawnAsync(cmd, ["--output", "JSON", ctx.filePath], {
      cwd,
      timeout: 15000,
    });

    const raw = result.stdout || "";
    const diagnostics = parseValeOutput(raw, ctx.filePath);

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

export default valeRunner;
