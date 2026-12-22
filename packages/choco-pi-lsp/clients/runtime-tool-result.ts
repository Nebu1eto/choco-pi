import { errorCode } from "@choco-pi/shared/value-guards";
import { compile, num, obj, opt, str } from "@earendil-works/pi-schema";
import { isString, readObjectProperty, type LspBoundaryValue } from "./runtime-guards.ts";
import type { RuntimeGuard } from "../tools/runtime-values.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import * as nodeCrypto from "node:crypto";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { noteAuthoritativeContentAttachment } from "./agent-nudge.ts";
import {
  extractReadPathsFromCommand,
  extractDeletedPathsFromCommand,
  extractGrepSearchReadsFromOutput,
  extractWrittenPathsFromCommand,
} from "./bash-file-access.ts";
import type { BiomeClient } from "./biome-client.ts";
import type { AgentBehaviorClient, BehaviorWarning } from "./agent-behavior-client.ts";
import { callClient, type ClientSlot } from "./bootstrap.ts";
import { registerSearchReads, type SearchReadLocation } from "./search-read-registration.ts";
import type { CacheManager } from "./cache-manager.ts";
import { createFileTime } from "./file-time.ts";
import { publishFormatQueued } from "./format-events-publish.ts";
import { isPathIgnoredByProject } from "./file-utils.ts";
import type { ReadGuard } from "./read-guard.ts";
import { getFormatService } from "./format-service.ts";
import { isExternalOrVendorFile, normalizeEphemeralMapKey, pathsEqual } from "./path-utils.ts";
import { pathExists } from "./path-exists.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { PathKeyedMap } from "./path-keyed-map.ts";
import { resolveLanguageRootForFile } from "./language-profile.ts";
import { logLatency } from "./latency-logger.ts";
import { resolveToolCallCorrelationId } from "./tool-event.ts";
import {
  boundedIndexesForCount,
  createReadGuardEditBatchSummary,
  getReadGuardCorrelationId,
  logReadGuardEvent,
} from "./read-guard-logger.ts";
import type { PiLensFlagSource } from "./lsp-config.ts";
import type { ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import type { LSPShutdownOptions } from "./lsp/client.ts";
import { notifyExternalFileChange } from "./lsp/index.ts";
import type { MetricsClient } from "./metrics-client.ts";
import { runPipeline, type PipelineResult } from "./pipeline.ts";
import {
  appendProjectChangeAsync,
  type ProjectChangeRange,
  type ProjectChangeSource,
} from "./project-changes.ts";
import type { RuffClient } from "./ruff-client.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import { syncGitGuardRecordAsync } from "./git-guard.ts";
import { scheduleWordIndexPersist } from "./word-index.ts";
import { RUNTIME_CONFIG } from "./runtime-config.ts";

function shellCommandFromInput(input: LspBoundaryValue): string | undefined {
  if (
    input === null ||
    Object(input) !== input ||
    Array.isArray(input) ||
    input instanceof Function
  ) {
    return undefined;
  }
  const command = readObjectProperty(input, "command");
  return isString(command) ? command : undefined;
}

const isSearchReadLocation: RuntimeGuard<SearchReadLocation> = compile(
  obj({ file: str(), startLine: num(), endLine: opt(num()) }, { open: true }),
).check;

const AUTHORITATIVE_CONTENT_MAX_BYTES = RUNTIME_CONFIG.pipeline.lspMaxFileBytes;

type ToolResultContent = NonNullable<ToolResultEventResult["content"]>;

interface ToolResultEvent {
  toolName: string;
  toolCallId?: string | number;
  isError?: boolean;
  input: unknown;
  details?: unknown;
  content: ToolResultContent;
}

interface ToolResultDeps {
  event: ToolResultEvent;
  getFlag: (name: string, filePath?: string) => boolean | string | undefined;
  getFlagSource?: (name: string, filePath?: string) => PiLensFlagSource;
  dbg: (msg: string) => void;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  biomeClient: ClientSlot<BiomeClient>;
  ruffClient: ClientSlot<RuffClient>;
  metricsClient: ClientSlot<MetricsClient>;
  resetLSPService: (options?: LSPShutdownOptions) => void;
  agentBehaviorRecord: (toolName: string, filePath?: string) => BehaviorWarning[];
  formatBehaviorWarnings: (warnings: BehaviorWarning[]) => string;
  readGuard?: ReadGuard;
  sessionId?: string;
  _bypassDebounce?: boolean;
  _telemetryParticipantIds?: string[];
  _telemetryParticipantTotal?: number;
  _autofixMode?: "immediate" | "deferred";
}

export function agentBehaviorCallbacks(
  agentBehavior: ClientSlot<AgentBehaviorClient>,
): Pick<ToolResultDeps, "agentBehaviorRecord" | "formatBehaviorWarnings"> {
  return {
    agentBehaviorRecord: (toolName, filePath) =>
      callClient(agentBehavior, (client) => client.recordToolCall(toolName, filePath)) ?? [],
    formatBehaviorWarnings: (warnings) =>
      callClient(agentBehavior, (client) => client.formatWarnings(warnings)) ?? "",
  };
}

function parseDiffRanges(diff: string): { start: number; end: number }[] {
  const changedLines: number[] = [];
  for (const line of diff.split("\n")) {
    const match = /^[+-]\s*(\d+)\s/.exec(line);
    if (match) {
      changedLines.push(Number.parseInt(match[1], 10));
    }
  }

  if (changedLines.length === 0) return [];

  const sorted = [...new Set(changedLines)].sort((a, b) => a - b);
  const ranges: { start: number; end: number }[] = [];
  let rangeStart = sorted[0];
  let rangeEnd = sorted[0];

  for (const line of sorted.slice(1)) {
    if (line <= rangeEnd + 1) {
      rangeEnd = line;
    } else {
      ranges.push({ start: rangeStart, end: rangeEnd });
      rangeStart = line;
      rangeEnd = line;
    }
  }
  ranges.push({ start: rangeStart, end: rangeEnd });

  return ranges;
}

interface InFlightPipeline {
  readonly sessionId: string;
  readonly stateHash: string;
  promise: Promise<unknown>;
  participantIds: string[];
  participantTotal: number;
}

const inFlightPipelines = new PathKeyedMap<Map<string, InFlightPipeline>>(normalizeEphemeralMapKey);

function pipelineKey(sessionId: string, stateHash: string): string {
  return `${sessionId}\0${stateHash}`;
}

function otherSessionPipelines(run: MutationRun, stateHash: string): Promise<unknown>[] {
  return [...(inFlightPipelines.get(run.filePath)?.values() ?? [])]
    .filter((entry) => entry.sessionId !== run.sessionId && entry.stateHash === stateHash)
    .map((entry) => entry.promise);
}

type ToolResultReturn = {
  content: ToolResultContent;
  isError?: boolean;
} | void;

interface PreparedMutation {
  outcome: Promise<ToolResultReturn> | ToolResultReturn;
}

const NO_MUTATION_OUTCOME: PreparedMutation = { outcome: undefined };

interface PreAnalysisTurn {
  ready: Promise<void>;
  release: () => void;
}

const preAnalysisTails = new PathKeyedMap<Promise<void>>(normalizeEphemeralMapKey);

function claimPreAnalysisTurn(filePath: string): PreAnalysisTurn {
  const ready = preAnalysisTails.get(filePath) ?? Promise.resolve();
  let markDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    markDone = resolve;
  });
  const tail = ready.then(() => done);
  preAnalysisTails.set(filePath, tail);
  return {
    ready,
    release: () => {
      markDone();
      if (preAnalysisTails.get(filePath) === tail) preAnalysisTails.delete(filePath);
    },
  };
}

