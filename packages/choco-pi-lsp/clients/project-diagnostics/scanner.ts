import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import {
  createDispatchContext,
  loadDispatchProjectConfig,
  loadDispatchFileInputs,
} from "../dispatch/dispatcher.ts";
import { evaluateRules } from "../dispatch/fact-rule-runner.ts";
import { runProviders } from "../dispatch/fact-runner.ts";
import { FactStore } from "../dispatch/fact-store.ts";
import {
  canHandle as astGrepCanHandle,
  getLang as astGrepGetLang,
  evaluateAstGrepRules,
  loadSg,
} from "../dispatch/runners/ast-grep-napi.ts";
import type { Diagnostic } from "../dispatch/types.ts";
import { isTestFile } from "../file-utils.ts";
import { isAtOrAboveHomeDir } from "../path-utils.ts";
import { getProjectDiagnosticsScannerMaxFiles } from "../project-scale.ts";
import { captureReviewGraphStructuralIr } from "../review-graph/builder.ts";
import {
  publishReviewGraphFileIr,
  reviewGraphIrContentHash,
} from "../review-graph/shared-extraction-ir.ts";
import {
  collectSourceFilesWithBudgetAsync,
  type SourceCollectionResult,
} from "../source-filter.ts";
import { logTreeSitter, logTreeSitterCacheStats } from "../tree-sitter-logger.ts";
import {
  queriesForLanguage,
  queryLoader,
  type TreeSitterQuery,
} from "../tree-sitter-query-loader.ts";
import type { StructuralMatch } from "../tree-sitter/shared.ts";
import {
  EXT_TO_LANG,
  getSharedTreeSitterClient,
  isTreeSitterWasmAborted,
} from "../tree-sitter-shared.ts";
import { PROJECT_DIAGNOSTICS_CACHE_VERSION, saveProjectDiagnosticsSnapshotAsync } from "./cache.ts";
import type {
  ProjectDiagnostic,
  ProjectDiagnosticsScanOptions,
  ProjectDiagnosticsSnapshot,
} from "./types.ts";
import "../dispatch/integration.ts";

const AST_GREP_MAX_FILE_BYTES = 1024 * 1024;
const AST_GREP_SCAN_MAX_MATCHES_PER_RULE = 25;
const AST_GREP_SCAN_MAX_DIAGNOSTICS_PER_FILE = 100;
const FACT_RULE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
interface TreeSitterLanguageByExtension {
  [extension: string]: string;
}

export const TREE_SITTER_EXT_TO_LANG: TreeSitterLanguageByExtension = {
  ...EXT_TO_LANG,
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
};

function normalizeSeverity(severity: string | undefined): ProjectDiagnostic["severity"] {
  if (severity === "error" || severity === "warning" || severity === "hint") {
    return severity;
  }
  return severity === "info" ? "info" : "warning";
}

function normalizeSemantic(diagnostic: Diagnostic): ProjectDiagnostic["semantic"] {
  if (diagnostic.semantic === "blocking") return "blocking";
  if (diagnostic.semantic === "warning") return "warning";
  return "none";
}

function fromDispatchDiagnostic(diagnostic: Diagnostic, runner: string): ProjectDiagnostic {
  return {
    filePath: path.resolve(diagnostic.filePath),
    line: diagnostic.line,
    column: diagnostic.column,
    severity: normalizeSeverity(diagnostic.severity),
    semantic: normalizeSemantic(diagnostic),
    tool: diagnostic.tool,
    runner,
    rule: diagnostic.rule,
    code: diagnostic.code,
    message: diagnostic.message,
    source: "project-scan",
  };
}

interface FileMajorScan {
  treeSitter: ProjectDiagnostic[];
  factRules: ProjectDiagnostic[];
  astGrep: ProjectDiagnostic[];
  filesScanned: number;
  wasmAborted: boolean;
}

type AstGrepLanguage = NonNullable<ReturnType<typeof astGrepGetLang>>;

type GraphIrCapture = Awaited<ReturnType<typeof captureReviewGraphStructuralIr>>;

type SharedTreeSitterClient = NonNullable<ReturnType<typeof getSharedTreeSitterClient>>;

interface ProjectScanSession {
  cwd: string;
  signal: AbortSignal | undefined;
  client: SharedTreeSitterClient | undefined;
  queryMap: Awaited<ReturnType<typeof queryLoader.loadQueries>> | undefined;
  facts: FactStore;
  pi: { getFlag: () => undefined };
  sgModule: Awaited<ReturnType<typeof loadSg>>;
  treeSitter: ProjectDiagnostic[];
  factRules: ProjectDiagnostic[];
  astGrep: ProjectDiagnostic[];
  phaseOneFilesScanned: number;
  astGrepFilesScanned: number;
  astGrepDurationMs: number;
  filesScanned: number;
  wasmAborted: boolean;
}

