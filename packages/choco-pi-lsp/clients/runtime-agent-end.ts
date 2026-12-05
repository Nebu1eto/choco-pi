import { readFile } from "node:fs/promises";
import * as path from "node:path";
import {
  type ActionableWarningsFreshnessResult,
  type ActionableWarningsReport,
  applyConservativeActionableWarningFixes,
  checkActionableWarningsReportFresh,
} from "./actionable-warnings.ts";
import { publishFilesTouched } from "./bus-publish.ts";
import type { CacheManager } from "./cache-manager.ts";
import type { BiomeClient } from "./biome-client.ts";
import type { ClientSlot } from "./bootstrap.ts";
import type { RuffClient } from "./ruff-client.ts";
import { publishAutofixStart, publishFormatStart } from "./format-events-publish.ts";
import type { FormatService } from "./format-service.ts";
import { logLatency } from "./latency-logger.ts";
import { findIgnoredProjectFiles } from "./file-utils.ts";
import { admitBounded, emitBounded } from "./bounded-telemetry.ts";
import { newLspMutationCorrelationId, type LspMutationContext } from "./lsp-mutation.ts";
import { getGlobalActionableWarningMaxFixesAsync, type PiLensFlagSource } from "./lsp-config.ts";
import { autofixContextForAsync, resyncLspFile, runAutofix, runFormatPhase } from "./pipeline.ts";
import { getAmbientAbortSignal } from "./safe-spawn.ts";
import { appendProjectChangeAsync, type ProjectChangeSource } from "./project-changes.ts";
import { pathExists } from "./path-exists.ts";
import type {
  DeferredMutationKind,
  DeferredMutationRecord,
  RuntimeCoordinator,
} from "./runtime-coordinator.ts";
import { getAutofixPolicyForFile } from "./tool-policy.ts";
import { isActionableWarningsReport } from "./cache-record-schemas.ts";

export const DEFERRED_FORMAT_STALE_AFTER_MS = 10 * 60_000;
const DEFERRED_FORMAT_CONCURRENCY = 3;
const ACTIONABLE_WARNINGS_MAX_AGE_MS = 10 * 60_000;

interface AgentEndDeps {
  ctxCwd?: string;
  getFlag: (name: string, filePath?: string) => boolean | string | undefined;
  getFlagSource?: (name: string, filePath?: string) => PiLensFlagSource;
  notify: (msg: string, level: "info" | "warning" | "error") => void;
  dbg: (msg: string) => void;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  getFormatService: () => FormatService;
  biomeClient?: ClientSlot<BiomeClient>;
  ruffClient?: ClientSlot<RuffClient>;
  getAutofixClients?: () => Promise<{
    biomeClient: ClientSlot<BiomeClient>;
    ruffClient: ClientSlot<RuffClient>;
  }>;
  currentSessionId?: string;
  staleAfterMs?: number;
}

export interface AgentEndFormatSummary {
  queued: number;
  formatted: number;
  changed: string[];
  failed: Array<{ filePath: string; errors: string[] }>;
  skipped: Array<{ filePath: string; reason: string }>;
}

type RequeueReason = "abort" | "autofix-failed" | "format-failed" | "clients-unavailable";

interface DeferredFix<K extends DeferredMutationKind> {
  path: string;
  tool: string;
  kind: K;
}

interface AgentEndDrain {
  readonly deps: AgentEndDeps;
  readonly startedAt: number;
  readonly summary: AgentEndFormatSummary;
  readonly requeuedKinds: Set<DeferredMutationKind>;
  readonly ambientSignal: AbortSignal | undefined;
  readonly generation: number;
}

interface AutofixClients {
  biomeClient?: ClientSlot<BiomeClient>;
  ruffClient?: ClientSlot<RuffClient>;
}

interface AdmittedAutofix {
  filePath: string;
  biomeClient: ClientSlot<BiomeClient>;
  ruffClient: ClientSlot<RuffClient>;
}

type AutofixResult = Awaited<ReturnType<typeof runAutofix>>;
type FormatPhaseResult = Awaited<ReturnType<typeof runFormatPhase>>;
type ClaimedMutations = ReturnType<RuntimeCoordinator["claimDeferredMutations"]>;

interface FormatWork {
  record: DeferredMutationRecord;
  filePath: string;
  fileStart: number;
  result?: FormatPhaseResult;
  error?: string;
  missing?: boolean;
}

interface AutofixOutcome {
  changed: Set<string>;
  fixes: DeferredFix<"autofix">[];
}