async function settlePreAnalysisTurns(filePath: string): Promise<void> {
  await preAnalysisTails.get(filePath);
}

interface DebouncedEntry {
  timer: NodeJS.Timeout;
  promise: Promise<ToolResultReturn>;
  resolve: (value: ToolResultReturn) => void;

  reject: (err: LspBoundaryValue) => void;
  latestDeps: ToolResultDeps;
  runAsCaller: ReturnType<typeof AsyncLocalStorage.snapshot>;
  scheduledAt: number;
  coalescedCount: number;
}

const debouncedPipelines = new Map<string, PathKeyedMap<DebouncedEntry>>();

function takeDebounced(sessionId: string, filePath: string): void {
  const entries = debouncedPipelines.get(sessionId);
  entries?.delete(filePath);
  if (entries?.size === 0) debouncedPipelines.delete(sessionId);
}

const DEFAULT_DEBOUNCE_MS = 0;
const MAX_DEBOUNCE_MS = 1000;

function getDebounceMs(): number {
  const raw = Number(process.env.CHOCO_PI_LSP_TOOL_RESULT_DEBOUNCE_MS);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_DEBOUNCE_MS;
  return Math.min(raw, MAX_DEBOUNCE_MS);
}

function runDebounced(entry: DebouncedEntry): void {
  entry
    .runAsCaller(() => handleToolResult({ ...entry.latestDeps, _bypassDebounce: true }))
    .then(entry.resolve, entry.reject);
}

export async function flushDebouncedToolResults(sessionId: string): Promise<void> {
  const entries = [...(debouncedPipelines.get(sessionId)?.values() ?? [])];
  debouncedPipelines.delete(sessionId);
  for (const entry of entries) {
    clearTimeout(entry.timer);
    runDebounced(entry);
  }
  if (entries.length > 0) {
    await Promise.all(entries.map((entry) => entry.promise.catch(() => undefined)));
  }
}

function scheduleDebounced(
  sessionId: string,
  filePath: string,
  debounceMs: number,
  deps: ToolResultDeps,
): Promise<ToolResultReturn> {
  const existing = debouncedPipelines.get(sessionId)?.get(filePath);
  if (existing) {
    clearTimeout(existing.timer);
    const incomingId = deps._telemetryParticipantIds?.[0] ?? getReadGuardCorrelationId(deps.event);
    const priorIds = existing.latestDeps._telemetryParticipantIds ?? [];
    existing.latestDeps = {
      ...deps,
      _telemetryParticipantIds: [...priorIds, incomingId].slice(0, 100),
      _telemetryParticipantTotal:
        (existing.latestDeps._telemetryParticipantTotal ?? priorIds.length) + 1,
    };
    existing.runAsCaller = AsyncLocalStorage.snapshot();
    existing.coalescedCount += 1;
    existing.timer = setTimeout(() => {
      takeDebounced(sessionId, filePath);
      deps.dbg(
        `tool_result: debounce fired after ${
          existing.coalescedCount
        } coalesced calls for ${filePath}`,
      );
      runDebounced(existing);
    }, debounceMs);
    deps.dbg(
      `tool_result: coalesced into pending debounce for ${filePath} (count=${existing.coalescedCount})`,
    );
    return existing.promise;
  }

  let resolveFn!: (value: ToolResultReturn) => void;

  let rejectFn!: (err: LspBoundaryValue) => void;
  const promise = new Promise<ToolResultReturn>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  const initialParticipantIds = deps._telemetryParticipantIds ?? [
    getReadGuardCorrelationId(deps.event),
  ];
  const entry: DebouncedEntry = {
    timer: setTimeout(() => {
      takeDebounced(sessionId, filePath);
      runDebounced(entry);
    }, debounceMs),
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    latestDeps: {
      ...deps,
      _telemetryParticipantIds: initialParticipantIds.slice(0, 100),
      _telemetryParticipantTotal: deps._telemetryParticipantTotal ?? initialParticipantIds.length,
    },
    runAsCaller: AsyncLocalStorage.snapshot(),
    scheduledAt: Date.now(),
    coalescedCount: 1,
  };
  const sessionEntries =
    debouncedPipelines.get(sessionId) ?? new PathKeyedMap<DebouncedEntry>(normalizeEphemeralMapKey);
  debouncedPipelines.set(sessionId, sessionEntries.set(filePath, entry));
  return promise;
}

async function getFileStateHash(filePath: string): Promise<string> {
  try {
    const content = await readFile(filePath);
    return nodeCrypto.createHash("sha256").update(content).digest("hex");
  } catch (err) {
    const code = errorCode(err) ?? "unknown";
    return `unreadable:${code}`;
  }
}

function getRequestedEditCount(event: ToolResultEvent): number {
  if (event.toolName === "write") return 1;

  const edits = readObjectProperty(event.input, "edits");
  return Array.isArray(edits) && edits.length > 0 ? edits.length : 1;
}

function getRequestedEditIndexes(event: ToolResultEvent): number[] {
  return boundedIndexesForCount(getRequestedEditCount(event));
}

function sourceForToolName(toolName: string, details?: LspBoundaryValue): ProjectChangeSource {
  if (readObjectProperty(details, "piLensPartialApply")) {
    return "partial-apply";
  }
  return toolName === "write" ? "agent-write" : "agent-edit";
}

function singleRange(
  ranges: Array<{ start: number; end: number }> | undefined,
): ProjectChangeRange | undefined {
  return ranges?.length === 1 ? ranges[0] : undefined;
}

async function recordProjectChange(args: {
  runtime: RuntimeCoordinator;
  cwd: string;
  filePath: string;
  source: ProjectChangeSource;
  changedRange?: ProjectChangeRange;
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
      changedRange: args.changedRange,
    });
  } catch (err) {
    args.dbg(`project change log append failed for ${args.filePath}: ${String(err)}`);
  }
}

type MutationToolName = "write" | "edit";
type AutofixMode = "immediate" | "deferred";
type ToolCallAttribution = NonNullable<ReturnType<RuntimeCoordinator["takeToolCallAttribution"]>>;
type LineRange = { start: number; end: number };

interface TrackedRanges {
  ranges?: LineRange[];
}

interface PipelineParticipants {
  ids: string[];
  total: number;
}

interface AuthoritativeAttachment {
  content: ToolResultContent;
  oversized: boolean;
}
type PostMutation = NonNullable<PipelineResult["postMutation"]>;

interface ResultTarget {
  filePath: string | undefined;
  resolutionBasis: string;
  workspaceRoot: string;
}

interface MutationRun {
  readonly deps: ToolResultDeps;
  readonly event: ToolResultEvent;
  readonly tool: MutationToolName;
  readonly filePath: string;
  readonly resolutionBasis: string;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly correlationId: string;
  readonly requestedEditIndexes: number[];
  readonly requestedEditTotal: number;
}

interface MutationAnalysis {
  readonly autofixMode: AutofixMode;
  readonly toolResultStart: number;
  readonly dispatchCwd: string;
  readonly turnStateCwd: string;
  readonly writeIndex: number;
  readonly initialStateHash: string;
}

function mutationToolName(toolName: string): MutationToolName | undefined {
  if (toolName === "write" || toolName === "edit") return toolName;
  return undefined;
}

