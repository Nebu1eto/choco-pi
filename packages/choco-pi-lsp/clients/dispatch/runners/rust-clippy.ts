import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  arr,
  compile,
  nullable,
  obj,
  oneOf,
  opt,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import { finiteNum } from "../../lsp/schema-guards.ts";
import { findNearestContainingAsync } from "../../path-utils.ts";
import { RustClient } from "../../rust-client.ts";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { stripAnsi } from "../../sanitize.ts";
import { getLazyInstallAttempt, tryLazyInstall } from "./utils/lazy-installer.ts";
import { describeInstallAttempt, logAvailabilityDecision } from "./utils/availability-policy.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { PRIORITY } from "../priorities.ts";
import { nonEmpty, nonZero } from "../utils/falsy-fallback.ts";
import { createCwdCachedProbe } from "./utils/runner-helpers.ts";
import { semanticFromDiagnostics } from "./utils/runner-result.ts";

const rustClient = new RustClient();

const CLIPPY_PROBE_BUDGET_MS = 8000;

const makeClippyProbe = (cargoExe: string) =>
  createCwdCachedProbe(
    (cwd) =>
      safeSpawnAsync(cargoExe, ["clippy", "--version"], {
        timeout: CLIPPY_PROBE_BUDGET_MS,
        cwd,
      }),
    { tool: "clippy", budgetMs: CLIPPY_PROBE_BUDGET_MS },
  );

const clippyAvailabilityByCargo = new Map<string, ReturnType<typeof makeClippyProbe>>();
function getClippyProbe(cargoExe: string) {
  return clippyAvailabilityByCargo.get(cargoExe) ?? refreshClippyProbe(cargoExe);
}

function refreshClippyProbe(cargoExe: string) {
  const created = makeClippyProbe(cargoExe);
  clippyAvailabilityByCargo.set(cargoExe, created);
  return created;
}

const rustClippyRunner: RunnerDefinition = {
  id: "rust-clippy",
  appliesTo: ["rust"],
  priority: PRIORITY.SPECIALIZED_ANALYSIS,
  enabledByDefault: true,
  timeoutMs: 90_000,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cargoExe = await rustClient.findCargoPathAsync();
    if (!cargoExe) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const clippyProbe = getClippyProbe(cargoExe);
    if (!(await clippyProbe(ctx.cwd))) {
      if (clippyProbe.getVerdict(ctx.cwd).outcome === "transient") {
        return { status: "skipped", diagnostics: [], semantic: "none" };
      }
      await tryLazyInstall("rust-clippy", ctx.cwd);
      const refreshedProbe = refreshClippyProbe(cargoExe);
      if (!(await refreshedProbe(ctx.cwd))) {
        const verdict = refreshedProbe.getVerdict(ctx.cwd);
        logAvailabilityDecision({
          tool: "rust-clippy",
          verdict: "unavailable",
          outcome: verdict.outcome ?? "missing",
          cause: verdict.cause ?? "not-found",
          classifiedBy: "caller",
          evidence: describeInstallAttempt(getLazyInstallAttempt("rust-clippy", ctx.cwd)),
          elapsedMs: 0,
          latched: false,
        });
        return { status: "skipped", diagnostics: [], semantic: "none" };
      }
    }

    const cargoToml = await findCargoToml(ctx.filePath);
    if (!cargoToml) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    const result = await safeSpawnAsync(cargoExe, ["clippy", "--message-format=json", "-q"], {
      timeout: 60000,
      cwd: cargoToml.replace("Cargo.toml", ""),
    });

    const raw = stripAnsi(result.stdout + result.stderr);

    if (result.status === 0 && !raw.trim()) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    const cargoDir = cargoToml.replace("Cargo.toml", "");
    const allDiagnostics = parseClippyOutput(raw, ctx.filePath, cargoDir);

    if (allDiagnostics.length === 0) {
      return {
        status: "failed",
        diagnostics: [],
        semantic: "warning",
        rawOutput: raw.substring(0, 500),
      };
    }

    const absEdited = resolve(ctx.filePath);
    const diagnostics = allDiagnostics.filter((d) => resolve(d.filePath) === absEdited);

    const hasErrors = diagnostics.some((d) => d.semantic === "blocking");
    return {
      status: hasErrors ? "failed" : "succeeded",
      diagnostics,
      semantic: semanticFromDiagnostics(hasErrors, diagnostics.length),
    };
  },
};

