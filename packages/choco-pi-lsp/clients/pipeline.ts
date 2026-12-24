import { isFiniteNumber, type LspDictionaryValue } from "./runtime-guards.ts";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import type { PiLensFlagSource } from "./lsp-config.ts";
import { findNearestContainingAsync, normalizeEphemeralMapKey } from "./path-utils.ts";
import {
  recordFromDispatchDiagnosticAsync,
  type ActionableWarningRecord,
} from "./actionable-warnings.ts";
import {
  recordFromCodeQualityDiagnosticAsync,
  type CodeQualityWarningRecord,
} from "./code-quality-warnings.ts";
import type { BiomeClient } from "./biome-client.ts";
import type { ClientSlot } from "./bootstrap.ts";
import { recordDiagnostics } from "./widget-state.ts";
import { getDiagnosticLogger } from "./diagnostic-logger.ts";
import { getDiagnosticTracker } from "./diagnostic-tracker.ts";
import { loadDispatchIntegration } from "./dispatch/lazy.ts";
import { toRunnerDisplayPathAsync } from "./dispatch/runner-context.ts";
import {
  type AvailabilityLatch,
  classifyProbeFailure,
  createAvailabilityChecker,
  createAvailabilityLatch,
  describeProbeEvidence,
  logAvailabilityDecision,
  startHostStallSampler,
  resolveAvailableOrInstall,
  resolveCommandArgsWithInstallFallback,
  resolveToolCommandAsync,
  resolveToolCommandWithInstallFallback,
} from "./dispatch/runners/utils/runner-helpers.ts";
import { findDetektConfigAsync } from "./dispatch/runners/detekt.ts";
import type { Diagnostic, PiAgentAPI } from "./dispatch/types.ts";
import { advisoryFileHashAsync } from "./advisory-provenance.ts";
import { blockerSources } from "./dispatch/utils/format-utils.ts";
import { detectFileKind, getFileKindLabel } from "./file-kinds.ts";
import {
  detectFileChangedAfterCommand,
  loadProjectIgnoreMatcher,
  type ProjectIgnoreMatcher,
} from "./file-utils.ts";
import { isExcludedDirName } from "./excluded-dirs.ts";
import type { FormatService } from "./format-service.ts";
import { logLatency } from "./latency-logger.ts";
import { emitLensAnalysisComplete } from "./lsp-events.ts";
import { publishFilesTouched } from "./bus-publish.ts";
import {
  publishDiagnostics,
  wasPreviouslyReportedDirty,
  type PilensDiagnosticEntry,
} from "./diagnostics-publish.ts";
import { loadLspService } from "./lsp-lazy.ts";
import type { MetricsClient } from "./metrics-client.ts";
import { clearGraphCache } from "./review-graph/builder.ts";
import { BoundedLruCache } from "./bounded-cache.ts";
import type { RuffClient } from "./ruff-client.ts";
import { isProjectExecutionAllowed } from "./project-trust.ts";
import { RUNTIME_CONFIG } from "./runtime-config.ts";
import type { WordIndex } from "./word-index-codec.ts";
import { getAmbientAbortSignal, safeSpawnAsync } from "./safe-spawn.ts";
import { combineAbortSignals } from "./deadline-utils.ts";
import { recordDegradationOnce } from "./degradation-ledger.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import {
  getAutofixPolicyForFile,
  getPreferredAutofixTools,
  getRubocopCommandAsync,
  hasBiomeConfigAsync,
  hasDetektConfigAsync,
  hasEslintConfigAsync,
  hasGolangciConfigAsync,
  hasKtfmtConfigAsync,
  hasKtlintConfigAsync,
  hasOxlintConfigAsync,
  hasRubocopConfigAsync,
  hasSqlfluffConfigAsync,
  hasStylelintConfigAsync,
  markdownlintConfigArgsAsync,
  type AutofixPolicyContext,
  type AutofixToolName,
} from "./tool-policy.ts";
import type { PathSetLike } from "./runtime-coordinator.ts";

type ExceedsLspSyncLimitsResultContract = {
  tooLarge: boolean;
  reason: string;
};

const LSP_MAX_FILE_BYTES = RUNTIME_CONFIG.pipeline.lspMaxFileBytes;
const LSP_MAX_FILE_LINES = RUNTIME_CONFIG.pipeline.lspMaxFileLines;
const LSP_SPAWN_BUDGET_MS = RUNTIME_CONFIG.pipeline.lspSpawnBudgetMs;
const AUTOFIX_CHANGED_FILE_SCAN_LIMIT = 5000;

