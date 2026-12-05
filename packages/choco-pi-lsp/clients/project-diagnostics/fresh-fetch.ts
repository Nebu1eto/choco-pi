import { type RuntimeValue, isRuntimeString } from "../../tools/runtime-values.ts";

import * as path from "node:path";
import { includePropertiesWhen } from "../optional-properties.ts";
import { callClient, type BootstrapClients } from "../bootstrap.ts";
import type { CacheManager } from "../cache-manager.ts";
import type { RuntimeCoordinator } from "../runtime-coordinator.ts";
import { applyDispositionsMultiFileAsync } from "../diagnostic-dispositions.ts";
import { isAtOrAboveHomeDir } from "../path-utils.ts";
import { reasonFromAvailabilityVerdict } from "./extractors.ts";
import { opengrepResultToProjectDiagnostics } from "./runner-adapters/opengrep.ts";
import { testRunnerFindingsToProjectDiagnosticsAsync } from "./runner-adapters/runner-findings.ts";
import type { ProjectDiagnostic } from "./types.ts";
import type { FailedProjectAnalyzer } from "./extractors.ts";
import { isTestRunnerFindingsCache } from "../cache-record-schemas.ts";

export interface FreshProjectDiagnosticsResult {
  diagnostics: ProjectDiagnostic[];
  runners: string[];
  cold: string[];
  coldReasons?: Record<string, string>;
  cachedAgeMs?: Record<string, number>;
  failed: FailedProjectAnalyzer[];
  timings: Record<string, number>;
  aborted?: boolean;
  abortedIds?: string[];
  unsafeRoot?: boolean;
  dispositionSuppressed?: number;
  dispositionSuppressedByLane?: Record<string, number>;
}

export const ANALYZER_IDS = ["opengrep", "test-runner"] as const;

function pushUnique(list: string[], id: string): void {
  if (!list.includes(id)) list.push(id);
}

interface FreshFetchOptions {
  homeDir?: string;
  runtime?: RuntimeCoordinator;
}

interface AnalyzerFailureResult {
  summary?: RuntimeValue;
}

interface FreshFetchRun {
  cacheManager: CacheManager;
  clients: BootstrapClients;
  analysisRoot: string;
  runtime: RuntimeCoordinator | undefined;
  diagnostics: ProjectDiagnostic[];
  runners: string[];
  cold: string[];
  coldReasons: Record<string, string>;
  failed: FailedProjectAnalyzer[];
  timings: Record<string, number>;
  cachedAgeMs: Record<string, number>;
  settledIds: Set<string>;
  dispositionSuppressed: number;
  dispositionSuppressedByLane: Record<string, number>;
}

const UNSAFE_ROOT_REASON =
  "the working directory resolves at or above the home directory; heavyweight analyzers refuse to walk from there (#747)";

function unsafeRootResult(): FreshProjectDiagnosticsResult {
  return {
    diagnostics: [],
    runners: [],
    cold: [...ANALYZER_IDS],
    coldReasons: Object.fromEntries(ANALYZER_IDS.map((id) => [id, UNSAFE_ROOT_REASON])),
    failed: [],
    timings: {},
    unsafeRoot: true,
  };
}

function markCold(run: FreshFetchRun, id: string, reason: string): void {
  pushUnique(run.cold, id);
  run.coldReasons[id] = reason;
}

async function recordAnalyzerDiagnostics(
  run: FreshFetchRun,
  id: string,
  adapted: ProjectDiagnostic[],
  elapsedMs: number,
): Promise<void> {
  run.timings[id] = (run.timings[id] ?? 0) + elapsedMs;
  const kept = await applyDispositionsMultiFileAsync(adapted, run.analysisRoot, (d) => d.filePath);
  const suppressedHere = adapted.length - kept.length;
  run.dispositionSuppressed += suppressedHere;
  if (suppressedHere > 0) {
    run.dispositionSuppressedByLane[id] =
      (run.dispositionSuppressedByLane[id] ?? 0) + suppressedHere;
  }
  if (kept.length > 0) {
    for (const diagnostic of kept) run.diagnostics.push(diagnostic);
    pushUnique(run.runners, id);
  }
}

function recordFailed(run: FreshFetchRun, id: string, result: AnalyzerFailureResult): void {
  run.failed.push({
    id,
    summary:
      "summary" in result && isRuntimeString(result.summary)
        ? result.summary
        : "analyzer reported an unsuccessful run",
  });
}

