import { type RuntimeValue, isRuntimeNumber, isRuntimeString } from "./runtime-values.ts";

import * as fs from "node:fs";
import * as path from "node:path";
import { arr, num, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { loadProjectIgnoreMatcher, type ProjectIgnoreMatcher } from "../clients/file-utils.ts";
import { isExcludedDirName } from "../clients/excluded-dirs.ts";
import {
  getLSPService,
  groupFilesByPrimaryServer,
  runPerServerGroups,
} from "../clients/lsp/index.ts";
import {
  buildScopeKey,
  createWorkspaceDiagnosticsCacheContextAsync,
  type WorkspaceDiagnosticsCacheContextAsync,
} from "../clients/lsp/workspace-diagnostics-cache.ts";
import {
  diagnosticServerId,
  getServersForFileWithConfig,
  primaryServerId,
} from "../clients/lsp/config.ts";
import { combineAbortSignals, withDeadline } from "../clients/deadline-utils.ts";
import {
  applyAuxiliarySuppressions,
  retagAuxiliaryDiagnosticsAsync,
} from "../clients/dispatch/auxiliary-lsp.ts";
import { detectFileRole } from "../clients/file-role.ts";
import type { LSPDiagnostic } from "../clients/lsp/client.ts";
import {
  hashDiagnosticContent,
  touchCompletedConfirmationPolicy,
  touchCoverageGap,
  type DiagnosticBinding,
  type TouchFileResult,
} from "../clients/lsp/diagnostic-binding.ts";
import { classifyCascadeWaitTier } from "../clients/lsp/wait-policy/index.ts";
import { attemptTsserverSyncDiagnostics } from "../clients/lsp/tsserver-sync.ts";
import { convertLspDiagnostics } from "../clients/dispatch/utils/lsp-diagnostics.ts";
import { demoteInferredProjectDiagnostics } from "../clients/lsp/inferred-project.ts";
import { isBlocking, reconcileScanDiagnostics } from "../clients/widget-state.ts";
import { baseName, compactRenderResult } from "./render-compact.ts";
import { makeProgressReporter, scanningSummaryLine } from "./scan-progress.ts";
import { isWarmAttached, tryWarmAttachedDiagnostics } from "../clients/warm-attach.ts";

interface LanguageExtensions {
  [language: string]: string[];
}

const LANG_EXTENSIONS: LanguageExtensions = {
  ".ts": [".ts", ".tsx", ".mts", ".cts"],
  ".tsx": [".ts", ".tsx", ".mts", ".cts"],
  ".js": [".js", ".jsx", ".mjs", ".cjs"],
  ".py": [".py", ".pyi"],
  ".rs": [".rs"],
  ".go": [".go"],
  ".rb": [".rb", ".rake", ".gemspec"],
  ".java": [".java"],
  ".kt": [".kt", ".kts"],
  ".swift": [".swift"],
  ".cs": [".cs"],
  ".cpp": [".cpp", ".cc", ".cxx", ".hpp", ".hxx"],
  ".c": [".c", ".h"],
  ".zig": [".zig", ".zon"],
  ".hs": [".hs", ".lhs"],
  ".ex": [".ex", ".exs"],
  ".gleam": [".gleam"],
  ".tf": [".tf", ".tfvars"],
  ".nix": [".nix"],
  ".sh": [".sh", ".bash", ".zsh"],
  ".php": [".php"],
  ".lua": [".lua"],
  ".dart": [".dart"],
  ".vue": [".vue"],
  ".svelte": [".svelte"],
  ".css": [".css", ".scss", ".less"],
  ".html": [".html", ".htm"],
  ".json": [".json", ".jsonc"],
  ".yaml": [".yaml", ".yml"],
  ".toml": [".toml"],
  ".prisma": [".prisma"],
};

const MAX_FILES = 100;
const MAX_BATCH_FILES = 100;
const MAX_DIAGNOSTICS = 200;
const DEFAULT_BATCH_CONCURRENCY = 8;
const MAX_BATCH_CONCURRENCY = 16;
const DEFAULT_BATCH_FILE_DEADLINE_MS = 15_000;

interface SeverityNames {
  [severity: number]: string;
}

const SEVERITY_NAMES: SeverityNames = {
  1: "error",
  2: "warning",
  3: "information",
  4: "hint",
};

type LspHealthLike = {
  health?: string;
  serverCountAttempted?: number;
  serverCountReady?: number;
  candidateServerIds?: string[];
  mergedCount?: number;
};

type BatchOptions = {
  concurrency: number;
  waitMs?: number;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
  nextWriteIndex?: () => number;
  serverScope?: "primary" | "all";
  cwd?: string;
  onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => Promise<void>;
};

type FileDiag = {
  file: string;
  line?: number;
  character?: number;
  severity: number;
  message: string;
  source?: string;
  serverId?: string;
  code?: string | number;
};

type FileDiagnosticResult = {
  file: string;
  diagnostics: FileDiag[];
  outcome?: BatchFileOutcome;
  unavailable?: string;
  error?: string;
  inconclusiveReason?: string;
  confirmation?: "clean" | "unconfirmed";
  timedOut?: boolean;
  primaryServerId?: string;
};

type BatchFileOutcome =
  | "clean"
  | "findings"
  | "unsupported"
  | "unavailable"
  | "failed"
  | "inconclusive";

function batchFileDeadlineMs(): number {
  const raw = Number(process.env.CHOCO_PI_LSP_LSP_BATCH_FILE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BATCH_FILE_DEADLINE_MS;
}

function lspUnavailableMessage(
  filePath: string,
  health: LspHealthLike | undefined,
): string | undefined {
  if (!health || !(health.health ?? "").startsWith("no_clients")) {
    return undefined;
  }
  const candidates = health.candidateServerIds?.length
    ? ` candidates=${health.candidateServerIds.join(",")}`
    : "";
  const reason =
    (health.serverCountAttempted ?? 0) === 0
      ? "no LSP server configured"
      : "no LSP client is currently ready";
  const stale =
    (health.mergedCount ?? 0) > 0
      ? " Showing stale last-known diagnostics below."
      : " No diagnostics were collected.";
  return `LSP unavailable for ${filePath}: ${reason}; ready=${health.serverCountReady ?? 0}/${health.serverCountAttempted ?? 0}.${candidates}.${stale}`;
}

function boundedPositiveInt(
  value: RuntimeValue,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = isRuntimeNumber(value) ? Math.floor(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

async function mapWithConcurrency<R>(
  items: string[],
  concurrency: number,
  mapper: (item: string, index: number) => Promise<R>,
  lspService: NonNullable<ReturnType<typeof getLSPService>> | undefined,
  signal?: AbortSignal,
  onProgress?: (completed: number, total: number) => void,
): Promise<R[]> {
  const results: R[] = [];
  let completed = 0;
  const pendingIndices = new Map<string, number[]>();
  items.forEach((item, index) => {
    const queue = pendingIndices.get(item);
    if (queue) queue.push(index);
    else pendingIndices.set(item, [index]);
  });
  const groups = groupFilesByPrimaryServer(items);
  await runPerServerGroups(
    groups,
    concurrency,
    async (group) => {
      if (signal?.aborted) return;
      const first = group.files[0];
      if (first && lspService && !isWarmAttached() && lspService.ensureWarmForSweep) {
        await lspService.ensureWarmForSweep(first, { signal });
        if (signal?.aborted) return;
      }
      for (const item of group.files) {
        if (signal?.aborted) return;
        const index = pendingIndices.get(item)!.shift()!;
        results[index] = await mapper(item, index);
        completed += 1;
        onProgress?.(completed, items.length);
      }
    },
    signal,
  );
  return results;
}

async function loadWalkIgnoreMatcher(root: string): Promise<ProjectIgnoreMatcher | undefined> {
  try {
    const matcher = await loadProjectIgnoreMatcher(root);
    await matcher.loadPathChain(root);
    return matcher;
  } catch {
    return undefined;
  }
}

async function collectFiles(
  dir: string,
  extensions: string[],
  maxFiles: number,
  ignoreMatcher?: ProjectIgnoreMatcher,
): Promise<string[]> {
  const files: string[] = [];
  const isIgnored = (fullPath: string, isDir: boolean): boolean =>
    ignoreMatcher?.isIgnored(fullPath, isDir) === true;
  async function walk(current: string): Promise<void> {
    if (files.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    await ignoreMatcher?.loadDirectory(current);
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!isExcludedDirName(entry.name) && !isIgnored(full, true)) await walk(full);
      } else if (entry.isFile() && extensions.includes(path.extname(full))) {
        if (isIgnored(full, false)) continue;
        files.push(full);
      }
    }
  }
  await walk(dir);
  return files;
}

type LspServiceHandle = NonNullable<ReturnType<typeof getLSPService>>;

type ServerScope = "primary" | "all";

type FileConfirmation = "clean" | "unconfirmed" | undefined;

interface LspDiagnosticsRenderDetails {
  lspDisabled?: boolean;
  mode?: string;
  phase?: string;
  completed?: number;
  total?: number;
  filePath?: string;
  diagnostics?: unknown[];
  totalDiagnostics?: number;
  filesChecked?: number;
  filesScanned?: number;
  cleanFiles?: number;
  unconfirmedFiles?: number;
  timedOutFiles?: number;
  outcomeCounts?: Record<string, number>;
  incompleteFiles?: number;
  unconfirmed?: boolean;
  timedOut?: boolean;
}

function renderScope(details: LspDiagnosticsRenderDetails | undefined, target: string): string {
  const files = details?.filesChecked ?? details?.filesScanned;
  if (isRuntimeNumber(files) && files > 1) return ` across ${files} files`;
  return target ? ` ${target}` : "";
}

function notConfirmedOutcomes(outcomeCounts: Record<string, number> | undefined): number {
  if (!outcomeCounts) return 0;
  return (
    (outcomeCounts.inconclusive ?? 0) +
    (outcomeCounts.unavailable ?? 0) +
    (outcomeCounts.unsupported ?? 0) +
    (outcomeCounts.failed ?? 0)
  );
}

function unconfirmedFilesSummary(
  details: LspDiagnosticsRenderDetails | undefined,
  head: string,
  counted: string,
): string {
  const timedOutFiles = details?.timedOutFiles ?? 0;
  const suffix = timedOutFiles > 0 ? ` (${timedOutFiles} timed out)` : "";
  return `${head}${counted} · ${details?.cleanFiles ?? 0} clean · ${details?.unconfirmedFiles ?? 0} unconfirmed${suffix}`;
}

function emptyUnconfirmedSummary(details: LspDiagnosticsRenderDetails | undefined, head: string) {
  return details?.timedOut
    ? `${head}timed out (result may be incomplete)`
    : `${head}unconfirmed (server cannot confirm clean)`;
}

function confirmationCaveat(
  details: LspDiagnosticsRenderDetails | undefined,
  head: string,
  counted: string,
): string | undefined {
  if ((details?.unconfirmedFiles ?? 0) > 0) return unconfirmedFilesSummary(details, head, counted);
  const notConfirmed = notConfirmedOutcomes(details?.outcomeCounts);
  if (notConfirmed > 0) return `${head}${counted} · ${notConfirmed} checks not confirmed`;
  if ((details?.incompleteFiles ?? 0) > 0) {
    return `${head}incomplete (${details?.incompleteFiles} files not confirmed)`;
  }
  return undefined;
}

function lspDiagnosticsSummary(details: LspDiagnosticsRenderDetails | undefined, scope: string) {
  const count = details?.totalDiagnostics ?? details?.diagnostics?.length ?? 0;
  const head = `lsp_diagnostics${scope} — `;
  const counted = `${count} ${count === 1 ? "diagnostic" : "diagnostics"}`;
  const caveat = confirmationCaveat(details, head, counted);
  if (caveat) return caveat;
  if (count === 0 && details?.unconfirmed) return emptyUnconfirmedSummary(details, head);
  return `${head}${counted}`;
}

const renderLspDiagnosticsResult = compactRenderResult<LspDiagnosticsRenderDetails>(
  ({ details, args, isError, text }) => {
    const scanning = scanningSummaryLine(details, text);
    if (scanning) return scanning;
    if (isError) {
      return `lsp_diagnostics — ${text.split("\n")[0] ?? "error"}`;
    }
    const target = baseName(details?.filePath ?? args.path) || "workspace";
    return lspDiagnosticsSummary(details, renderScope(details, target));
  },
);

const LspDiagnosticsParameterSchema = obj({
  path: opt(
    str({
      description: "File or directory to check.",
    }),
  ),
  paths: opt(
    arr(str(), {
      minItems: 1,
      maxItems: MAX_BATCH_FILES,
      description: "Explicit file batch; overrides path.",
    }),
  ),
  severity: opt(
    oneOf(["error", "warning", "information", "hint", "all"], {
      description: "Filter by severity level (default: all)",
    }),
  ),
  concurrency: opt(
    num({
      description: "Concurrent language-server groups; defaults to 8, maximum 16.",
    }),
  ),
  wait_ms: opt(
    num({
      description: "Per-file wait budget in milliseconds.",
    }),
  ),
  server_scope: opt(
    oneOf(["primary", "all"], {
      description: "Use the primary server only or all auxiliary scanners.",
    }),
  ),
});

type LspDiagnosticsParams = Static<typeof LspDiagnosticsParameterSchema>;

const LSP_DIAGNOSTICS_PARAMETERS = hostParams(LspDiagnosticsParameterSchema);

interface LspDiagnosticsRequest {
  path?: string;
  paths?: string[];
  severity: string;
  concurrency: number;
  waitMs: number | undefined;
  serverScope: ServerScope;
}

function readLspDiagnosticsRequest(params: LspDiagnosticsParams): LspDiagnosticsRequest {
  const waitMs = params.wait_ms;
  return {
    path: params.path,
    paths: params.paths,
    severity: params.severity ?? "all",
    concurrency: boundedPositiveInt(
      params.concurrency,
      DEFAULT_BATCH_CONCURRENCY,
      1,
      MAX_BATCH_CONCURRENCY,
    ),
    waitMs: waitMs !== undefined && waitMs >= 0 ? Math.floor(waitMs) : undefined,
    serverScope: params.server_scope === "primary" ? "primary" : "all",
  };
}

function lspDiagnosticsError(text: string, details: { mode?: string; filesChecked?: number } = {}) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
    details,
  };
}

