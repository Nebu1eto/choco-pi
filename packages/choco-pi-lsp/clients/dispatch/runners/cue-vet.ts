import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.ts";
import { createAvailabilityChecker, resolveAvailableOrInstall } from "./utils/runner-helpers.ts";
import { spawnFailedWithNoOutput } from "./utils/spawn-outcome.ts";
import type { Diagnostic, DispatchContext, RunnerDefinition, RunnerResult } from "../types.ts";
import { PRIORITY } from "../priorities.ts";

const cue = createAvailabilityChecker("cue", ".exe", ["version"]);

interface CueVetLocation {
  file: string;
  line: number;
  column: number;
}

interface CueVetError {
  message: string;
  locations: CueVetLocation[];
}

function appendCueLocation(error: CueVetError, rawLine: string): void {
  const loc = /^(.+):(\d+):(\d+)$/.exec(rawLine.trim());
  if (!loc) return;
  error.locations.push({
    file: loc[1],
    line: Number.parseInt(loc[2], 10),
    column: Number.parseInt(loc[3], 10),
  });
}

export function parseCueVetOutput(raw: string): CueVetError[] {
  const errors: CueVetError[] = [];
  let current: CueVetError | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    if (/^\s/.test(rawLine)) {
      if (current) appendCueLocation(current, rawLine);
      continue;
    }
    if (current) errors.push(current);
    current = { message: rawLine.replace(/:\s*$/, "").trim(), locations: [] };
  }
  if (current) errors.push(current);
  return errors;
}

export function directoryScopeUnavailable(raw: string): boolean {
  return (
    raw.includes("build constraints exclude all CUE files") ||
    /found packages ".+"\s*\(.+\)\s+and\s+".+"\s*\(.+\)\s+in\s+".*"/.test(raw)
  );
}

export function hasPackageClause(content: string): boolean {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("@")) continue;
    return /^package\s+[A-Za-z_]\w*\b/.test(trimmed);
  }
  return false;
}

function locationMatchesFile(location: CueVetLocation, fileName: string): boolean {
  const normalized = location.file.replace(/\\/g, "/").replace(/^\.\//, "");
  return path.posix.basename(normalized) === fileName;
}

function toDiagnostic(
  id: string,
  message: string,
  fileName: string,
  line: number,
  column: number,
): Diagnostic {
  return {
    id,
    message: message || "cue vet reported an error",
    filePath: fileName,
    line,
    column,
    severity: "error",
    semantic: "blocking",
    tool: "cue-vet",
    rule: "vet",
    fixable: false,
  };
}

export function filterToTouchedFile(
  errors: CueVetError[],
  fileName: string,
): Diagnostic[] | undefined {
  if (errors.length === 0) return undefined;
  const withLocation = errors.filter((error) => error.locations.length > 0);
  const unattributable = errors.filter((error) => error.locations.length === 0);
  if (withLocation.length === 0) return undefined;

  const diagnostics: Diagnostic[] = [];
  for (const error of withLocation) {
    const match = error.locations.find((location) => locationMatchesFile(location, fileName));
    if (!match) continue;
    diagnostics.push(
      toDiagnostic(
        `cue-vet-${diagnostics.length + 1}-${match.line}`,
        error.message,
        fileName,
        match.line,
        match.column,
      ),
    );
  }
  for (const error of unattributable) {
    diagnostics.push(
      toDiagnostic(`cue-vet-unattributed-${diagnostics.length + 1}`, error.message, fileName, 1, 1),
    );
  }
  return diagnostics;
}

type CueSpawnResult = Awaited<ReturnType<typeof safeSpawnAsync>>;

async function resolveCueCommand(cwd: string): Promise<string | null> {
  if (await cue.isAvailableAsync(cwd)) return cue.getCommand(cwd);
  return resolveAvailableOrInstall(cue, "cue", cwd);
}

function shouldRetryCueVetOnSingleFile(result: CueSpawnResult): boolean {
  return (
    !spawnFailedWithNoOutput(result, `${result.stdout}${result.stderr}`) &&
    result.status !== 0 &&
    directoryScopeUnavailable(`${result.stdout || ""}${result.stderr || ""}`)
  );
}

async function runCueVet(
  cmd: string,
  fileDir: string,
  fileName: string,
  touchedIsPackageLess: boolean,
): Promise<CueSpawnResult> {
  const vetInFileDir = (target: string) =>
    safeSpawnAsync(cmd, ["vet", "-c=false", target], { cwd: fileDir, timeout: 30_000 });
  const singleFileTarget = `./${fileName}`;
  if (touchedIsPackageLess) return vetInFileDir(singleFileTarget);
  const packageResult = await vetInFileDir(".");
  if (!shouldRetryCueVetOnSingleFile(packageResult)) return packageResult;
  return vetInFileDir(singleFileTarget);
}

function cueVetFailureResult(
  result: CueSpawnResult,
  fileName: string,
  filePath: string,
): RunnerResult {
  const raw = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
  const filtered = filterToTouchedFile(parseCueVetOutput(raw), fileName);

  if (filtered === undefined) {
    return {
      status: "failed",
      diagnostics: [
        {
          id: "cue-vet-unparsed",
          message: raw.slice(0, 300) || "cue vet exited non-zero",
          filePath,
          line: 1,
          column: 1,
          severity: "error",
          semantic: "blocking",
          tool: "cue-vet",
          rule: "vet",
          fixable: false,
        },
      ],
      semantic: "blocking",
    };
  }

  if (filtered.length === 0) {
    return { status: "succeeded", diagnostics: [], semantic: "none" };
  }

  return { status: "failed", diagnostics: filtered, semantic: "blocking" };
}

const cueVetRunner: RunnerDefinition = {
  id: "cue-vet",
  appliesTo: ["cue"],
  priority: PRIORITY.GENERAL_ANALYSIS,
  enabledByDefault: true,
  skipTestFiles: false,
  timeoutMs: 30_000,

  async run(ctx: DispatchContext): Promise<RunnerResult> {
    const cwd = ctx.cwd || process.cwd();
    const cmd = await resolveCueCommand(cwd);
    if (!cmd) return { status: "skipped", diagnostics: [], semantic: "none" };

    const absPath = path.resolve(cwd, ctx.filePath);
    const fileName = path.basename(absPath);

    let touchedContent: string | null = null;
    try {
      touchedContent = await readFile(absPath, "utf8");
    } catch {
      touchedContent = null;
    }
    const touchedIsPackageLess = touchedContent !== null && !hasPackageClause(touchedContent);

    const result = await runCueVet(cmd, path.dirname(absPath), fileName, touchedIsPackageLess);

    if (spawnFailedWithNoOutput(result, `${result.stdout}${result.stderr}`)) {
      return { status: "skipped", diagnostics: [], semantic: "none" };
    }

    if (result.status === 0) {
      return { status: "succeeded", diagnostics: [], semantic: "none" };
    }

    return cueVetFailureResult(result, fileName, ctx.filePath);
  },
};

export default cueVetRunner;