function resolveAgainst(rawFilePath: string | undefined, basis: string): string | undefined {
  if (!rawFilePath) return rawFilePath;
  return path.isAbsolute(rawFilePath) ? rawFilePath : path.resolve(basis, rawFilePath);
}

function reportMissingAttribution(
  deps: ToolResultDeps,
  toolCallId: string,
  rawFilePath: string,
  workspaceRoot: string,
): void {
  const guessedPath = path.resolve(workspaceRoot, rawFilePath);
  deps.dbg(
    `path_attribution_missing: no recorded resolution basis for toolCallId=${toolCallId}, refusing relative path ${rawFilePath} (would have guessed ${guessedPath})`,
  );
  logLatency({
    type: "phase",
    toolName: deps.event.toolName,
    filePath: guessedPath,
    phase: "path_attribution_missing",
    durationMs: 0,
    metadata: { toolCallId, rawFilePath, guessedPath },
  });
}

function reportRefusedAttribution(
  deps: ToolResultDeps,
  attribution: ToolCallAttribution,
  filePath: string | undefined,
): void {
  if (!attribution.skipped || !filePath || !attribution.resolvedPath) return;
  if (pathsEqual(filePath, attribution.resolvedPath)) return;
  deps.dbg(
    `path_attribution_refused: call target ${attribution.resolvedPath} (originCwd=${attribution.originCwd}) vs tool_result resolved ${filePath}`,
  );
  logLatency({
    type: "phase",
    toolName: deps.event.toolName,
    filePath,
    phase: "path_attribution_refused",
    durationMs: 0,
    metadata: {
      callTarget: attribution.resolvedPath,
      resolvedPath: filePath,
      originCwd: attribution.originCwd,
    },
  });
}

function resolveResultTarget(deps: ToolResultDeps): ResultTarget | undefined {
  const { event, runtime } = deps;
  const rawPathInput = readObjectProperty(event.input, "path");
  const rawFilePath = isString(rawPathInput) ? rawPathInput : undefined;
  const workspaceRoot = runtime.projectRoot || process.cwd();
  const toolCallId = resolveToolCallCorrelationId(event);
  const attribution =
    toolCallId !== undefined ? runtime.takeToolCallAttribution(toolCallId) : undefined;
  if (!attribution && toolCallId !== undefined && rawFilePath && !path.isAbsolute(rawFilePath)) {
    reportMissingAttribution(deps, toolCallId, rawFilePath, workspaceRoot);
    return undefined;
  }
  const resolutionBasis = attribution ? attribution.originCwd : workspaceRoot;
  const filePath = resolveAgainst(rawFilePath, resolutionBasis);
  if (attribution) reportRefusedAttribution(deps, attribution, filePath);
  return { filePath, resolutionBasis, workspaceRoot };
}

async function isProjectPath(filePath: string, workspaceRoot: string): Promise<boolean> {
  if (isExternalOrVendorFile(filePath, workspaceRoot)) return false;
  return !(await isPathIgnoredByProject(filePath, workspaceRoot, false));
}

const pendingMutationIgnoreChecks = new Map<string, Promise<boolean>>();

function sharedMutationIgnoreCheck(filePath: string, workspaceRoot: string): Promise<boolean> {
  const key = `${workspaceRoot}\0${filePath}`;
  const pending = pendingMutationIgnoreChecks.get(key);
  if (pending) return pending;
  const check = isPathIgnoredByProject(filePath, workspaceRoot, false);
  pendingMutationIgnoreChecks.set(key, check);
  const release = () => {
    pendingMutationIgnoreChecks.delete(key);
  };
  check.then(release, release);
  return check;
}

interface MutationPlacement {
  ignoredByProject: boolean;
  dispatchCwd: string;
}

async function resolveMutationPlacement(run: MutationRun): Promise<MutationPlacement> {
  const [ignoredByProject, dispatchCwd] = await Promise.all([
    sharedMutationIgnoreCheck(run.filePath, run.workspaceRoot),
    resolveLanguageRootForFile(run.filePath, run.workspaceRoot),
  ]);
  return { ignoredByProject, dispatchCwd };
}

function appendSyntheticBlocks(
  content: ToolResultContent,
  budget: { bytes: number },
  blocks: ToolResultContent,
  writtenPath: string,
): void {
  for (const block of blocks) {
    const blockText = block.type === "text" ? block.text : undefined;
    const blockBytes = isString(blockText) ? Buffer.byteLength(blockText, "utf-8") : 0;
    const isAuthoritativeAttachment =
      isString(blockText) && blockText.startsWith("choco-pi-lsp applied autofix to ");
    if (!isAuthoritativeAttachment) {
      content.push(block);
      continue;
    }
    if (budget.bytes + blockBytes > AUTHORITATIVE_CONTENT_MAX_BYTES) {
      content.push(degradeOversizedAttachment(writtenPath, blockBytes));
      continue;
    }
    budget.bytes += blockBytes;
    content.push(block);
  }
}

function degradeOversizedAttachment(writtenPath: string, bytes: number): ToolResultContent[number] {
  logLatency({
    type: "phase",
    phase: "authoritative_content_attachment_decision",
    filePath: writtenPath,
    durationMs: 0,
    metadata: { path: writtenPath, bytes, decision: "aggregate-budget-degraded" },
  });
  noteAuthoritativeContentAttachment(path.resolve(writtenPath), false);
  return {
    type: "text",
    text: `⚠️ **File was modified by auto-format/fix. You MUST re-read ${writtenPath} before making any further edits — the aggregate authoritative content for this command is too large to attach.**`,
  };
}

async function shellWrittenPaths(
  deps: ToolResultDeps,
  command: string,
  workspaceRoot: string,
): Promise<string[]> {
  if (deps.event.isError === true) return [];
  const projectPaths: string[] = [];
  for (const writtenPath of extractWrittenPathsFromCommand(command, workspaceRoot)) {
    if (await isProjectPath(writtenPath, workspaceRoot)) projectPaths.push(writtenPath);
  }
  return projectPaths;
}

async function analyzeShellWrites(
  deps: ToolResultDeps,
  written: string[],
  generation: number,
): Promise<ToolResultContent> {
  const { event, runtime } = deps;
  const content: ToolResultContent = [];
  const budget = { bytes: 0 };
  for (const writtenPath of written) {
    if (!runtime.isCurrentSession(generation)) return content;
    if (!deps.getFlag("no-read-guard")) {
      await deps.readGuard?.recordWrittenAsync(writtenPath);
      if (!runtime.isCurrentSession(generation)) return content;
    }
    const autofixMode = runtime.recordMutationToolReceipt(writtenPath, "write").autofixMode;
    const syntheticResult = await handleToolResult({
      ...deps,
      event: { ...event, toolName: "write", input: { path: writtenPath } },
      _bypassDebounce: true,
      _autofixMode: autofixMode,
    });
    if (!syntheticResult) continue;
    appendSyntheticBlocks(
      content,
      budget,
      syntheticResult.content.slice(event.content.length),
      writtenPath,
    );
  }
  return content;
}

async function recordShellReads(
  deps: ToolResultDeps,
  command: string,
  workspaceRoot: string,
): Promise<void> {
  const { runtime } = deps;
  if (deps.event.isError === true || deps.getFlag("no-read-guard")) return;
  const generation = runtime.sessionGeneration;
  const spans = await extractReadPathsFromCommand(command, workspaceRoot);
  for (const span of spans) {
    if (!(await isProjectPath(span.filePath, workspaceRoot))) continue;
    if (!runtime.isCurrentSession(generation)) return;
    await deps.readGuard?.recordReadAsync({
      filePath: span.filePath,
      requestedOffset: span.offset,
      requestedLimit: span.limit,
      effectiveOffset: span.offset,
      effectiveLimit: span.limit,
      expandedByLsp: false,
      turnIndex: runtime.turnIndex,
      writeIndex: runtime.peekWriteIndex(),
      timestamp: Date.now(),
    });
    if (!runtime.isCurrentSession(generation)) return;
  }
}