function settleTask(run: FreshFetchRun, id: string, task: () => Promise<void>): Promise<void> {
  return task().finally(() => run.settledIds.add(id));
}

async function recordTestRunnerFindings(run: FreshFetchRun): Promise<void> {
  const startMs = Date.now();
  const cached = await run.cacheManager.readCacheAsync(
    "test-runner-findings",
    run.analysisRoot,
    isTestRunnerFindingsCache,
  );
  if (!cached?.data) {
    markCold(run, "test-runner", "no turn_end test-runner cache entry yet this session");
    return;
  }
  run.cachedAgeMs["test-runner"] = Date.now() - new Date(cached.meta.timestamp).getTime();
  const adapted = await testRunnerFindingsToProjectDiagnosticsAsync(
    cached.data,
    run.analysisRoot,
    run.runtime,
  );
  await recordAnalyzerDiagnostics(run, "test-runner", adapted, Date.now() - startMs);
}

async function runOpengrep(run: FreshFetchRun): Promise<void> {
  const { opengrepClient } = run.clients;
  const available = await callClient(opengrepClient, (opengrep) => opengrep.ensureAvailable());
  if (opengrepClient.kind === "degraded" || !available) {
    const verdict = callClient(opengrepClient, (opengrep) => opengrep.getAvailabilityVerdict?.());
    markCold(run, "opengrep", reasonFromAvailabilityVerdict("opengrep", verdict));
    return;
  }
  const startMs = Date.now();
  const result = await opengrepClient.client.scan(run.analysisRoot);
  if (!result.success) {
    recordFailed(run, "opengrep", result);
    return;
  }
  await run.cacheManager.writeCacheAsync("opengrep", result, run.analysisRoot, {
    scanDurationMs: Date.now() - startMs,
  });
  await recordAnalyzerDiagnostics(
    run,
    "opengrep",
    opengrepResultToProjectDiagnostics(run.analysisRoot, result),
    Date.now() - startMs,
  );
}

function abortSignalled(signal: AbortSignal): Promise<"aborted"> {
  return new Promise<"aborted">((resolve) => {
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        resolve("aborted");
      },
      {
        once: true,
      },
    );
  });
}

function settleAnalyzers(
  tasks: Promise<void>[],
  signal: AbortSignal | undefined,
): Promise<"completed" | "aborted"> {
  const allSettled = Promise.all(tasks)
    .then(() => "completed" as const)
    .catch(() => "completed" as const);
  return signal ? Promise.race([allSettled, abortSignalled(signal)]) : allSettled;
}

function freshResult(run: FreshFetchRun, abortedIds?: string[]): FreshProjectDiagnosticsResult {
  return {
    diagnostics: run.diagnostics,
    runners: run.runners,
    cold: run.cold,
    coldReasons: run.coldReasons,
    failed: run.failed,
    timings: run.timings,
    cachedAgeMs: run.cachedAgeMs,
    ...includePropertiesWhen(abortedIds, () => ({ aborted: true, abortedIds })),
    dispositionSuppressed: run.dispositionSuppressed,
    dispositionSuppressedByLane: run.dispositionSuppressedByLane,
  };
}

export async function fetchFreshProjectDiagnostics(
  cacheManager: CacheManager,
  cwd: string,
  clients: BootstrapClients,
  signal?: AbortSignal,
  options: FreshFetchOptions = {},
): Promise<FreshProjectDiagnosticsResult> {
  const analysisRoot = path.resolve(cwd);
  if (isAtOrAboveHomeDir(analysisRoot, options.homeDir)) return unsafeRootResult();

  const run: FreshFetchRun = {
    cacheManager,
    clients,
    analysisRoot,
    runtime: options.runtime,
    diagnostics: [],
    runners: [],
    cold: [],
    coldReasons: {},
    failed: [],
    timings: {},
    cachedAgeMs: {},
    settledIds: new Set<string>(),
    dispositionSuppressed: 0,
    dispositionSuppressedByLane: {},
  };
  const testRunnerTask = settleTask(run, "test-runner", () => recordTestRunnerFindings(run));
  await testRunnerTask.catch(() => {});
  const tasks: Promise<void>[] = [
    testRunnerTask,
    settleTask(run, "opengrep", () => runOpengrep(run)),
  ];

  const outcome = await settleAnalyzers(tasks, signal);
  if (outcome !== "aborted") return freshResult(run);

  const abortedIds = ANALYZER_IDS.filter((id) => !run.settledIds.has(id));
  for (const id of abortedIds) pushUnique(run.cold, id);
  return freshResult(run, abortedIds);
}