function runRequestedBatch(
  paths: string[],
  cwd: string,
  severity: string,
  lspService: LspServiceHandle,
  options: BatchOptions,
) {
  if (paths.length > MAX_BATCH_FILES) {
    return lspDiagnosticsError(
      `paths accepts at most ${MAX_BATCH_FILES} files; received ${paths.length}.`,
      { mode: "batch", filesChecked: 0 },
    );
  }
  const rawPaths = paths.filter(
    (entry): entry is string => isRuntimeString(entry) && entry.trim().length > 0,
  );
  if (rawPaths.length !== paths.length) {
    return lspDiagnosticsError("paths must contain non-empty file paths.", {
      mode: "batch",
      filesChecked: 0,
    });
  }
  const absPaths = rawPaths.map((entry) =>
    path.normalize(path.isAbsolute(entry) ? entry : path.resolve(cwd, entry)),
  );
  return runBatchFileDiagnostics(absPaths, severity, lspService, options);
}

async function runRequestedPath(
  rawPath: string | undefined,
  severity: string,
  lspService: LspServiceHandle,
  options: BatchOptions & { cwd: string },
) {
  if (!rawPath || rawPath.trim().length === 0) {
    return lspDiagnosticsError("path or paths is required.");
  }
  const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(options.cwd, rawPath);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch {
    return lspDiagnosticsError(`Path not found: ${absPath}`);
  }
  if (stat.isDirectory()) {
    return runDirectoryDiagnostics(absPath, severity, lspService, options);
  }
  return runFileDiagnostics(
    absPath,
    severity,
    lspService,
    options.waitMs,
    options.nextWriteIndex,
    options.serverScope,
    options.cwd,
    options.onConfirmedNoBlockers,
  );
}

