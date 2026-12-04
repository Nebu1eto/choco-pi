import type { LspBoundaryValue } from "./runtime-guards.ts";
import * as path from "node:path";
import {
  appendActionableWarningsHistory,
  buildActionableWarningsReport,
  formatActionableWarningsAdvisory,
  writeActionableWarningsReport,
} from "./actionable-warnings.ts";
import { logActionableWarningsEvent } from "./actionable-warnings-logger.ts";
import {
  appendCodeQualityWarningsHistory,
  buildCodeQualityWarningsReport,
  formatCodeQualityWarningsAdvisory,
  writeCodeQualityWarningsReport,
} from "./code-quality-warnings.ts";
import type { CacheManager } from "./cache-manager.ts";
import type { CascadeResult, CascadeRun, CascadeSkipReason } from "./cascade-types.ts";
import {
  clearGitGuardTestFailure,
  mergeGitGuardTestFailure,
  isTurnEndFindingsCache,
  writeGitGuardRecord,
} from "./git-guard.ts";
import { cascadeSettleWaitMs } from "./cascade-budget.ts";
import { logCascade } from "./cascade-logger.ts";
import { normalizeMapKey } from "./path-utils.ts";
import { resolveRunnerPath, toRunnerDisplayPath } from "./dispatch/runner-context.ts";
import {
  getFullScanWallClockMs,
  isWorkspaceSweepActive,
  runWhenWorkspaceSweepIdle,
  SWEEP_IDLE_SAFETY_MARGIN_MS,
} from "./lsp/workspace-sweep-hold.ts";
import { isTestRoleCollateral } from "./collateral-test-role.ts";
import {
  PROJECT_DIAGNOSTICS_CACHE_VERSION,
  writeProjectDiagnosticsDeltaReport,
} from "./project-diagnostics/cache.ts";
import type { ProjectDiagnostic } from "./project-diagnostics/types.ts";
import { logLatency } from "./latency-logger.ts";
import { getLspBudgetIdleTimeoutMs, shouldShortenLspIdleTimeout } from "./lsp-budget.ts";
import { updateHeartbeat } from "./instance-registry.ts";
import { emitLensTurnFindings } from "./lsp-events.ts";
import { RUNTIME_CONFIG } from "./runtime-config.ts";
import { isSubagentSession } from "./subagent-mode.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import type { TurnStateOwner } from "./cache-manager.ts";
import { formatRunDurationMs } from "./run-duration.ts";
import type { TestResult, TestRunnerClient } from "./test-runner-client.ts";
import { callClient, type ClientSlot } from "./bootstrap.ts";
import {
  MAX_ADVISORY_AFFECTED_FILES,
  snapshotAdvisoryProvenance,
  type AdvisoryProvenance,
} from "./advisory-provenance.ts";
import { sweepInlineBlockerFreshness } from "./blocker-freshness.ts";
import { sweepInlineBlockerPastEof } from "./blocker-past-eof.ts";
import { STALE_LINE_MARKER } from "./stale-marker.ts";
import {
  isPartialTurnEndFindingsCache,
  isTestRunnerFindingsCache,
  isTurnEndFindingsSignature,
} from "./cache-record-schemas.ts";

interface TurnEndDeps {
  ctxCwd?: string;
  getFlag: (name: string) => boolean | string | undefined;
  dbg: (msg: string) => void;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  testRunnerClient: ClientSlot<TestRunnerClient>;
  owner?: TurnStateOwner;
  resetLSPService: () => void;
  resetFormatService: () => void;
}

let lspIdleResetTimeout: ReturnType<typeof setTimeout> | null = null;
let pendingSweepRearm: { cancelled: boolean } | null = null;

function emitIdleResetReporterWarning(reportErr: LspBoundaryValue): void {
  try {
    process.emitWarning(`choco-pi-lsp LSP idle reset error reporter failed: ${String(reportErr)}`, {
      code: "CHOCO_PI_LSP_LSP_IDLE_RESET_REPORTER_FAILED",
    });
  } catch {}
}

function reportIdleResetError(
  onError: ((err: LspBoundaryValue) => void) | undefined,
  err: LspBoundaryValue,
): void {
  try {
    onError?.(err);
  } catch (reportErr) {
    emitIdleResetReporterWarning(reportErr);
  }
}

function scheduleLSPIdleReset(
  resetFn: () => void,
  delayMs: number,
  options: {
    isCurrentSession?: () => boolean;

    onError?: (err: LspBoundaryValue) => void;
  } = {},
): void {
  if (lspIdleResetTimeout) {
    clearTimeout(lspIdleResetTimeout);
  }
  if (pendingSweepRearm) {
    pendingSweepRearm.cancelled = true;
    pendingSweepRearm = null;
  }
  lspIdleResetTimeout = setTimeout(() => {
    lspIdleResetTimeout = null;
    if (isWorkspaceSweepActive()) {
      const rearmToken = { cancelled: false };
      pendingSweepRearm = rearmToken;
      runWhenWorkspaceSweepIdle(() => {
        if (rearmToken.cancelled) return;
        if (pendingSweepRearm === rearmToken) pendingSweepRearm = null;
        scheduleLSPIdleReset(resetFn, delayMs, options);
      });
      return;
    }
    try {
      if (options.isCurrentSession && !options.isCurrentSession()) {
        return;
      }
      resetFn();
    } catch (err) {
      reportIdleResetError(options.onError, err);
    }
  }, delayMs);
  lspIdleResetTimeout.unref();
}

const DEFAULT_LSP_IDLE_RESET_MS = 240_000;

function sweepDerivedFloorMs(): number {
  return getFullScanWallClockMs() + SWEEP_IDLE_SAFETY_MARGIN_MS;
}

function getBaseLspIdleResetMs(): number {
  return Math.max(DEFAULT_LSP_IDLE_RESET_MS, sweepDerivedFloorMs());
}

function getShortenedLspIdleResetMs(): number {
  return Math.max(getLspBudgetIdleTimeoutMs(), sweepDerivedFloorMs());
}

export function getEffectiveLspIdleResetMs(): number {
  return isSubagentSession() || shouldShortenLspIdleTimeout()
    ? getShortenedLspIdleResetMs()
    : getBaseLspIdleResetMs();
}

export function cancelLSPIdleReset(): void {
  if (lspIdleResetTimeout) {
    clearTimeout(lspIdleResetTimeout);
    lspIdleResetTimeout = null;
  }
  if (pendingSweepRearm) {
    pendingSweepRearm.cancelled = true;
    pendingSweepRearm = null;
  }
}