async function recordProjectChange(args: {
  runtime: RuntimeCoordinator;
  cwd: string;
  filePath: string;
  source: ProjectChangeSource;
  dbg: (msg: string) => void;
}): Promise<void> {
  if (!args.runtime.bumpFileSeq) return;
  const { projectSeq, fileSeq } = args.runtime.bumpFileSeq(args.filePath);
  try {
    await appendProjectChangeAsync(args.cwd, {
      seq: projectSeq,
      timestamp: new Date().toISOString(),
      sessionId: args.runtime.telemetrySessionId,

      turnIndex: args.runtime.turnIndex,
      source: args.source,
      filePath: path.resolve(args.filePath),
      fileSeq,
    });
  } catch (err) {
    args.dbg(`project change log append failed for ${args.filePath}: ${String(err)}`);
  }
}

function agentEndCwd(deps: AgentEndDeps): string {
  return deps.ctxCwd ?? deps.runtime.projectRoot;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function withSingleKind(
  record: DeferredMutationRecord,
  kind: DeferredMutationKind,
): DeferredMutationRecord {
  return { ...record, kinds: new Set([kind]), toolNames: new Set(record.toolNames) };
}

function requeue(
  drain: AgentEndDrain,
  pending: DeferredMutationRecord[],
  reason: RequeueReason,
): void {
  if (pending.length === 0) return;
  const kinds = new Set<DeferredMutationKind>();
  const toolNames = new Set<string>();
  for (const record of pending) {
    for (const kind of record.kinds) {
      drain.requeuedKinds.add(kind);
      kinds.add(kind);
    }
    for (const toolName of record.toolNames) toolNames.add(toolName);
  }
  logLatency({
    type: "phase",
    toolName: "agent_end",
    filePath: agentEndCwd(drain.deps),
    phase: "agent_end_deferred_mutation_requeue",
    durationMs: 0,
    metadata: {
      reason,
      kinds: [...kinds].sort(compareStrings),
      fileCount: pending.length,
      toolNames: [...toolNames].sort(compareStrings),
    },
  });
  drain.deps.runtime.requeueDeferredMutations(pending);
}

function shouldInspectActionableReport(deps: AgentEndDeps): boolean {
  const rootActionableAutofixEnabled = !!deps.getFlag("lens-actionable-warning-autofix");
  const actionableWarningsWriterEnabled = !!deps.getFlag("lens-actionable-warnings");
  return (
    actionableWarningsWriterEnabled &&
    deps.cacheManager.readCacheAsync instanceof Function &&
    (rootActionableAutofixEnabled || deps.getFlagSource !== undefined)
  );
}

function reportDroppedOrphans(
  deps: AgentEndDeps,
  droppedOrphans: DeferredMutationRecord[],
  staleAfterMs: number,
): void {
  if (droppedOrphans.length === 0) return;
  deps.dbg(
    `agent_end deferred_format: left ${droppedOrphans.length} orphaned file(s) queued due to a mismatched origin (unclaimed >${staleAfterMs}ms, not formatted by this flush): ${droppedOrphans
      .map((r) => `${r.filePath} origin=${r.originCwd}`)
      .join(", ")}`,
  );
  const firstSeenOrphans = droppedOrphans.filter((record) =>
    admitBounded("agent_end_deferred_format_orphan_origin_mismatch", record.filePath, {
      ledgerKind: "path-attribution-orphan-unresolved",
      risingEdgePer: "identity",
      reason: `origin=${record.originCwd} unclaimed >${staleAfterMs}ms`,
    }),
  );
  if (firstSeenOrphans.length === 0) return;
  emitBounded("agent_end_deferred_format_orphan_origin_mismatch", agentEndCwd(deps), {
    type: "phase",
    toolName: "agent_end",
    durationMs: 0,
    metadata: {
      fileCount: firstSeenOrphans.length,
      staleAfterMs,
      currentOriginCwd: agentEndCwd(deps),
      files: firstSeenOrphans.map((r) => ({
        filePath: r.filePath,
        originCwd: r.originCwd,
        ownerSessionId: r.ownerSessionId,
        queuedTurnIndex: r.queuedTurnIndex,
        ageMs: Date.now() - r.lastTouchedAt,
      })),
    },
  });
}

function reportDeferredToOwner(
  deps: AgentEndDeps,
  deferredToOwner: DeferredMutationRecord[],
): void {
  if (deferredToOwner.length === 0) return;
  deps.dbg(
    `agent_end deferred_format: leaving ${deferredToOwner.length} file(s) queued for their owning session (${deferredToOwner
      .map((r) => `${r.filePath} owner=${r.ownerSessionId}`)
      .join(", ")})`,
  );
}

function reportStaleClaims(
  deps: AgentEndDeps,
  staleClaimed: DeferredMutationRecord[],
  staleAfterMs: number,
): void {
  if (staleClaimed.length === 0) return;
  deps.dbg(
    `agent_end deferred_format: staleness fallback claimed ${staleClaimed.length} orphaned file(s) (unclaimed >${staleAfterMs}ms): ${staleClaimed
      .map((r) => r.filePath)
      .join(", ")}`,
  );
  logLatency({
    type: "phase",
    toolName: "agent_end",
    filePath: agentEndCwd(deps),
    phase: "agent_end_deferred_format_stale_claim",
    durationMs: 0,
    metadata: {
      fileCount: staleClaimed.length,
      staleAfterMs,
      files: staleClaimed.map((r) => ({
        filePath: r.filePath,
        ownerSessionId: r.ownerSessionId,
        queuedTurnIndex: r.queuedTurnIndex,
        ageMs: Date.now() - r.lastTouchedAt,
      })),
    },
  });
}

function startDrain(deps: AgentEndDeps, queued: number): AgentEndDrain {
  return {
    deps,
    startedAt: Date.now(),
    summary: { queued, formatted: 0, changed: [], failed: [], skipped: [] },
    requeuedKinds: new Set(),
    ambientSignal: getAmbientAbortSignal(),
    generation: deps.runtime.sessionGeneration,
  };
}

function isCurrentDrain(drain: AgentEndDrain): boolean {
  return drain.deps.runtime.isCurrentSession(drain.generation);
}

function autofixClientLoader(deps: AgentEndDeps): AgentEndDeps["getAutofixClients"] {
  const needsClients = !deps.biomeClient || !deps.ruffClient;
  return needsClients ? deps.getAutofixClients : undefined;
}

async function autofixScopeKey(filePath: string, cwd: string): Promise<string> {
  const policy = getAutofixPolicyForFile(filePath, await autofixContextForAsync(cwd));
  const tool = policy?.defaultTool ?? "unknown";
  if (policy?.scope && policy.scope !== "file") return `${tool}:${path.resolve(cwd)}`;
  return `${tool}:${filePath}`;
}

async function trackAutofixedFile(
  drain: AgentEndDrain,
  record: DeferredMutationRecord,
  changedPath: string,
): Promise<void> {
  const { deps } = drain;
  await recordProjectChange({
    runtime: deps.runtime,
    cwd: record.turnStateCwd,
    filePath: changedPath,
    source: "autofix",
    dbg: deps.dbg,
  });
  if (!isCurrentDrain(drain)) return;
  if (!deps.getFlag("no-read-guard")) {
    await deps.runtime.readGuard.recordWrittenAsync(changedPath);
    if (!isCurrentDrain(drain)) return;
  }
  const content = await readFile(changedPath, "utf-8");
  if (!isCurrentDrain(drain)) return;
  await deps.cacheManager.addModifiedRangeAsync(
    changedPath,

    { start: 1, end: content.split("\n").length },
    /^import\s/m.test(content),
    record.turnStateCwd,
    deps.currentSessionId ?? deps.runtime.telemetrySessionId,
    "pi",
  );
}

async function recordAutofixResult(
  drain: AgentEndDrain,
  record: DeferredMutationRecord,
  result: AutofixResult,
  outcome: AutofixOutcome,
): Promise<void> {
  const tools = result.autofixTools.map((label) => label.split(":")[0]);
  for (const changed of result.changedFiles) {
    const changedPath = path.resolve(changed);
    outcome.changed.add(changedPath);
    for (const tool of tools) outcome.fixes.push({ path: changedPath, tool, kind: "autofix" });
    if (!(await pathExists(changedPath))) continue;
    if (!isCurrentDrain(drain)) return;
    await trackAutofixedFile(drain, record, changedPath);
  }
}

async function admitAutofix(
  drain: AgentEndDrain,
  record: DeferredMutationRecord,
  clients: AutofixClients,
  executedScopes: Set<string>,
): Promise<AdmittedAutofix | undefined> {
  const filePath = path.resolve(record.filePath);
  if (!(await pathExists(filePath))) {
    drain.summary.skipped.push({ filePath, reason: "missing" });
    return undefined;
  }
  const { biomeClient, ruffClient } = clients;
  if (!biomeClient || !ruffClient) {
    drain.deps.dbg(`agent_end deferred_autofix: clients unavailable for ${filePath}`);
    requeue(drain, [withSingleKind(record, "autofix")], "clients-unavailable");
    return undefined;
  }
  const scopeKey = await autofixScopeKey(filePath, record.cwd);
  if (executedScopes.has(scopeKey)) return undefined;
  executedScopes.add(scopeKey);
  return { filePath, biomeClient, ruffClient };
}

async function executeAutofix(
  drain: AgentEndDrain,
  record: DeferredMutationRecord,
  admitted: AdmittedAutofix,
  outcome: AutofixOutcome,
): Promise<void> {
  const { deps } = drain;
  const { filePath, biomeClient, ruffClient } = admitted;
  try {
    const result = await runAutofix(
      filePath,
      record.cwd,
      deps.getFlag,
      deps.dbg,
      { biomeClient, ruffClient, fixedThisTurn: deps.runtime.fixedThisTurn },
      deps.getFlagSource,
    );
    await recordAutofixResult(drain, record, result, outcome);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    drain.summary.failed.push({ filePath, errors: [message] });
    requeue(drain, [withSingleKind(record, "autofix")], "autofix-failed");
  }
}

async function runDeferredAutofix(
  drain: AgentEndDrain,
  autofixRecords: DeferredMutationRecord[],
): Promise<Set<string>> {
  const outcome: AutofixOutcome = { changed: new Set(), fixes: [] };
  const { deps } = drain;
  const loadClients = autofixClientLoader(deps);
  const clients: AutofixClients = loadClients
    ? await loadClients()
    : { biomeClient: deps.biomeClient, ruffClient: deps.ruffClient };
  const executedScopes = new Set<string>();
  for (const [index, record] of autofixRecords.entries()) {
    if (drain.ambientSignal?.aborted) {
      const pending = autofixRecords.slice(index).map((r) => withSingleKind(r, "autofix"));
      requeue(drain, pending, "abort");
      break;
    }
    const admitted = await admitAutofix(drain, record, clients, executedScopes);
    if (admitted) await executeAutofix(drain, record, admitted, outcome);
  }
  if (outcome.fixes.length > 0) {
    publishFilesTouched({
      reason: "autofix",
      paths: [...new Set(outcome.fixes.map((fix) => fix.path))],
      cwd: agentEndCwd(drain.deps),
      dbg: drain.deps.dbg,
      fixes: outcome.fixes,
    });
  }
  return outcome.changed;
}

function announceFormatDrain(
  drain: AgentEndDrain,
  records: DeferredMutationRecord[],
  claim: ClaimedMutations,
): void {
  const { deps } = drain;
  deps.dbg(`agent_end deferred_format: ${records.length} file(s)`);
  logLatency({
    type: "phase",
    toolName: "agent_end",
    filePath: agentEndCwd(deps),
    phase: "agent_end_deferred_format_start",
    durationMs: 0,
    metadata: {
      fileCount: records.length,
      currentSessionId: deps.currentSessionId,
      records: records.map((r) => ({
        filePath: r.filePath,
        queuedTurnIndex: r.queuedTurnIndex,
        ownerSessionId: r.ownerSessionId,
        staleClaim: claim.staleClaimed.includes(r),
      })),
      deferredToOwnerCount: claim.deferredToOwner.length,
    },
  });
  if (records.length === 0) return;
  publishFormatStart({
    cwd: agentEndCwd(deps),
    paths: records.map((r) => r.filePath),
    dbg: deps.dbg,
    kinds: [...new Set(records.flatMap((record) => [...record.kinds]))],
  });
}

function selectFormatRecords(
  drain: AgentEndDrain,
  records: DeferredMutationRecord[],
): DeferredMutationRecord[] {
  const { deps } = drain;
  return records
    .filter((record) => record.kinds.has("format"))
    .filter((record) => {
      const disabled = !!deps.getFlag("no-autoformat", record.filePath);
      if (!disabled) return true;
      const source = deps.getFlagSource?.("no-autoformat", record.filePath);
      deps.dbg(
        `agent_end deferred_format: skipping ${record.filePath} (--no-autoformat${source ? `, source=${source}` : ""})`,
      );
      drain.summary.skipped.push({ filePath: record.filePath, reason: "no-autoformat" });
      return false;
    });
}

async function formatExistingFile(
  drain: AgentEndDrain,
  record: DeferredMutationRecord,
  filePath: string,
  fileStart: number,
): Promise<FormatWork> {
  try {
    return {
      record,
      filePath,
      fileStart,
      result: await runFormatPhase(filePath, drain.deps.getFormatService, drain.deps.dbg),
    };
  } catch (err) {
    return {
      record,
      filePath,
      fileStart,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function formatConcurrently(
  drain: AgentEndDrain,
  formatRecords: DeferredMutationRecord[],
): Promise<{ work: Array<FormatWork | undefined>; started: Set<number> }> {
  const work = Array<FormatWork | undefined>(formatRecords.length);
  const started = new Set<number>();
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < formatRecords.length) {
      const index = nextIndex++;
      if (drain.ambientSignal?.aborted) return;
      const record = formatRecords[index];
      const fileStart = Date.now();
      const filePath = path.resolve(record.filePath);
      started.add(index);
      if (!(await pathExists(filePath))) {
        work[index] = { record, filePath, fileStart, missing: true };
        continue;
      }
      work[index] = await formatExistingFile(drain, record, filePath, fileStart);
    }
  };
  const workerCount = Math.min(DEFERRED_FORMAT_CONCURRENCY, formatRecords.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { work, started };
}

async function trackFormattedFile(
  drain: AgentEndDrain,
  record: DeferredMutationRecord,
  filePath: string,
  result: FormatPhaseResult,
  fixes: DeferredFix<"format">[],
): Promise<void> {
  const { deps } = drain;
  drain.summary.changed.push(filePath);
  for (const tool of result.formattersUsed) fixes.push({ path: filePath, tool, kind: "format" });
  const bookkeepingCwd = record.turnStateCwd;
  await recordProjectChange({
    runtime: deps.runtime,
    cwd: bookkeepingCwd,
    filePath,
    source: "format",
    dbg: deps.dbg,
  });
  if (!isCurrentDrain(drain)) return;
  if (!deps.getFlag("no-read-guard")) {
    await deps.runtime.readGuard.recordWrittenAsync(filePath);
    if (!isCurrentDrain(drain)) return;
  }
  try {
    const content = await readFile(filePath, "utf-8");
    if (!isCurrentDrain(drain)) return;
    await deps.cacheManager.addModifiedRangeAsync(
      filePath,
      { start: 1, end: content.split("\n").length },
      /^import\s/m.test(content),
      bookkeepingCwd,
      deps.currentSessionId ?? deps.runtime.telemetrySessionId,
      "pi",
    );
  } catch (err) {
    deps.dbg(
      `agent_end deferred_format modified-range tracking failed for ${filePath}: ${String(err)}`,
    );
  }
  if (!isCurrentDrain(drain)) return;
  if (!deps.getFlag("lens-turn-summary")) return;
  for (const tool of result.formattersUsed) {
    deps.runtime.turnSummary.recordFormat(filePath, { tool });
  }
}

function skipMissingFormatFile(drain: AgentEndDrain, filePath: string): void {
  drain.deps.dbg(`agent_end deferred_format skipped missing file: ${filePath}`);
  const alreadySkipped = drain.summary.skipped.some(
    (item) => item.filePath === filePath && item.reason === "missing",
  );
  if (!alreadySkipped) drain.summary.skipped.push({ filePath, reason: "missing" });
}

function failFormatWork(drain: AgentEndDrain, entry: FormatWork, errors: string[]): void {
  drain.summary.failed.push({ filePath: entry.filePath, errors });
  requeue(drain, [withSingleKind(entry.record, "format")], "format-failed");
}

async function applyFormatResult(
  drain: AgentEndDrain,
  entry: FormatWork,
  result: FormatPhaseResult,
  fixes: DeferredFix<"format">[],
): Promise<void> {
  const { deps } = drain;
  const { record, filePath, fileStart } = entry;
  drain.summary.formatted++;
  if (result.formatFailures.length > 0) failFormatWork(drain, entry, result.formatFailures);
  if (result.formatChanged) await trackFormattedFile(drain, record, filePath, result, fixes);
  if (result.fileContent) {
    await resyncLspFile(filePath, result.fileContent, true, false, deps.getFlag, deps.dbg);
  }
  deps.dbg(
    `agent_end deferred_format file ${filePath}: changed=${result.formatChanged} duration=${Date.now() - fileStart}ms`,
  );
  logLatency({
    type: "phase",
    toolName: "agent_end",
    filePath,
    phase: "deferred_format_file",
    durationMs: Date.now() - fileStart,
    metadata: {
      changed: result.formatChanged,
      formattersUsed: result.formattersUsed,
      failureCount: result.formatFailures.length,
    },
  });
}

async function settleFormatWork(
  drain: AgentEndDrain,
  entry: FormatWork,
  fixes: DeferredFix<"format">[],
): Promise<void> {
  if (entry.missing) {
    skipMissingFormatFile(drain, entry.filePath);
    return;
  }
  if (entry.error) {
    drain.deps.dbg(`agent_end deferred_format failed for ${entry.filePath}: ${entry.error}`);
    failFormatWork(drain, entry, [entry.error]);
    return;
  }
  if (!entry.result) return;
  await applyFormatResult(drain, entry, entry.result, fixes);
}

async function runDeferredFormat(
  drain: AgentEndDrain,
  formatRecords: DeferredMutationRecord[],
): Promise<void> {
  const { work, started } = await formatConcurrently(drain, formatRecords);
  if (drain.ambientSignal?.aborted) {
    const unstarted = formatRecords
      .filter((_, index) => !started.has(index))
      .map((record) => withSingleKind(record, "format"));
    requeue(drain, unstarted, "abort");
  }
  const fixes: DeferredFix<"format">[] = [];
  for (const entry of work) {
    if (!entry) continue;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await settleFormatWork(drain, entry, fixes);
  }
  if (drain.summary.changed.length === 0) return;
  publishFilesTouched({
    reason: "format",
    paths: drain.summary.changed,
    cwd: agentEndCwd(drain.deps),
    dbg: drain.deps.dbg,
    fixes,
  });
}

async function resyncAutofixedFiles(
  drain: AgentEndDrain,
  changedPaths: Set<string>,
): Promise<void> {
  const { deps } = drain;
  for (const changedPath of changedPaths) {
    if (!(await pathExists(changedPath))) continue;
    const content = await readFile(changedPath, "utf-8");
    if (!isCurrentDrain(drain)) return;
    await resyncLspFile(changedPath, content, true, false, deps.getFlag, deps.dbg);
  }
}

function missingActionableReportMessage(inspection: string | undefined): string {
  if (inspection === "missing") {
    return "agent_end actionable_warnings_autofix: cache absent, skipping fixes";
  }
  if (inspection === "stale") {
    return "agent_end actionable_warnings_autofix: cache expired, skipping fixes";
  }
  const detail = inspection ? ` (${inspection})` : "";
  return `agent_end actionable_warnings_autofix: cache missing or expired${detail}, skipping fixes`;
}

async function explainMissingActionableReport(
  deps: AgentEndDeps,
  actionCwd: string,
  generation: number,
): Promise<void> {
  const inspection =
    deps.cacheManager.inspectCacheAsync instanceof Function
      ? await deps.cacheManager.inspectCacheAsync(
          "actionable-warnings",
          actionCwd,
          ACTIONABLE_WARNINGS_MAX_AGE_MS,
        )
      : undefined;
  if (!deps.runtime.isCurrentSession(generation)) return;
  deps.dbg(missingActionableReportMessage(inspection));
}

function isActionableAutofixEnabled(
  deps: AgentEndDeps,
  filePath: string,
  ignoredByProject: boolean,
): boolean {
  if (ignoredByProject) {
    deps.dbg(`agent_end actionable_warnings_autofix: skipped ${filePath} (ignored by project)`);
    return false;
  }
  const enabled = !!deps.getFlag("lens-actionable-warning-autofix", filePath);
  if (enabled) return true;
  const source = deps.getFlagSource?.("lens-actionable-warning-autofix", filePath);
  deps.dbg(
    `agent_end actionable_warnings_autofix: skipped ${filePath} (disabled${source ? `, source=${source}` : ""})`,
  );
  return false;
}

type ActionableReportFile = ActionableWarningsReport["files"][number];
type ActionableWarning = ActionableReportFile["warnings"][number];

function eligibleActionCount(warning: ActionableWarning): number {
  if (warning.suppressed) return 0;
  return warning.actions.filter((action) => action.autoFixEligible).length;
}

function hasEligibleAction(file: ActionableReportFile): boolean {
  return file.warnings.some((warning) => eligibleActionCount(warning) > 0);
}

async function buildEligibleReport(
  deps: AgentEndDeps,
  report: ActionableWarningsReport,
): Promise<ActionableWarningsReport | undefined> {
  const generation = deps.runtime.sessionGeneration;
  const ignored = await findIgnoredProjectFiles(
    report.files.map((file) => file.filePath),
    agentEndCwd(deps),
  );
  if (!deps.runtime.isCurrentSession(generation)) return undefined;
  const enabledFiles = report.files.filter((file) =>
    isActionableAutofixEnabled(deps, file.filePath, ignored.has(file.filePath)),
  );
  let eligibleCount = 0;
  for (const file of enabledFiles) {
    for (const warning of file.warnings) eligibleCount += eligibleActionCount(warning);
  }
  return {
    ...report,
    files: enabledFiles,
    summary: { ...report.summary, files: enabledFiles.length, autoFixEligible: eligibleCount },
  };
}

function describeStaleActionableReport(freshness: ActionableWarningsFreshnessResult): string {
  const fileDetail = freshness.filePath
    ? `; file=${freshness.filePath}; reportFileSeq=${freshness.reportFileSeq}; currentFileSeq=${freshness.currentFileSeq}`
    : "";
  return `agent_end actionable_warnings_autofix: stale report (${freshness.reason}; reportProjectSeqEnd=${freshness.reportProjectSeqEnd ?? "missing"}; currentProjectSeq=${freshness.currentProjectSeq}${fileDetail}), skipping fixes`;
}

function actionableMutationContext(deps: AgentEndDeps, fixCwd: string): LspMutationContext {
  const { runtime } = deps;
  return {
    cwd: fixCwd,
    correlationId: newLspMutationCorrelationId(),
    tool: "lsp-quickfix",
    source: "autofix",
    runtime,
    cacheManager: deps.cacheManager,
    readGuard: deps.getFlag("no-read-guard") ? undefined : runtime.readGuard,
    recordAutofix: deps.getFlag("lens-turn-summary")
      ? (filePath) => {
          runtime.turnSummary.recordAutofix(filePath, { tool: "lsp-quickfix" });
        }
      : undefined,
    dbg: deps.dbg,
  };
}

async function applyEligibleActionableFixes(
  deps: AgentEndDeps,
  eligibleReport: ActionableWarningsReport,
): Promise<void> {
  publishAutofixStart({
    cwd: agentEndCwd(deps),
    paths: eligibleReport.files.filter(hasEligibleAction).map((file) => file.filePath),
    eligibleCount: eligibleReport.summary.autoFixEligible,
    dbg: deps.dbg,
  });
  const fixStart = Date.now();
  const fixCwd = agentEndCwd(deps);
  const mutationContext = actionableMutationContext(deps, fixCwd);
  const generation = deps.runtime.sessionGeneration;
  const maxFixes = await getGlobalActionableWarningMaxFixesAsync();
  if (!deps.runtime.isCurrentSession(generation)) return;
  const fixSummary = await applyConservativeActionableWarningFixes({
    cwd: fixCwd,
    report: eligibleReport,
    maxFixes,
    dbg: deps.dbg,
    mutationContext,
  });
  if (fixSummary.changedFiles.length > 0) {
    publishFilesTouched({
      reason: "autofix",
      paths: fixSummary.changedFiles,
      cwd: agentEndCwd(deps),
      dbg: deps.dbg,
      fixes: fixSummary.changedFiles.map((changedFile) => ({
        path: changedFile,
        tool: "lsp-quickfix",
        kind: "autofix" as const,
      })),
    });
  }
  logLatency({
    type: "phase",
    toolName: "agent_end",
    filePath: agentEndCwd(deps),
    phase: "actionable_warnings_autofix",
    durationMs: Date.now() - fixStart,
    metadata: {
      considered: fixSummary.considered,
      applied: fixSummary.applied,
      changedFiles: fixSummary.changedFiles.length,
      skipped: fixSummary.skipped.length,
    },
  });
  if (fixSummary.applied <= 0) return;
  deps.notify(
    `choco-pi-lsp applied ${fixSummary.applied} conservative LSP warning quickfix(es)`,
    "info",
  );
}

async function runActionableWarningFixes(deps: AgentEndDeps): Promise<void> {
  const actionCwd = agentEndCwd(deps);
  const generation = deps.runtime.sessionGeneration;
  const actionReport = await deps.cacheManager.readCacheAsync(
    "actionable-warnings",
    actionCwd,
    isActionableWarningsReport,
    ACTIONABLE_WARNINGS_MAX_AGE_MS,
  );
  if (!deps.runtime.isCurrentSession(generation)) return;
  if (!actionReport?.data) {
    await explainMissingActionableReport(deps, actionCwd, generation);
    return;
  }
  const eligibleReport = await buildEligibleReport(deps, actionReport.data);
  if (!eligibleReport) return;
  const freshness = checkActionableWarningsReportFresh({
    report: eligibleReport,
    currentProjectSeq: deps.runtime.projectSeq,
    getFileSeq: (filePath) => deps.runtime.getFileSeq(filePath),
  });
  if (!freshness.fresh) {
    deps.dbg(describeStaleActionableReport(freshness));
    return;
  }
  if (eligibleReport.summary.autoFixEligible <= 0) {
    deps.dbg(
      "agent_end actionable_warnings_autofix: fresh report, 0 autofix-eligible warnings, skipping",
    );
    return;
  }
  await applyEligibleActionableFixes(deps, eligibleReport);
}

function logDrainCompletion(
  drain: AgentEndDrain,
  counts: { autofixRecords: number; formatRecords: number; coalescedPaths: number },
): void {
  const { deps, summary, startedAt } = drain;
  logLatency({
    type: "phase",
    toolName: "agent_end",
    filePath: agentEndCwd(deps),
    phase: "agent_end_deferred_mutation_drain",
    durationMs: Date.now() - startedAt,

    metadata: { ...counts, requeuedKinds: [...drain.requeuedKinds].sort(compareStrings) },
  });
  logLatency({
    type: "tool_result",
    toolName: "agent_end",
    filePath: agentEndCwd(deps),
    durationMs: Date.now() - startedAt,
    result: "deferred_format_complete",
    metadata: {
      queued: summary.queued,
      formatted: summary.formatted,
      changed: summary.changed.length,
      failed: summary.failed.length,
      skipped: summary.skipped.length,
    },
  });
  logLatency({
    type: "phase",
    toolName: "agent_end",
    filePath: agentEndCwd(deps),
    phase: "agent_end_deferred_format_done",
    durationMs: Date.now() - startedAt,
    metadata: {
      formatted: summary.formatted,
      changed: summary.changed.length,
      failed: summary.failed.length,
      skipped: summary.skipped.length,
    },
  });
  deps.dbg(
    `agent_end deferred_format complete: formatted=${summary.formatted} changed=${summary.changed.length} failed=${summary.failed.length} skipped=${summary.skipped.length}`,
  );
}

function notifyFormatOutcome(deps: AgentEndDeps, summary: AgentEndFormatSummary): void {
  if (summary.failed.length > 0) {
    deps.notify(
      `choco-pi-lsp deferred format: ${summary.changed.length} changed, ${summary.failed.length} failed`,
      "warning",
    );
    return;
  }
  if (summary.changed.length === 0 || deps.getFlag("lens-turn-summary")) return;
  const names = summary.changed.map((f) => path.basename(f)).join(", ");
  deps.notify(
    `choco-pi-lsp deferred format applied to ${summary.changed.length} file(s): ${names}`,
    "info",
  );
}

export async function handleAgentEnd(
  deps: AgentEndDeps,
): Promise<AgentEndFormatSummary | undefined> {
  const staleAfterMs = deps.staleAfterMs ?? DEFERRED_FORMAT_STALE_AFTER_MS;
  const claim = deps.runtime.claimDeferredMutations(
    deps.currentSessionId,
    Date.now(),
    staleAfterMs,
    agentEndCwd(deps),
  );
  const records = [...claim.claimed, ...claim.staleClaimed];
  const inspectActionableReport = shouldInspectActionableReport(deps);
  reportDroppedOrphans(deps, claim.droppedOrphans, staleAfterMs);
  if (records.length === 0 && !inspectActionableReport) return undefined;
  reportDeferredToOwner(deps, claim.deferredToOwner);
  reportStaleClaims(deps, claim.staleClaimed, staleAfterMs);

  const drain = startDrain(deps, records.length);
  const autofixRecords = records.filter((candidate) => candidate.kinds.has("autofix"));
  const autofixChanged =
    autofixRecords.length > 0 ? await runDeferredAutofix(drain, autofixRecords) : new Set<string>();
  announceFormatDrain(drain, records, claim);
  const formatRecords = selectFormatRecords(drain, records);
  if (formatRecords.length > 0) await runDeferredFormat(drain, formatRecords);
  if (autofixChanged.size > 0) await resyncAutofixedFiles(drain, autofixChanged);
  if (inspectActionableReport) await runActionableWarningFixes(deps);

  logDrainCompletion(drain, {
    autofixRecords: autofixRecords.length,
    formatRecords: formatRecords.length,
    coalescedPaths: records.length,
  });
  notifyFormatOutcome(deps, drain.summary);
  return drain.summary;
}