const LSP_DISABLED_TEXT =
  "LSP usage is currently disabled (/lsp off, --no-lsp, or lsp.enabled=false), so lsp_diagnostics did not run. Ask the user to run /lsp on to re-enable it.";

export function createLspDiagnosticsTool(
  nextWriteIndex?: () => number,
  onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => Promise<void>,
  getFlag?: (name: string) => boolean | string | undefined,
) {
  return {
    name: "lsp_diagnostics" as const,
    label: "Get LSP diagnostics",
    description: "Get language-server diagnostics for files or directories.",
    promptSnippet: "Check files or directories for language-server diagnostics.",
    renderResult: renderLspDiagnosticsResult,
    parameters: LSP_DIAGNOSTICS_PARAMETERS,
    async execute(
      _toolCallId: string,
      params: LspDiagnosticsParams,
      _signal: AbortSignal | undefined,
      onUpdate: RuntimeValue,
      ctx: { cwd?: string; signal?: AbortSignal },
    ) {
      if (getFlag?.("no-lsp")) {
        return {
          content: [{ type: "text" as const, text: LSP_DISABLED_TEXT }],
          details: { lspDisabled: true },
        };
      }
      const signal = combineAbortSignals(_signal, ctx.signal);
      const onProgress = makeProgressReporter(onUpdate, "Scanning LSP diagnostics");
      const request = readLspDiagnosticsRequest(params);
      const cwd = ctx.cwd ?? process.cwd();

      const lspService = getLSPService();
      if (!lspService) return lspDiagnosticsError("LSP service not available.");

      const options = {
        concurrency: request.concurrency,
        waitMs: request.waitMs,
        signal,
        onProgress,
        nextWriteIndex,
        serverScope: request.serverScope,
        cwd,
        onConfirmedNoBlockers,
      };
      if (Array.isArray(request.paths) && request.paths.length > 0) {
        return runRequestedBatch(request.paths, cwd, request.severity, lspService, options);
      }
      return runRequestedPath(request.path, request.severity, lspService, options);
    },
  };
}

type DiagnosticsCollectionResult = {
  diagnostics: LSPDiagnostic[];
  timedOut: boolean;
  confirmedByTouch: boolean;
  unconfirmedServerIds: readonly string[];
  content?: string;
  binding?: DiagnosticBinding;
};

async function collectWarmAttachedDiagnostics(
  absPath: string,
  content: string,
  waitMs: number | undefined,
  serverScope: ServerScope,
): Promise<DiagnosticsCollectionResult | undefined> {
  if (!isWarmAttached()) return undefined;
  const attached = await tryWarmAttachedDiagnostics(absPath, content, waitMs ?? 15_000, "sweep");
  if (!attached?.available) return undefined;
  const scopedDiagnostics =
    serverScope === "primary"
      ? attached.response.diagnostics.filter(
          (item) => diagnosticServerId(item) === primaryServerId(absPath),
        )
      : attached.response.diagnostics;
  const filtered = applyAuxiliarySuppressions(scopedDiagnostics, content, {
    fileRole: detectFileRole(absPath, content),
  });
  return {
    diagnostics: filtered,
    timedOut: false,
    confirmedByTouch:
      attached.response.confirmation !== undefined && primaryServerId(absPath) !== "typescript",
    unconfirmedServerIds: attached.response.unconfirmedServerIds ?? [],
    content,
  };
}

interface FileProbe {
  content?: string;
  touched?: TouchFileResult;
  usedTouch: boolean;
}

async function touchFileForDiagnostics(
  probe: FileProbe,
  absPath: string,
  content: string,
  lspService: LspServiceHandle,
  waitMs: number | undefined,
  serverScope: ServerScope,
): Promise<void> {
  probe.usedTouch = true;
  probe.touched = await lspService.touchFile(absPath, content, {
    diagnostics: "document",
    collectDiagnostics: true,
    maxClientWaitMs: waitMs,
    source: "lsp_diagnostics",
    clientScope: serverScope,
  });
}

async function settleFileProbe(
  probe: FileProbe,
  absPath: string,
  lspService: LspServiceHandle,
  waitMs: number | undefined,
): Promise<DiagnosticsCollectionResult> {
  const { content, touched, usedTouch } = probe;
  const diagnostics =
    usedTouch && touched !== undefined
      ? touched.diags
      : await lspService.getDiagnostics(absPath, waitMs !== undefined ? "document" : "full");
  const filtered =
    content !== undefined
      ? applyAuxiliarySuppressions(diagnostics, content, {
          fileRole: detectFileRole(absPath, content),
        })
      : diagnostics;
  return {
    diagnostics: filtered,
    timedOut: touched?.inconclusive === true,
    confirmedByTouch: usedTouch && touchCompletedConfirmationPolicy(touched),
    unconfirmedServerIds: usedTouch ? touchCoverageGap(touched) : [],
    content,
    binding: usedTouch ? touched?.binding : undefined,
  };
}

async function collectDiagnosticsForFile(
  absPath: string,
  lspService: LspServiceHandle,
  waitMs?: number,
  serverScope: ServerScope = "all",
): Promise<DiagnosticsCollectionResult> {
  const probe: FileProbe = { usedTouch: false };
  try {
    const content = await fs.promises.readFile(absPath, "utf-8");
    probe.content = content;
    const attached = await collectWarmAttachedDiagnostics(absPath, content, waitMs, serverScope);
    if (attached) return attached;
    await touchFileForDiagnostics(probe, absPath, content, lspService, waitMs, serverScope);
  } catch {}
  return settleFileProbe(probe, absPath, lspService, waitMs);
}