async function forgetShellDeletedPaths(
  deps: ToolResultDeps,
  command: string,
  workspaceRoot: string,
): Promise<void> {
  const { event, getFlag, readGuard, runtime } = deps;
  if (event.isError === true || getFlag("no-lsp") || getFlag("no-read-guard")) return;
  const generation = runtime.sessionGeneration;
  for (const deletedPath of extractDeletedPathsFromCommand(command, workspaceRoot)) {
    if (!(await isProjectPath(deletedPath, workspaceRoot))) continue;
    if (!runtime.isCurrentSession(generation)) return;
    if (!readGuard || !readGuard.hasKnownPath(deletedPath)) continue;
    if (await pathExists(deletedPath)) continue;
    if (!runtime.isCurrentSession(generation)) return;
    readGuard.forgetPath(deletedPath);
    void notifyExternalFileChange(deletedPath, 3).catch((cause: unknown) => {
      deps.dbg(`tool_result: external-delete notify failed for ${deletedPath}: ${String(cause)}`);
    });
  }
}

async function recordShellAccess(
  deps: ToolResultDeps,
  command: string,
  workspaceRoot: string,
): Promise<void> {
  await recordShellReads(deps, command, workspaceRoot);
  await forgetShellDeletedPaths(deps, command, workspaceRoot);
}

function textOutput(event: ToolResultEvent): string {
  return event.content
    .map((part) => (part.type === "text" && isString(part.text) ? part.text : ""))
    .join("\n");
}

async function collectSearchReads(
  event: ToolResultEvent,
  workspaceRoot: string,
): Promise<SearchReadLocation[]> {
  const searchReads: SearchReadLocation[] = [];
  const detailSearchReads = readObjectProperty(event.details, "searchReads");
  if (Array.isArray(detailSearchReads)) {
    const detailEntries: LspBoundaryValue[] = detailSearchReads;
    searchReads.push(...detailEntries.filter((entry) => isSearchReadLocation(entry)));
  }
  const command = event.toolName === "bash" ? shellCommandFromInput(event.input) : undefined;
  if (command !== undefined) {
    const grepReads = await extractGrepSearchReadsFromOutput(
      command,
      workspaceRoot,
      textOutput(event),
    );
    for (const grepRead of grepReads) searchReads.push(grepRead);
  }
  return searchReads;
}

async function registerResultSearchReads(
  deps: ToolResultDeps,
  workspaceRoot: string,
): Promise<void> {
  const { readGuard, runtime } = deps;
  if (!readGuard || deps.event.isError === true || deps.getFlag("no-read-guard")) return;
  const generation = runtime.sessionGeneration;
  const searchReads = await collectSearchReads(deps.event, workspaceRoot);
  if (!runtime.isCurrentSession(generation)) return;
  if (searchReads.length === 0) return;
  await registerSearchReads(readGuard, searchReads, {
    projectRoot: workspaceRoot,
    turnIndex: runtime.turnIndex,
    writeIndex: runtime.peekWriteIndex(),
    isCurrent: () => runtime.isCurrentSession(generation),
  });
}

function isHostToolResultFailure(event: ToolResultEvent): boolean {
  return event.isError === true || readObjectProperty(event.details, "isError") === true;
}

function reportHostFailure(run: MutationRun): ToolResultReturn {
  const { event, correlationId, requestedEditIndexes, requestedEditTotal } = run;
  logReadGuardEvent({
    event: "edit_batch_summary",
    correlationId,
    filePath: run.filePath,
    metadata: {
      tool: event.toolName,
      source: "host_tool_result",
      editBatchSummary: createReadGuardEditBatchSummary({
        requestedIndexes: requestedEditIndexes,
        requestedTotal: requestedEditTotal,
        rejectedReasons: requestedEditIndexes.map((index) => ({
          index,
          code: "write_failed" as const,
        })),
        rejectedTotal: requestedEditTotal,
        participantIds: [correlationId],
        participantTotal: 1,
        commitStatus: "failed",
        terminalStatus: "failed",
      }),
    },
  });
  return { content: event.content, isError: true };
}

function resolveAutofixMode(run: MutationRun): AutofixMode {
  const { deps, tool } = run;
  if (!deps._bypassDebounce) {
    return deps.runtime.recordMutationToolReceipt(run.filePath, tool).autofixMode;
  }
  if (deps._autofixMode) return deps._autofixMode;
  return tool === "edit" ? "deferred" : "immediate";
}

function debounceMutation(
  run: MutationRun,
  autofixMode: AutofixMode,
): Promise<ToolResultReturn> | undefined {
  if (run.deps._bypassDebounce) return undefined;
  const debounceMs = getDebounceMs();
  if (debounceMs <= 0) return undefined;
  return scheduleDebounced(run.sessionId, run.filePath, debounceMs, {
    ...run.deps,
    _autofixMode: autofixMode,
    _telemetryParticipantIds: [run.correlationId],
    _telemetryParticipantTotal: 1,
  });
}

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

async function refreshCachedExports(run: MutationRun): Promise<void> {
  const { runtime } = run.deps;
  const { filePath } = run;
  if (runtime.cachedExports.size === 0 || !(await pathExists(filePath))) return;
  const freshContent = await readOptionalText(filePath);
  if (!isCurrentMutation(run)) return;
  const exportRe = /export\s+(?:async\s+)?(?:function|class|const|let|type|interface)\s+(\w+)/g;
  for (const [name, file] of runtime.cachedExports) {
    if (path.resolve(file) === path.resolve(filePath)) runtime.cachedExports.delete(name);
  }
  if (freshContent === undefined) return;
  for (const match of freshContent.matchAll(exportRe)) {
    const name = match[1];
    if (!runtime.cachedExports.has(name)) runtime.cachedExports.set(name, filePath);
  }
}

function isCurrentMutation(run: MutationRun): boolean {
  return run.deps.runtime.isCurrentSession(run.generation);
}

async function joinInFlightPipeline(run: MutationRun, inFlight: InFlightPipeline): Promise<void> {
  run.deps.dbg(`tool_result: skipping duplicate concurrent state for ${run.filePath}`);
  if (inFlight.participantIds.length < 100) inFlight.participantIds.push(run.correlationId);
  inFlight.participantTotal += 1;
  await inFlight.promise;
}

function wasAnalyzedThisTurn(run: MutationRun, stateHash: string): boolean {
  const lastAnalyzed = run.deps.runtime.analyzedFiles.get(run.filePath);
  if (lastAnalyzed?.turnIndex !== run.deps.runtime.turnIndex) return false;
  if (lastAnalyzed.stateHash !== stateHash) return false;
  run.deps.dbg(`tool_result: skipping already-analyzed file state this turn for ${run.filePath}`);
  return true;
}

async function stampAnalyzedFile(run: MutationRun): Promise<void> {
  const { deps, filePath } = run;
  await createFileTime("default").readAsync(filePath);
  if (!isCurrentMutation(run) || deps.getFlag("no-read-guard")) return;
  await deps.runtime.readGuard.recordWrittenAsync(filePath);
}