interface FileScanPlan {
  langId: string | undefined;
  factEligible: boolean;
  astGrepLang: AstGrepLanguage | undefined;
}

type FileExtraction = { stopped: true } | { stopped: false; graphIr: GraphIrCapture | undefined };

const STOPPED: FileExtraction = { stopped: true };

async function createScanSession(
  cwd: string,
  fileCount: number,
  signal: AbortSignal | undefined,
): Promise<ProjectScanSession> {
  const client = getSharedTreeSitterClient() ?? undefined;
  client?.ensureTreeCacheCapacity(fileCount);
  const treeSitterReady = !!client && (await client.isAvailableAsync()) && (await client.init());
  const queryMap = treeSitterReady ? await queryLoader.loadQueries(cwd) : undefined;
  const facts = new FactStore();
  const sgModule = await loadSg();
  return {
    cwd,
    signal,
    client,
    queryMap,
    facts,
    pi: { getFlag: () => undefined },
    sgModule,
    treeSitter: [],
    factRules: [],
    astGrep: [],
    phaseOneFilesScanned: 0,
    astGrepFilesScanned: 0,
    astGrepDurationMs: 0,
    filesScanned: 0,
    wasmAborted: isTreeSitterWasmAborted(),
  };
}

function noteWasmAbort(session: ProjectScanSession): boolean {
  if (!isTreeSitterWasmAborted()) return false;
  session.wasmAborted = true;
  return true;
}

function treeSitterDiagnostic(
  filePath: string,
  query: TreeSitterQuery,
  match: StructuralMatch,
): ProjectDiagnostic {
  return {
    filePath,
    line: match.line ?? 1,
    column: match.column,
    severity: query.severity === "error" ? "error" : query.severity,
    semantic:
      query.inline_tier === "blocking" || query.severity === "error" ? "blocking" : "warning",
    tool: "tree-sitter",
    runner: "tree-sitter",
    rule: query.id,
    message: query.message,
    source: "project-scan",
  };
}

async function scanTreeSitterFile(
  session: ProjectScanSession,
  filePath: string,
  langId: string | undefined,
  content: string | null,
): Promise<void> {
  const { queryMap, client } = session;
  if (!queryMap || !langId || !client || content === null) return;
  const queries = queriesForLanguage(queryMap, langId);
  try {
    const found = await client.runQueriesOnFile(
      queries,
      filePath,
      langId,
      { maxResults: 50 },
      content,
    );
    for (const { queryDef, match } of found) {
      session.treeSitter.push(treeSitterDiagnostic(filePath, queryDef, match));
    }
  } catch {}
}

async function scanFactRulesFile(
  session: ProjectScanSession,
  filePath: string,
  content: string | null,
): Promise<void> {
  const { facts } = session;
  facts.clearFileFactsFor(filePath);
  facts.setFileFact(filePath, "file.content", content);
  await loadDispatchProjectConfig(filePath, session.cwd);
  const inputs = await loadDispatchFileInputs(filePath, session.cwd);
  const ctx = createDispatchContext(session.pi, facts, {
    ...inputs,
    blockingOnly: false,
  });
  try {
    await runProviders(ctx);
    for (const diagnostic of evaluateRules(ctx)) {
      session.factRules.push(fromDispatchDiagnostic(diagnostic, "fact-rules"));
    }
  } catch {}
}

async function scanAstGrepFile(
  session: ProjectScanSession,
  filePath: string,
  content: string,
  lang: AstGrepLanguage,
): Promise<void> {
  const startedAt = Date.now();
  try {
    const rootNode = lang.parse(content).root();
    const fileDiagnostics = await evaluateAstGrepRules(filePath, rootNode, session.cwd, "jsts", {
      maxMatchesPerRule: AST_GREP_SCAN_MAX_MATCHES_PER_RULE,
      maxTotalDiagnostics: AST_GREP_SCAN_MAX_DIAGNOSTICS_PER_FILE,
    });
    if (session.signal?.aborted) return;
    for (const diagnostic of fileDiagnostics) {
      session.astGrep.push(fromDispatchDiagnostic(diagnostic, "ast-grep-napi"));
    }
  } catch {
  } finally {
    session.astGrepFilesScanned++;
    session.astGrepDurationMs += Date.now() - startedAt;
  }
}

async function astGrepLanguageFor(
  session: ProjectScanSession,
  filePath: string,
): Promise<AstGrepLanguage | undefined> {
  const { sgModule } = session;
  if (!sgModule || !astGrepCanHandle(filePath)) return undefined;
  try {
    if ((await stat(filePath)).size <= AST_GREP_MAX_FILE_BYTES) {
      return astGrepGetLang(filePath, sgModule) ?? undefined;
    }
  } catch {}
  return undefined;
}