function diagnosticsToFileDiags(file: string, diagnostics: LSPDiagnostic[]): FileDiag[] {
  return diagnostics.map((d) => ({
    file,
    line: d.range?.start?.line,
    character: d.range?.start?.character,
    severity: d.severity,
    message: d.message,
    source: d.source,
    serverId: d.serverId,
    code: d.code,
  }));
}

async function classifyEmptyResult(
  file: string,
  lspService: NonNullable<ReturnType<typeof getLSPService>>,
): Promise<"clean" | "unconfirmed"> {
  try {
    const snapshots = await lspService.getCapabilitySnapshots(file);
    const tier = classifyCascadeWaitTier(lspService, file, snapshots);
    return tier === "tier3-silent" ? "unconfirmed" : "clean";
  } catch {
    return "clean";
  }
}

async function resolveEmptyResult(
  file: string,
  lspService: NonNullable<ReturnType<typeof getLSPService>>,
): Promise<{ confirmed: boolean; diagnostics: LSPDiagnostic[] }> {
  try {
    const snapshots = await lspService.getCapabilitySnapshots(file);
    const tier = classifyCascadeWaitTier(lspService, file, snapshots);
    if (tier !== "tier3-silent") {
      return { confirmed: true, diagnostics: [] };
    }
    const syncDiagnostics = await attemptTsserverSyncDiagnostics(file, lspService);
    if (syncDiagnostics === undefined) {
      return { confirmed: false, diagnostics: [] };
    }
    return { confirmed: true, diagnostics: syncDiagnostics };
  } catch {
    return { confirmed: true, diagnostics: [] };
  }
}

function canTrustTouchConfirmation(
  file: string,
  serverScope: "primary" | "all",
  confirmedByTouch: boolean,
): boolean {
  return confirmedByTouch && (serverScope === "primary" || primaryServerId(file) !== "typescript");
}

type LspReconcileVerdict = {
  confirmed: boolean;
  blocking: boolean;
};

function coveredSourcesForCheck(
  file: string,
  serverScope: "primary" | "all",
  unconfirmedServerIds: readonly string[],
): string[] {
  const unconfirmed = new Set(unconfirmedServerIds);
  const covered = new Set<string>();
  let servers: Array<{ id: string; role?: string }> = [];
  try {
    servers = getServersForFileWithConfig(file) ?? [];
  } catch {
    return [];
  }
  for (const server of servers) {
    const auxiliary = server.role === "auxiliary";
    if (auxiliary && serverScope === "primary") continue;
    if (unconfirmed.has(server.id)) continue;
    covered.add(auxiliary ? server.id : "lsp");
  }
  return [...covered];
}

function demoteInferredForFile(
  file: string,
  diagnostics: LSPDiagnostic[],
  cwd: string,
  lspService: NonNullable<ReturnType<typeof getLSPService>>,
): Promise<LSPDiagnostic[]> {
  return demoteInferredProjectDiagnostics(diagnostics, {
    filePath: file,
    cwd,
    service: lspService,
  });
}

export type ConfirmedNoBlockersInfo = {
  filePath: string;
  writeIndex?: number;
  coveredSources: string[];
  cwd: string;
};

async function reconcileWidgetFromLspResult(
  file: string,
  rawDiags: LSPDiagnostic[],
  confirmation: "clean" | "unconfirmed" | undefined,
  writeIndex: number | undefined,
  cwd: string,
  content: string | undefined,
  boundMismatch = false,
  observedAt?: number,
): Promise<LspReconcileVerdict> {
  const confirmed = (rawDiags.length > 0 || confirmation !== "unconfirmed") && !boundMismatch;
  if (!confirmed) return { confirmed: false, blocking: true };
  try {
    const diagnostics = convertLspDiagnostics(rawDiags, file, {
      scanOrigin: "lsp_diagnostics",
    });
    const retagged = await retagAuxiliaryDiagnosticsAsync(diagnostics, rawDiags, content ?? "", {
      cwd,
      fileRole: detectFileRole(file, content),
    });
    reconcileScanDiagnostics(file, retagged, true, writeIndex, observedAt);
    return { confirmed: true, blocking: retagged.some(isBlocking) };
  } catch {
    return { confirmed: false, blocking: true };
  }
}

interface FileCheck {
  file: string;
  severity: string;
  lspService: LspServiceHandle;
  serverScope: ServerScope;
  cwd: string;
  writeIndex: number | undefined;
  onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => Promise<void>;
}

interface ConfirmedFileDiagnostics {
  effectiveRawDiags: LSPDiagnostic[];
  confirmation: FileConfirmation;
  boundMismatch: boolean;
  coverageGapOnly: boolean;
}

function lspHealthFor(lspService: LspServiceHandle, file: string): LspHealthLike | undefined {
  return lspService.getDiagnosticsHealth?.(file);
}

function resolvedEmptyConfirmation(resolved: {
  confirmed: boolean;
  diagnostics: LSPDiagnostic[];
}): FileConfirmation {
  if (!resolved.confirmed) return "unconfirmed";
  return resolved.diagnostics.length === 0 ? "clean" : undefined;
}

async function initialConfirmation(
  check: FileCheck,
  collected: DiagnosticsCollectionResult,
): Promise<{ diagnostics: LSPDiagnostic[]; confirmation: FileConfirmation }> {
  const { file, severity, lspService } = check;
  const rawDiags = collected.diagnostics;
  const nothingAtSeverity = applySeverityFilter(rawDiags, severity).length === 0;
  if (collected.timedOut) {
    return { diagnostics: rawDiags, confirmation: nothingAtSeverity ? "unconfirmed" : undefined };
  }
  if (canTrustTouchConfirmation(file, check.serverScope, collected.confirmedByTouch)) {
    return { diagnostics: rawDiags, confirmation: nothingAtSeverity ? "clean" : undefined };
  }
  if (rawDiags.length === 0) {
    const resolved = await resolveEmptyResult(file, lspService);
    return { diagnostics: resolved.diagnostics, confirmation: resolvedEmptyConfirmation(resolved) };
  }
  if (nothingAtSeverity) {
    return { diagnostics: rawDiags, confirmation: await classifyEmptyResult(file, lspService) };
  }
  return { diagnostics: rawDiags, confirmation: undefined };
}

async function confirmCollectedDiagnostics(
  check: FileCheck,
  collected: DiagnosticsCollectionResult,
): Promise<ConfirmedFileDiagnostics> {
  const initial = await initialConfirmation(check, collected);
  let confirmation = initial.confirmation;
  const boundMismatch = collected.binding?.boundToCurrentDisk === false;
  if (boundMismatch) confirmation = "unconfirmed";
  const coverageGapOnly = collected.unconfirmedServerIds.length > 0 && confirmation === "clean";
  if (coverageGapOnly) confirmation = "unconfirmed";
  const effectiveRawDiags = await demoteInferredForFile(
    check.file,
    initial.diagnostics,
    check.cwd,
    check.lspService,
  );
  return { effectiveRawDiags, confirmation, boundMismatch, coverageGapOnly };
}

