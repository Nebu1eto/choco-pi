import type { LspBoundaryValue } from "./runtime-guards.ts";
import * as path from "node:path";
import {
  appendActionableWarningsHistoryAsync,
  buildActionableWarningsReport,
  formatActionableWarningsAdvisory,
  writeActionableWarningsReportAsync,
} from "./actionable-warnings.ts";
import { logActionableWarningsEvent } from "./actionable-warnings-logger.ts";
import {
  appendCodeQualityWarningsHistoryAsync,
  buildCodeQualityWarningsReportAsync,
  formatCodeQualityWarningsAdvisory,
  writeCodeQualityWarningsReportAsync,
} from "./code-quality-warnings.ts";
import type { CacheManager, TurnState } from "./cache-manager.ts";
import type { CascadeResult, CascadeRun, CascadeSkipReason } from "./cascade-types.ts";
import {
  clearGitGuardTestFailure,
  mergeGitGuardTestFailure,
  GIT_GUARD_FINDINGS,
  updateGitGuardRecordAsync,
  withFindingsCacheLock,
} from "./git-guard.ts";
import { cascadeSettleWaitMs } from "./cascade-budget.ts";
import { logCascade } from "./cascade-logger.ts";
import { normalizeMapKey } from "./path-utils.ts";
import { resolveRunnerPathAsync, toRunnerDisplayPathAsync } from "./dispatch/runner-context.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import {
  getFullScanWallClockMs,
  isWorkspaceSweepActive,
  runWhenWorkspaceSweepIdle,
  SWEEP_IDLE_SAFETY_MARGIN_MS,
} from "./lsp/workspace-sweep-hold.ts";
import { isTestRoleCollateral } from "./collateral-test-role.ts";
import {
  PROJECT_DIAGNOSTICS_CACHE_VERSION,
  writeProjectDiagnosticsDeltaReportAsync,
} from "./project-diagnostics/cache.ts";
import type { ProjectDiagnostic } from "./project-diagnostics/types.ts";
import { logLatency } from "./latency-logger.ts";
import { getLspBudgetIdleTimeoutMs, shouldShortenLspIdleTimeout } from "./lsp-budget.ts";
import { updateHeartbeat } from "./instance-registry.ts";
import { emitLensTurnFindings } from "./lsp-events.ts";
import { RUNTIME_CONFIG } from "./runtime-config.ts";
import { isProjectExecutionAllowed } from "./project-trust.ts";
import { isSubagentSession } from "./subagent-mode.ts";
import type { InlineBlockerRecord, RuntimeCoordinator } from "./runtime-coordinator.ts";
import { formatRunDurationMs } from "./run-duration.ts";
import type { TestResult, TestRunnerClient, TestRunTarget } from "./test-runner-client.ts";
import { callClient, type ClientSlot } from "./bootstrap.ts";
import {
  MAX_ADVISORY_AFFECTED_FILES,
  snapshotAdvisoryProvenanceAsync,
  type AdvisoryProvenance,
} from "./advisory-provenance.ts";
import { sweepInlineBlockerFreshness } from "./blocker-freshness.ts";
import { sweepInlineBlockerPastEofAsync } from "./blocker-past-eof.ts";
import { STALE_LINE_MARKER } from "./stale-marker.ts";
import { currentFindingKey } from "./finding-delivery.ts";
import {
  isPartialTurnEndFindingsCache,
  isTestRunnerFindingsCache,
} from "./cache-record-schemas.ts";
import type { TestRunnerFindingsCache } from "./project-diagnostics/runner-adapters/runner-findings.ts";

const TURN_END_FINDINGS = "turn-end-findings";
const TEST_RUNNER_FINDINGS = "test-runner-findings";