async function planFileScan(
  session: ProjectScanSession,
  filePath: string,
): Promise<FileScanPlan | undefined> {
  if (isTestFile(filePath)) return undefined;
  const ext = path.extname(filePath);
  const plan: FileScanPlan = {
    langId: TREE_SITTER_EXT_TO_LANG[ext],
    factEligible: FACT_RULE_EXTENSIONS.has(ext),
    astGrepLang: await astGrepLanguageFor(session, filePath),
  };
  if (!plan.langId && !plan.factEligible && !plan.astGrepLang) return undefined;
  return plan;
}

async function readScanContent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return null;
  }
}

async function captureGraphIr(
  session: ProjectScanSession,
  filePath: string,
  content: string,
): Promise<GraphIrCapture> {
  try {
    return await captureReviewGraphStructuralIr(filePath, session.cwd, content, session.facts);
  } catch {
    return { complete: false };
  }
}

async function extractFile(
  session: ProjectScanSession,
  filePath: string,
  plan: FileScanPlan,
  content: string | null,
): Promise<FileExtraction> {
  await scanTreeSitterFile(session, filePath, plan.langId, content);
  if (noteWasmAbort(session)) return STOPPED;
  if (plan.factEligible) {
    await scanFactRulesFile(session, filePath, content);
    if (noteWasmAbort(session)) return STOPPED;
  }
  if (content === null) return { stopped: false, graphIr: undefined };
  const graphIr = await captureGraphIr(session, filePath, content);
  if (noteWasmAbort(session)) return STOPPED;
  return { stopped: false, graphIr };
}

function publishGraphIr(
  session: ProjectScanSession,
  filePath: string,
  content: string | null,
  graphIr: GraphIrCapture | undefined,
): void {
  if (content === null || !graphIr?.complete || !graphIr.structural) return;
  publishReviewGraphFileIr(session.cwd, {
    filePath,
    contentHash: reviewGraphIrContentHash(content),
    ...graphIr,
  });
}

async function scanPlannedFile(
  session: ProjectScanSession,
  filePath: string,
  plan: FileScanPlan,
  content: string | null,
): Promise<boolean> {
  try {
    const extraction = await extractFile(session, filePath, plan, content);
    if (extraction.stopped) return false;
    if (session.signal?.aborted) {
      session.astGrep.length = 0;
      return false;
    }
    if (plan.astGrepLang && content !== null) {
      await scanAstGrepFile(session, filePath, content, plan.astGrepLang);
    }
    if (session.signal?.aborted) return false;
    publishGraphIr(session, filePath, content, extraction.graphIr);
    session.filesScanned++;
    return true;
  } finally {
    session.facts.clearFileFactsFor(filePath);
  }
}

async function scanAllFiles(session: ProjectScanSession, files: string[]): Promise<void> {
  for (const filePath of files) {
    if (session.signal?.aborted || isTreeSitterWasmAborted()) {
      session.wasmAborted ||= isTreeSitterWasmAborted();
      break;
    }
    const plan = await planFileScan(session, filePath);
    if (!plan) continue;
    if (plan.langId || plan.factEligible) session.phaseOneFilesScanned++;
    const content = await readScanContent(filePath);
    if (!(await scanPlannedFile(session, filePath, plan, content))) break;
  }
  if (session.wasmAborted) {
    session.astGrep.length = 0;
  }
}

function fileMajorScanResult(session: ProjectScanSession): FileMajorScan {
  return {
    treeSitter: session.treeSitter,
    factRules: session.factRules,
    astGrep: session.astGrep,
    filesScanned: session.filesScanned,
    wasmAborted: session.wasmAborted,
  };
}

async function scanFileMajorRules(
  cwd: string,
  files: string[],
  signal?: AbortSignal,
): Promise<FileMajorScan> {
  const session = await createScanSession(cwd, files.length, signal);
  const { client } = session;
  const scan = (): Promise<void> => scanAllFiles(session, files);
  if (!client) {
    await scan();
    return fileMajorScanResult(session);
  }

  const startedAt = Date.now();
  await client.withParseCacheMeasurement(scan, (stats) => {
    logTreeSitterCacheStats({
      scope: "project_diagnostics_scan",
      filePath: cwd,
      fileCount: session.phaseOneFilesScanned,
      durationMs: Date.now() - startedAt - session.astGrepDurationMs,
      stats,
    });
  });
  await client.withParseCacheMeasurement(
    async () => {},
    (stats) => {
      logTreeSitterCacheStats({
        scope: "project_diagnostics_ast_grep_scan",
        filePath: cwd,
        fileCount: session.astGrepFilesScanned,
        durationMs: session.astGrepDurationMs,
        stats,
      });
    },
  );
  return fileMajorScanResult(session);
}