async function publishFileVerdict(
  check: FileCheck,
  collected: DiagnosticsCollectionResult,
  confirmed: ConfirmedFileDiagnostics,
): Promise<void> {
  const verdict = await reconcileWidgetFromLspResult(
    check.file,
    confirmed.effectiveRawDiags,
    confirmed.confirmation,
    check.writeIndex,
    check.cwd,
    collected.content,
    confirmed.boundMismatch,
  );
  if (!verdict.confirmed || verdict.blocking) return;
  await check.onConfirmedNoBlockers?.({
    filePath: check.file,
    writeIndex: check.writeIndex,
    coveredSources: coveredSourcesForCheck(
      check.file,
      check.serverScope,
      collected.unconfirmedServerIds,
    ),
    cwd: check.cwd,
  });
}

async function statCheckedFile(file: string): Promise<{ stat: fs.Stats } | { error: string }> {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return { error: `${file}: not a file` };
    return { stat };
  } catch {
    return { error: `${file}: path not found` };
  }
}

interface WorkspaceCacheSlot {
  cacheCtx: WorkspaceDiagnosticsCacheContextAsync;
  scopeKey: string;
}

async function cachedFileDiagnosticResult(
  check: FileCheck,
  slot: WorkspaceCacheSlot,
): Promise<FileDiagnosticResult | undefined> {
  const { file, cwd } = check;
  const cached = await slot.cacheCtx.lookup(file, slot.scopeKey);
  if (!cached || cached.binding.boundToCurrentDisk === false) return undefined;
  const confirmation: "clean" | undefined = cached.diagnostics.length === 0 ? "clean" : undefined;
  const cachedDiags = await demoteInferredForFile(file, cached.diagnostics, cwd, check.lspService);
  const filteredDiags = applySeverityFilter(cachedDiags, check.severity);
  await reconcileWidgetFromLspResult(
    file,
    cachedDiags,
    confirmation,
    check.writeIndex,
    cwd,
    undefined,
    false,
    cached.scannedAt,
  );
  return {
    file,
    diagnostics: diagnosticsToFileDiags(file, filteredDiags),
    confirmation,
    primaryServerId: primaryServerId(file),
  };
}

async function collectFileDiagnosticResult(
  check: FileCheck,
  waitMs: number | undefined,
  slot: WorkspaceCacheSlot | undefined,
): Promise<FileDiagnosticResult> {
  const { file, severity, lspService } = check;
  const target = await statCheckedFile(file);
  if ("error" in target) return { file, diagnostics: [], error: target.error };
  if (slot) {
    const cached = await cachedFileDiagnosticResult(check, slot);
    if (cached) return cached;
  }

  const collected = await collectDiagnosticsForFile(file, lspService, waitMs, check.serverScope);
  const health = lspHealthFor(lspService, file);
  const confirmed = await confirmCollectedDiagnostics(check, collected);
  const filteredDiags = applySeverityFilter(confirmed.effectiveRawDiags, severity);
  await publishFileVerdict(check, collected, confirmed);
  if (slot && confirmed.confirmation !== "unconfirmed") {
    slot.cacheCtx.record(
      file,
      slot.scopeKey,
      confirmed.effectiveRawDiags,
      target.stat.mtimeMs,
      collected.content !== undefined ? hashDiagnosticContent(collected.content) : undefined,
    );
  }
  return {
    file,
    diagnostics: diagnosticsToFileDiags(file, filteredDiags),
    unavailable: lspUnavailableMessage(file, health),
    confirmation: confirmed.confirmation,
    timedOut: confirmed.confirmation === "unconfirmed" ? collected.timedOut : undefined,
    primaryServerId: primaryServerId(file),
  };
}

function primaryLabel(primaryId: string | undefined): string {
  return `Primary LSP${primaryId ? ` (${primaryId})` : ""}`;
}

function primaryStatusLine(
  collected: DiagnosticsCollectionResult,
  confirmed: ConfirmedFileDiagnostics,
  primaryId: string | undefined,
  primaryCount: number,
): string {
  if (collected.timedOut) {
    return (
      "Primary LSP: check timed out — NOT the same as 0 diagnostics; the " +
      "file may still have errors that just hadn't been reported yet. " +
      "Re-check after the server settles, or increase wait_ms."
    );
  }
  if (confirmed.confirmation === "unconfirmed" && !confirmed.coverageGapOnly) {
    return (
      `${primaryLabel(primaryId)}: unconfirmed — ` +
      "cannot confirm clean (push-only, silent-on-clean, e.g. classic " +
      "typescript-language-server never publishes on a clean re-check). " +
      "NOT the same as 0 diagnostics; re-check after an edit, or use " +
      "wait_ms to wait longer."
    );
  }
  if (primaryCount === 0) return `${primaryLabel(primaryId)}: confirmed clean.`;
  return `${primaryLabel(primaryId)}: ${primaryCount} diagnostic${primaryCount === 1 ? "" : "s"}.`;
}

function auxiliaryCoverageLine(unconfirmedServerIds: readonly string[]): string | undefined {
  if (unconfirmedServerIds.length === 0) return undefined;
  const single = unconfirmedServerIds.length === 1;
  return `Auxiliary coverage INCOMPLETE — ${[...unconfirmedServerIds].join(", ")} did not answer within the wait budget, so ${single ? "its findings are" : "their findings are"} NOT included here. This is not a clean bill of health for ${single ? "that scanner" : "those scanners"}; re-check after the next edit, or use wait_ms to wait longer.`;
}

interface FileReportParts {
  primaryLine: string;
  coverageLine: string | undefined;
  unavailable: string | undefined;
  total: number;
  truncated: boolean;
  primaryDiags: LSPDiagnostic[];
  auxiliaryDiags: LSPDiagnostic[];
}

function fileReportText(parts: FileReportParts): string {
  const { primaryLine, coverageLine, unavailable, primaryDiags, auxiliaryDiags } = parts;
  if (parts.total === 0) {
    return [
      primaryLine,
      "",
      unavailable ?? "No auxiliary findings.",
      ...(coverageLine ? [coverageLine] : []),
    ].join("\n");
  }
  const lines = [primaryLine, ""];
  if (primaryDiags.length > 0) {
    lines.push(...primaryDiags.map(formatDiag), "");
  }
  if (auxiliaryDiags.length > 0) {
    lines.push(`Auxiliary findings (${auxiliaryDiags.length}):`);
    lines.push(...auxiliaryDiags.map(formatDiag));
  }
  if (coverageLine) lines.push("", coverageLine);
  if (unavailable) lines.unshift(unavailable, "");
  if (parts.truncated) {
    lines.unshift(`Found ${parts.total} diagnostics (showing first ${MAX_DIAGNOSTICS}):`);
  }
  return lines.join("\n");
}