function lspSyncBudgetMs(): number {
  const raw = Number(process.env.CHOCO_PI_LSP_LSP_SYNC_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 3000;
}

type FileSnapshot = Map<string, { mtimeMs: number; size: number }>;

const SNAPSHOT_YIELD_EVERY = 500;

async function snapshotDirInto(
  dir: string,
  ignoreMatcher: ProjectIgnoreMatcher,
  stack: string[],
  snapshot: FileSnapshot,
  counter: { n: number },
): Promise<void> {
  let entries: nodeFs.Dirent[];
  try {
    entries = await nodeFs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  await ignoreMatcher.loadDirectory(dir);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!isExcludedDirName(entry.name) && !ignoreMatcher.isIgnored(fullPath, true)) {
        stack.push(fullPath);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (ignoreMatcher.isIgnored(fullPath, false)) continue;
    try {
      const stat = await nodeFs.promises.stat(fullPath);
      snapshot.set(path.resolve(fullPath), {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    } catch {}
    if (++counter.n % SNAPSHOT_YIELD_EVERY === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

export async function snapshotProjectFiles(root: string): Promise<FileSnapshot> {
  const snapshot: FileSnapshot = new Map();
  const projectRoot = path.resolve(root);
  const ignoreMatcher = await loadProjectIgnoreMatcher(projectRoot);
  await ignoreMatcher.ensureTrackedIndex();
  await ignoreMatcher.loadPathChain(projectRoot);
  const stack = [projectRoot];
  const counter = { n: 0 };
  while (stack.length > 0 && snapshot.size < AUTOFIX_CHANGED_FILE_SCAN_LIMIT) {
    await snapshotDirInto(stack.pop()!, ignoreMatcher, stack, snapshot, counter);
  }
  return snapshot;
}

async function diffProjectSnapshot(root: string, before: FileSnapshot): Promise<string[]> {
  const after = await snapshotProjectFiles(root);
  const changed = new Set<string>();
  for (const [filePath, next] of after) {
    const prev = before.get(filePath);
    if (prev?.mtimeMs !== next.mtimeMs || prev?.size !== next.size) {
      changed.add(filePath);
    }
  }
  for (const filePath of before.keys()) {
    if (!after.has(filePath)) changed.add(filePath);
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}

function exceedsLspSyncLimits(
  _filePath: string,
  content: string,
): ExceedsLspSyncLimitsResultContract {
  const sizeBytes = Buffer.byteLength(content, "utf-8");
  if (sizeBytes > LSP_MAX_FILE_BYTES) {
    return {
      tooLarge: true,
      reason: `${Math.round(sizeBytes / 1024)}KB exceeds ${Math.round(LSP_MAX_FILE_BYTES / 1024)}KB`,
    };
  }

  const lineCount = content.split("\n").length;
  if (lineCount > LSP_MAX_FILE_LINES) {
    return {
      tooLarge: true,
      reason: `${lineCount} lines exceeds ${LSP_MAX_FILE_LINES}`,
    };
  }

  return { tooLarge: false, reason: "" };
}

export interface PipelineContext {
  filePath: string;
  cwd: string;
  projectRoot?: string;
  toolName: string;
  autofixMode?: "immediate" | "deferred";
  modifiedRanges?: { start: number; end: number }[];
  telemetry?: {
    model: string;
    sessionId: string;
    turnIndex: number;
    writeIndex: number;
    modelId?: string;
    provider?: string;
  };
  getFlag: (name: string, filePath?: string) => boolean | string | undefined;
  getFlagSource?: (name: string, filePath?: string) => PiLensFlagSource;
  dbg: (msg: string) => void;
  seqState?: {
    projectSeq: () => number;
    getFilesChangedSince: (seq: number) => string[];
  };
  turnEndCascadeSettleStart?: () => number | undefined;
  wordIndex?: WordIndex | null;
  onWordIndexUpdated?: (index: WordIndex) => void;
}

export interface PipelineDeps {
  biomeClient: ClientSlot<BiomeClient>;
  ruffClient: ClientSlot<RuffClient>;
  metricsClient: ClientSlot<MetricsClient>;
  getFormatService: () => FormatService;
  fixedThisTurn: PathSetLike;
}

export interface PipelineResult {
  output: string;
  hasBlockers: boolean;
  cascadePromise?: Promise<import("./cascade-types.ts").CascadeRun>;
  isError: boolean;
  fileModified: boolean;
  changedFiles?: string[];
  inlineBlockerSummary?: string;
  inlineBlockerSources?: string[];
  inlineBlockerLines?: number[];
  inlineBlockerDiagnostics?: Diagnostic[];
  analyzedContentHash?: string;
  actionableWarnings?: ActionableWarningRecord[];
  codeQualityWarnings?: CodeQualityWarningRecord[];
  diagnostics?: Diagnostic[];
  formattersUsed?: string[];
  fixedCount?: number;
  autofixTools?: string[];
  postMutation?: { filePath: string; content: string; source: "autofix" };
}

interface PhaseTracker {
  start(name: string): void;

  end(name: string, metadata?: Record<string, LspDictionaryValue>): void;
}

function createPhaseTracker(toolName: string, filePath: string): PhaseTracker {
  const phases: Array<{
    name: string;
    startTime: number;
    ended: boolean;
  }> = [];

  return {
    start(name: string) {
      phases.push({ name, startTime: Date.now(), ended: false });
    },

    end(name: string, metadata?: Record<string, LspDictionaryValue>) {
      const p = phases.find((x) => x.name === name && !x.ended);
      if (p) {
        p.ended = true;
        logLatency({
          type: "phase",
          toolName,
          filePath,
          phase: name,
          durationMs: Date.now() - p.startTime,
          metadata,
        });
      }
    },
  };
}

const ESLINT_FIX_PROBE_BUDGET_MS = 5000;

const _eslintCache = new BoundedLruCache<string, { latch: AvailabilityLatch; bin: string | null }>(
  32,
);

async function tryEslintFix(filePath: string, cwd: string): Promise<number> {
  const userHasConfig = await hasEslintConfigAsync(cwd);
  if (!userHasConfig) return 0;
  const cacheKey = `${path.resolve(cwd)}|${process.env.PATH ?? ""}`;
  let cached = _eslintCache.get(cacheKey);
  if (!cached) {
    cached = { latch: createAvailabilityLatch(), bin: null };
    _eslintCache.set(cacheKey, cached);
  }
  if (cached.latch.read() === null) {
    const candidate = (await resolveToolCommandAsync(cwd, "eslint")) ?? "eslint";
    const stallSampler = startHostStallSampler();
    const startedAt = Date.now();
    let check: Awaited<ReturnType<typeof safeSpawnAsync>>;
    let hostStallMs: number;
    try {
      check = await safeSpawnAsync(candidate, ["--version"], {
        timeout: ESLINT_FIX_PROBE_BUDGET_MS,
        cwd,
      });
    } finally {
      hostStallMs = stallSampler.stop();
    }
    const elapsedMs = Date.now() - startedAt;
    const decisionCwd = path.resolve(cwd);
    if (!check.error && check.status === 0) {
      cached.bin = candidate;
      cached.latch.noteAvailable();
      logAvailabilityDecision(
        {
          tool: "eslint",
          verdict: "available",
          outcome: "success",
          cause: "ok",
          elapsedMs,
          latched: true,
          hostStallMs,
          budgetMs: ESLINT_FIX_PROBE_BUDGET_MS,
          classifiedBy: "probe",
          evidence: describeProbeEvidence(check, "eslint"),
        },
        decisionCwd,
      );
    } else {
      cached.bin = null;
      const { outcome, cause, evidence } = classifyProbeFailure(check, {
        hostStallMs,
        command: "eslint",
      });
      const retryAfterMs = cached.latch.noteUnavailable(outcome, cause);
      logAvailabilityDecision(
        {
          tool: "eslint",
          verdict: "unavailable",
          outcome,
          cause,
          elapsedMs,
          latched: retryAfterMs === 0,
          hostStallMs,
          ...(retryAfterMs > 0 && { retryAfterMs }),
          budgetMs: ESLINT_FIX_PROBE_BUDGET_MS,
          classifiedBy: "probe",
          evidence,
        },
        decisionCwd,
      );
    }
  }
  if (cached.latch.read() !== true || !cached.bin) return 0;
  const cmd = cached.bin;

  return detectFileChangedAfterCommand(
    filePath,
    cmd,
    ["--fix", "--no-error-on-unmatched-pattern", filePath],
    cwd,
    [1],
  );
}

async function tryStylelintFix(filePath: string, cwd: string): Promise<number> {
  const cmd = await resolveToolCommandWithInstallFallback(cwd, "stylelint");
  if (!cmd) return 0;

  return detectFileChangedAfterCommand(
    filePath,
    cmd,
    ["--fix", "--allow-empty-input", filePath],
    cwd,
    [2],
  );
}

async function trySqlfluffFix(filePath: string, cwd: string): Promise<number> {
  const cmd = await resolveToolCommandWithInstallFallback(cwd, "sqlfluff");
  if (!cmd) return 0;

  const args = ["fix", "--force", filePath];
  if (!(await hasSqlfluffConfigAsync(cwd))) {
    args.splice(2, 0, "--dialect", "ansi");
  }
  return detectFileChangedAfterCommand(filePath, cmd, args, cwd);
}

async function tryRubocopFix(filePath: string, cwd: string): Promise<number> {
  const resolved = await resolveCommandArgsWithInstallFallback(
    await getRubocopCommandAsync(cwd),
    "rubocop",
    cwd,
    ["--version"],
    10000,
  );
  if (!resolved) return 0;

  return detectFileChangedAfterCommand(
    filePath,
    resolved.cmd,
    [...resolved.args, "-a", "--no-color", filePath],
    cwd,
    [1],
  );
}

async function tryKtlintFix(filePath: string, cwd: string): Promise<number> {
  const cmd = await resolveToolCommandWithInstallFallback(cwd, "ktlint");
  if (!cmd) return 0;

  return detectFileChangedAfterCommand(filePath, cmd, ["-F", filePath], cwd, [1]);
}

const golangciAutofixChecker = createAvailabilityChecker("golangci-lint", ".exe");
const detektAutofixChecker = createAvailabilityChecker("detekt", ".bat");
const ktfmtAutofixChecker = createAvailabilityChecker("ktfmt", ".bat");

async function tryKtfmtFix(filePath: string, cwd: string): Promise<number> {
  const cmd = await resolveAvailableOrInstall(ktfmtAutofixChecker, "ktfmt", cwd);
  if (!cmd) return 0;
  const absPath = path.resolve(cwd, filePath);
  return detectFileChangedAfterCommand(filePath, cmd, [absPath], cwd, [0]);
}

async function tryGolangciLintFix(filePath: string, cwd: string): Promise<number> {
  const cmd = await resolveAvailableOrInstall(golangciAutofixChecker, "golangci-lint", cwd);
  if (!cmd) return 0;
  return detectFileChangedAfterCommand(filePath, cmd, ["run", "--fix", filePath], cwd, [1, 7]);
}

async function tryDetektFix(filePath: string, cwd: string): Promise<number> {
  const configPath = await findDetektConfigAsync(cwd);
  if (!configPath) return 0;
  if (!(await detektAutofixChecker.isAvailableAsync(cwd))) return 0;
  const cmd = detektAutofixChecker.getCommand(cwd);
  if (!cmd) return 0;
  const absPath = path.resolve(cwd, filePath);
  return detectFileChangedAfterCommand(
    filePath,
    cmd,
    ["--auto-correct", "--input", absPath, "--config", configPath],
    cwd,
    [1, 2],
  );
}

async function tryMarkdownlintFix(filePath: string, cwd: string): Promise<number> {
  const cmd = await resolveToolCommandWithInstallFallback(cwd, "markdownlint");
  if (!cmd) return 0;
  return detectFileChangedAfterCommand(
    filePath,
    cmd,
    [...(await markdownlintConfigArgsAsync(cwd)), "--fix", filePath],
    cwd,
    [1],
  );
}

async function tryOxlintFix(filePath: string, cwd: string): Promise<number> {
  const cmd = await resolveToolCommandWithInstallFallback(cwd, "oxlint");
  if (!cmd) return 0;
  return detectFileChangedAfterCommand(filePath, cmd, ["--fix", filePath], cwd, [1]);
}

async function tryRustClippyFix(filePath: string): Promise<string[]> {
  const check = await safeSpawnAsync("cargo", ["--version"], { timeout: 5000 });
  if (check.error || check.status !== 0) return [];

  const cargoDir = await findNearestContainingAsync(path.dirname(path.resolve(filePath)), [
    "Cargo.toml",
  ]);
  if (!cargoDir) return [];

  const before = await snapshotProjectFiles(cargoDir);
  const result = await safeSpawnAsync(
    "cargo",
    ["clippy", "--fix", "--allow-dirty", "--allow-staged", "-q"],
    { timeout: 30000, cwd: cargoDir },
  );
  if (result.error || result.status !== 0) return [];
  return diffProjectSnapshot(cargoDir, before);
}

async function tryDartFix(filePath: string): Promise<string[]> {
  const check = await safeSpawnAsync("dart", ["--version"], { timeout: 5000 });
  if (check.error || check.status !== 0) return [];

  const pubspecDir = await findNearestContainingAsync(path.dirname(path.resolve(filePath)), [
    "pubspec.yaml",
  ]);
  if (!pubspecDir) return [];

  const before = await snapshotProjectFiles(pubspecDir);
  const result = await safeSpawnAsync("dart", ["fix", "--apply"], {
    timeout: 30000,
    cwd: pubspecDir,
  });
  if (result.error || result.status !== 0) return [];
  return diffProjectSnapshot(pubspecDir, before);
}

interface AutofixResult {
  fixedCount: number;
  autofixTools: string[];
  attemptedTools: string[];
  changedFiles: string[];
  needsContentRefresh: boolean;
  skipReason?: string;
}

interface AutofixTarget {
  readonly filePath: string;
  readonly cwd: string;
  readonly dbg: PipelineContext["dbg"];
  readonly biomeClient: ClientSlot<BiomeClient>;
  readonly ruffClient: ClientSlot<RuffClient>;
}

interface AutofixFix {
  fixed: number;
  projectChangedFiles?: string[];
  message: string;
}

type AutofixRunner = (target: AutofixTarget) => Promise<AutofixFix | undefined>;

function issuesFixedMessage(tool: string, fixed: number, filePath: string): string {
  return `autofix: ${tool} fixed ${fixed} issue(s) in ${filePath}`;
}

function countedAutofix(
  tool: string,
  attempt: (filePath: string, cwd: string) => Promise<number>,
  describe: (fixed: number, filePath: string) => string = (fixed, filePath) =>
    issuesFixedMessage(tool, fixed, filePath),
): AutofixRunner {
  return async ({ filePath, cwd }) => {
    const fixed = await attempt(filePath, cwd);
    return { fixed, message: describe(fixed, filePath) };
  };
}

function projectAutofix(
  attempt: (filePath: string) => Promise<string[]>,
  label: string,
): AutofixRunner {
  return async ({ filePath }) => {
    const projectChangedFiles = await attempt(filePath);
    return {
      fixed: projectChangedFiles.length,
      projectChangedFiles,
      message: `autofix: ${label} changed ${projectChangedFiles.length} file(s) from ${filePath}`,
    };
  };
}

const runRuffAutofix: AutofixRunner = async ({ filePath, cwd, dbg, ruffClient }) => {
  const ruff = ruffClient.kind === "ready" ? ruffClient.client : undefined;
  const ruffReady = ruff?.isPythonFile(filePath) ? await ruff.ensureAvailable() : false;
  if (!ruff || !ruffReady) {
    dbg(`autofix: ruff unavailable for ${filePath}`);
    return undefined;
  }
  const result = await ruff.fixFileAsync(filePath, cwd);
  const fixed = result.success ? result.fixed : 0;
  return { fixed, message: issuesFixedMessage("ruff", fixed, filePath) };
};

const runBiomeAutofix: AutofixRunner = async ({ filePath, cwd, dbg, biomeClient }) => {
  const biome = biomeClient.kind === "ready" ? biomeClient.client : undefined;
  const biomeReady = biome?.isSupportedFile(filePath) ? await biome.ensureAvailable() : false;
  if (!biome || !biomeReady) {
    dbg(`autofix: biome unavailable or unsupported for ${filePath}`);
    return undefined;
  }
  const result = await biome.fixFileAsync(filePath, cwd);
  const fixed = result.success ? result.fixed : 0;
  return { fixed, message: issuesFixedMessage("biome", fixed, filePath) };
};

const AUTOFIX_RUNNERS = new Map<string, AutofixRunner>([
  ["ruff", runRuffAutofix],
  ["biome", runBiomeAutofix],
  ["eslint", countedAutofix("eslint", tryEslintFix)],
  ["stylelint", countedAutofix("stylelint", tryStylelintFix)],
  ["sqlfluff", countedAutofix("sqlfluff", trySqlfluffFix)],
  ["rubocop", countedAutofix("rubocop", tryRubocopFix)],
  ["ktlint", countedAutofix("ktlint", tryKtlintFix)],
  ["rust-clippy", projectAutofix(tryRustClippyFix, "rust-clippy")],
  ["dart-analyze", projectAutofix(tryDartFix, "dart fix")],
  [
    "golangci-lint",
    countedAutofix(
      "golangci-lint",
      tryGolangciLintFix,
      (_, filePath) => `autofix: golangci-lint fixed ${filePath}`,
    ),
  ],
  [
    "detekt",
    countedAutofix(
      "detekt",
      tryDetektFix,
      (_, filePath) => `autofix: detekt --auto-correct fixed ${filePath}`,
    ),
  ],
  [
    "ktfmt",
    countedAutofix("ktfmt", tryKtfmtFix, (_, filePath) => `autofix: ktfmt formatted ${filePath}`),
  ],
  [
    "markdownlint",
    countedAutofix(
      "markdownlint",
      tryMarkdownlintFix,
      (_, filePath) => `autofix: markdownlint --fix fixed ${filePath}`,
    ),
  ],
  [
    "oxlint",
    countedAutofix(
      "oxlint",
      tryOxlintFix,
      (_, filePath) => `autofix: oxlint --fix fixed ${filePath}`,
    ),
  ],
]);

function skippedAutofix(skipReason: string): AutofixResult {
  return {
    fixedCount: 0,
    autofixTools: [],
    attemptedTools: [],
    changedFiles: [],
    needsContentRefresh: false,
    skipReason,
  };
}

const AUTOFIX_CONFIG_DETECTORS: ReadonlyArray<
  readonly [keyof AutofixPolicyContext, (cwd: string) => Promise<boolean>]
> = [
  ["hasEslintConfig", hasEslintConfigAsync],
  ["hasStylelintConfig", hasStylelintConfigAsync],
  ["hasSqlfluffConfig", hasSqlfluffConfigAsync],
  ["hasRubocopConfig", hasRubocopConfigAsync],
  ["hasBiomeConfig", hasBiomeConfigAsync],
  ["hasGolangciConfig", hasGolangciConfigAsync],
  ["hasDetektConfig", hasDetektConfigAsync],
  ["hasKtfmtConfig", hasKtfmtConfigAsync],
  ["hasKtlintConfig", hasKtlintConfigAsync],
  ["hasOxlintConfig", hasOxlintConfigAsync],
];

export async function autofixContextForAsync(cwd: string): Promise<AutofixPolicyContext> {
  const verdicts = await mapBounded(
    AUTOFIX_CONFIG_DETECTORS,
    FS_FAN_OUT_LIMIT,
    async ([key, detect]) => [key, await detect(cwd)] as const,
  );
  const context: AutofixPolicyContext = {};
  for (const [key, verdict] of verdicts) context[key] = verdict;
  return context;
}

async function selectAutofixTools(
  filePath: string,
  cwd: string,
  dbg: PipelineContext["dbg"],
): Promise<AutofixToolName[] | AutofixResult> {
  const autofixContext = await autofixContextForAsync(cwd);
  const autofixPolicy = getAutofixPolicyForFile(filePath, autofixContext);
  const preferredAutofixTools = autofixPolicy?.safe
    ? getPreferredAutofixTools(filePath, autofixContext)
    : [];
  dbg(
    `autofix: policy for ${filePath} -> ${autofixPolicy?.defaultTool ?? "none"} ` +
      `(preferred: ${preferredAutofixTools.join(",") || "none"}, gate: ${autofixPolicy?.gate ?? "none"}, safe: ${autofixPolicy?.safe ? "yes" : "no"})`,
  );
  if (!autofixPolicy) {
    dbg(`autofix: no policy for ${filePath}`);
    return skippedAutofix("no_policy");
  }
  if (!autofixPolicy.safe || preferredAutofixTools.length === 0) {
    dbg(`autofix: no safe preferred tools for ${filePath}`);
    return skippedAutofix("no_safe_tools");
  }
  return preferredAutofixTools;
}

interface AutofixProgress {
  fixedCount: number;
  autofixTools: string[];
  attemptedTools: string[];
  changedFiles: Set<string>;
  needsContentRefresh: boolean;
}

function recordAutofix(
  result: AutofixProgress,
  toolName: string,
  fix: AutofixFix,
  target: AutofixTarget,
): void {
  result.fixedCount += fix.fixed;
  result.autofixTools.push(`${toolName}:${fix.fixed}`);
  if (fix.projectChangedFiles) {
    for (const changedFile of fix.projectChangedFiles) result.changedFiles.add(changedFile);
  } else {
    result.changedFiles.add(path.resolve(target.filePath));
  }
  target.dbg(fix.message);
  result.needsContentRefresh = true;
}

export async function runAutofix(
  filePath: string,
  cwd: string,
  getFlag: PipelineContext["getFlag"],
  dbg: PipelineContext["dbg"],
  deps: Pick<PipelineDeps, "biomeClient" | "ruffClient" | "fixedThisTurn">,
  getFlagSource?: PipelineContext["getFlagSource"],
): Promise<AutofixResult> {
  const { biomeClient, ruffClient, fixedThisTurn } = deps;
  const noAutofix = getFlag("no-autofix", filePath);
  if (fixedThisTurn.has(filePath)) {
    dbg(`autofix: skipped for ${filePath} (already fixed this turn)`);
    return skippedAutofix("already_fixed_this_turn");
  }
  if (noAutofix) {
    const source = getFlagSource?.("no-autofix", filePath);
    dbg(`autofix: skipped for ${filePath} (--no-autofix${source ? `, source=${source}` : ""})`);
    return skippedAutofix("disabled_by_flag");
  }
  if (!isProjectExecutionAllowed()) {
    dbg(`autofix: skipped for ${filePath} (project not trusted)`);
    return skippedAutofix("project_not_trusted");
  }
  const selection = await selectAutofixTools(filePath, cwd, dbg);
  if (!Array.isArray(selection)) return selection;

  const target: AutofixTarget = { filePath, cwd, dbg, biomeClient, ruffClient };
  const result: AutofixProgress = {
    fixedCount: 0,
    autofixTools: [],
    attemptedTools: [],
    changedFiles: new Set<string>(),
    needsContentRefresh: false,
  };
  for (const toolName of selection) {
    result.attemptedTools.push(toolName);
    const fix = await AUTOFIX_RUNNERS.get(toolName)?.(target);
    if (!fix || fix.fixed <= 0) continue;
    fixedThisTurn.add(filePath);
    recordAutofix(result, toolName, fix, target);
  }

  if (result.attemptedTools.length > 0 && result.autofixTools.length === 0) {
    dbg(
      `autofix: attempted ${result.attemptedTools.join(",")} for ${filePath}, but no fixes were applied`,
    );
  }
  return { ...result, changedFiles: [...result.changedFiles] };
}

type LspServiceHandle = ReturnType<Awaited<ReturnType<typeof loadLspService>>["getLSPService"]>;

function lspSyncAbandonReason(aborted: boolean, spawnInFlight: boolean): string {
  if (aborted) return "aborted";
  return spawnInFlight ? "spawn-in-flight" : "timeout";
}

function lspSyncAbandonCause(aborted: boolean, spawnInFlight: boolean, budgetMs: number): string {
  if (aborted) return "aborted (Escape)";
  if (spawnInFlight) {
    return `timed out after ${budgetMs}ms; reason: spawn-in-flight (server still cold-spawning)`;
  }
  return `timed out after ${budgetMs}ms; server slow/wedged`;
}

function bailWhenAborted(bail: AbortSignal | undefined): Promise<"bailed"> {
  return new Promise<"bailed">((resolve) => {
    if (!bail || bail.aborted) {
      resolve("bailed");
      return;
    }
    bail.addEventListener(
      "abort",
      () => {
        resolve("bailed");
      },
      { once: true },
    );
  });
}

async function touchWithinBudget(
  lspService: LspServiceHandle,
  filePath: string,
  fileContent: string,
  dbg: PipelineContext["dbg"],
): Promise<void> {
  const budgetMs = lspSyncBudgetMs();
  const abort = getAmbientAbortSignal();
  if (abort?.aborted) return;
  const bail = combineAbortSignals(abort, AbortSignal.timeout(budgetMs));
  const startedAt = Date.now();
  const touch = lspService
    .touchFile(filePath, fileContent, {
      diagnostics: "none",
      source: "lsp_sync",
      clientScope: "primary",
      maxClientWaitMs: LSP_SPAWN_BUDGET_MS,
    })
    .then(() => "done" as const)
    .catch((cause: unknown) => {
      dbg(`LSP resync after autofix error: ${String(cause)}`);
      return "done" as const;
    });
  const outcome = await Promise.race([touch, bailWhenAborted(bail)]);
  if (outcome !== "bailed") return;
  const aborted = abort?.aborted === true;
  const spawnInFlight =
    !aborted &&
    lspService.isSpawnInFlight instanceof Function &&
    lspService.isSpawnInFlight(filePath);
  logLatency({
    type: "phase",
    phase: "lsp_sync_abandoned",
    filePath,
    durationMs: Date.now() - startedAt,
    metadata: {
      source: "lsp_sync",
      reason: lspSyncAbandonReason(aborted, spawnInFlight),
      budgetMs,
    },
  });
  dbg(`LSP resync ${lspSyncAbandonCause(aborted, spawnInFlight, budgetMs)} for ${filePath}`);
}

export async function resyncLspFile(
  filePath: string,
  fileContent: string,
  needsContentRefresh: boolean,
  lspSyncCompleted: boolean,
  getFlag: PipelineContext["getFlag"],
  dbg: PipelineContext["dbg"],
): Promise<void> {
  if (getFlag("no-lsp")) return;
  if (!needsContentRefresh && lspSyncCompleted) return;
  if (exceedsLspSyncLimits(filePath, fileContent).tooLarge) return;

  try {
    const lspService = (await loadLspService()).getLSPService();
    if (lspService.supportsLSP(filePath)) {
      await touchWithinBudget(lspService, filePath, fileContent, dbg);
    }
  } catch (err) {
    dbg(`LSP resync after autofix error: ${String(err)}`);
  }
}

function toPilensDiagnosticEntry(d: Diagnostic): PilensDiagnosticEntry {
  const entry: PilensDiagnosticEntry = {
    severity: d.severity,
    message: d.message,
    tool: d.tool,
  };
  if (d.rule !== undefined) entry.ruleId = d.rule;
  if (d.line !== undefined) entry.line = d.line;
  if (d.column !== undefined) entry.col = d.column;
  if (d.fixable !== undefined) entry.fixable = d.fixable;
  return entry;
}

type DispatchResult = Awaited<
  ReturnType<(typeof import("./dispatch/integration.ts"))["dispatchLintWithResult"]>
>;
function buildAllClearOutput(
  dispatchResult: DispatchResult,
  elapsed: number,
  filePath: string,
): string {
  const kind = detectFileKind(filePath);
  const langLabel = kind ? getFileKindLabel(kind) : path.extname(filePath);
  const { languageServerUnanswered } = dispatchResult;
  if (languageServerUnanswered) {
    const gap =
      languageServerUnanswered === "no-server"
        ? "no language server checked this file"
        : "the language server did not answer in time";
    return `⚠ ${langLabel}: linters found nothing, but ${gap} · ${elapsed}ms`;
  }
  const openBlockers = dispatchResult.openBlockerCount ?? 0;
  if (openBlockers > 0) {
    return `⚠ ${langLabel}: nothing new, but ${openBlockers} earlier issue(s) that must be fixed are still open · ${elapsed}ms`;
  }
  const parts: string[] = [];

  if (kind) {
    parts.push(`${langLabel} clean`);
  }

  parts.push(`${elapsed}ms`);
  return `checkmark ${parts.join(" · ")}`.replace("checkmark", "\u2713");
}

export interface FormatPhaseResult {
  formatChanged: boolean;
  formattersUsed: string[];
  formatFailures: string[];
  fileContent: string | undefined;
}

export async function runFormatPhase(
  filePath: string,
  getFormatService: () => FormatService,
  dbg: PipelineContext["dbg"],
): Promise<FormatPhaseResult> {
  let formatChanged = false;
  let formattersUsed: string[] = [];
  const formatFailures: string[] = [];
  let fileContent: string | undefined;

  const formatService = getFormatService();
  try {
    await formatService.recordReadAsync(filePath);
    const result = await formatService.formatFile(filePath);
    formattersUsed = result.formatters.map((f) => f.name);
    if (result.anyChanged) {
      formatChanged = true;
      dbg(
        "autoformat: " +
          result.formatters
            .map((f) => f.name + "(" + (f.changed ? "changed" : "unchanged") + ")")
            .join(", "),
      );
    }
    if (!result.allSucceeded) {
      const failures = result.formatters.filter((f) => !f.success);
      for (const failure of failures) {
        recordDegradationOnce({
          kind: "formatter-failure",
          subject: `${failure.name}:${path.basename(filePath)}`,
          reason: failure.error ?? "unknown error",
        });
      }
      formatFailures.push(...failures.map((f) => `${f.name}: ${f.error ?? "unknown error"}`));
      dbg(
        "autoformat: " +
          failures.map((f) => f.name + " failed: " + (f.error ?? "unknown error")).join("; "),
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordDegradationOnce({
      kind: "formatter-failure",
      subject: `format-service:${path.basename(filePath)}`,
      reason: message,
    });
    formatFailures.push(message);
    dbg(`autoformat error: ${String(err)}`);
  }

  try {
    fileContent = await nodeFs.promises.readFile(filePath, "utf-8");
  } catch {
    fileContent = undefined;
  }

  return { formatChanged, formattersUsed, formatFailures, fileContent };
}

function buildEnrichedBlockerOutput(blockers: Diagnostic[], fileContent: string): string {
  const fileLines = fileContent.split("\n");
  const MAX_SNIPPET = 120;

  let out = `\n\n🔴 STOP — ${blockers.length} issue(s) must be fixed:\n`;
  const shown = blockers.slice(0, 10);

  for (const d of shown) {
    const lineNo = d.line ?? 1;
    const nodeCtx = d.astNodeType ? ` (${d.astNodeType})` : "";
    out += `  L${lineNo}: ${d.message}${nodeCtx}\n`;
    const snippet = d.matchedText
      ? d.matchedText.trim().split("\n")[0]?.slice(0, MAX_SNIPPET)
      : fileLines[lineNo - 1]?.trim().slice(0, MAX_SNIPPET);
    if (snippet) out += `      → ${snippet}\n`;
    if (d.fixSuggestion) out += `      💡 ${d.fixSuggestion}\n`;
  }

  if (blockers.length > 10) {
    out += `  ... and ${blockers.length - 10} more\n`;
  }

  return out;
}

interface PipelineRun {
  readonly ctx: PipelineContext;
  readonly deps: PipelineDeps;
  readonly phase: PhaseTracker;
  readonly piChangedFiles: Set<string>;
  fileContent: string | undefined;
}

interface FormatOutcome {
  formatChanged: boolean;
  formattersUsed: string[];
  formatFailures: string[];
}

type DispatchIntegration = Awaited<ReturnType<typeof loadDispatchIntegration>>;
type CascadeRun = import("./cascade-types.ts").CascadeRun;

async function readFileContent(filePath: string): Promise<string | undefined> {
  try {
    return await nodeFs.promises.readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

function telemetryDefaults(ctx: PipelineContext) {
  return {
    model: ctx.telemetry?.model ?? "unknown",
    sessionId: ctx.telemetry?.sessionId ?? "unknown",
    turnIndex: ctx.telemetry?.turnIndex ?? 0,
    writeIndex: ctx.telemetry?.writeIndex ?? 0,
  };
}

async function formatImmediately(run: PipelineRun, outcome: FormatOutcome): Promise<void> {
  const { filePath, cwd, dbg } = run.ctx;
  const formatResult = await runFormatPhase(filePath, run.deps.getFormatService, dbg);
  outcome.formatChanged = formatResult.formatChanged;
  outcome.formattersUsed = formatResult.formattersUsed;
  outcome.formatFailures = formatResult.formatFailures;
  run.fileContent = formatResult.fileContent;
  if (!outcome.formatChanged) return;
  const absPath = path.resolve(filePath);
  run.piChangedFiles.add(absPath);
  publishFilesTouched({
    reason: "format",
    paths: [absPath],
    cwd,
    dbg,
    fixes: outcome.formattersUsed.map((tool) => ({ path: absPath, tool, kind: "format" })),
  });
}

async function formatPipelinePhase(run: PipelineRun): Promise<FormatOutcome> {
  const { filePath, getFlag, getFlagSource, dbg } = run.ctx;
  run.phase.start("format");
  const outcome: FormatOutcome = { formatChanged: false, formattersUsed: [], formatFailures: [] };
  const autoformatDisabled = !!getFlag("no-autoformat", filePath);
  const immediateFormat = !!getFlag("immediate-format");
  const formatDeferred = !autoformatDisabled && !immediateFormat && !!run.fileContent;
  if (!autoformatDisabled && immediateFormat && run.fileContent) {
    await formatImmediately(run, outcome);
  } else if (formatDeferred) {
    dbg(`autoformat: deferred until agent_end for ${filePath}`);
  } else if (autoformatDisabled) {
    const source = getFlagSource?.("no-autoformat", filePath);
    dbg(
      `autoformat: skipped for ${filePath} (--no-autoformat${source ? `, source=${source}` : ""})`,
    );
  }
  run.phase.end("format", {
    formattersUsed: outcome.formattersUsed,
    formatChanged: outcome.formatChanged,
    deferred: formatDeferred,
  });
  return outcome;
}

function deferredAutofix(ctx: PipelineContext): AutofixResult {
  ctx.dbg(`autofix: deferred until agent_end for ${ctx.filePath}`);
  return {
    fixedCount: 0,
    autofixTools: [],
    attemptedTools: [],
    changedFiles: [],
    needsContentRefresh: false,
    skipReason: "deferred_to_agent_end",
  };
}

function publishAutofixChanges(run: PipelineRun, autofix: AutofixResult): void {
  const { cwd, dbg } = run.ctx;
  const absChangedFiles = autofix.changedFiles.map((f) => path.resolve(f));
  const toolNames = autofix.autofixTools.map((t) => t.split(":")[0]);
  publishFilesTouched({
    reason: "autofix",
    paths: absChangedFiles,
    cwd,
    dbg,
    fixes: absChangedFiles.flatMap((p) =>
      toolNames.map((tool) => ({ path: p, tool, kind: "autofix" as const })),
    ),
  });
}

async function autofixPipelinePhase(run: PipelineRun): Promise<AutofixResult> {
  const { ctx, deps } = run;
  const { filePath, cwd, getFlag, getFlagSource, dbg } = ctx;
  run.phase.start("autofix");
  const autofix =
    ctx.autofixMode === "deferred"
      ? deferredAutofix(ctx)
      : await runAutofix(filePath, cwd, getFlag, dbg, deps, getFlagSource);
  for (const changedFile of autofix.changedFiles) {
    run.piChangedFiles.add(path.resolve(changedFile));
  }
  if (autofix.changedFiles.length > 0) publishAutofixChanges(run, autofix);
  if (autofix.needsContentRefresh) run.fileContent = await readFileContent(filePath);
  run.phase.end("autofix", {
    fixedCount: autofix.fixedCount,
    tools: autofix.autofixTools,
    attemptedTools: autofix.attemptedTools,
    skipReason: autofix.skipReason,
  });
  return autofix;
}

async function lspSyncPipelinePhase(run: PipelineRun): Promise<void> {
  const { filePath, getFlag, dbg } = run.ctx;
  run.phase.start("lsp_sync");
  let lspSyncCompleted = false;
  if (run.fileContent) {
    await resyncLspFile(filePath, run.fileContent, true, false, getFlag, dbg);
    lspSyncCompleted = true;
  }
  run.phase.end("lsp_sync", { completed: lspSyncCompleted, finalContent: true });
}

function publishFileDiagnostics(run: PipelineRun, dispatchResult: DispatchResult): void {
  const { filePath, cwd, dbg } = run.ctx;
  const absPath = path.resolve(filePath);
  const wasDirty = wasPreviouslyReportedDirty(absPath);
  if (dispatchResult.diagnostics.length === 0 && !wasDirty) return;
  publishDiagnostics({
    cwd,
    files: [
      {
        path: absPath,
        diagnostics: dispatchResult.diagnostics.map(toPilensDiagnosticEntry),
      },
    ],
    dbg,
  });
}

function diagnosticIdentity(d: Diagnostic): string {
  return [
    d.tool || "",
    d.id || "",
    d.rule ?? "",
    d.filePath || "",
    d.line ?? 0,
    d.column ?? 0,
  ].join("|");
}

function logShownDiagnostics(ctx: PipelineContext, dispatchResult: DispatchResult): void {
  if (dispatchResult.diagnostics.length === 0) return;
  const logger = getDiagnosticLogger();
  const tracker = getDiagnosticTracker();
  tracker.trackShown(dispatchResult.diagnostics);
  const inlineKeys = new Set(
    [...dispatchResult.blockers, ...dispatchResult.fixed].map(diagnosticIdentity),
  );
  for (const d of dispatchResult.diagnostics) {
    logger.logCaught(d, telemetryDefaults(ctx), inlineKeys.has(diagnosticIdentity(d)));
  }
}

async function dispatchLintForFile(
  run: PipelineRun,
): Promise<{ dispatchResult: DispatchResult; integration: DispatchIntegration }> {
  const { ctx } = run;
  const { filePath, cwd, getFlag, dbg } = ctx;
  run.phase.start("dispatch_lint");
  dbg(`dispatch: running lint tools for ${filePath}`);
  const piApi: PiAgentAPI = { getFlag };
  const integration = await loadDispatchIntegration();
  const dispatchResult = await integration.dispatchLintWithResult(
    filePath,
    cwd,
    piApi,
    ctx.modifiedRanges,
    telemetryDefaults(ctx),
    {
      projectRoot: ctx.projectRoot,
      writeIndex: ctx.telemetry?.writeIndex,
      telemetryModel: ctx.telemetry?.modelId,
      telemetryProvider: ctx.telemetry?.provider,
    },
  );
  recordDiagnostics(filePath, dispatchResult.diagnostics, ctx.telemetry?.writeIndex);
  publishFileDiagnostics(run, dispatchResult);
  return { dispatchResult, integration };
}

function dispatchOutput(dispatchResult: DispatchResult, fileContent: string | undefined): string {
  if (dispatchResult.hasBlockers && fileContent) {
    const rest = dispatchResult.output.slice(dispatchResult.blockerOutput.length);
    return buildEnrichedBlockerOutput(dispatchResult.blockers, fileContent) + rest;
  }
  return dispatchResult.output ? `\n\n${dispatchResult.output}` : "";
}

function formatFailureNote(formatFailures: string[]): string {
  const details = formatFailures.slice(0, 3).join("; ");
  const suffix = formatFailures.length > 3 ? `; ... and ${formatFailures.length - 3} more` : "";
  return `\n\n⚠️ Auto-format failed: ${details}${suffix}`;
}

async function changedFileList(run: PipelineRun): Promise<string> {
  const changedList = await mapBounded([...run.piChangedFiles], FS_FAN_OUT_LIMIT, (changedFile) =>
    toRunnerDisplayPathAsync(run.ctx.cwd, changedFile),
  );
  if (changedList.length === 0) return "";
  const topFiles = changedList
    .slice(0, 8)
    .map((f) => "  - " + f)
    .join("\n");
  const overflow =
    changedList.length > 8 ? "\n  - ... and " + (changedList.length - 8) + " more" : "";
  return "\nModified files:\n" + topFiles + overflow;
}

function autofixedTarget(ctx: PipelineContext, autofix: AutofixResult): boolean {
  return (
    ctx.autofixMode !== "deferred" &&
    autofix.changedFiles.some(
      (changedFile) => path.resolve(changedFile) === path.resolve(ctx.filePath),
    )
  );
}

async function modifiedFilesNote(run: PipelineRun, autofix: AutofixResult): Promise<string> {
  const { ctx } = run;
  const fileList = await changedFileList(run);
  if (autofixedTarget(ctx, autofix)) {
    return `\n\n⚠️ **The attached full content for ${await toRunnerDisplayPathAsync(ctx.cwd, ctx.filePath)} is authoritative after autofix. You MUST re-read any other modified side-effect files before editing them.**${fileList}`;
  }
  return `\n\n⚠️ **File was modified by auto-format/fix. You MUST re-read modified file(s) before making any further edits — the content on disk has changed (whitespace, indentation, quotes, or code). Editing from memory will produce mismatches.**${fileList}`;
}

async function composePipelineOutput(
  run: PipelineRun,
  dispatchResult: DispatchResult,
  format: FormatOutcome,
  autofix: AutofixResult,
): Promise<string> {
  let output = dispatchOutput(dispatchResult, run.fileContent);
  if (autofix.fixedCount > 0) {
    const detail = autofix.autofixTools.length > 0 ? ` (${autofix.autofixTools.join(", ")})` : "";
    output += `\n\n✅ Auto-fixed ${autofix.fixedCount} issue(s)${detail}`;
  }
  if (format.formatFailures.length > 0) output += formatFailureNote(format.formatFailures);
  if (format.formatChanged || autofix.fixedCount > 0) {
    output += await modifiedFilesNote(run, autofix);
  }
  return output;
}

function failedCascade(filePath: string, origin: CascadeRun["origin"]): CascadeRun {
  return {
    filePath,
    origin,
    result: undefined,
    neighborCount: 0,
    diagnosticCount: 0,
    skipReason: "error",
    indeterminate: { reason: "error", detail: "cascade computation failed" },
  };
}

function startCascade(
  run: PipelineRun,
  computeCascadeForFile: DispatchIntegration["computeCascadeForFile"],
  hasBlockers: boolean,
): Promise<CascadeRun> | undefined {
  const { ctx } = run;
  const { filePath, cwd, dbg } = ctx;
  const cascadeOrigin = {
    turnSeq: ctx.telemetry?.turnIndex,
    writeSeq: ctx.telemetry?.writeIndex,
    projectSeq: ctx.seqState?.projectSeq(),
  };
  if (ctx.getFlag("no-lsp")) return undefined;
  return computeCascadeForFile(filePath, cwd, {
    hasBlockers,
    dbg,
    turnSeq: ctx.telemetry?.turnIndex,
    writeSeq: ctx.telemetry?.writeIndex,
    seqState: ctx.seqState,
    turnEndCascadeSettleStart: ctx.turnEndCascadeSettleStart,
    fileContent: run.fileContent,
    wordIndex: ctx.wordIndex,
    onWordIndexUpdated: ctx.onWordIndexUpdated,
  })
    .then((cascade) => ({ ...cascade, origin: cascadeOrigin }))
    .catch((cause: unknown): CascadeRun => {
      dbg(`cascade compute failed for ${filePath}: ${String(cause)}`);
      return failedCascade(filePath, cascadeOrigin);
    });
}

function inlineBlockerFields(dispatchResult: DispatchResult, filePath: string) {
  if (!dispatchResult.hasBlockers) {
    return {
      inlineBlockerSummary: undefined,
      inlineBlockerSources: undefined,
      inlineBlockerLines: undefined,
      inlineBlockerDiagnostics: undefined,
    };
  }
  return {
    inlineBlockerSummary: dispatchResult.blockerOutput.trim() || undefined,
    inlineBlockerSources: blockerSources(dispatchResult.blockers),
    inlineBlockerLines: dispatchResult.blockers
      .filter((d) => normalizeEphemeralMapKey(d.filePath) === normalizeEphemeralMapKey(filePath))
      .map((d) => d.line)
      .filter((line): line is number => isFiniteNumber(line)),
    inlineBlockerDiagnostics: dispatchResult.blockers,
  };
}

function postMutationFor(run: PipelineRun, autofix: AutofixResult): PipelineResult["postMutation"] {
  const { ctx, fileContent } = run;
  if (!autofixedTarget(ctx, autofix) || fileContent === undefined) return undefined;
  return { filePath: path.resolve(ctx.filePath), content: fileContent, source: "autofix" };
}

interface DispatchReport {
  dispatchResult: DispatchResult;
  output: string;
  cascadePromise: Promise<CascadeRun> | undefined;
  actionableWarnings: ActionableWarningRecord[];
  codeQualityWarnings: CodeQualityWarningRecord[];
}

async function lintPipelinePhase(
  run: PipelineRun,
  format: FormatOutcome,
  autofix: AutofixResult,
): Promise<DispatchReport> {
  const { cwd } = run.ctx;
  const { dispatchResult, integration } = await dispatchLintForFile(run);
  const actionableRecords = await mapBounded(
    dispatchResult.warnings,
    FS_FAN_OUT_LIMIT,
    (diagnostic) => recordFromDispatchDiagnosticAsync(diagnostic, cwd),
  );
  const actionableWarnings = actionableRecords.filter(
    (warning): warning is ActionableWarningRecord => Boolean(warning),
  );
  const codeQualityRecords = await mapBounded(
    dispatchResult.warnings,
    FS_FAN_OUT_LIMIT,
    (diagnostic) => recordFromCodeQualityDiagnosticAsync(diagnostic, cwd),
  );
  const codeQualityWarnings = codeQualityRecords.filter(
    (warning): warning is CodeQualityWarningRecord => Boolean(warning),
  );
  logShownDiagnostics(run.ctx, dispatchResult);
  if (autofix.fixedCount > 0) getDiagnosticTracker().trackAutoFixed(autofix.fixedCount);
  if (dispatchResult.resolvedCount > 0) {
    getDiagnosticTracker().trackAgentFixed(dispatchResult.resolvedCount);
  }
  const output = await composePipelineOutput(run, dispatchResult, format, autofix);
  run.phase.end("dispatch_lint", {
    hasOutput: !!dispatchResult.output,
    diagnosticCount: dispatchResult.diagnostics.length,
  });
  const cascadePromise = startCascade(
    run,
    integration.computeCascadeForFile,
    dispatchResult.hasBlockers,
  );
  return { dispatchResult, output, cascadePromise, actionableWarnings, codeQualityWarnings };
}

export async function runPipeline(
  ctx: PipelineContext,
  deps: PipelineDeps,
): Promise<PipelineResult> {
  const { filePath, cwd, toolName } = ctx;
  const phase = createPhaseTracker(toolName, filePath);
  const pipelineStart = Date.now();
  clearGraphCache();
  phase.start("total");

  phase.start("read_file");
  const run: PipelineRun = {
    ctx,
    deps,
    phase,
    piChangedFiles: new Set<string>(),
    fileContent: await readFileContent(filePath),
  };
  phase.end("read_file");

  const format = await formatPipelinePhase(run);
  const autofix = await autofixPipelinePhase(run);
  const analyzedContentHash = await advisoryFileHashAsync(filePath);
  await lspSyncPipelinePhase(run);
  const report = await lintPipelinePhase(run, format, autofix);
  const { dispatchResult } = report;
  const hasBlockers = dispatchResult.hasBlockers;

  const elapsed = Date.now() - pipelineStart;
  const output = report.output || buildAllClearOutput(dispatchResult, elapsed, filePath);
  phase.end("total", { hasOutput: !!output });

  const fileModified = format.formatChanged || autofix.fixedCount > 0;
  const changedFiles = [...run.piChangedFiles];
  emitLensAnalysisComplete({
    cwd,
    filePath,
    toolName,
    ...telemetryDefaults(ctx),
    diagnostics: dispatchResult.diagnostics,
    blockers: dispatchResult.blockers,
    warnings: dispatchResult.warnings,
    fixed: dispatchResult.fixed,
    resolvedCount: dispatchResult.resolvedCount,
    hasBlockers,
    fileModified,
    changedFiles,
    durationMs: elapsed,
  });

  return {
    output,
    hasBlockers,
    cascadePromise: report.cascadePromise,
    isError: false,
    fileModified,
    changedFiles,
    ...inlineBlockerFields(dispatchResult, filePath),
    analyzedContentHash,
    actionableWarnings: report.actionableWarnings,
    codeQualityWarnings: report.codeQualityWarnings,
    diagnostics: dispatchResult.diagnostics,
    formattersUsed: format.formattersUsed,
    fixedCount: autofix.fixedCount,
    autofixTools: autofix.autofixTools,
    postMutation: postMutationFor(run, autofix),
  };
}