function unsafeRootSnapshot(
  cwd: string,
  options: ProjectDiagnosticsScanOptions,
): ProjectDiagnosticsSnapshot {
  return {
    version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
    cwd,
    tier: options.tier,
    scannedAt: new Date().toISOString(),
    diagnostics: [],
    filesScanned: 0,
    runners: [],
    unsafeRoot: true,
  };
}

function collectScanFiles(
  cwd: string,
  options: ProjectDiagnosticsScanOptions,
): Promise<SourceCollectionResult> | SourceCollectionResult {
  const maxFiles = Math.max(1, options.maxFiles ?? getProjectDiagnosticsScannerMaxFiles(cwd));
  if (options.files) {
    return { files: options.files.slice(0, maxFiles), entryBudgetExceeded: false };
  }
  return collectSourceFilesWithBudgetAsync(cwd, {
    maxFiles,
    maxScanEntries: options.maxScanEntries,
    includeGenerated: options.includeGenerated === true,
  });
}

interface ScanRunOutcome {
  diagnostics: ProjectDiagnostic[];
  runners: string[];
  filesScanned: number;
  wasmAborted: boolean;
}

async function runProjectScan(
  cwd: string,
  files: string[],
  signal: AbortSignal | undefined,
): Promise<ScanRunOutcome> {
  const outcome: ScanRunOutcome = {
    diagnostics: [],
    runners: [],
    filesScanned: files.length,
    wasmAborted: false,
  };
  if (signal?.aborted) return outcome;
  const scanned = await scanFileMajorRules(cwd, files, signal);
  outcome.diagnostics.push(...scanned.treeSitter, ...scanned.factRules);
  outcome.runners.push("tree-sitter", "fact-rules");
  outcome.wasmAborted = scanned.wasmAborted;
  if (outcome.wasmAborted) outcome.filesScanned = scanned.filesScanned;
  if (!signal?.aborted && !outcome.wasmAborted) {
    outcome.diagnostics.push(...scanned.astGrep);
    outcome.runners.push("ast-grep-napi");
  }
  return outcome;
}

function applyCollectionStats(
  snapshot: ProjectDiagnosticsSnapshot,
  collected: SourceCollectionResult,
): void {
  if (collected.entryBudgetExceeded) snapshot.scanTruncated = true;
  if (collected.generatedOrArtifactSkips) {
    snapshot.generatedFileSkips = collected.generatedOrArtifactSkips;
  }
  if (collected.generatedNameOnlySkips) {
    snapshot.generatedNameOnlySkips = collected.generatedNameOnlySkips;
  }
  if (collected.generatedDirSkips) {
    snapshot.generatedDirSkips = collected.generatedDirSkips;
  }
}

function markWasmAborted(
  snapshot: ProjectDiagnosticsSnapshot,
  cwd: string,
  filesScanned: number,
  totalFiles: number,
): void {
  snapshot.scanTruncated = true;
  snapshot.treeSitterStatus = "wasm_aborted_restart_required";
  logTreeSitter({
    phase: "runner_skip",
    filePath: cwd,
    status: "aborted",
    reason: "wasm_aborted_mid_scan",
    metadata: {
      scope: "project_diagnostics_scan",
      filesScanned,
      totalFiles,
      abortPoint: filesScanned + 1,
    },
  });
}

export async function scanProjectDiagnostics(
  options: ProjectDiagnosticsScanOptions,
): Promise<ProjectDiagnosticsSnapshot> {
  const cwd = path.resolve(options.cwd);
  const { signal } = options;
  if (!options.files && isAtOrAboveHomeDir(cwd, options.homeDir)) {
    return unsafeRootSnapshot(cwd, options);
  }
  const collected = await collectScanFiles(cwd, options);
  const files = collected.files;
  const scan = await runProjectScan(cwd, files, signal);
  const snapshot: ProjectDiagnosticsSnapshot = {
    version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
    cwd,
    tier: options.tier,
    scannedAt: new Date().toISOString(),
    diagnostics: scan.diagnostics,
    filesScanned: scan.filesScanned,
    runners: scan.runners,
  };
  applyCollectionStats(snapshot, collected);
  if (scan.wasmAborted) markWasmAborted(snapshot, cwd, scan.filesScanned, files.length);
  if (signal?.aborted || options.files || scan.wasmAborted) return snapshot;
  await saveProjectDiagnosticsSnapshotAsync(cwd, snapshot);
  return snapshot;
}