async function runFileDiagnostics(
  absPath: string,
  severity: string,
  lspService: LspServiceHandle,
  waitMs?: number,
  nextWriteIndex?: () => number,
  serverScope: ServerScope = "all",
  cwd: string = process.cwd(),
  onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => Promise<void>,
) {
  const check: FileCheck = {
    file: absPath,
    severity,
    lspService,
    serverScope,
    cwd,
    writeIndex: nextWriteIndex?.(),
    onConfirmedNoBlockers,
  };
  const collected = await collectDiagnosticsForFile(absPath, lspService, waitMs, serverScope);
  const lspHealth = lspHealthFor(lspService, absPath);
  const unavailable = lspUnavailableMessage(absPath, lspHealth);
  const confirmed = await confirmCollectedDiagnostics(check, collected);
  const filtered = applySeverityFilter(confirmed.effectiveRawDiags, severity);
  const total = filtered.length;
  const truncated = total > MAX_DIAGNOSTICS;
  const limited = truncated ? filtered.slice(0, MAX_DIAGNOSTICS) : filtered;
  const unconfirmed = confirmed.confirmation === "unconfirmed";
  await publishFileVerdict(check, collected, confirmed);

  const primaryId = primaryServerId(absPath);
  const primaryDiags = limited.filter((d) => diagnosticServerId(d) === primaryId);
  const auxiliaryDiags = limited.filter((d) => diagnosticServerId(d) !== primaryId);
  const { unconfirmedServerIds } = collected;
  const text = fileReportText({
    primaryLine: primaryStatusLine(collected, confirmed, primaryId, primaryDiags.length),
    coverageLine: auxiliaryCoverageLine(unconfirmedServerIds),
    unavailable,
    total,
    truncated,
    primaryDiags,
    auxiliaryDiags,
  });

  return {
    content: [{ type: "text" as const, text }],
    details: {
      filePath: absPath,
      mode: "file",
      severity,
      serverScope,
      primaryServerId: primaryId,
      primaryDiagnosticsCount: primaryDiags.length,
      auxiliaryDiagnosticsCount: auxiliaryDiags.length,
      diagnostics: limited.map((d) => ({
        line: d.range?.start?.line,
        character: d.range?.start?.character,
        severity: d.severity,
        message: d.message,
        source: d.source,
        code: d.code,
      })),
      totalDiagnostics: total,
      truncated,
      unconfirmed,
      timedOut: unconfirmed ? collected.timedOut : undefined,
      ...(unconfirmedServerIds.length > 0 && {
        unconfirmedServerIds: [...unconfirmedServerIds],
      }),
      lspHealth,
      waitMs,
    },
  };
}

function tallyConfirmation(results: FileDiagnosticResult[]) {
  let clean = 0;
  let unconfirmed = 0;
  let timedOut = 0;
  for (const result of results) {
    if (result.diagnostics.length > 0) continue;
    if (result.confirmation === "unconfirmed") {
      unconfirmed += 1;
      if (result.timedOut) timedOut += 1;
    } else {
      clean += 1;
    }
  }
  return { clean, unconfirmed, timedOut };
}

function classifyBatchFileOutcome(result: FileDiagnosticResult): BatchFileOutcome {
  if (result.error) return "failed";
  if (result.timedOut || result.confirmation === "unconfirmed") {
    return "inconclusive";
  }
  if (result.diagnostics.length > 0) return "findings";
  if (result.unavailable) {
    return result.primaryServerId ? "unavailable" : "unsupported";
  }
  if (!result.primaryServerId) return "unsupported";
  return "clean";
}

function inconclusiveBatchResult(file: string, reason: string): FileDiagnosticResult {
  return {
    file,
    diagnostics: [],
    confirmation: "unconfirmed",
    timedOut: true,
    outcome: "inconclusive",
    inconclusiveReason: reason,
  };
}

function unconfirmedReasonClause(unconfirmed: number, timedOut: number): string {
  const silent = unconfirmed - timedOut;
  if (timedOut > 0 && silent > 0) {
    return (
      `${timedOut} timed out (check didn't complete within budget) and ` +
      `${silent} from a server that cannot confirm clean (push-only, ` +
      "silent-on-clean)."
    );
  }
  if (timedOut > 0) {
    return `${timedOut} timed out (check didn't complete within the wait budget).`;
  }
  return (
    "from a server that cannot confirm clean (push-only, silent-on-clean; " +
    "e.g. classic typescript-language-server does not publish on a clean " +
    "re-check)."
  );
}

interface BatchDiagnosticsSummary {
  results: FileDiagnosticResult[];
  fileErrors: string[];
  lspHealthWarnings: string[];
  total: number;
  truncated: boolean;
  display: FileDiag[];
  primaryDisplay: FileDiag[];
  auxiliaryDisplay: FileDiag[];
  clean: number;
  unconfirmed: number;
  timedOut: number;
  outcomeCounts: Record<BatchFileOutcome, number>;
  incompleteFiles: number;
}

function abortResolution(signal: AbortSignal): Promise<undefined> {
  return new Promise<undefined>((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        resolve(undefined);
      },
      { once: true },
    );
  });
}

interface BatchFileContext {
  severity: string;
  lspService: NonNullable<ReturnType<typeof getLSPService>>;
  options: BatchOptions;
  cacheCtx: WorkspaceDiagnosticsCacheContextAsync;
  scopeKey: ReturnType<typeof buildScopeKey>;
  resolvedCwd: string;
}

async function boundedFileDiagnosticResult(
  file: string,
  context: BatchFileContext,
): Promise<FileDiagnosticResult> {
  const { options } = context;
  const check: FileCheck = {
    file,
    severity: context.severity,
    lspService: context.lspService,
    serverScope: options.serverScope ?? "all",
    cwd: context.resolvedCwd,
    writeIndex: options.nextWriteIndex?.(),
    onConfirmedNoBlockers: options.onConfirmedNoBlockers,
  };
  const work = collectFileDiagnosticResult(check, options.waitMs, {
    cacheCtx: context.cacheCtx,
    scopeKey: context.scopeKey,
  });
  const bounded = withDeadline(work, {
    ms: batchFileDeadlineMs(),
    onTimeout: "undefined",
    onReject: "undefined",
  });
  const result = options.signal
    ? await Promise.race([bounded, abortResolution(options.signal)])
    : await bounded;
  return (
    result ??
    inconclusiveBatchResult(
      file,
      options.signal?.aborted
        ? "Batch aborted before this file completed."
        : `File check exceeded ${batchFileDeadlineMs()}ms.`,
    )
  );
}

function batchOutcomeCounts(results: FileDiagnosticResult[]) {
  const countOutcome = (outcome: BatchFileOutcome): number =>
    results.filter((result) => result.outcome === outcome).length;
  return {
    clean: countOutcome("clean"),
    findings: countOutcome("findings"),
    unsupported: countOutcome("unsupported"),
    unavailable: countOutcome("unavailable"),
    failed: countOutcome("failed"),
    inconclusive: countOutcome("inconclusive"),
  } satisfies Record<BatchFileOutcome, number>;
}