interface TurnEndDeps {
  ctxCwd?: string;
  getFlag: (name: string) => boolean | string | undefined;
  dbg: (msg: string) => void;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  testRunnerClient: ClientSlot<TestRunnerClient>;
  turnSessionId?: string;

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
  provenanceFiles: Parameters<typeof snapshotAdvisoryProvenanceAsync>[0]["files"];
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

async function claimTestPublication(
  launch: TestRunLaunch,
  record: TestRunnerFindingsCache,
): Promise<boolean> {
  const { cwd, cacheManager, testRunGeneration, dbg } = launch;
  return withFindingsCacheLock(cwd, TEST_RUNNER_FINDINGS, async () => {
    const currentGeneration = (
      await cacheManager.readCacheAsync(TEST_RUNNER_FINDINGS, cwd, isTestRunnerFindingsCache)
    )?.data?.testRunGeneration;
    if (currentGeneration !== undefined && currentGeneration > testRunGeneration) {
      dbg(`turn_end: test generation ${testRunGeneration} superseded by ${currentGeneration}`);
      return false;
    }
    await cacheManager.writeCacheAsync(TEST_RUNNER_FINDINGS, record, cwd);
    return true;
  });
}

async function publishTestFailures(
  launch: TestRunLaunch,
  outcome: TestOutcomes & { stale: boolean },
  publishedAgainst: AdvisoryProvenance,
): Promise<void> {
  const { cwd, cacheManager, runtime, testRunGeneration, dbg } = launch;
  const { failures, resultValues, stale } = outcome;
  const content = stale
    ? `[from a prior turn — the edit that triggered this run had already been superseded by the time results came back]\n\n${failures.join("\n\n")}`
    : failures.join("\n\n");
  const published = await claimTestPublication(launch, {
    content,
    stale,
    results: resultValues,
    testRunGeneration,
    launchedFrom: launch.launchedFrom,
    publishedAgainst,
    provenance: publishedAgainst,
    superseded: isProvenanceSuperseded(launch.launchedFrom, publishedAgainst),
  });
  if (!published) return;
  if (ownsGitGuard(launch)) {
    const cleanFiles = resultValues
      .filter((value) => value.failed === 0 && !value.error)
      .map((value) => value.file);
    if (cleanFiles.length > 0) {
      await clearGitGuardTestFailure(cacheManager, cwd, runtime, cleanFiles);
    }
    await mergeGitGuardTestFailure(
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

async function publishTestRunResults(
  results: PromiseSettledResult<TestResult>[],
  launch: TestRunLaunch,
): Promise<void> {
  const publishedAgainst = await snapshotAdvisoryProvenanceAsync({
    cwd: launch.cwd,
    runtime: launch.runtime,
    generation: launch.testRunGeneration,
    files: launch.provenanceFiles,
  });
  const stale = launch.runtime.turnIndex !== launch.firedAtTurn;
  const { failures, resultValues } = collectTestOutcomes(results, launch, stale);
  if (failures.length > 0) {
    await publishTestFailures(launch, { failures, resultValues, stale }, publishedAgainst);
    return;
  }
  if (results.length === 0) return;
  if (ownsGitGuard(launch)) {
    await clearGitGuardTestFailure(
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

type TestFileSuggestions = Awaited<ReturnType<TestRunnerClient["suggestTestFilesAsync"]>>;
type RunnerPathResolver = (filePath: string) => Promise<string>;
type CallGraphModule = typeof import("./call-graph.ts");
type CallGraphImpactResults = ReturnType<CallGraphModule["impact"]>;
type FunctionCallGraph = NonNullable<RuntimeCoordinator["callGraph"]>;
type ModifiedRangesByFile = Map<string, TurnState["files"][string]["modifiedRanges"]>;

interface ReportableFinding {
  key: string;
  text: string;
}

interface TurnEndFindings {
  inlineBlockers: ReportableFinding[];
  staleBlockers: ReportableFinding[];
  checkoutBlockerParts: string[];
  checkoutBlockerFiles: string[];
  cascadeParts: string[];
  advisoryParts: string[];
  blockerFiles: string[];
  projectDiagnosticsDelta: ProjectDiagnostic[];
  projectDiagnosticsSources: Set<string>;
}

interface TurnEndRun {
  readonly deps: TurnEndDeps;
  readonly cwd: string;
  readonly turnSessionId: string;
  readonly sessionGeneration: number;
  readonly turnState: TurnState;
  readonly files: string[];
  readonly turnEndStart: number;
  readonly findings: TurnEndFindings;
  readonly completion: Promise<void>;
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

function isCurrentRun(run: TurnEndRun): boolean {
  return run.deps.runtime.isCurrentSession(run.sessionGeneration);
}

const ADVISORY_LABEL = "ℹ️ Advisory — no action required this turn:";

function clearOwnGuardRecord(deps: TurnEndDeps, cwd: string): Promise<void> {
  const { cacheManager, runtime } = deps;
  const sessionId = runtime.telemetrySessionId;
  return withFindingsCacheLock(cwd, GIT_GUARD_FINDINGS, async () => {
    const guardRecord = (
      await cacheManager.readCacheAsync(GIT_GUARD_FINDINGS, cwd, isPartialTurnEndFindingsCache)
    )?.data;
    if (guardRecord?.sessionId !== sessionId) return;
    if (guardRecord.testFailures === true) return;
    await cacheManager.clearCacheAsync(GIT_GUARD_FINDINGS, cwd);
  });
}

async function endIdleTurn(
  deps: TurnEndDeps,
  cwd: string,
  sessionGeneration: number,
): Promise<void> {
  const { getFlag, runtime, dbg } = deps;
  if (getFlag("lens-guard") && !runtime.gitGuardHasBlockers) {
    await clearOwnGuardRecord(deps, cwd);
    if (!runtime.isCurrentSession(sessionGeneration)) return;
  }
  const idleResetMs = getEffectiveLspIdleResetMs();
  dbg(`turn_end: no modified files, scheduling LSP idle reset (${idleResetMs / 1000}s)`);
  if (!getFlag("no-lsp")) {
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

async function forceThroughMaxCycles(
  deps: TurnEndDeps,
  cwd: string,
  turnSessionId: string,
  sessionGeneration: number,
): Promise<void> {
  deps.dbg("turn_end: max cycles exceeded, clearing state and forcing through");
  await deps.cacheManager.clearTurnStateAsync(cwd, turnSessionId);
  if (!deps.runtime.isCurrentSession(sessionGeneration)) return;
  deps.runtime.fixedThisTurn.clear();
  deps.resetFormatService();
}

async function sweepInlineBlockers(run: TurnEndRun): Promise<void> {
  const { cwd } = run;
  const { runtime } = run.deps;
  const blockerPastEofStart = Date.now();
  const blockerPastEof = await sweepInlineBlockerPastEofAsync(runtime, cwd, () =>
    isCurrentRun(run),
  );
  if (!isCurrentRun(run)) return;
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

function unresolvedLabel(runtime: RuntimeCoordinator, blocker: InlineBlockerRecord): string {
  if (blocker.sessionId !== runtime.turnSessionId) return "Unresolved from another agent's edit";
  return blocker.turnIndex === runtime.turnIndex
    ? "Unresolved from this turn"
    : "Unresolved from an earlier turn";
}

async function collectUnresolvedBlockers(run: TurnEndRun): Promise<void> {
  const { findings } = run;
  const { runtime, getFlag } = run.deps;
  const guardsCheckout = Boolean(getFlag("lens-guard"));
  const reportsCheckout = guardsCheckout && runtime.isPrimarySession;
  const blockers = await runtime.getInlineBlockersSnapshotAsync();
  const displayed = await mapBounded(blockers, FS_FAN_OUT_LIMIT, async (blocker) => ({
    displayPath: await toRunnerDisplayPathAsync(run.cwd, blocker.filePath),
    blocker,
  }));
  for (const { displayPath, blocker } of displayed) {
    const { filePath, summary, stale, staleReason, occurrence } = blocker;
    if (guardsCheckout && (!stale || staleReason === "content-changed")) {
      findings.checkoutBlockerParts.push(`Unresolved — ${displayPath}:\n${summary}`);
      findings.checkoutBlockerFiles.push(filePath);
    }
    if (!reportsCheckout && blocker.sessionId !== runtime.turnSessionId) continue;
    findings.blockerFiles.push(filePath);
    if (stale) {
      const text = `${STALE_LINE_MARKER} ${displayPath}:\n${summary}`;
      findings.staleBlockers.push({ key: `stale:${occurrence}`, text });
    } else {
      const text = `${unresolvedLabel(runtime, blocker)} — ${displayPath}:\n${summary}`;
      findings.inlineBlockers.push({ key: currentFindingKey(blocker), text });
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
): Promise<TestFileSuggestions> | undefined {
  if (!(testRunner.suggestTestFilesAsync instanceof Function)) return undefined;
  return testRunner.suggestTestFilesAsync(sourceFiles, cwd);
}

async function suggestNeighborTests(
  run: TurnEndRun,
  cascadeResults: CascadeResult[],
  logFilePath: string,
): Promise<NeighborTestSuggestions> {
  const uniqueNeighborFiles = neighborFilesWithErrors(cascadeResults);
  if (uniqueNeighborFiles.length === 0) return { section: undefined, count: 0 };
  const testSuggestions = await callClient(run.deps.testRunnerClient, (testRunner) =>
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
  const testLines = await mapBounded(
    testSuggestions.slice(0, 5),
    FS_FAN_OUT_LIMIT,
    async (s) => `  ${await toRunnerDisplayPathAsync(run.cwd, s.testFile)} (${s.runner})`,
  );
  let section = `🧪 Likely tests for affected neighbors:\n${testLines.join("\n")}`;
  if (testSuggestions.length > 5) section += `\n  ... and ${testSuggestions.length - 5} more`;
  return { section, count: testSuggestions.length };
}

async function injectCascadeResults(
  run: TurnEndRun,
  cascadeResults: CascadeResult[],
): Promise<void> {
  const logFilePath = cascadeResults[0]?.filePath ?? run.files[0] ?? run.cwd;
  const seen = latestCascadeResultPerFile(cascadeResults);
  const sections = collectOwnedCascadeSections(seen);
  const tests = await suggestNeighborTests(run, cascadeResults, logFilePath);
  if (tests.section) sections.parts.push(tests.section);
  if (sections.parts.length > 0) {
    const section = sections.parts.join("\n\n");
    run.findings.cascadeParts.push(section);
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

async function buildIndeterminateAdvisory(
  cwd: string,
  runs: CascadeRun[],
  frame: IndeterminateAdvisoryFrame,
): Promise<string | undefined> {
  if (runs.length === 0) return undefined;
  const displayed = await mapBounded(runs, FS_FAN_OUT_LIMIT, async (r) => ({
    r,
    displayPath: await toRunnerDisplayPathAsync(cwd, r.filePath),
  }));
  const byDetail = new Map<string, string[]>();
  for (const { r, displayPath } of displayed) {
    const detail = r.indeterminate?.detail ?? frame.fallbackDetail(r);
    const files = byDetail.get(detail) ?? [];
    files.push(displayPath);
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

async function describeIndeterminateRun(cwd: string, r: CascadeRun) {
  return {
    file: await toRunnerDisplayPathAsync(cwd, r.filePath),
    reason: r.indeterminate?.reason,
    ...(r.indeterminate?.detail && { detail: r.indeterminate.detail }),
    ...(r.indeterminate?.budget && { budget: { ...r.indeterminate.budget } }),
    ...(r.indeterminate?.diagnostic && {
      diagnostic: { ...r.indeterminate.diagnostic },
    }),
  };
}

async function reportIndeterminateCascades(
  run: TurnEndRun,
  cascadeRuns: CascadeRun[],
): Promise<void> {
  const { cwd } = run;
  const indeterminateRuns = cascadeRuns.filter((r) => r.indeterminate);
  if (indeterminateRuns.length === 0) return;
  const advisories = [
    await buildIndeterminateAdvisory(
      cwd,
      indeterminateRuns.filter(isGraphIndeterminate),
      GRAPH_ADVISORY_FRAME,
    ),
    await buildIndeterminateAdvisory(
      cwd,
      indeterminateRuns.filter(isBindingIndeterminate),
      BINDING_ADVISORY_FRAME,
    ),
    await buildIndeterminateAdvisory(
      cwd,
      indeterminateRuns.filter(isBudgetIndeterminate),
      BUDGET_ADVISORY_FRAME,
    ),
  ];
  for (const advisory of advisories) {
    if (advisory) run.findings.advisoryParts.push(advisory);
  }
  const fileCount = new Set(indeterminateRuns.map((r) => normalizeMapKey(r.filePath))).size;
  const byFile = await mapBounded(indeterminateRuns, FS_FAN_OUT_LIMIT, (r) =>
    describeIndeterminateRun(cwd, r),
  );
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
  if (!isCurrentRun(run)) return [];
  const mergeStart = Date.now();
  const cascadeRuns = runtime
    .consumeCascadeRuns()
    .filter((cascadeRun) => !isSupersededCascadeRun(runtime, cascadeRun));
  const cascadeResults = cascadeRuns.flatMap((r) => (r.result ? [r.result] : []));
  if (cascadeResults.length > 0) await injectCascadeResults(run, cascadeResults);
  await reportIndeterminateCascades(run, cascadeRuns);
  logCascadeMerge(run, cascadeRuns, cascadeResults, mergeStart);
  return cascadeResults;
}

async function collectTestCandidates(
  run: TurnEndRun,
  cascadeResults: CascadeResult[],
): Promise<TestCandidate[]> {
  const { cwd } = run;
  const sources = [
    ...run.files.map((filePath) => ({ filePath, isNeighbor: false })),
    ...cascadeResults
      .flatMap((result) => result.neighbors)
      .map((neighbor) => ({ filePath: neighbor.filePath, isNeighbor: true })),
  ];
  const resolved = await mapBounded(sources, FS_FAN_OUT_LIMIT, async (source) => ({
    display: source.filePath,
    abs:
      source.isNeighbor && path.isAbsolute(source.filePath)
        ? source.filePath
        : await resolveRunnerPathAsync(cwd, source.filePath),
    isNeighbor: source.isNeighbor,
  }));
  const candidates: TestCandidate[] = [];
  const seenCandidateKeys = new Set<string>();
  for (const candidate of resolved) {
    const key = normalizeMapKey(candidate.abs);
    if (seenCandidateKeys.has(key)) continue;
    seenCandidateKeys.add(key);
    candidates.push(candidate);
  }
  return candidates;
}

async function resolveTestTargets(
  run: TurnEndRun,
  candidates: TestCandidate[],
): Promise<TestRunTarget[]> {
  const { cwd } = run;
  const { testRunnerClient, dbg } = run.deps;
  const seen = new Set<string>();
  const targets: TestRunTarget[] = [];
  for (const { display, abs, isNeighbor } of candidates) {
    const target = await callClient(testRunnerClient, (testRunner) =>
      testRunner.getTestRunTargetAsync(abs, cwd),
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

async function claimTestRunGeneration(
  run: TurnEndRun,
  provenanceFiles: TestRunLaunch["provenanceFiles"],
): Promise<Pick<TestRunLaunch, "testRunGeneration" | "launchedFrom">> {
  const { cwd } = run;
  const { runtime, cacheManager } = run.deps;
  return withFindingsCacheLock(cwd, TEST_RUNNER_FINDINGS, async () => {
    const priorTestCache = (
      await cacheManager.readCacheAsync(TEST_RUNNER_FINDINGS, cwd, isTestRunnerFindingsCache)
    )?.data;
    const testRunGeneration = (priorTestCache?.testRunGeneration ?? 0) + 1;
    const launchedFrom = await snapshotAdvisoryProvenanceAsync({
      cwd,
      runtime,
      generation: testRunGeneration,
      files: provenanceFiles,
    });
    await cacheManager.writeCacheAsync(
      TEST_RUNNER_FINDINGS,
      { ...(priorTestCache ?? { content: "" }), testRunGeneration },
      cwd,
    );
    return { testRunGeneration, launchedFrom };
  });
}

async function fireTestRuns(
  run: TurnEndRun,
  testRunnerClient: TestRunnerClient,
  candidates: TestCandidate[],
  targets: TestRunTarget[],
): Promise<void> {
  const { cwd } = run;
  const { runtime, cacheManager, getFlag, dbg } = run.deps;
  dbg(`turn_end: firing ${targets.length} test target(s) async (non-blocking)`);
  const firedAtTurn = runtime.turnIndex;
  const firedSessionId = runtime.telemetrySessionId;
  const provenanceFiles = [
    ...candidates.map((candidate) => ({ path: candidate.abs, role: "source" as const })),
    ...targets.map((target) => ({ path: target.testFile, role: "test" as const })),
  ];
  const { testRunGeneration, launchedFrom } = await claimTestRunGeneration(run, provenanceFiles);
  if (!isCurrentRun(run)) return;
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
  const testRuns = Promise.allSettled(
    targets.map((t) => testRunnerClient.runTestFileAsync(t.testFile, cwd, t.runner, t.config)),
  );
  Promise.all([testRuns, run.completion])
    .then(([results]) => publishTestRunResults(results, launch))
    .catch(() => {});
}

async function launchTestRuns(run: TurnEndRun, cascadeResults: CascadeResult[]): Promise<void> {
  if (!isProjectExecutionAllowed()) return;
  if (run.deps.getFlag("no-tests") || run.files.length === 0) return;
  const candidates = await collectTestCandidates(run, cascadeResults);
  const targets = await resolveTestTargets(run, candidates);
  if (targets.length === 0 || !isCurrentRun(run)) return;
  await callClient(run.deps.testRunnerClient, (testRunner) =>
    fireTestRuns(run, testRunner, candidates, targets),
  );
}

async function markErrorDebt(run: TurnEndRun): Promise<void> {
  const { runtime, cacheManager, dbg } = run.deps;
  const baseline = runtime.errorDebtBaseline;
  if (!baseline || run.files.length === 0) return;
  dbg("turn_end: marking error debt check for next session");
  await cacheManager.writeCacheAsync(
    "errorDebt",
    {
      pendingCheck: true,
      baselineTestsPassed: baseline.testsPassed,
    },
    run.cwd,
  );
}

function memoizedRunnerPathResolver(cwd: string): RunnerPathResolver {
  const resolved = new Map<string, Promise<string>>();
  return (filePath) => {
    let pending = resolved.get(filePath);
    if (!pending) {
      pending = resolveRunnerPathAsync(cwd, filePath);
      resolved.set(filePath, pending);
    }
    return pending;
  };
}

async function calleeKeysForFile(
  callGraph: FunctionCallGraph,
  graphModule: CallGraphModule,
  filePath: string,
  resolvePath: RunnerPathResolver,
): Promise<string[]> {
  const changedFileKey = normalizeMapKey(await resolvePath(filePath));
  const calleeKeys = [...callGraph.callers.keys()];
  const graphFileKeys = await mapBounded(calleeKeys, FS_FAN_OUT_LIMIT, async (k) => {
    const graphFilePath = graphModule.parseSymbolKey(k).filePath;
    return normalizeMapKey(await resolvePath(graphFilePath));
  });
  return calleeKeys.filter((_, index) => graphFileKeys[index] === changedFileKey);
}

async function nonTestCallerImpact(
  callGraph: FunctionCallGraph,
  graphModule: CallGraphModule,
  calleeKey: string,
  resolvePath: RunnerPathResolver,
): Promise<CallGraphImpactResults> {
  const results = graphModule.impact(callGraph, calleeKey);
  const kept = await mapBounded(results, FS_FAN_OUT_LIMIT, async (r) => {
    const callerFile = graphModule.parseSymbolKey(r.symbolKey).filePath;
    return !callerFile || !isTestRoleCollateral(await resolvePath(callerFile));
  });
  return results.filter((_, index) => kept[index]);
}

async function collectCallGraphImpact(
  run: TurnEndRun,
  callGraph: FunctionCallGraph,
  graphModule: CallGraphModule,
): Promise<CallGraphImpactSummary> {
  const impactLines: string[] = [];
  const impactFindings: CallGraphImpactFinding[] = [];
  const resolvePath = memoizedRunnerPathResolver(run.cwd);
  for (const filePath of run.files.slice(0, 5)) {
    const calleeKeys = (
      await calleeKeysForFile(callGraph, graphModule, filePath, resolvePath)
    ).slice(0, 3);
    for (const calleeKey of calleeKeys) {
      const results = await nonTestCallerImpact(callGraph, graphModule, calleeKey, resolvePath);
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
  const { impactLines, impactFindings } = await collectCallGraphImpact(run, callGraph, graphModule);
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

async function writeProjectDiagnosticsDelta(run: TurnEndRun): Promise<void> {
  const { cwd } = run;
  const { runtime } = run.deps;
  const { projectDiagnosticsDelta, projectDiagnosticsSources } = run.findings;
  if (projectDiagnosticsDelta.length === 0) return;
  await writeProjectDiagnosticsDeltaReportAsync(cwd, {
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

async function modifiedRangesByResolvedFile(run: TurnEndRun): Promise<ModifiedRangesByFile> {
  const entries = await mapBounded(
    Object.entries(run.turnState.files),
    FS_FAN_OUT_LIMIT,
    async ([file, state]) =>
      [normalizeMapKey(await resolveRunnerPathAsync(run.cwd, file)), state.modifiedRanges] as const,
  );
  return new Map(entries);
}

async function fileSeqsByResolvedPath(run: TurnEndRun): Promise<Map<string, number>> {
  const filePaths = await mapBounded(run.files, FS_FAN_OUT_LIMIT, async (file) =>
    normalizeMapKey(await resolveRunnerPathAsync(run.cwd, file)),
  );
  const fileSeqByPath = new Map<string, number>();
  for (const filePath of filePaths) {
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
    await writeActionableWarningsReportAsync(cacheManager, cwd, report);
    await appendActionableWarningsHistoryAsync(cwd, report);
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

async function writeCodeQualityWarnings(
  run: TurnEndRun,
  modifiedRangesByFile: ModifiedRangesByFile,
  fileSeqByPath: Map<string, number>,
): Promise<void> {
  const { cwd } = run;
  const { runtime, cacheManager, dbg } = run.deps;
  const startedAt = Date.now();
  try {
    const qualityReport = await buildCodeQualityWarningsReportAsync({
      cwd,
      sessionId: runtime.telemetrySessionId,
      turnIndex: runtime.turnIndex,
      warnings: runtime.peekCodeQualityWarnings(),
      modifiedRangesByFile,
      projectSeqStart: runtime.turnStartProjectSeq,
      projectSeqEnd: runtime.projectSeq,
      fileSeqByPath,
    });
    if (!isCurrentRun(run)) return;
    await writeCodeQualityWarningsReportAsync(cacheManager, cwd, qualityReport);
    await appendCodeQualityWarningsHistoryAsync(cwd, qualityReport);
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
  await writeCodeQualityWarnings(run, modifiedRangesByFile, fileSeqByPath);
}

async function writeWarningReports(run: TurnEndRun): Promise<void> {
  const startedAt = Date.now();
  const modifiedRangesByFile = await modifiedRangesByResolvedFile(run);
  const fileSeqByPath = await fileSeqsByResolvedPath(run);
  if (run.deps.getFlag("lens-actionable-warnings")) {
    await writeAllWarningReports(run, modifiedRangesByFile, fileSeqByPath, startedAt);
    return;
  }
  await writeCodeQualityWarnings(run, modifiedRangesByFile, fileSeqByPath);
}

function normalizedFileSeqRecord(runtime: RuntimeCoordinator): Record<string, number> {
  return Object.fromEntries(
    runtime
      .getFileSeqEntries()
      .map(([filePath, seq]) => [normalizeMapKey(path.resolve(filePath)), seq]),
  );
}

function reportedBlockerCount({ findings }: TurnEndRun): number {
  return findings.inlineBlockers.length + findings.cascadeParts.length;
}

async function clearTurnAfterDuplicate(run: TurnEndRun): Promise<void> {
  const { deps, cwd } = run;
  deps.dbg("turn_end: duplicate findings detected (same session), suppressing re-prompt");
  await deps.cacheManager.clearTurnStateAsync(cwd, run.turnSessionId);
  if (!isCurrentRun(run)) return;
  deps.runtime.fixedThisTurn.clear();
  deps.resetFormatService();
}

function cascadeNeighborsWithErrors(
  run: TurnEndRun,
  cascadeResults: CascadeResult[],
): Promise<string[]> {
  const neighbors = cascadeResults.flatMap((result) =>
    result.neighbors.filter((neighbor) => neighbor.diagnostics.length > 0),
  );
  return mapBounded(neighbors, FS_FAN_OUT_LIMIT, (neighbor) =>
    resolveRunnerPathAsync(run.cwd, neighbor.filePath),
  );
}

function resolveTurnFiles(run: TurnEndRun): Promise<string[]> {
  return mapBounded(run.files, FS_FAN_OUT_LIMIT, (file) => resolveRunnerPathAsync(run.cwd, file));
}

async function writeGuardFindings(run: TurnEndRun, cascadeResults: CascadeResult[]): Promise<void> {
  const { cwd, findings } = run;
  const { cacheManager, runtime } = run.deps;
  const fileSeqByPath = normalizedFileSeqRecord(runtime);
  const blockerParts = [...findings.checkoutBlockerParts, ...findings.cascadeParts];
  const blockerContent =
    blockerParts.length > 0 ? capTurnEndMessage(blockerParts.join("\n\n")) : undefined;
  const files = [
    ...findings.checkoutBlockerFiles,
    ...(await resolveTurnFiles(run)),
    ...(await cascadeNeighborsWithErrors(run, cascadeResults)),
  ];
  await updateGitGuardRecordAsync({
    cacheManager,
    runtime,
    cwd,
    isRecord: isPartialTurnEndFindingsCache,
    build: (existingGuard) => {
      const affectedFiles = [...(existingGuard?.affectedFiles ?? []), ...files];
      return {
        content: [blockerContent, existingGuard?.testFailureContent]
          .filter((value): value is string => !!value)
          .join("\n\n"),
        blockerContent,
        blockingFiles: blockerContent === undefined ? undefined : affectedFiles,
        hasBlockers: blockerContent !== undefined || existingGuard?.testFailures === true,
        affectedFiles,
        sessionId: runtime.telemetrySessionId,
        projectSeqStart: runtime.turnStartProjectSeq,
        projectSeqEnd: runtime.projectSeq,
        fileSeqByPath,
        fileContentHashes: {},
        testFailures: existingGuard?.testFailures,
        testFailureContent: existingGuard?.testFailureContent,
        testFailureFiles: existingGuard?.testFailureFiles,
      };
    },
  });
}

async function snapshotFindingProvenance(
  run: TurnEndRun,
  cascadeResults: CascadeResult[],
): Promise<AdvisoryProvenance | undefined> {
  const cited = new Set([
    ...run.findings.blockerFiles,
    ...(await resolveTurnFiles(run)),
    ...(await cascadeNeighborsWithErrors(run, cascadeResults)),
    ...cascadeResults.map((result) => result.filePath),
  ]);
  if (cited.size === 0) return undefined;
  const files = [...cited].slice(0, MAX_ADVISORY_AFFECTED_FILES);
  return snapshotAdvisoryProvenanceAsync({
    cwd: run.cwd,
    runtime: run.deps.runtime,
    generation: 0,
    files: files.map((file) => ({ path: file, role: "affected" as const })),
    truncated: cited.size > files.length,
  });
}

async function publishMessage(
  run: TurnEndRun,
  findings: readonly ReportableFinding[],
  cascadeResults: CascadeResult[],
): Promise<void> {
  const { cwd } = run;
  const { cacheManager, runtime } = run.deps;
  const content = capTurnEndMessage(findings.map((finding) => finding.text).join("\n\n"));
  const message = {
    content,
    sessionId: runtime.telemetrySessionId,
    provenance: await snapshotFindingProvenance(run, cascadeResults),
  };
  const filePaths = await resolveTurnFiles(run);
  if (!isCurrentRun(run)) return;
  const { findingDelivery } = runtime;
  const keys = findings
    .filter((finding, index) => index === 0 || content.includes(finding.text))
    .map((finding) => finding.key);
  if (runtime.isPrimarySession) {
    await withFindingsCacheLock(cwd, TURN_END_FINDINGS, async () => {
      await cacheManager.writeCacheAsync(TURN_END_FINDINGS, message, cwd);
      findingDelivery.expect(keys);
    });
    if (!isCurrentRun(run)) return;
  } else {
    findingDelivery.hold(message);
    findingDelivery.expect(keys);
  }
  emitLensTurnFindings({
    cwd,
    filePaths,
    sessionId: runtime.telemetrySessionId,
    turnIndex: runtime.turnIndex,
    blockerSections: reportedBlockerCount(run),
    advisorySections: run.findings.staleBlockers.length + run.findings.advisoryParts.length,
    content,
  });
}

async function withdrawMessage(run: TurnEndRun): Promise<void> {
  const { cacheManager, runtime } = run.deps;
  const { findingDelivery } = runtime;
  if (!runtime.isPrimarySession) {
    findingDelivery.hold(undefined);
    findingDelivery.expect([]);
    return;
  }
  await withFindingsCacheLock(run.cwd, TURN_END_FINDINGS, async () => {
    if (!findingDelivery.isAwaited) return;
    await cacheManager.clearCacheAsync(TURN_END_FINDINGS, run.cwd);
    findingDelivery.expect([]);
  });
}

function currentFindings({ findings }: TurnEndRun) {
  const plain = (text: string): ReportableFinding => ({ key: text, text });
  const advisory = ({ key, text }: ReportableFinding): ReportableFinding => ({
    key,
    text: `${ADVISORY_LABEL}\n${text}`,
  });
  return {
    blockers: [...findings.inlineBlockers, ...findings.cascadeParts.map(plain)],
    stale: findings.staleBlockers.map(advisory),
    advisories: findings.advisoryParts.map(plain).map(advisory),
  };
}

async function persistFindings(
  run: TurnEndRun,
  cascadeResults: CascadeResult[],
): Promise<"duplicate" | "done"> {
  const { runtime, dbg, getFlag } = run.deps;
  const { findingDelivery } = runtime;
  const { blockers, stale, advisories } = currentFindings(run);
  const isNew = (finding: ReportableFinding) => !findingDelivery.isDelivered(finding.key);
  findingDelivery.forgetResolved(
    new Set([...blockers, ...stale, ...advisories].map((finding) => finding.key)),
  );
  const reportable = [...blockers, ...stale.filter(isNew), ...advisories];
  const hasFindings = reportable.length > 0;
  if (hasFindings) {
    dbg(
      `turn_end: ${blockers.length} blocker section(s), ${reportable.length - blockers.length} advisory section(s) found, persisting for next context`,
    );
  }
  if (getFlag("lens-guard") && (hasFindings || run.findings.checkoutBlockerParts.length > 0)) {
    await writeGuardFindings(run, cascadeResults);
    if (!isCurrentRun(run)) return "done";
  }
  const newFindings = reportable.filter(isNew);
  if (newFindings.length > 0) {
    const known = reportable.filter((finding) => !isNew(finding));
    await publishMessage(run, [...newFindings, ...known], cascadeResults);
    return "done";
  }
  if (findingDelivery.isAwaited) await withdrawMessage(run);
  if (!hasFindings || !isCurrentRun(run)) return "done";
  await clearTurnAfterDuplicate(run);
  return "duplicate";
}

async function finishTurnEnd(run: TurnEndRun): Promise<void> {
  const { deps, cwd, files, findings } = run;
  const { runtime, cacheManager, getFlag } = deps;
  const blockerCount = reportedBlockerCount(run);
  const advisoryCount = findings.staleBlockers.length + findings.advisoryParts.length;
  if (blockerCount === 0) {
    await cacheManager.clearTurnStateAsync(cwd, run.turnSessionId);
    if (!isCurrentRun(run)) return;
    if (getFlag("lens-guard") && advisoryCount === 0 && !runtime.gitGuardHasBlockers) {
      await clearOwnGuardRecord(deps, cwd);
      if (!isCurrentRun(run)) return;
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
    result: blockerCount > 0 ? "blockers_found" : "clean",
    metadata: {
      fileCount: files.length,
      blockerSections: blockerCount,
      staleSecretSections: 0,
      advisorySections: advisoryCount,
    },
  });
  deps.resetFormatService();
}

async function runTurnEnd(run: TurnEndRun): Promise<void> {
  await sweepInlineBlockers(run);
  if (!isCurrentRun(run)) return;
  await collectUnresolvedBlockers(run);
  if (!isCurrentRun(run)) return;
  const cascadeResults = await mergeCascadeRuns(run);
  if (!isCurrentRun(run)) return;
  await launchTestRuns(run, cascadeResults);
  if (!isCurrentRun(run)) return;
  await markErrorDebt(run);
  const callGraphReport = startCallGraphImpactReport(run);
  if (callGraphReport) await callGraphReport;
  if (!isCurrentRun(run)) return;
  await writeProjectDiagnosticsDelta(run);
  await writeWarningReports(run);
  if (!isCurrentRun(run)) return;
  await run.deps.cacheManager.incrementTurnCycleAsync(run.cwd, run.turnSessionId);
  if (!isCurrentRun(run)) return;
  if ((await persistFindings(run, cascadeResults)) === "duplicate") return;
  if (!isCurrentRun(run)) return;
  await finishTurnEnd(run);
}

export async function handleTurnEnd(deps: TurnEndDeps): Promise<void> {
  void updateHeartbeat().catch(() => {});
  const cwd = deps.ctxCwd ?? process.cwd();
  const sessionGeneration = deps.runtime.sessionGeneration;
  const turnSessionId = deps.turnSessionId ?? deps.runtime.turnSessionId;
  const turnState = await deps.cacheManager.readTurnStateAsync(cwd, turnSessionId);
  if (!deps.runtime.isCurrentSession(sessionGeneration)) return;
  const files = Object.keys(turnState.files);
  const owesCheckoutReport =
    Boolean(deps.getFlag("lens-guard")) &&
    deps.runtime.isPrimarySession &&
    deps.runtime.hasUndeliveredCheckoutBlockers;
  if (files.length === 0 && !deps.runtime.hasCascadeRuns() && !owesCheckoutReport) {
    await endIdleTurn(deps, cwd, sessionGeneration);
    return;
  }
  cancelIdleResetForActiveEditing(deps);
  deps.dbg(
    `turn_end: ${files.length} file(s) modified, cycles: ${turnState.turnCycles}/${turnState.maxCycles}`,
  );
  if (turnState.turnCycles >= turnState.maxCycles) {
    await forceThroughMaxCycles(deps, cwd, turnSessionId, sessionGeneration);
    return;
  }
  let resolveCompletion = (): void => {};
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  try {
    await runTurnEnd({
      deps,
      cwd,
      turnSessionId,

      sessionGeneration,
      turnState,
      files,
      turnEndStart: Date.now(),
      findings: {
        inlineBlockers: [],
        staleBlockers: [],
        checkoutBlockerParts: [],
        checkoutBlockerFiles: [],
        cascadeParts: [],
        advisoryParts: [],
        blockerFiles: [],
        projectDiagnosticsDelta: [],
        projectDiagnosticsSources: new Set(),
      },
      completion,
    });
  } finally {
    resolveCompletion();
  }
}