function capTurnEndMessage(content: string): string {
  const maxLines = RUNTIME_CONFIG.turnEnd.maxLines;
  const maxChars = RUNTIME_CONFIG.turnEnd.maxChars;

  let out = content;
  const lines = out.split("\n");
  if (lines.length > maxLines) {
    out = `${lines.slice(0, maxLines).join("\n")}\n... (truncated)`;
  }
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars)}\n... (truncated)`;
  }

  return out;
}

interface TestRunLaunch {
  cwd: string;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  testRunnerClient: TestRunnerClient;
  getFlag: TurnEndDeps["getFlag"];
  dbg: TurnEndDeps["dbg"];
  firedAtTurn: number;
  firedSessionId: string;
  testRunGeneration: number;
  provenanceFiles: Parameters<typeof snapshotAdvisoryProvenance>[0]["files"];
  launchedFrom: AdvisoryProvenance;
}

interface TestOutcomes {
  failures: string[];
  resultValues: TestResult[];
}

function isProvenanceSuperseded(launched: AdvisoryProvenance, published: AdvisoryProvenance) {
  return (
    launched.revision.sessionId !== published.revision.sessionId ||
    launched.revision.projectSeq !== published.revision.projectSeq ||
    launched.revision.turnIndex !== published.revision.turnIndex ||
    launched.files.some(
      (file, index) =>
        published.files[index]?.sha256 !== file.sha256 ||
        published.files[index]?.path !== file.path,
    )
  );
}

function describeTestResult(result: TestResult): string {
  const { passed, failed, duration, error } = result;
  if (error && passed === 0 && failed === 0) return `error: ${error}`;
  const verdict = failed > 0 ? "FAIL" : "PASS";
  return `${verdict} ${passed}p/${failed}f (${formatRunDurationMs(duration)})`;
}

function collectTestOutcomes(
  results: PromiseSettledResult<TestResult>[],
  launch: TestRunLaunch,
  stale: boolean,
): TestOutcomes {
  const failures: string[] = [];
  const resultValues: TestResult[] = [];
  for (const r of results) {
    if (r.status === "rejected") {
      launch.dbg(`turn_end: test run rejected — ${r.reason}`);
      continue;
    }
    resultValues.push(r.value);
    const shortFile = path.basename(r.value.file);
    launch.dbg(
      `turn_end: ${stale ? "[stale] " : ""}test ${r.value.runner} ${shortFile} → ${describeTestResult(r.value)}`,
    );
    if (r.value.failed > 0 || r.value.error) {
      const formatted = launch.testRunnerClient.formatResult(r.value);
      if (formatted) failures.push(formatted);
    }
  }
  return { failures, resultValues };
}

function ownsGitGuard(launch: TestRunLaunch): boolean {
  return (
    Boolean(launch.getFlag("lens-guard")) &&
    launch.firedSessionId === launch.runtime.telemetrySessionId
  );
}

function publishTestFailures(
  launch: TestRunLaunch,
  outcome: TestOutcomes & { stale: boolean },
  publishedAgainst: AdvisoryProvenance,
): void {
  const { cwd, cacheManager, runtime, testRunGeneration, dbg } = launch;
  const { failures, resultValues, stale } = outcome;
  const currentGeneration = cacheManager.readCache(
    "test-runner-findings",
    cwd,
    isTestRunnerFindingsCache,
  )?.data?.testRunGeneration;
  if (currentGeneration !== undefined && currentGeneration > testRunGeneration) {
    dbg(`turn_end: test generation ${testRunGeneration} superseded by ${currentGeneration}`);
    return;
  }
  const content = stale
    ? `[from a prior turn — the edit that triggered this run had already been superseded by the time results came back]\n\n${failures.join("\n\n")}`
    : failures.join("\n\n");
  cacheManager.writeCache(
    "test-runner-findings",
    {
      content,
      stale,
      results: resultValues,
      testRunGeneration,
      launchedFrom: launch.launchedFrom,
      publishedAgainst,
      provenance: publishedAgainst,
      superseded: isProvenanceSuperseded(launch.launchedFrom, publishedAgainst),
    },
    cwd,
  );
  if (ownsGitGuard(launch)) {
    const cleanFiles = resultValues
      .filter((value) => value.failed === 0 && !value.error)
      .map((value) => value.file);
    if (cleanFiles.length > 0) clearGitGuardTestFailure(cacheManager, cwd, runtime, cleanFiles);
    mergeGitGuardTestFailure(
      cacheManager,
      cwd,
      runtime,
      content,
      resultValues.filter((value) => value.failed > 0).map((value) => value.file),
    );
  }
  dbg(
    `turn_end: ${failures.length} test failure(s) cached for next context injection${stale ? " (stale — turn advanced while tests ran)" : ""}`,
  );
}

function publishTestRunResults(
  results: PromiseSettledResult<TestResult>[],
  launch: TestRunLaunch,
): void {
  const publishedAgainst = snapshotAdvisoryProvenance({
    cwd: launch.cwd,
    runtime: launch.runtime,
    generation: launch.testRunGeneration,
    files: launch.provenanceFiles,
  });
  const stale = launch.runtime.turnIndex !== launch.firedAtTurn;
  const { failures, resultValues } = collectTestOutcomes(results, launch, stale);
  if (failures.length > 0) {
    publishTestFailures(launch, { failures, resultValues, stale }, publishedAgainst);
    return;
  }
  if (results.length === 0) return;
  if (ownsGitGuard(launch)) {
    clearGitGuardTestFailure(
      launch.cacheManager,
      launch.cwd,
      launch.runtime,
      resultValues.map((value) => value.file),
    );
  }
  launch.dbg(
    `turn_end: all tests passed${stale ? " (stale — turn advanced while tests ran)" : ""}`,
  );
}

type TurnState = ReturnType<CacheManager["readTurnState"]>;
type TestRunTarget = NonNullable<ReturnType<TestRunnerClient["getTestRunTarget"]>>;
type CallGraphModule = typeof import("./call-graph.ts");
type CallGraphImpactResults = ReturnType<CallGraphModule["impact"]>;
type FunctionCallGraph = NonNullable<RuntimeCoordinator["callGraph"]>;
type ModifiedRangesByFile = Map<string, TurnState["files"][string]["modifiedRanges"]>;

interface TurnEndFindings {
  blockerParts: string[];
  advisoryParts: string[];
  projectDiagnosticsDelta: ProjectDiagnostic[];
  projectDiagnosticsSources: Set<string>;
}

interface TurnEndRun {
  readonly deps: TurnEndDeps;
  readonly cwd: string;
  readonly currentOwner: TurnStateOwner;
  readonly turnState: TurnState;
  readonly files: string[];
  readonly turnEndStart: number;
  readonly findings: TurnEndFindings;
}

interface TestCandidate {
  display: string;
  abs: string;
  isNeighbor: boolean;
}

interface OwnedCascadeSections {
  parts: string[];
  injectedNeighborCount: number;
  injectedDiagnosticCount: number;
  suppressedByOwnership: number;
}

interface IndeterminateAdvisoryFrame {
  lead: (fileCount: number, reasons: string) => string;
  fallbackDetail: (run: CascadeRun) => string;
}

interface CallGraphImpactFinding {
  calleeKey: string;
  results: CallGraphImpactResults;
}

interface CascadeSkippedValues extends Record<CascadeSkipReason, number> {}

interface CascadeRunKeys {
  primaryKey: string;
  neighborKeys: string[];
}

interface NeighborTestSuggestions {
  section: string | undefined;
  count: number;
}

interface CallGraphImpactSummary {
  impactLines: string[];
  impactFindings: CallGraphImpactFinding[];
}

const ADVISORY_LABEL = "ℹ️ Advisory — no action required this turn:";

function resolveTurnOwner(deps: TurnEndDeps): TurnStateOwner {
  return (
    deps.owner ?? {
      kind: "pi",
      id: deps.runtime.telemetrySessionId,
      pid: process.pid,
      lastSeen: new Date().toISOString(),
    }
  );
}

function isSameProcessPiSessionHandoff(owner: TurnStateOwner, turnState: TurnState): boolean {
  return (
    owner.kind === "pi" &&
    turnState.owner?.kind === "pi" &&
    turnState.owner.pid === process.pid &&
    turnState.owner.id !== owner.id
  );
}

function claimTurnState(
  deps: TurnEndDeps,
  cwd: string,
  owner: TurnStateOwner,
): TurnState | undefined {
  const { cacheManager, dbg } = deps;
  const turnState = cacheManager.readTurnState(cwd);
  const access = cacheManager.getTurnStateAccess(cwd, owner);
  if (access === "foreign-live" && !isSameProcessPiSessionHandoff(owner, turnState)) {
    dbg(
      `turn_end: foreign live owner retained (${turnState.owner?.kind ?? "legacy"}:${turnState.owner?.id ?? turnState.sessionId})`,
    );
    return undefined;
  }
  if (access !== "available" || !(turnState.files || turnState.owner || turnState.sessionId)) {
    return turnState;
  }
  dbg("turn_end: evicting stale turn-state owner");
  cacheManager.clearTurnState(cwd, owner);
  return cacheManager.readTurnState(cwd);
}

function clearOwnGuardRecord(deps: TurnEndDeps, cwd: string): void {
  const { cacheManager, runtime } = deps;
  const guardRecord = cacheManager.readCache(
    "turn-end-findings",
    cwd,
    isPartialTurnEndFindingsCache,
  )?.data;
  if (guardRecord?.sessionId !== runtime.telemetrySessionId) return;
  if (guardRecord.testFailures === true) return;
  cacheManager.clearCache("turn-end-findings", cwd);
}

function endIdleTurn(deps: TurnEndDeps, cwd: string): void {
  const { getFlag, runtime, dbg } = deps;
  if (getFlag("lens-guard") && !runtime.gitGuardHasBlockers) clearOwnGuardRecord(deps, cwd);
  const idleResetMs = getEffectiveLspIdleResetMs();
  dbg(`turn_end: no modified files, scheduling LSP idle reset (${idleResetMs / 1000}s)`);
  if (!getFlag("no-lsp")) {
    const sessionGeneration = runtime.sessionGeneration;
    scheduleLSPIdleReset(deps.resetLSPService, idleResetMs, {
      isCurrentSession: () => runtime.isCurrentSession(sessionGeneration),
      onError: (err) => {
        dbg(`lsp idle reset failed: ${String(err)}`);
      },
    });
  }
  deps.resetFormatService();
}

function cancelIdleResetForActiveEditing(deps: TurnEndDeps): void {
  if (!lspIdleResetTimeout && !pendingSweepRearm) return;
  cancelLSPIdleReset();
  deps.dbg("turn_end: cancelled pending LSP idle reset (active editing)");
}

function forceThroughMaxCycles(deps: TurnEndDeps, cwd: string, owner: TurnStateOwner): void {
  deps.dbg("turn_end: max cycles exceeded, clearing state and forcing through");
  deps.cacheManager.clearTurnState(cwd, owner);
  deps.runtime.fixedThisTurn.clear();
  deps.resetFormatService();
}

async function sweepInlineBlockers(run: TurnEndRun): Promise<void> {
  const { cwd } = run;
  const { runtime } = run.deps;
  const blockerPastEofStart = Date.now();
  const blockerPastEof = sweepInlineBlockerPastEof(runtime, cwd);
  logLatency({
    type: "phase",
    toolName: "turn_end",
    filePath: cwd,
    phase: "blocker_past_eof_sweep",
    durationMs: Date.now() - blockerPastEofStart,
    metadata: {
      total: blockerPastEof.total,
      checked: blockerPastEof.checked,
      demoted: blockerPastEof.demoted,
      healed: blockerPastEof.healed,
    },
  });

  const blockerFreshnessStart = Date.now();
  const blockerFreshness = await sweepInlineBlockerFreshness(runtime, cwd);
  logLatency({
    type: "phase",
    toolName: "turn_end",
    filePath: cwd,
    phase: "blocker_freshness_sweep",
    durationMs: Date.now() - blockerFreshnessStart,
    metadata: {
      total: blockerFreshness.total,
      kept: blockerFreshness.kept,
      revalidated: blockerFreshness.revalidated,
      alreadyStale: blockerFreshness.alreadyStale,
      truncatedImports: blockerFreshness.truncatedImports,
    },
  });
}

function collectUnresolvedBlockers(run: TurnEndRun): void {
  const { blockerParts, advisoryParts } = run.findings;
  for (const { filePath, summary, stale } of run.deps.runtime.getInlineBlockersSnapshot()) {
    const displayPath = toRunnerDisplayPath(run.cwd, filePath);
    if (stale) {
      advisoryParts.push(`${STALE_LINE_MARKER} ${displayPath}:\n${summary}`);
    } else {
      blockerParts.push(`Unresolved from this turn — ${displayPath}:\n${summary}`);
    }
  }
}

async function settleCascadeRuns(run: TurnEndRun): Promise<void> {
  const cascadeSettleStart = Date.now();
  const { settled, timedOut } = await run.deps.runtime.settleCascadeRuns(cascadeSettleWaitMs(), {
    trackTurnEndClock: true,
  });
  logLatency({
    type: "phase",
    toolName: "turn_end",
    filePath: run.cwd,
    phase: "cascade_settle_wait",
    durationMs: Date.now() - cascadeSettleStart,
    metadata: { settled, timedOut },
  });
}

function cascadeRunKeys(cascadeRun: CascadeRun): CascadeRunKeys {
  const primaryKey = normalizeMapKey(path.resolve(cascadeRun.filePath));
  const neighborKeys = [
    ...(cascadeRun.result?.neighbors ?? []).map((n) => n.filePath),
    ...(cascadeRun.selectedNeighborPaths ?? []),
  ].map((filePath) => normalizeMapKey(path.resolve(filePath)));
  return { primaryKey, neighborKeys };
}

function isSupersededCascadeRun(runtime: RuntimeCoordinator, cascadeRun: CascadeRun): boolean {
  const originSeq = cascadeRun.origin?.projectSeq;
  if (originSeq === undefined) return false;
  const changedSince = runtime.getFilesChangedSince(originSeq);
  if (changedSince.length === 0) return false;
  const changedSet = new Set(changedSince);
  const { primaryKey, neighborKeys } = cascadeRunKeys(cascadeRun);
  const supersededByOwnFile =
    changedSet.has(primaryKey) || neighborKeys.some((k) => changedSet.has(k));
  if (!supersededByOwnFile) return false;
  logCascade({
    phase: "cascade_carry_over_drop",
    filePath: cascadeRun.filePath,
    neighborCount: cascadeRun.neighborCount,
    diagnosticCount: cascadeRun.diagnosticCount,
    reason: "superseded_by_later_write",
    metadata: {
      originProjectSeq: originSeq,
      projectSeq: runtime.projectSeq,
      originTurnSeq: cascadeRun.origin?.turnSeq,
      turnIndex: runtime.turnIndex,
      carriedTurns: cascadeRun.carriedTurns,
      changedFiles: changedSince,
    },
  });
  return true;
}

function latestCascadeResultPerFile(cascadeResults: CascadeResult[]): Map<string, CascadeResult> {
  const seen = new Map<string, CascadeResult>();
  for (const result of cascadeResults) seen.set(normalizeMapKey(result.filePath), result);
  return seen;
}

function assignNeighborOwners(seen: Map<string, CascadeResult>): Map<string, string> {
  const neighborOwner = new Map<string, string>();
  for (const result of [...seen.values()].reverse()) {
    const primaryKey = normalizeMapKey(result.filePath);
    for (const neighbor of result.neighbors) {
      const neighborKey = normalizeMapKey(neighbor.filePath);
      if (!neighborOwner.has(neighborKey)) neighborOwner.set(neighborKey, primaryKey);
    }
  }
  return neighborOwner;
}

function neighborDiagnosticCount(result: CascadeResult): number {
  return result.neighbors.reduce((sum, neighbor) => sum + neighbor.diagnostics.length, 0);
}

function collectOwnedCascadeSections(seen: Map<string, CascadeResult>): OwnedCascadeSections {
  const neighborOwner = assignNeighborOwners(seen);
  const sections: OwnedCascadeSections = {
    parts: [],
    injectedNeighborCount: 0,
    injectedDiagnosticCount: 0,
    suppressedByOwnership: 0,
  };
  for (const result of seen.values()) {
    if (!result.formatted) continue;
    const primaryKey = normalizeMapKey(result.filePath);
    const ownsAny = result.neighbors.some(
      (n) => neighborOwner.get(normalizeMapKey(n.filePath)) === primaryKey,
    );
    if (!ownsAny) {
      sections.suppressedByOwnership++;
      continue;
    }
    sections.parts.push(result.formatted);
    sections.injectedNeighborCount += result.neighbors.length;
    sections.injectedDiagnosticCount += neighborDiagnosticCount(result);
  }
  return sections;
}

function neighborFilesWithErrors(cascadeResults: CascadeResult[]): string[] {
  const files = cascadeResults
    .flatMap((r) => r.neighbors)
    .filter((n) => n.diagnostics.length > 0)
    .map((n) => n.filePath);
  return [...new Set(files)];
}

function suggestTestFilesFor(
  testRunner: TestRunnerClient,
  sourceFiles: string[],
  cwd: string,
): ReturnType<TestRunnerClient["suggestTestFiles"]> | undefined {
  if (!(testRunner.suggestTestFiles instanceof Function)) return undefined;
  return testRunner.suggestTestFiles(sourceFiles, cwd);
}

function suggestNeighborTests(
  run: TurnEndRun,
  cascadeResults: CascadeResult[],
  logFilePath: string,
): NeighborTestSuggestions {
  const uniqueNeighborFiles = neighborFilesWithErrors(cascadeResults);
  if (uniqueNeighborFiles.length === 0) return { section: undefined, count: 0 };
  const testSuggestions = callClient(run.deps.testRunnerClient, (testRunner) =>
    suggestTestFilesFor(testRunner, uniqueNeighborFiles, run.cwd),
  );
  if (!testSuggestions) return { section: undefined, count: 0 };
  logCascade({
    phase: "cascade_test_targets",
    filePath: logFilePath,
    neighborCount: uniqueNeighborFiles.length,
    metadata: {
      neighborFiles: uniqueNeighborFiles.slice(0, 10),
      suggestedTestFiles: testSuggestions.slice(0, 10).map((s) => s.testFile),
      runner: testSuggestions[0]?.runner,
      truncated: testSuggestions.length > 10,
      zeroSuggestions: testSuggestions.length === 0,
    },
  });
  if (testSuggestions.length === 0) return { section: undefined, count: 0 };
  const testLines = testSuggestions
    .slice(0, 5)
    .map((s) => `  ${toRunnerDisplayPath(run.cwd, s.testFile)} (${s.runner})`);
  let section = `🧪 Likely tests for affected neighbors:\n${testLines.join("\n")}`;
  if (testSuggestions.length > 5) section += `\n  ... and ${testSuggestions.length - 5} more`;
  return { section, count: testSuggestions.length };
}

function injectCascadeResults(run: TurnEndRun, cascadeResults: CascadeResult[]): void {
  const logFilePath = cascadeResults[0]?.filePath ?? run.files[0] ?? run.cwd;
  const seen = latestCascadeResultPerFile(cascadeResults);
  const sections = collectOwnedCascadeSections(seen);
  const tests = suggestNeighborTests(run, cascadeResults, logFilePath);
  if (tests.section) sections.parts.push(tests.section);
  if (sections.parts.length > 0) {
    const section = sections.parts.join("\n\n");
    run.findings.blockerParts.push(section);
    logCascade({
      phase: "cascade_injected",
      filePath: logFilePath,
      neighborCount: sections.injectedNeighborCount,
      diagnosticCount: sections.injectedDiagnosticCount,
      metadata: {
        sectionChars: section.length,
        testSuggestionCount: tests.count,
        suppressedByOwnership: sections.suppressedByOwnership,
      },
    });
  }
  logCascade({
    phase: "cascade_turn_end",
    filePath: logFilePath,
    neighborCount: cascadeResults.reduce((s, r) => s + r.neighbors.length, 0),
    diagnosticCount: cascadeResults.reduce((s, r) => s + neighborDiagnosticCount(r), 0),
    metadata: {
      fileCount: cascadeResults.length,
      mergedResults: seen.size,
    },
  });
}

function buildIndeterminateAdvisory(
  cwd: string,
  runs: CascadeRun[],
  frame: IndeterminateAdvisoryFrame,
): string | undefined {
  if (runs.length === 0) return undefined;
  const byDetail = new Map<string, string[]>();
  for (const r of runs) {
    const detail = r.indeterminate?.detail ?? frame.fallbackDetail(r);
    const files = byDetail.get(detail) ?? [];
    files.push(toRunnerDisplayPath(cwd, r.filePath));
    byDetail.set(detail, files);
  }
  const lines: string[] = [];
  for (const [detail, filesRaw] of byDetail) {
    const files = [...new Set(filesRaw)];
    const shown = files.slice(0, 5).join(", ");
    const more = files.length > 5 ? ` (+${files.length - 5} more)` : "";
    lines.push(`  • ${detail}: ${shown}${more}`);
  }
  const fileCount = new Set(runs.map((r) => normalizeMapKey(r.filePath))).size;
  const reasons = [...byDetail.keys()].join("; ");
  return `${frame.lead(fileCount, reasons)}\n${lines.join("\n")}`;
}

function budgetFallbackDetail(cascadeRun: CascadeRun): string {
  const budget = cascadeRun.indeterminate?.budget;
  if (!budget) return "cascade budget omitted eligible dependents";
  const detail = `cascade budget checked ${budget.selectedCount} of ${budget.eligibleCount} eligible dependents (${budget.truncatedCount} omitted)`;
  if (!budget.transitiveTruncated) return detail;
  return `${detail}; transitive expansion was capped before all eligible dependents were enumerated`;
}

const GRAPH_ADVISORY_FRAME: IndeterminateAdvisoryFrame = {
  lead: (fileCount, reasons) =>
    `Cascade could not compute downstream impact for ${fileCount} edited file(s) this turn — ` +
    `the review graph was unavailable (${reasons}), so their dependents were not ` +
    `cascade-checked and a clean cascade result does not cover them.`,
  fallbackDetail: (r) =>
    r.indeterminate?.reason === "missing_node"
      ? "changed file not in the review graph"
      : "review graph unavailable",
};

const BINDING_ADVISORY_FRAME: IndeterminateAdvisoryFrame = {
  lead: (fileCount, reasons) =>
    `Cascade identified dependents for ${fileCount} edited file(s) this turn, but their ` +
    `diagnostics could not be freshly confirmed (${reasons}) and were withheld — a clean ` +
    `cascade result does not cover them.`,
  fallbackDetail: () => "cascade diagnostics withheld (binding rejected)",
};

const BUDGET_ADVISORY_FRAME: IndeterminateAdvisoryFrame = {
  lead: (fileCount, reasons) =>
    `Cascade checked the selected neighbors for ${fileCount} edited file(s) this turn, ` +
    `but some eligible dependents were not checked because the cascade budget ` +
    `was exhausted (${reasons}); a clean cascade result does not cover them.`,
  fallbackDetail: budgetFallbackDetail,
};

const GRAPH_EXCLUDED_REASONS = new Set([
  "lsp_binding_rejected",
  "excluded_by_role",
  "budget_truncated",
]);

function isGraphIndeterminate(r: CascadeRun): boolean {
  const reason = r.indeterminate?.reason;
  const excluded = reason !== undefined && GRAPH_EXCLUDED_REASONS.has(reason);
  return !excluded && r.indeterminate?.budget === undefined;
}

function isBindingIndeterminate(r: CascadeRun): boolean {
  return (
    r.indeterminate?.reason === "lsp_binding_rejected" && r.indeterminate?.budget === undefined
  );
}

function isBudgetIndeterminate(r: CascadeRun): boolean {
  return r.indeterminate?.reason === "budget_truncated" || r.indeterminate?.budget !== undefined;
}

function describeIndeterminateRun(cwd: string, r: CascadeRun) {
  return {
    file: toRunnerDisplayPath(cwd, r.filePath),
    reason: r.indeterminate?.reason,
    ...(r.indeterminate?.detail && { detail: r.indeterminate.detail }),
    ...(r.indeterminate?.budget && { budget: { ...r.indeterminate.budget } }),
    ...(r.indeterminate?.diagnostic && {
      diagnostic: { ...r.indeterminate.diagnostic },
    }),
  };
}

function reportIndeterminateCascades(run: TurnEndRun, cascadeRuns: CascadeRun[]): void {
  const { cwd } = run;
  const indeterminateRuns = cascadeRuns.filter((r) => r.indeterminate);
  if (indeterminateRuns.length === 0) return;
  const advisories = [
    buildIndeterminateAdvisory(
      cwd,
      indeterminateRuns.filter(isGraphIndeterminate),
      GRAPH_ADVISORY_FRAME,
    ),
    buildIndeterminateAdvisory(
      cwd,
      indeterminateRuns.filter(isBindingIndeterminate),
      BINDING_ADVISORY_FRAME,
    ),
    buildIndeterminateAdvisory(
      cwd,
      indeterminateRuns.filter(isBudgetIndeterminate),
      BUDGET_ADVISORY_FRAME,
    ),
  ];
  for (const advisory of advisories) {
    if (advisory) run.findings.advisoryParts.push(advisory);
  }
  const fileCount = new Set(indeterminateRuns.map((r) => normalizeMapKey(r.filePath))).size;
  const byFile = indeterminateRuns.map((r) => describeIndeterminateRun(cwd, r));
  logCascade({
    phase: "cascade_indeterminate",
    filePath: indeterminateRuns[0]?.filePath ?? run.files[0] ?? cwd,
    metadata: {
      fileCount,
      reasons: indeterminateRuns.map((r) => r.indeterminate?.reason),
      byFile: byFile.slice(0, 20),
      ...(byFile.length > 20 && { byFileTruncated: byFile.length - 20 }),
    },
  });
}

function logCascadeMerge(
  run: TurnEndRun,
  cascadeRuns: CascadeRun[],
  cascadeResults: CascadeResult[],
  mergeStart: number,
): void {
  const cascadeSkipped: CascadeSkippedValues = {
    blockers: 0,
    non_code: 0,
    no_neighbors: 0,
    clean: 0,
    indeterminate: 0,
    error: 0,
  };
  for (const r of cascadeRuns) {
    if (r.skipReason) cascadeSkipped[r.skipReason] = (cascadeSkipped[r.skipReason] ?? 0) + 1;
  }
  logLatency({
    type: "phase",
    toolName: "turn_end",
    filePath: run.cwd,
    phase: "cascade_merge",
    durationMs: Date.now() - mergeStart,
    metadata: {
      runsTotal: cascadeRuns.length,
      resultCount: cascadeResults.length,
      neighborCount: cascadeRuns.reduce((s, r) => s + r.neighborCount, 0),
      diagnosticCount: cascadeRuns.reduce((s, r) => s + r.diagnosticCount, 0),
      skipped: cascadeSkipped,
    },
  });
}

async function mergeCascadeRuns(run: TurnEndRun): Promise<CascadeResult[]> {
  const { runtime } = run.deps;
  await settleCascadeRuns(run);
  const mergeStart = Date.now();
  const cascadeRuns = runtime
    .consumeCascadeRuns()
    .filter((cascadeRun) => !isSupersededCascadeRun(runtime, cascadeRun));
  const cascadeResults = cascadeRuns.flatMap((r) => (r.result ? [r.result] : []));
  if (cascadeResults.length > 0) injectCascadeResults(run, cascadeResults);
  reportIndeterminateCascades(run, cascadeRuns);
  logCascadeMerge(run, cascadeRuns, cascadeResults, mergeStart);
  return cascadeResults;
}

function collectTestCandidates(run: TurnEndRun, cascadeResults: CascadeResult[]): TestCandidate[] {
  const { cwd } = run;
  const candidates: TestCandidate[] = [];
  const seenCandidateKeys = new Set<string>();
  const addCandidate = (display: string, abs: string, isNeighbor: boolean): void => {
    const key = normalizeMapKey(abs);
    if (seenCandidateKeys.has(key)) return;
    seenCandidateKeys.add(key);
    candidates.push({ display, abs, isNeighbor });
  };
  for (const file of run.files) addCandidate(file, resolveRunnerPath(cwd, file), false);
  for (const neighbor of cascadeResults.flatMap((result) => result.neighbors)) {
    const abs = path.isAbsolute(neighbor.filePath)
      ? neighbor.filePath
      : resolveRunnerPath(cwd, neighbor.filePath);
    addCandidate(neighbor.filePath, abs, true);
  }
  return candidates;
}

function resolveTestTargets(run: TurnEndRun, candidates: TestCandidate[]): TestRunTarget[] {
  const { cwd } = run;
  const { testRunnerClient, dbg } = run.deps;
  const seen = new Set<string>();
  const targets: TestRunTarget[] = [];
  for (const { display, abs, isNeighbor } of candidates) {
    const target = callClient(testRunnerClient, (testRunner) =>
      testRunner.getTestRunTarget(abs, cwd),
    );
    if (!target) {
      dbg(`turn_end: ${display} → no test file found${isNeighbor ? " (cascade-neighbor)" : ""}`);
      continue;
    }
    if (seen.has(target.testFile)) continue;
    seen.add(target.testFile);
    targets.push(target);
    dbg(
      `turn_end: ${display} → test ${target.runner} ${path.relative(cwd, target.testFile)} (${target.strategy}${isNeighbor ? ", cascade-neighbor" : ""})`,
    );
  }
  return targets;
}

function fireTestRuns(
  run: TurnEndRun,
  testRunnerClient: TestRunnerClient,
  candidates: TestCandidate[],
  targets: TestRunTarget[],
) {
  const { cwd } = run;
  const { runtime, cacheManager, getFlag, dbg } = run.deps;
  dbg(`turn_end: firing ${targets.length} test target(s) async (non-blocking)`);
  const firedAtTurn = runtime.turnIndex;
  const firedSessionId = runtime.telemetrySessionId;
  const priorTestCache = cacheManager.readCache(
    "test-runner-findings",
    cwd,
    isTestRunnerFindingsCache,
  )?.data;
  const testRunGeneration = (priorTestCache?.testRunGeneration ?? 0) + 1;
  const provenanceFiles = [
    ...candidates.map((candidate) => ({ path: candidate.abs, role: "source" as const })),
    ...targets.map((target) => ({ path: target.testFile, role: "test" as const })),
  ];
  const launchedFrom = snapshotAdvisoryProvenance({
    cwd,
    runtime,
    generation: testRunGeneration,
    files: provenanceFiles,
  });
  cacheManager.writeCache(
    "test-runner-findings",
    { ...(priorTestCache ?? { content: "" }), testRunGeneration },
    cwd,
  );
  const launch: TestRunLaunch = {
    cwd,
    runtime,
    cacheManager,
    testRunnerClient,
    getFlag,
    dbg,
    firedAtTurn,
    firedSessionId,
    testRunGeneration,
    provenanceFiles,
    launchedFrom,
  };
  Promise.allSettled(
    targets.map((t) => testRunnerClient.runTestFileAsync(t.testFile, cwd, t.runner, t.config)),
  )
    .then((results) => {
      publishTestRunResults(results, launch);
    })
    .catch(() => {});
}

function launchTestRuns(run: TurnEndRun, cascadeResults: CascadeResult[]): void {
  if (run.deps.getFlag("no-tests") || run.files.length === 0) return;
  const candidates = collectTestCandidates(run, cascadeResults);
  const targets = resolveTestTargets(run, candidates);
  if (targets.length === 0) return;
  callClient(run.deps.testRunnerClient, (testRunner) => {
    fireTestRuns(run, testRunner, candidates, targets);
  });
}

function markErrorDebt(run: TurnEndRun): void {
  const { runtime, cacheManager, dbg } = run.deps;
  const baseline = runtime.errorDebtBaseline;
  if (!baseline || run.files.length === 0) return;
  dbg("turn_end: marking error debt check for next session");
  cacheManager.writeCache(
    "errorDebt",
    {
      pendingCheck: true,
      baselineTestsPassed: baseline.testsPassed,
    },
    run.cwd,
  );
}

function calleeKeysForFile(
  run: TurnEndRun,
  callGraph: FunctionCallGraph,
  graphModule: CallGraphModule,
  filePath: string,
): string[] {
  const { cwd } = run;
  const changedFileKey = normalizeMapKey(resolveRunnerPath(cwd, filePath));
  return [...callGraph.callers.keys()].filter((k) => {
    const graphFilePath = graphModule.parseSymbolKey(k).filePath;
    return normalizeMapKey(resolveRunnerPath(cwd, graphFilePath)) === changedFileKey;
  });
}

function nonTestCallerImpact(
  run: TurnEndRun,
  callGraph: FunctionCallGraph,
  graphModule: CallGraphModule,
  calleeKey: string,
): CallGraphImpactResults {
  return graphModule.impact(callGraph, calleeKey).filter((r) => {
    const callerFile = graphModule.parseSymbolKey(r.symbolKey).filePath;
    return !callerFile || !isTestRoleCollateral(resolveRunnerPath(run.cwd, callerFile));
  });
}

function collectCallGraphImpact(
  run: TurnEndRun,
  callGraph: FunctionCallGraph,
  graphModule: CallGraphModule,
): CallGraphImpactSummary {
  const impactLines: string[] = [];
  const impactFindings: CallGraphImpactFinding[] = [];
  for (const filePath of run.files.slice(0, 5)) {
    const calleeKeys = calleeKeysForFile(run, callGraph, graphModule, filePath).slice(0, 3);
    for (const calleeKey of calleeKeys) {
      const results = nonTestCallerImpact(run, callGraph, graphModule, calleeKey);
      if (results.length === 0) continue;
      impactFindings.push({ calleeKey, results });
      const summary = graphModule.formatImpact(results, run.cwd);
      if (!summary) continue;
      const symbolName = graphModule.parseSymbolKey(calleeKey).symbolName ?? calleeKey;
      impactLines.push(`  ${symbolName}: ${summary}`);
    }
  }
  return { impactLines, impactFindings };
}

async function reportCallGraphImpactFindings(run: TurnEndRun): Promise<void> {
  try {
    await collectCallGraphImpactFindings(run);
  } catch {}
}

async function collectCallGraphImpactFindings(run: TurnEndRun): Promise<void> {
  const graphModule = await import("./call-graph.ts");
  const { callGraphImpactToProjectDiagnostics } =
    await import("./project-diagnostics/runner-adapters/call-graph-impact.ts");
  const callGraph = run.deps.runtime.callGraph;
  if (!callGraph) return;
  const { impactLines, impactFindings } = collectCallGraphImpact(run, callGraph, graphModule);
  const { findings } = run;
  if (impactLines.length > 0) {
    findings.advisoryParts.push(
      `📊 Call-graph impact (changed symbols have callers):\n${impactLines.join("\n")}`,
    );
  }
  if (impactFindings.length === 0) return;
  const impactDiagnostics = callGraphImpactToProjectDiagnostics(run.cwd, impactFindings);
  if (impactDiagnostics.length === 0) return;
  findings.projectDiagnosticsDelta.push(...impactDiagnostics);
  findings.projectDiagnosticsSources.add("call-graph");
}

function startCallGraphImpactReport(run: TurnEndRun): Promise<void> | undefined {
  const callGraph = run.deps.runtime.callGraph;
  if (!callGraph || run.files.length === 0) return undefined;
  if (callGraph.coverage?.complete === true) return reportCallGraphImpactFindings(run);
  run.findings.advisoryParts.push(
    "Call-graph impact was not emitted because call-graph extraction coverage is incomplete; " +
      "the affected files may have unreported callers.",
  );
  return undefined;
}

function writeProjectDiagnosticsDelta(run: TurnEndRun): void {
  const { cwd } = run;
  const { runtime } = run.deps;
  const { projectDiagnosticsDelta, projectDiagnosticsSources } = run.findings;
  if (projectDiagnosticsDelta.length === 0) return;
  writeProjectDiagnosticsDeltaReport(cwd, {
    version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
    cwd,
    generatedAt: new Date().toISOString(),
    sessionId: runtime.telemetrySessionId,
    turnIndex: runtime.turnIndex,
    projectSeqStart: runtime.turnStartProjectSeq,
    projectSeqEnd: runtime.projectSeq,
    diagnostics: projectDiagnosticsDelta,
    sources: [...projectDiagnosticsSources].sort((a, b) => a.localeCompare(b)),
  });
}

function modifiedRangesByResolvedFile(run: TurnEndRun): ModifiedRangesByFile {
  return new Map(
    Object.entries(run.turnState.files).map(([file, state]) => [
      normalizeMapKey(resolveRunnerPath(run.cwd, file)),
      state.modifiedRanges,
    ]),
  );
}

function fileSeqsByResolvedPath(run: TurnEndRun): Map<string, number> {
  const fileSeqByPath = new Map<string, number>();
  for (const file of run.files) {
    const filePath = normalizeMapKey(resolveRunnerPath(run.cwd, file));
    fileSeqByPath.set(filePath, run.deps.runtime.getFileSeq(filePath));
  }
  return fileSeqByPath;
}

function logWarningReportFailure(
  run: TurnEndRun,
  phase: "actionable_warnings_report" | "code_quality_warnings_report",
  startedAt: number,
  err: LspBoundaryValue,
): void {
  logLatency({
    type: "phase",
    toolName: "turn_end",
    filePath: run.cwd,
    phase,
    durationMs: Date.now() - startedAt,
    metadata: {
      failed: true,
      error: err instanceof Error ? err.message : String(err),
    },
  });
}

async function writeActionableWarnings(
  run: TurnEndRun,
  modifiedRangesByFile: ModifiedRangesByFile,
  fileSeqByPath: Map<string, number>,
  startedAt: number,
): Promise<void> {
  const { cwd } = run;
  const { runtime, cacheManager, getFlag, dbg } = run.deps;
  try {
    const report = await buildActionableWarningsReport({
      cwd,
      sessionId: runtime.telemetrySessionId,
      turnIndex: runtime.turnIndex,
      files: run.files,
      modifiedRangesByFile,
      dispatchWarnings: [...runtime.peekActionableWarnings()],
      includeLspCodeActions: !!getFlag("lens-actionable-warning-actions"),
      projectSeqStart: runtime.turnStartProjectSeq,
      projectSeqEnd: runtime.projectSeq,
      fileSeqByPath,
      deltaOnly: !getFlag("lens-actionable-warning-all"),
      dbg,
    });
    writeActionableWarningsReport(cacheManager, cwd, report);
    appendActionableWarningsHistory(cwd, report);
    const advisory = formatActionableWarningsAdvisory(report);
    if (advisory) run.findings.advisoryParts.push(advisory);
    logActionableWarningsEvent({
      event: advisory ? "advisory_injected" : "advisory_skipped",
      sessionId: runtime.telemetrySessionId,
      metadata: {
        turnIndex: runtime.turnIndex,
        unsuppressed: report.summary.unsuppressed,
      },
    });
    logLatency({
      type: "phase",
      toolName: "turn_end",
      filePath: cwd,
      phase: "actionable_warnings_report",
      durationMs: Date.now() - startedAt,
      metadata: report.summary,
    });
  } catch (err) {
    dbg(`turn_end: actionable warning report failed: ${String(err)}`);
    logWarningReportFailure(run, "actionable_warnings_report", startedAt, err);
  }
}

function writeCodeQualityWarnings(
  run: TurnEndRun,
  modifiedRangesByFile: ModifiedRangesByFile,
  fileSeqByPath: Map<string, number>,
): void {
  const { cwd } = run;
  const { runtime, cacheManager, dbg } = run.deps;
  const startedAt = Date.now();
  try {
    const qualityReport = buildCodeQualityWarningsReport({
      cwd,
      sessionId: runtime.telemetrySessionId,
      turnIndex: runtime.turnIndex,
      warnings: runtime.peekCodeQualityWarnings(),
      modifiedRangesByFile,
      projectSeqStart: runtime.turnStartProjectSeq,
      projectSeqEnd: runtime.projectSeq,
      fileSeqByPath,
    });
    writeCodeQualityWarningsReport(cacheManager, cwd, qualityReport);
    appendCodeQualityWarningsHistory(cwd, qualityReport);
    const advisory = formatCodeQualityWarningsAdvisory(qualityReport);
    if (advisory) run.findings.advisoryParts.push(advisory);
    logLatency({
      type: "phase",
      toolName: "turn_end",
      filePath: cwd,
      phase: "code_quality_warnings_report",
      durationMs: Date.now() - startedAt,
      metadata: qualityReport.summary,
    });
  } catch (err) {
    dbg(`turn_end: code quality warning report failed: ${String(err)}`);
    logWarningReportFailure(run, "code_quality_warnings_report", startedAt, err);
  }
}

async function writeAllWarningReports(
  run: TurnEndRun,
  modifiedRangesByFile: ModifiedRangesByFile,
  fileSeqByPath: Map<string, number>,
  startedAt: number,
): Promise<void> {
  await writeActionableWarnings(run, modifiedRangesByFile, fileSeqByPath, startedAt);
  writeCodeQualityWarnings(run, modifiedRangesByFile, fileSeqByPath);
}

function startWarningReports(run: TurnEndRun): Promise<void> | undefined {
  const startedAt = Date.now();
  const modifiedRangesByFile = modifiedRangesByResolvedFile(run);
  const fileSeqByPath = fileSeqsByResolvedPath(run);
  if (run.deps.getFlag("lens-actionable-warnings")) {
    return writeAllWarningReports(run, modifiedRangesByFile, fileSeqByPath, startedAt);
  }
  writeCodeQualityWarnings(run, modifiedRangesByFile, fileSeqByPath);
  return undefined;
}

function normalizedFileSeqRecord(runtime: RuntimeCoordinator): Record<string, number> {
  return Object.fromEntries(
    runtime
      .getFileSeqEntries()
      .map(([filePath, seq]) => [normalizeMapKey(path.resolve(filePath)), seq]),
  );
}

function blockerContentOf(run: TurnEndRun): string | undefined {
  const { blockerParts } = run.findings;
  return blockerParts.length > 0 ? capTurnEndMessage(blockerParts.join("\n\n")) : undefined;
}

function refreshDuplicateGuardRecord(run: TurnEndRun, content: string): void {
  const { cwd } = run;
  const { cacheManager, runtime } = run.deps;
  const existingGuard = cacheManager.readCache(
    "turn-end-findings",
    cwd,
    isTurnEndFindingsCache,
  )?.data;
  if (!existingGuard) return;
  const hasBlockerParts = run.findings.blockerParts.length > 0;
  writeGitGuardRecord(cacheManager, runtime, cwd, {
    ...existingGuard,
    content,
    blockerContent: blockerContentOf(run),
    hasBlockers: hasBlockerParts || existingGuard.testFailures === true,
    blockingFiles: hasBlockerParts ? existingGuard.affectedFiles : undefined,
    projectSeqStart: runtime.turnStartProjectSeq,
    projectSeqEnd: runtime.projectSeq,
    fileSeqByPath: normalizedFileSeqRecord(runtime),
    fileContentHashes: {},
    consumed: false,
  });
}

function suppressDuplicateFindings(run: TurnEndRun, content: string): void {
  const { deps, cwd } = run;
  deps.dbg("turn_end: duplicate findings detected (same session), suppressing re-prompt");
  if (deps.getFlag("lens-guard")) refreshDuplicateGuardRecord(run, content);
  deps.cacheManager.clearTurnState(cwd, run.currentOwner);
  deps.runtime.fixedThisTurn.clear();
  deps.resetFormatService();
}

function cascadeNeighborsWithErrors(run: TurnEndRun, cascadeResults: CascadeResult[]): string[] {
  return cascadeResults.flatMap((result) =>
    result.neighbors
      .filter((neighbor) => neighbor.diagnostics.length > 0)
      .map((neighbor) => resolveRunnerPath(run.cwd, neighbor.filePath)),
  );
}

function writeGuardFindings(run: TurnEndRun, content: string, cascadeResults: CascadeResult[]) {
  const { cwd, files } = run;
  const { cacheManager, runtime } = run.deps;
  const fileSeqByPath = normalizedFileSeqRecord(runtime);
  const existingGuard = cacheManager.readCache(
    "turn-end-findings",
    cwd,
    isPartialTurnEndFindingsCache,
  )?.data;
  const blockingContent = blockerContentOf(run);
  const affectedFiles = [
    ...(existingGuard?.affectedFiles ?? []),
    ...files.map((file) => resolveRunnerPath(cwd, file)),
    ...cascadeNeighborsWithErrors(run, cascadeResults),
  ];
  writeGitGuardRecord(cacheManager, runtime, cwd, {
    content: [content, existingGuard?.testFailureContent]
      .filter((value): value is string => !!value)
      .join("\n\n"),
    blockerContent: blockingContent,
    blockingFiles: run.findings.blockerParts.length > 0 ? affectedFiles : undefined,
    hasBlockers: !!blockingContent || existingGuard?.testFailures === true,
    affectedFiles,
    sessionId: runtime.telemetrySessionId,
    projectSeqStart: runtime.turnStartProjectSeq,
    projectSeqEnd: runtime.projectSeq,
    fileSeqByPath,
    fileContentHashes: {},
    consumed: false,
    testFailures: existingGuard?.testFailures,
    testFailureContent: existingGuard?.testFailureContent,
    testFailureFiles: existingGuard?.testFailureFiles,
  });
}

function writeAdvisoryFindings(run: TurnEndRun, content: string, cascadeResults: CascadeResult[]) {
  const { cwd } = run;
  const { cacheManager, runtime } = run.deps;
  const allAffectedFiles = [
    ...run.files.map((file) => resolveRunnerPath(cwd, file)),
    ...cascadeNeighborsWithErrors(run, cascadeResults),
  ];
  const affectedFiles = [...new Set(allAffectedFiles)].slice(0, MAX_ADVISORY_AFFECTED_FILES);
  const affectedFilesTruncated = new Set(allAffectedFiles).size > affectedFiles.length;
  cacheManager.writeCache(
    "turn-end-findings",
    {
      content,
      affectedFiles,
      affectedFilesTruncated,
      provenance: snapshotAdvisoryProvenance({
        cwd,
        runtime,
        generation: 0,
        files: affectedFiles.map((file) => ({
          path: file,
          role: "affected" as const,
        })),
        truncated: affectedFilesTruncated,
      }),
    },
    cwd,
  );
}

function recordFindings(
  run: TurnEndRun,
  content: string,
  signature: string,
  cascadeResults: CascadeResult[],
): void {
  const { cwd, files } = run;
  const { cacheManager, runtime, getFlag } = run.deps;
  if (getFlag("lens-guard")) {
    writeGuardFindings(run, content, cascadeResults);
  } else {
    writeAdvisoryFindings(run, content, cascadeResults);
  }
  cacheManager.writeCache(
    "turn-end-findings-last",
    {
      signature,
      sessionId: runtime.telemetrySessionId,
      projectSeqStart: runtime.turnStartProjectSeq,
      projectSeqEnd: runtime.projectSeq,
    },
    cwd,
  );
  emitLensTurnFindings({
    cwd,
    filePaths: files.map((file) => resolveRunnerPath(cwd, file)),
    sessionId: runtime.telemetrySessionId,
    turnIndex: runtime.turnIndex,
    blockerSections: run.findings.blockerParts.length,
    advisorySections: run.findings.advisoryParts.length,
    content,
  });
}

function isDuplicateFindings(run: TurnEndRun, signature: string): boolean {
  const { cacheManager, runtime } = run.deps;
  const last = cacheManager.readCache(
    "turn-end-findings-last",
    run.cwd,
    isTurnEndFindingsSignature,
  );
  return (
    last?.data?.signature === signature && last?.data?.sessionId === runtime.telemetrySessionId
  );
}

function persistFindings(run: TurnEndRun, cascadeResults: CascadeResult[]): "duplicate" | "done" {
  const { blockerParts, advisoryParts } = run.findings;
  const labeledAdvisoryParts = advisoryParts.map((p) => `${ADVISORY_LABEL}\n${p}`);
  const findingParts = [...blockerParts, ...labeledAdvisoryParts];
  if (findingParts.length === 0) return "done";
  run.deps.dbg(
    `turn_end: ${blockerParts.length} blocker section(s), ${advisoryParts.length} advisory section(s) found, persisting for next context`,
  );
  const content = capTurnEndMessage(findingParts.join("\n\n"));
  const sortedFiles = run.files.slice().sort((a, b) => a.localeCompare(b));
  const signature = `${sortedFiles.join("|")}::${content}`;
  if (isDuplicateFindings(run, signature)) {
    suppressDuplicateFindings(run, content);
    return "duplicate";
  }
  recordFindings(run, content, signature, cascadeResults);
  return "done";
}

function finishTurnEnd(run: TurnEndRun): void {
  const { deps, cwd, files } = run;
  const { runtime, cacheManager, getFlag } = deps;
  const { blockerParts, advisoryParts } = run.findings;
  if (blockerParts.length === 0) {
    cacheManager.clearTurnState(cwd, run.currentOwner);
    if (getFlag("lens-guard") && advisoryParts.length === 0 && !runtime.gitGuardHasBlockers) {
      clearOwnGuardRecord(deps, cwd);
    }
  }
  runtime.fixedThisTurn.clear();
  runtime.clearActionableWarnings();
  runtime.clearCodeQualityWarnings();
  logLatency({
    type: "tool_result",
    toolName: "turn_end",
    filePath: cwd,
    durationMs: Date.now() - run.turnEndStart,
    result: blockerParts.length > 0 ? "blockers_found" : "clean",
    metadata: {
      fileCount: files.length,
      blockerSections: blockerParts.length,
      staleSecretSections: 0,
      advisorySections: advisoryParts.length,
    },
  });
  deps.resetFormatService();
}

export async function handleTurnEnd(deps: TurnEndDeps): Promise<void> {
  void updateHeartbeat().catch(() => {});
  const cwd = deps.ctxCwd ?? process.cwd();
  const currentOwner = resolveTurnOwner(deps);
  const turnState = claimTurnState(deps, cwd, currentOwner);
  if (!turnState) return;
  const files = Object.keys(turnState.files);
  if (files.length === 0 && !deps.runtime.hasCascadeRuns()) {
    endIdleTurn(deps, cwd);
    return;
  }
  cancelIdleResetForActiveEditing(deps);
  deps.dbg(
    `turn_end: ${files.length} file(s) modified, cycles: ${turnState.turnCycles}/${turnState.maxCycles}`,
  );
  if (deps.cacheManager.isMaxCyclesExceeded(cwd)) {
    forceThroughMaxCycles(deps, cwd, currentOwner);
    return;
  }

  const run: TurnEndRun = {
    deps,
    cwd,
    currentOwner,
    turnState,
    files,
    turnEndStart: Date.now(),
    findings: {
      blockerParts: [],
      advisoryParts: [],
      projectDiagnosticsDelta: [],
      projectDiagnosticsSources: new Set(),
    },
  };
  await sweepInlineBlockers(run);
  collectUnresolvedBlockers(run);
  const cascadeResults = await mergeCascadeRuns(run);
  launchTestRuns(run, cascadeResults);
  markErrorDebt(run);
  const callGraphReport = startCallGraphImpactReport(run);
  if (callGraphReport) await callGraphReport;
  writeProjectDiagnosticsDelta(run);
  const warningReports = startWarningReports(run);
  if (warningReports) await warningReports;
  deps.cacheManager.incrementTurnCycle(cwd, currentOwner);
  if (persistFindings(run, cascadeResults) === "duplicate") return;
  finishTurnEnd(run);
}