function summarizeBatchResults(
  files: string[],
  results: FileDiagnosticResult[],
): BatchDiagnosticsSummary {
  const allDiags = results.flatMap((result) => result.diagnostics);
  const total = allDiags.length;
  const truncated = total > MAX_DIAGNOSTICS;
  const display = truncated ? allDiags.slice(0, MAX_DIAGNOSTICS) : allDiags;
  const { clean, unconfirmed, timedOut } = tallyConfirmation(results);
  for (const result of results) {
    result.outcome = classifyBatchFileOutcome(result);
  }
  const primaryIdByFile = new Map(results.map((r) => [r.file, r.primaryServerId] as const));
  return {
    results,
    fileErrors: results.flatMap((result) => (result.error ? [result.error] : [])),
    lspHealthWarnings: results.flatMap((result) =>
      result.unavailable ? [result.unavailable] : [],
    ),
    total,
    truncated,
    display,
    primaryDisplay: display.filter((d) => diagnosticServerId(d) === primaryIdByFile.get(d.file)),
    auxiliaryDisplay: display.filter((d) => diagnosticServerId(d) !== primaryIdByFile.get(d.file)),
    clean,
    unconfirmed,
    timedOut,
    outcomeCounts: batchOutcomeCounts(results),
    incompleteFiles: Math.max(0, files.length - results.length),
  };
}

async function collectBatchDiagnostics(
  files: string[],
  severity: string,
  lspService: NonNullable<ReturnType<typeof getLSPService>>,
  options: BatchOptions,
): Promise<BatchDiagnosticsSummary> {
  const resolvedCwd = options.cwd ?? process.cwd();
  const context: BatchFileContext = {
    severity,
    lspService,
    options,
    cacheCtx: await createWorkspaceDiagnosticsCacheContextAsync(resolvedCwd),
    scopeKey: buildScopeKey(options.serverScope ?? "all"),
    resolvedCwd,
  };
  const results = await mapWithConcurrency(
    files,
    options.concurrency,
    (file) => boundedFileDiagnosticResult(file, context),
    lspService,
    options.signal,
    options.onProgress,
  );
  await context.cacheCtx.persist();
  return summarizeBatchResults(files, results);
}

function batchHeaderLines(summary: BatchDiagnosticsSummary, options: BatchOptions): string[] {
  const lines: string[] = [
    `Files checked: ${summary.results.length}`,
    `Total diagnostics: ${summary.total}`,
    `Concurrency: ${options.concurrency}`,
  ];
  if (options.waitMs !== undefined) lines.push(`Wait budget: ${options.waitMs}ms`);
  lines.push(
    `Outcomes: ${Object.entries(summary.outcomeCounts)
      .map(([outcome, count]) => `${outcome}=${count}`)
      .join(", ")}`,
  );
  return lines;
}

function batchNotConfirmedCount(summary: BatchDiagnosticsSummary): number {
  const { outcomeCounts } = summary;
  return (
    outcomeCounts.inconclusive +
    outcomeCounts.unavailable +
    outcomeCounts.unsupported +
    outcomeCounts.failed +
    summary.incompleteFiles
  );
}

function batchCoverageLines(summary: BatchDiagnosticsSummary): string[] {
  const { incompleteFiles, fileErrors, lspHealthWarnings, clean, unconfirmed } = summary;
  const lines: string[] = [];
  const notConfirmed = batchNotConfirmedCount(summary);
  if (notConfirmed > 0) {
    lines.push(
      "",
      `Checks not confirmed: ${notConfirmed} (inconclusive/unavailable/unsupported/failed or not started).`,
    );
  }
  if (incompleteFiles > 0) {
    lines.push(
      "",
      `Batch incomplete: ${incompleteFiles} file${incompleteFiles === 1 ? "" : "s"} were not confirmed because the batch was aborted.`,
    );
  }
  if (fileErrors.length > 0) lines.push("", "File errors:", ...fileErrors);
  if (lspHealthWarnings.length > 0) {
    lines.push("", "LSP health warnings:", ...lspHealthWarnings.slice(0, 10));
  }
  if (unconfirmed > 0) {
    lines.push(
      "",
      `${clean} file${clean === 1 ? "" : "s"} confirmed clean, ${unconfirmed} unconfirmed: ` +
        `${unconfirmedReasonClause(unconfirmed, summary.timedOut)} NOT the same as 0 diagnostics.`,
    );
  }
  return lines;
}

function batchFindingLines(summary: BatchDiagnosticsSummary): string[] {
  const { display, primaryDisplay, auxiliaryDisplay } = summary;
  if (display.length === 0) {
    return summary.unconfirmed === 0 ? ["", "No diagnostics found."] : [];
  }
  const lines: string[] = [];
  if (primaryDisplay.length > 0) {
    lines.push("", `Primary findings (${primaryDisplay.length}):`);
    lines.push(...primaryDisplay.map(formatDisplayDiag));
  }
  if (auxiliaryDisplay.length > 0) {
    lines.push("", `Auxiliary findings (${auxiliaryDisplay.length}):`);
    lines.push(...auxiliaryDisplay.map(formatDisplayDiag));
  }
  if (summary.truncated) {
    lines.push("", `... (${summary.total - MAX_DIAGNOSTICS} more diagnostics not shown)`);
  }
  return lines;
}

function batchFileOutcomes(results: FileDiagnosticResult[]) {
  return results.map((result) => ({
    file: result.file,
    outcome: result.outcome,
    reason: result.inconclusiveReason ?? result.error ?? result.unavailable,
    primaryDiagnosticsCount: result.diagnostics.filter(
      (diagnostic) => diagnosticServerId(diagnostic) === result.primaryServerId,
    ).length,
    auxiliaryDiagnosticsCount: result.diagnostics.filter(
      (diagnostic) => diagnosticServerId(diagnostic) !== result.primaryServerId,
    ).length,
  }));
}

function nonEmptyOrUndefined<T>(values: T[]): T[] | undefined {
  return values.length > 0 ? values : undefined;
}

function positiveOrUndefined(value: number): number | undefined {
  return value > 0 ? value : undefined;
}

function batchDetails(summary: BatchDiagnosticsSummary, severity: string, options: BatchOptions) {
  return {
    mode: "batch",
    severity,
    serverScope: options.serverScope ?? "all",
    filesChecked: summary.results.length,
    concurrency: options.concurrency,
    waitMs: options.waitMs,
    diagnostics: summary.display,
    primaryDiagnosticsCount: summary.primaryDisplay.length,
    auxiliaryDiagnosticsCount: summary.auxiliaryDisplay.length,
    totalDiagnostics: summary.total,
    truncated: summary.truncated,
    cleanFiles: summary.clean,
    unconfirmedFiles: summary.unconfirmed,
    timedOutFiles: positiveOrUndefined(summary.timedOut),
    outcomes: batchFileOutcomes(summary.results),
    outcomeCounts: summary.outcomeCounts,
    incompleteFiles: positiveOrUndefined(summary.incompleteFiles),
    fileErrors: nonEmptyOrUndefined(summary.fileErrors),
    lspHealthWarnings: nonEmptyOrUndefined(summary.lspHealthWarnings),
  };
}

async function runBatchFileDiagnostics(
  absPaths: string[],
  severity: string,
  lspService: LspServiceHandle,
  options: BatchOptions,
) {
  if (absPaths.length === 0) {
    return {
      content: [{ type: "text" as const, text: "No file paths provided." }],
      isError: true,
      details: { mode: "batch", severity, filesChecked: 0 },
    };
  }
  const summary = await collectBatchDiagnostics(absPaths, severity, lspService, options);
  const lines = [
    ...batchHeaderLines(summary, options),
    ...batchCoverageLines(summary),
    ...batchFindingLines(summary),
  ];
  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    details: batchDetails(summary, severity, options),
  };
}