async function findCargoToml(filePath: string): Promise<string | undefined> {
  const dir = await findNearestContainingAsync(dirname(filePath), ["Cargo.toml"]);
  return dir ? join(dir, "Cargo.toml") : undefined;
}

const ClippySpanSchema = obj(
  {
    file: opt(str()),
    file_name: opt(str()),
    line_start: opt(finiteNum()),
    column_start: opt(finiteNum()),
    suggested_replacement: opt(nullable(str())),
    suggestion_applicability: opt(
      nullable(oneOf(["MachineApplicable", "MaybeIncorrect", "HasPlaceholders", "Unspecified"])),
    ),
  },
  { open: true },
);

const ClippyCompilerMessageSchema = obj(
  {
    reason: str(),
    message: opt(
      nullable(
        obj(
          {
            code: opt(nullable(obj({ code: opt(str()) }, { open: true }))),
            message: opt(str()),
            level: opt(str()),
            spans: opt(arr(ClippySpanSchema)),
          },
          { open: true },
        ),
      ),
    ),
  },
  { open: true },
);
const isClippyCompilerMessage = compile(ClippyCompilerMessageSchema).check;

type ClippySpan = Static<typeof ClippySpanSchema>;

function findMachineApplicableSpan(spans: ClippySpan[]): ClippySpan | undefined {
  return spans.find(
    (s) =>
      s.suggested_replacement !== undefined && s.suggestion_applicability === "MachineApplicable",
  );
}

type ClippyMessage = NonNullable<Static<typeof ClippyCompilerMessageSchema>["message"]>;

function resolveClippyFilePath(span: ClippySpan, fallbackPath: string, cargoDir?: string): string {
  const rawFile = nonEmpty(span.file) ?? span.file_name;
  if (!rawFile) return fallbackPath;
  return cargoDir && !isAbsolute(rawFile) ? resolve(cargoDir, rawFile) : rawFile;
}

function clippyDiagnostic(
  message: ClippyMessage,
  span: ClippySpan,
  filePath: string,
  fixableSpan: ClippySpan | undefined,
): Diagnostic {
  const isError = message.level === "error";
  return {
    id: `clippy-${nonEmpty(message.code?.code) ?? "unknown"}`,
    message: nonEmpty(message.message) ?? "Clippy warning",
    filePath,
    line: nonZero(span.line_start) ?? 0,
    column: nonZero(span.column_start) ?? 0,
    severity: isError ? "error" : "warning",
    semantic: isError ? "blocking" : "warning",
    tool: "rust-clippy",
    rule: message.code?.code,
    defectClass: "correctness",
    fixable: fixableSpan !== undefined,
    fixSuggestion: fixableSpan?.suggested_replacement ?? undefined,
  };
}

function parseClippyLine(
  line: string,
  fallbackPath: string,
  cargoDir: string | undefined,
): Diagnostic | undefined {
  const msg: unknown = JSON.parse(line);
  if (!isClippyCompilerMessage(msg) || msg.reason !== "compiler-message") return undefined;
  const message = msg.message;
  if (!message) return undefined;
  const spans = message.spans ?? [];
  const span = spans[0];
  if (!span) return undefined;
  return clippyDiagnostic(
    message,
    span,
    resolveClippyFilePath(span, fallbackPath, cargoDir),
    findMachineApplicableSpan(spans),
  );
}

export function parseClippyOutput(
  raw: string,
  fallbackPath: string,
  cargoDir?: string,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const line of raw.split("\n").filter((l) => l.trim())) {
    try {
      const diagnostic = parseClippyLine(line, fallbackPath, cargoDir);
      if (diagnostic) diagnostics.push(diagnostic);
    } catch {}
  }
  return diagnostics;
}

export default rustClippyRunner;