function beginAnalysis(
  run: MutationRun,
  autofixMode: AutofixMode,
  initialStateHash: string,
  placement: MutationPlacement,
): MutationAnalysis | undefined {
  const { deps, filePath, workspaceRoot } = run;
  const { runtime, dbg } = deps;
  const toolResultStart = Date.now();
  dbg(`tool_result: tracking turn state for ${run.event.toolName} on ${filePath}`);
  if (placement.ignoredByProject) {
    dbg(`tool_result: skipping gitignored file ${filePath}`);
    return undefined;
  }
  const { dispatchCwd } = placement;
  const turnStateCwd = path.resolve(workspaceRoot);
  dbg(
    `tool_result: resolved dispatch cwd ${dispatchCwd} for ${filePath} (turnState cwd ${turnStateCwd})`,
  );
  const writeIndex = runtime.nextWriteIndex();
  return { autofixMode, toolResultStart, dispatchCwd, turnStateCwd, writeIndex, initialStateHash };
}

async function trackDiffRanges(
  run: MutationRun,
  diff: string,
  turnStateCwd: string,
  tracked: TrackedRanges,
): Promise<void> {
  const { dbg, cacheManager, runtime } = run.deps;
  dbg(`tool_result: diff content (first 500 chars): ${diff.substring(0, 500)}`);
  const ranges = parseDiffRanges(diff);
  tracked.ranges = ranges;
  const importsChanged = /import\s/.test(diff) || /from\s+['"]/.test(diff);
  dbg(`tool_result: parsed ${ranges.length} ranges, importsChanged=${importsChanged}`);
  for (const range of ranges) {
    dbg(`tool_result: adding range ${range.start}-${range.end} for ${run.filePath}`);
    await cacheManager.addModifiedRangeAsync(
      run.filePath,
      range,
      importsChanged,
      turnStateCwd,
      runtime.turnSessionId,
    );
  }
  const turnState = await cacheManager.readTurnStateAsync(turnStateCwd, runtime.turnSessionId);
  dbg(`tool_result: turn state after add: ${JSON.stringify(turnState)}`);
}

async function trackWholeFileRange(
  run: MutationRun,
  turnStateCwd: string,
  tracked: TrackedRanges,
  content: string,
): Promise<void> {
  const lineCount = content.split("\n").length;
  const hasImports = /^import\s/m.test(content);
  tracked.ranges = [{ start: 1, end: lineCount }];
  await run.deps.cacheManager.addModifiedRangeAsync(
    run.filePath,
    { start: 1, end: lineCount },
    hasImports,
    turnStateCwd,
    run.deps.runtime.turnSessionId,
  );
}

type WrittenContent =
  | { readonly kind: "absent" }
  | { readonly kind: "loaded"; readonly content: string }
  | { readonly kind: "failed"; readonly text: string; readonly stack: string | undefined };

async function readWrittenContent(run: MutationRun): Promise<WrittenContent> {
  if (run.tool !== "write" || !(await pathExists(run.filePath))) return { kind: "absent" };
  try {
    return { kind: "loaded", content: await readFile(run.filePath, "utf-8") };
  } catch (error) {
    return {
      kind: "failed",
      text: String(error),
      stack: error instanceof Error ? error.stack : undefined,
    };
  }
}

function logTurnStateTrackingError(
  dbg: (msg: string) => void,
  text: string,
  stack: string | undefined,
): void {
  dbg(`turn state tracking error: ${text}`);

  dbg(`turn state tracking error stack: ${stack}`);
}

async function trackModifiedRanges(
  run: MutationRun,
  turnStateCwd: string,
  written: WrittenContent,
): Promise<LineRange[] | undefined> {
  const { dbg } = run.deps;
  const tracked: TrackedRanges = {};
  try {
    const detailDiff = readObjectProperty(run.event.details, "diff");
    const diff = isString(detailDiff) ? detailDiff : undefined;
    dbg(
      `tool_result: details.diff=${diff ? "present" : "missing"}, details keys: ${Object.keys(run.event.details ?? {}).join(", ")}`,
    );
    if (run.tool === "edit" && diff) {
      await trackDiffRanges(run, diff, turnStateCwd, tracked);
    } else if (written.kind === "loaded") {
      await trackWholeFileRange(run, turnStateCwd, tracked, written.content);
    } else if (written.kind === "failed") {
      logTurnStateTrackingError(dbg, written.text, written.stack);
    }
  } catch (err) {
    logTurnStateTrackingError(dbg, String(err), err instanceof Error ? err.stack : undefined);
  }
  return tracked.ranges;
}

async function recordTurnStateTracking(
  run: MutationRun,
  analysis: MutationAnalysis,
  modifiedRanges: LineRange[] | undefined,
): Promise<void> {
  const { deps, filePath, event } = run;
  await recordProjectChange({
    runtime: deps.runtime,
    cwd: analysis.turnStateCwd,
    filePath,
    source: sourceForToolName(event.toolName, event.details),
    changedRange: singleRange(modifiedRanges),
    dbg: deps.dbg,
  });
  const turnStateMs = Date.now() - analysis.toolResultStart;
  logLatency({
    type: "phase",
    toolName: event.toolName,
    filePath,
    phase: "turn_state_tracking",
    durationMs: turnStateMs,
  });
  deps.dbg(`tool_result fired for: ${filePath} (turn_state: ${turnStateMs}ms)`);
}

function startPipeline(
  run: MutationRun,
  analysis: MutationAnalysis,
  modifiedRanges: LineRange[] | undefined,
): Promise<PipelineResult> {
  const { deps, filePath } = run;
  const { runtime, getFlag, getFlagSource, dbg } = deps;
  const { dispatchCwd } = analysis;
  return runPipeline(
    {
      filePath,
      cwd: dispatchCwd,
      projectRoot: analysis.turnStateCwd,
      toolName: run.event.toolName,
      autofixMode: analysis.autofixMode,
      modifiedRanges,
      telemetry: {
        model: runtime.telemetryModel,
        sessionId: runtime.telemetrySessionId,
        turnIndex: runtime.turnIndex,
        writeIndex: analysis.writeIndex,
        modelId: runtime.telemetryModelId,
        provider: runtime.telemetryProviderId,
      },
      getFlag,
      getFlagSource,
      dbg,
      seqState: {
        projectSeq: () => runtime.projectSeq,
        getFilesChangedSince: (seq: number) => runtime.getFilesChangedSince(seq),
      },
      turnEndCascadeSettleStart: () => runtime.getTurnEndCascadeSettleStart(),
      wordIndex: runtime.wordIndex,
      onWordIndexUpdated: (index) => {
        scheduleWordIndexPersist(dispatchCwd, index, dbg);
      },
    },
    {
      biomeClient: deps.biomeClient,
      ruffClient: deps.ruffClient,
      metricsClient: deps.metricsClient,
      getFormatService,
      fixedThisTurn: runtime.fixedThisTurn,
    },
  );
}

async function trackThenStartPipeline(
  run: MutationRun,
  analysis: MutationAnalysis,
  written: WrittenContent,
): Promise<PipelineResult | undefined> {
  await stampAnalyzedFile(run);
  if (!isCurrentMutation(run)) return undefined;
  const modifiedRanges = await trackModifiedRanges(run, analysis.turnStateCwd, written);
  if (!isCurrentMutation(run)) return undefined;
  await recordTurnStateTracking(run, analysis, modifiedRanges);
  if (!isCurrentMutation(run)) return undefined;
  return startPipeline(run, analysis, modifiedRanges);
}

function pipelineParticipants(run: MutationRun): PipelineParticipants {
  const { deps, correlationId } = run;
  const ids = [...(deps._telemetryParticipantIds ?? []), correlationId].slice(0, 100);
  const total =
    (deps._telemetryParticipantTotal ?? 0) +
    (deps._telemetryParticipantIds?.includes(correlationId) ? 0 : 1);
  return { ids, total };
}

function logPostEditPipelineFailed(run: MutationRun): void {
  logReadGuardEvent({
    event: "edit_post_edit_pipeline_failed",
    correlationId: run.correlationId,
    filePath: run.filePath,
    metadata: {
      tool: run.event.toolName,
      commitStatus: "committed",
      reasonCode: "pipeline_failed",
    },
  });
}

function logCommittedBatchSummary(
  run: MutationRun,
  analysis: MutationAnalysis,
  telemetry: InFlightPipeline,
  postEditStatus: "failed" | "succeeded",
): void {
  const { requestedEditIndexes, requestedEditTotal } = run;
  logReadGuardEvent({
    event: "edit_batch_summary",
    correlationId: run.correlationId,
    filePath: run.filePath,
    metadata: {
      tool: run.event.toolName,
      editBatchSummary: createReadGuardEditBatchSummary({
        requestedIndexes: requestedEditIndexes,
        requestedTotal: requestedEditTotal,
        resolvedIndexes: requestedEditIndexes,
        resolvedTotal: requestedEditTotal,
        appliedIndexes: requestedEditIndexes,
        appliedTotal: requestedEditTotal,
        participantIds: telemetry.participantIds,
        participantTotal: telemetry.participantTotal,
        commitStatus: "committed",
        postEditStatus,
        terminalStatus: postEditStatus === "failed" ? "failed" : "success",
        durationMs: Date.now() - analysis.toolResultStart,
      }),
    },
  });
}

function reportPipelineCrash(
  run: MutationRun,
  analysis: MutationAnalysis,
  telemetry: InFlightPipeline,
  pipelineErr: LspBoundaryValue,
): ToolResultReturn {
  const { deps, filePath, event } = run;
  const { runtime, getFlag, dbg } = deps;
  if (getFlag("lens-guard")) runtime.markGitGuardCacheUnknown("pipeline_crash");
  dbg(`runPipeline crashed: ${String(pipelineErr)}`);
  logPostEditPipelineFailed(run);
  logCommittedBatchSummary(run, analysis, telemetry, "failed");

  dbg(`runPipeline crash stack: ${pipelineErr instanceof Error ? pipelineErr.stack : undefined}`);
  if (!getFlag("no-lsp")) deps.resetLSPService({ fast: true, reason: "pipeline_crash" });

  logLatency({
    type: "tool_result",
    toolName: event.toolName,
    filePath,
    durationMs: Date.now() - analysis.toolResultStart,
    result: "pipeline_crash",
  });

  const notice = runtime.formatPipelineCrashNotice(filePath, pipelineErr);
  return {
    content: notice ? [...event.content, { type: "text", text: notice }] : event.content,
    isError: true,
  };
}

async function runAnalysisPipeline(
  run: MutationRun,
  analysis: MutationAnalysis,
  written: WrittenContent,
  behaviorWarnings: BehaviorWarning[],
): Promise<ToolResultReturn> {
  const { filePath } = run;
  const { initialStateHash } = analysis;
  const key = pipelineKey(run.sessionId, initialStateHash);
  const pipelinePromise = trackThenStartPipeline(run, analysis, written);
  const participants = pipelineParticipants(run);
  const telemetry: InFlightPipeline = {
    sessionId: run.sessionId,
    stateHash: initialStateHash,
    promise: pipelinePromise,
    participantIds: [...new Set(participants.ids)].slice(0, 100),
    participantTotal: participants.total,
  };
  let filePipelines = inFlightPipelines.get(filePath);
  if (!filePipelines) {
    filePipelines = new Map<string, InFlightPipeline>();
    inFlightPipelines.set(filePath, filePipelines);
  }
  filePipelines.set(key, telemetry);
  let result: PipelineResult | undefined;
  try {
    result = await pipelinePromise;
  } catch (pipelineErr) {
    return reportPipelineCrash(run, analysis, telemetry, pipelineErr);
  } finally {
    await settlePreAnalysisTurns(filePath);
    filePipelines.delete(key);
    if (filePipelines.size === 0) inFlightPipelines.delete(filePath);
  }
  if (!result) return undefined;
  return settleAnalysis(run, analysis, result, telemetry, behaviorWarnings);
}

interface SettledFileState {
  readonly stateHash: string;
  readonly existing: ReadonlySet<string>;
  readonly sideEffectContents: ReadonlyMap<string, string | Error>;
}

function changedFilePaths(run: MutationRun, result: PipelineResult): string[] {
  return [
    ...new Set([
      path.resolve(run.filePath),
      ...(result.changedFiles ?? []).map((changedFile) => path.resolve(changedFile)),
    ]),
  ];
}

async function readSideEffectContent(changedPath: string): Promise<string | Error> {
  try {
    return await readFile(changedPath, "utf-8");
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

async function loadSettledFileState(
  run: MutationRun,
  result: PipelineResult,
): Promise<SettledFileState> {
  const candidates = changedFilePaths(run, result);
  const [stateHash, existence] = await Promise.all([
    getFileStateHash(run.filePath),
    mapBounded(candidates, FS_FAN_OUT_LIMIT, pathExists),
  ]);
  const existing = new Set(candidates.filter((_candidate, index) => existence[index]));
  const primary = path.resolve(run.filePath);
  const sideEffectPaths = [...existing].filter((candidate) => candidate !== primary);
  const contents = await mapBounded(sideEffectPaths, FS_FAN_OUT_LIMIT, readSideEffectContent);
  const sideEffectContents = new Map(
    sideEffectPaths.map((sideEffectPath, index) => [sideEffectPath, contents[index]] as const),
  );
  return { stateHash, existing, sideEffectContents };
}

async function markChangedFilesWritten(
  run: MutationRun,
  result: PipelineResult,
  existing: ReadonlySet<string>,
): Promise<void> {
  if (run.deps.getFlag("no-read-guard")) return;
  for (const changedFile of changedFilePaths(run, result)) {
    if (!existing.has(changedFile)) continue;
    await run.deps.readGuard?.recordWrittenAsync(changedFile);
    if (!isCurrentMutation(run)) return;
  }
}

function queueDeferredAutofix(
  run: MutationRun,
  analysis: MutationAnalysis,
  result: PipelineResult,
  fileExists: boolean,
): boolean {
  const { deps, filePath } = run;
  if (result.isError || analysis.autofixMode !== "deferred" || !fileExists) {
    return false;
  }
  const newlyQueued = deps.runtime.deferMutation(
    filePath,
    analysis.dispatchCwd,
    run.tool,
    analysis.turnStateCwd,
    "autofix",
    deps.sessionId,
    run.resolutionBasis,
  );
  deps.dbg(`tool_result: queued deferred autofix for ${filePath}`);
  return newlyQueued;
}

function shouldQueueDeferredFormat(
  run: MutationRun,
  analysis: MutationAnalysis,
  result: PipelineResult,
  fileExists: boolean,
): boolean {
  const { getFlag } = run.deps;
  if (result.isError || getFlag("no-autoformat", run.filePath)) return false;
  if (analysis.autofixMode !== "deferred" && getFlag("immediate-format")) return false;
  return fileExists;
}

function queueDeferredFormat(
  run: MutationRun,
  analysis: MutationAnalysis,
  autofixNewlyQueued: boolean,
): void {
  const { deps, filePath, event } = run;
  const { dispatchCwd } = analysis;
  const isNewlyQueued = deps.runtime.deferFormat(
    filePath,
    dispatchCwd,
    run.tool,
    analysis.turnStateCwd,
    deps.sessionId,
    run.resolutionBasis,
  );
  deps.dbg(`tool_result: queued deferred format for ${filePath}`);
  logLatency({
    type: "phase",
    toolName: event.toolName,
    filePath,
    phase: "deferred_format_queued",
    durationMs: 0,
    metadata: { cwd: dispatchCwd },
  });
  if (!isNewlyQueued && !autofixNewlyQueued) return;
  publishFormatQueued({
    filePath,
    cwd: dispatchCwd,
    tool: run.tool,
    dbg: deps.dbg,
    kinds: analysis.autofixMode === "deferred" ? ["autofix", "format"] : ["format"],
  });
}

function queueDeferredMutations(
  run: MutationRun,
  analysis: MutationAnalysis,
  result: PipelineResult,
  fileExists: boolean,
): void {
  const autofixNewlyQueued = queueDeferredAutofix(run, analysis, result, fileExists);
  const formatQueued = shouldQueueDeferredFormat(run, analysis, result, fileExists);
  if (formatQueued) queueDeferredFormat(run, analysis, autofixNewlyQueued);
  if (!autofixNewlyQueued || formatQueued) return;
  publishFormatQueued({
    filePath: run.filePath,
    cwd: analysis.dispatchCwd,
    tool: run.tool,
    kinds: ["autofix"],
    dbg: run.deps.dbg,
  });
}

async function trackSideEffectChange(
  run: MutationRun,
  turnStateCwd: string,
  changedPath: string,
  content: string | Error | undefined,
): Promise<void> {
  const { dbg, cacheManager } = run.deps;
  if (content === undefined) return;
  if (content instanceof Error) {
    dbg(`tool_result: side-effect tracking failed for ${changedPath}: ${String(content)}`);
    return;
  }
  try {
    const lineCount = content.split("\n").length;
    const hasImports = /^import\s/m.test(content);
    await cacheManager.addModifiedRangeAsync(
      changedPath,
      { start: 1, end: lineCount },
      hasImports,
      turnStateCwd,
      run.deps.runtime.turnSessionId,
    );
    dbg(`tool_result: tracking choco-pi-lsp side-effect change for ${changedPath}`);
  } catch (err) {
    dbg(`tool_result: side-effect tracking failed for ${changedPath}: ${String(err)}`);
  }
}

async function trackSideEffectChanges(
  run: MutationRun,
  turnStateCwd: string,
  result: PipelineResult,
  fileState: SettledFileState,
): Promise<void> {
  for (const changedFile of result.changedFiles ?? []) {
    const resolvedChanged = path.resolve(changedFile);
    if (!fileState.existing.has(resolvedChanged)) continue;
    await recordProjectChange({
      runtime: run.deps.runtime,
      cwd: turnStateCwd,
      filePath: resolvedChanged,
      source: "autofix",
      dbg: run.deps.dbg,
    });
    if (!isCurrentMutation(run)) return;
    if (resolvedChanged === path.resolve(run.filePath)) continue;
    await trackSideEffectChange(
      run,
      turnStateCwd,
      resolvedChanged,
      fileState.sideEffectContents.get(resolvedChanged),
    );
    if (!isCurrentMutation(run)) return;
  }
}

function recordPipelineWarnings(runtime: RuntimeCoordinator, result: PipelineResult): void {
  if (result.cascadePromise) runtime.appendCascadePromise(result.cascadePromise);
  if (result.actionableWarnings?.length) {
    runtime.recordActionableWarnings(result.actionableWarnings);
  }
  if (result.codeQualityWarnings?.length) {
    runtime.recordCodeQualityWarnings(result.codeQualityWarnings);
  }
}

function autofixDescription(countStr: string | undefined): string | undefined {
  const count = Number.parseInt(countStr ?? "", 10);
  return Number.isFinite(count) && count > 0 ? `${count} issue(s) fixed` : undefined;
}

function recordTurnSummary(run: MutationRun, result: PipelineResult): void {
  const { filePath } = run;
  const { turnSummary } = run.deps.runtime;
  for (const d of result.diagnostics ?? []) {
    turnSummary.recordDiagnostic(d.filePath || filePath, {
      tool: d.tool,
      ruleId: d.rule ?? d.code,
      severity: d.severity,
      line: d.line,
      description: d.message,
    });
  }
  if (result.fixedCount && result.fixedCount > 0) {
    for (const label of result.autofixTools ?? []) {
      const [tool, countStr] = label.split(":");
      turnSummary.recordAutofix(filePath, {
        tool: tool || label,
        description: autofixDescription(countStr),
      });
    }
  }
  for (const tool of result.formattersUsed ?? []) {
    turnSummary.recordFormat(filePath, { tool });
  }
}

function syncInlineBlockers(run: MutationRun, analysis: MutationAnalysis, result: PipelineResult) {
  const { runtime } = run.deps;
  if (!result.inlineBlockerSummary) {
    runtime.clearInlineBlockers(run.filePath);
    return;
  }
  runtime.recordInlineBlockers(
    run.filePath,
    result.inlineBlockerSummary,
    analysis.writeIndex,
    result.inlineBlockerSources,
    result.inlineBlockerLines,
  );
}

async function syncGitGuard(
  run: MutationRun,
  analysis: MutationAnalysis,
  result: PipelineResult,
): Promise<void> {
  const { runtime, cacheManager, getFlag } = run.deps;
  await runtime.updateGitGuardStatusAsync(result.hasBlockers, result.output);
  if (!isCurrentMutation(run)) return;
  if (!getFlag("lens-guard")) return;
  await syncGitGuardRecordAsync(runtime, cacheManager, analysis.turnStateCwd, run.filePath);
  if (!isCurrentMutation(run)) return;
  if (result.isError && !result.hasBlockers) runtime.markGitGuardCacheUnknown("pipeline_error");
}

function attachAuthoritativeContent(
  event: ToolResultEvent,
  postMutation: PostMutation | undefined,
): AuthoritativeAttachment {
  if (!postMutation) return { content: event.content, oversized: false };
  const bytes = Buffer.byteLength(postMutation.content, "utf-8");
  const attach = bytes <= AUTHORITATIVE_CONTENT_MAX_BYTES;
  logLatency({
    type: "phase",
    phase: "authoritative_content_attachment_decision",
    filePath: postMutation.filePath,
    durationMs: 0,
    metadata: {
      path: postMutation.filePath,
      bytes,
      decision: attach ? "attached" : "size-capped",
    },
  });
  noteAuthoritativeContentAttachment(postMutation.filePath, attach);
  if (!attach) return { content: event.content, oversized: true };
  return {
    content: [
      ...event.content,
      {
        type: "text",
        text: `choco-pi-lsp applied autofix to ${postMutation.filePath}. The following full content is authoritative for subsequent edits:\n\n${postMutation.content}`,
      },
    ],
    oversized: false,
  };
}

function buildToolResultOutput(
  run: MutationRun,
  analysis: MutationAnalysis,
  result: PipelineResult,
  behaviorWarnings: BehaviorWarning[],
): ToolResultReturn {
  const { deps, filePath, event } = run;
  let output = result.output;
  if (behaviorWarnings.length > 0 && !result.hasBlockers) {
    output += `\n\n${deps.formatBehaviorWarnings(behaviorWarnings)}`;
  }
  logLatency({
    type: "tool_result",
    toolName: event.toolName,
    filePath,
    durationMs: Date.now() - analysis.toolResultStart,
    result: output ? "completed" : "no_output",
  });
  deps.runtime.reportedThisTurn.add(filePath);
  const postMutation = result.postMutation;
  const attachment = attachAuthoritativeContent(event, postMutation);
  if (postMutation && attachment.oversized) {
    const prefix = output ? `${output}\n\n` : "";
    output = `${prefix}⚠️ **File was modified by auto-format/fix. You MUST re-read ${postMutation.filePath} before making any further edits — the authoritative content is too large to attach.**`;
  }
  if (!output && !postMutation) return;
  return {
    content: output ? [...attachment.content, { type: "text", text: output }] : attachment.content,
  };
}

async function settleAnalysis(
  run: MutationRun,
  analysis: MutationAnalysis,
  result: PipelineResult,
  telemetry: InFlightPipeline,
  behaviorWarnings: BehaviorWarning[],
): Promise<ToolResultReturn> {
  const { deps, filePath, event } = run;
  const fileState = await loadSettledFileState(run, result);
  if (!isCurrentMutation(run)) return undefined;
  if (readObjectProperty(event.details, "piLensPartialApply") !== true) {
    if (result.isError) logPostEditPipelineFailed(run);
    logCommittedBatchSummary(run, analysis, telemetry, result.isError ? "failed" : "succeeded");
  }
  deps.runtime.analyzedFiles.set(filePath, {
    turnIndex: deps.runtime.turnIndex,
    stateHash: fileState.stateHash,
  });
  await markChangedFilesWritten(run, result, fileState.existing);
  if (!isCurrentMutation(run)) return undefined;
  queueDeferredMutations(run, analysis, result, fileState.existing.has(path.resolve(filePath)));
  await trackSideEffectChanges(run, analysis.turnStateCwd, result, fileState);
  if (!isCurrentMutation(run)) return undefined;
  recordPipelineWarnings(deps.runtime, result);
  if (deps.getFlag("lens-turn-summary")) recordTurnSummary(run, result);
  syncInlineBlockers(run, analysis, result);
  await syncGitGuard(run, analysis, result);
  if (!isCurrentMutation(run)) return undefined;
  if (result.isError) {
    return { content: [...event.content, { type: "text", text: result.output }], isError: true };
  }
  return buildToolResultOutput(run, analysis, result, behaviorWarnings);
}

async function analyzeMutation(
  run: MutationRun,
  behaviorWarnings: BehaviorWarning[],
): Promise<ToolResultReturn> {
  if (isHostToolResultFailure(run.event)) return reportHostFailure(run);
  const turn = claimPreAnalysisTurn(run.filePath);
  let prepared: PreparedMutation;
  try {
    await turn.ready;
    prepared = await prepareMutationAnalysis(run, behaviorWarnings);
  } finally {
    turn.release();
  }
  return prepared.outcome;
}

interface MutationState {
  readonly stateHash: string;
  readonly written: WrittenContent;
}

async function readMutationState(run: MutationRun): Promise<MutationState> {
  const [stateHash, written] = await Promise.all([
    getFileStateHash(run.filePath),
    readWrittenContent(run),
  ]);
  return { stateHash, written };
}

async function prepareMutationAnalysis(
  run: MutationRun,
  behaviorWarnings: BehaviorWarning[],
): Promise<PreparedMutation> {
  const generation = run.deps.runtime.sessionGeneration;
  const placement = await resolveMutationPlacement(run);
  if (!run.deps.runtime.isCurrentSession(generation)) return NO_MUTATION_OUTCOME;
  const autofixMode = resolveAutofixMode(run);
  const debounced = debounceMutation(run, autofixMode);
  if (debounced) return { outcome: debounced };

  await run.deps.readGuard?.recordWrittenAsync(run.filePath);
  if (!run.deps.runtime.isCurrentSession(generation)) return NO_MUTATION_OUTCOME;
  await refreshCachedExports(run);
  if (!run.deps.runtime.isCurrentSession(generation)) return NO_MUTATION_OUTCOME;
  let state = await readMutationState(run);
  if (!run.deps.runtime.isCurrentSession(generation)) return NO_MUTATION_OUTCOME;
  const otherSessions = otherSessionPipelines(run, state.stateHash);
  if (otherSessions.length > 0) {
    await Promise.allSettled(otherSessions);
    state = await readMutationState(run);
    if (!run.deps.runtime.isCurrentSession(generation)) return NO_MUTATION_OUTCOME;
  }
  const { stateHash, written } = state;
  const inFlight = inFlightPipelines.get(run.filePath)?.get(pipelineKey(run.sessionId, stateHash));
  if (inFlight) return { outcome: joinInFlightPipeline(run, inFlight) };
  if (wasAnalyzedThisTurn(run, stateHash)) return NO_MUTATION_OUTCOME;

  const analysis = beginAnalysis(run, autofixMode, stateHash, placement);
  if (!analysis) return NO_MUTATION_OUTCOME;
  return { outcome: runAnalysisPipeline(run, analysis, written, behaviorWarnings) };
}

export async function handleToolResult(deps: ToolResultDeps): Promise<{
  content: ToolResultContent;
  isError?: boolean;
} | void> {
  const { event, runtime } = deps;
  const generation = runtime.sessionGeneration;
  const target = resolveResultTarget(deps);
  if (!target) return;
  const { filePath, workspaceRoot } = target;
  const behaviorWarnings = deps.agentBehaviorRecord(event.toolName, filePath);
  const shellCommand = event.toolName === "bash" ? shellCommandFromInput(event.input) : undefined;
  const writtenPaths =
    shellCommand === undefined ? [] : await shellWrittenPaths(deps, shellCommand, workspaceRoot);
  if (!runtime.isCurrentSession(generation)) return undefined;
  const syntheticWriteContent =
    writtenPaths.length > 0 ? await analyzeShellWrites(deps, writtenPaths, generation) : [];
  if (!runtime.isCurrentSession(generation)) return undefined;
  if (shellCommand !== undefined) await recordShellAccess(deps, shellCommand, workspaceRoot);
  if (!runtime.isCurrentSession(generation)) return undefined;
  await registerResultSearchReads(deps, workspaceRoot);
  if (!runtime.isCurrentSession(generation)) return undefined;

  const tool = mutationToolName(event.toolName);
  if (!tool) {
    deps.dbg(`tool_result: skipped turn tracking - toolName="${event.toolName}" (not write/edit)`);
    if (syntheticWriteContent.length === 0) return undefined;
    return { content: [...event.content, ...syntheticWriteContent] };
  }
  if (!filePath) {
    deps.dbg(`tool_result: skipped turn tracking - no filePath for toolName="${event.toolName}"`);
    return;
  }
  if (isExternalOrVendorFile(filePath, workspaceRoot)) {
    deps.dbg(
      `tool_result: skipped pipeline - file outside project root or in node_modules: ${filePath}`,
    );
    return;
  }
  return analyzeMutation(
    {
      deps,
      event,
      tool,
      filePath,
      resolutionBasis: target.resolutionBasis,
      workspaceRoot,
      sessionId: runtime.turnSessionId,
      generation,
      correlationId: getReadGuardCorrelationId(event),
      requestedEditIndexes: getRequestedEditIndexes(event),
      requestedEditTotal: getRequestedEditCount(event),
    },
    behaviorWarnings,
  );
}