async function findDirectorySourceFiles(
  absPath: string,
): Promise<{ extension: string | undefined; files: string[] }> {
  const ignoreMatcher = await loadWalkIgnoreMatcher(absPath);
  for (const [ext, exts] of Object.entries(LANG_EXTENSIONS)) {
    const files = await collectFiles(absPath, exts, MAX_FILES + 1, ignoreMatcher);
    if (files.length > 0) return { extension: ext, files };
  }
  return { extension: undefined, files: [] };
}

function filesScannedLine(scanned: number, wasCapped: boolean): string {
  return `Files scanned: ${scanned}${wasCapped ? ` (capped at ${MAX_FILES})` : ""}`;
}

function cleanDirectoryText(
  absPath: string,
  summary: BatchDiagnosticsSummary,
  scannedLine: string,
): string {
  const { clean, unconfirmed, lspHealthWarnings } = summary;
  const cleanLine =
    unconfirmed > 0
      ? `${clean} clean · ${unconfirmed} unconfirmed: ` +
        `${unconfirmedReasonClause(unconfirmed, summary.timedOut)} NOT the same as 0 diagnostics.`
      : "No diagnostics found.";
  return [
    `Directory: ${absPath}`,
    scannedLine,
    ...(lspHealthWarnings.length > 0
      ? ["LSP unavailable for one or more files:", ...lspHealthWarnings.slice(0, 10)]
      : [cleanLine]),
  ].join("\n");
}

function directoryFindingsText(
  absPath: string,
  summary: BatchDiagnosticsSummary,
  scannedLine: string,
): string {
  const { clean, unconfirmed, lspHealthWarnings, display, primaryDisplay, auxiliaryDisplay } =
    summary;
  const lines: string[] = [
    `Directory: ${absPath}`,
    scannedLine,
    `Files with errors: ${new Set(display.map((d) => d.file)).size}`,
    `Total diagnostics: ${summary.total}`,
    ...(lspHealthWarnings.length > 0
      ? ["", "LSP health warnings:", ...lspHealthWarnings.slice(0, 10)]
      : []),
    ...(unconfirmed > 0
      ? [
          "",
          `${clean} other file${clean === 1 ? "" : "s"} confirmed clean, ${unconfirmed} unconfirmed: ` +
            unconfirmedReasonClause(unconfirmed, summary.timedOut),
        ]
      : []),
    "",
  ];
  const toRelative = (d: FileDiag): FileDiag => ({
    ...d,
    file: path.relative(absPath, d.file),
  });
  if (primaryDisplay.length > 0) {
    lines.push(`Primary findings (${primaryDisplay.length}):`);
    lines.push(...primaryDisplay.map(toRelative).map(formatDisplayDiag));
    lines.push("");
  }
  if (auxiliaryDisplay.length > 0) {
    lines.push(`Auxiliary findings (${auxiliaryDisplay.length}):`);
    lines.push(...auxiliaryDisplay.map(toRelative).map(formatDisplayDiag));
  }
  if (summary.truncated) {
    lines.push("", `... (${summary.total - MAX_DIAGNOSTICS} more diagnostics not shown)`);
  }
  return lines.join("\n");
}

function directoryDetails(
  absPath: string,
  severity: string,
  options: BatchOptions,
  summary: BatchDiagnosticsSummary,
  scan: { filesScanned: number; capped: boolean },
) {
  return {
    filePath: absPath,
    mode: "directory",
    severity,
    serverScope: options.serverScope ?? "all",
    filesScanned: scan.filesScanned,
    capped: scan.capped,
    diagnostics: summary.display.map((d) => ({
      file: path.relative(absPath, d.file),
      line: d.line,
      character: d.character,
      severity: d.severity,
      message: d.message,
      source: d.source,
      code: d.code,
    })),
    primaryDiagnosticsCount: summary.primaryDisplay.length,
    auxiliaryDiagnosticsCount: summary.auxiliaryDisplay.length,
    totalDiagnostics: summary.total,
    truncated: summary.truncated,
    cleanFiles: summary.clean,
    unconfirmedFiles: summary.unconfirmed,
    timedOutFiles: positiveOrUndefined(summary.timedOut),
    fileErrors: nonEmptyOrUndefined(summary.fileErrors),
    lspHealthWarnings: nonEmptyOrUndefined(summary.lspHealthWarnings),
    concurrency: options.concurrency,
    waitMs: options.waitMs,
  };
}

async function runDirectoryDiagnostics(
  absPath: string,
  severity: string,
  lspService: LspServiceHandle,
  options: BatchOptions,
) {
  const { extension, files: collectedFiles } = await findDirectorySourceFiles(absPath);
  if (!extension || collectedFiles.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `No supported source files found in: ${absPath}`,
        },
      ],
      details: {
        filePath: absPath,
        mode: "directory",
        severity,
        filesScanned: 0,
      },
    };
  }

  const wasCapped = collectedFiles.length > MAX_FILES;
  const filesToProcess = collectedFiles.slice(0, MAX_FILES);
  const summary = await collectBatchDiagnostics(filesToProcess, severity, lspService, options);
  const scannedLine = filesScannedLine(filesToProcess.length, wasCapped);
  const text =
    summary.total === 0
      ? cleanDirectoryText(absPath, summary, scannedLine)
      : directoryFindingsText(absPath, summary, scannedLine);

  return {
    content: [{ type: "text" as const, text }],
    details: directoryDetails(absPath, severity, options, summary, {
      filesScanned: filesToProcess.length,
      capped: wasCapped,
    }),
  };
}

function applySeverityFilter<T extends { severity: number }>(diags: T[], severity: string): T[] {
  if (severity === "all") return diags;
  interface MaximumSeverityLevel {
    [severity: string]: number;
  }
  const maxLevel: MaximumSeverityLevel = {
    error: 1,
    warning: 2,
    information: 3,
    hint: 4,
  };
  const max = maxLevel[severity] ?? 0;
  if (max === 0) return diags;
  return diags.filter((d) => (d.severity ?? 3) <= max);
}

function formatDisplayDiag(d: FileDiag): string {
  const sevName = SEVERITY_NAMES[d.severity] ?? "unknown";
  const loc = d.line !== undefined ? `${d.file}:${d.line + 1}:${(d.character ?? 0) + 1}` : d.file;
  const src = d.source ? `[${d.source}]` : "";
  const code = d.code ? ` (${d.code})` : "";
  return `${loc}: ${sevName}${src}${code}: ${d.message}`;
}

function formatDiag(diag: LSPDiagnostic): string {
  const loc =
    diag.range?.start?.line !== undefined
      ? `L${diag.range.start.line + 1}:${(diag.range.start.character ?? 0) + 1}`
      : "";
  const src = diag.source ? `[${diag.source}]` : "";
  const code = diag.code ? ` (${diag.code})` : "";
  const sevName = SEVERITY_NAMES[diag.severity] ?? "unknown";
  return `${loc}: ${sevName}${src}${code}: ${diag.message}`;
}
