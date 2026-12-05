import { arr, bool, compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { finite, hasErrorCode, isFiniteNumber, type LspBoundaryValue } from "./runtime-guards.ts";
import type { RuntimeCoordinator } from "./runtime-coordinator.ts";
import { logLatency } from "./latency-logger.ts";
import { normalizeMapKey, toProjectRelativePath } from "./path-utils.ts";
import { resolveRunnerPath } from "./dispatch/runner-context.ts";
import { MTIME_DRIFT_TOLERANCE_MS } from "./blocker-freshness.ts";

export type AdvisoryFileRole = "source" | "test" | "affected";

function advisoryProvenanceSchema(fileRules: { minFiles: number; sha256Pattern: string }) {
  return obj(
    {
      revision: obj(
        {
          sessionId: str(),
          projectSeq: finite(),
          turnIndex: finite(),
          generation: finite(),
          capturedAt: finite(),
        },
        { open: true },
      ),
      files: arr(
        obj(
          {
            path: str(),
            role: oneOf(["source", "test", "affected"]),
            mtimeMs: finite(),
            size: finite(),
            sha256: str({ pattern: fileRules.sha256Pattern }),
          },
          { open: true },
        ),
        { minItems: fileRules.minFiles },
      ),
      truncated: opt(bool()),
    },
    { open: true },
  );
}

const AdvisoryProvenanceSchema = advisoryProvenanceSchema({
  minFiles: 1,
  sha256Pattern: "^(?:[a-f0-9]{64}|missing|unreadable:.*)$",
});
const isAdvisoryProvenanceRecord = compile(AdvisoryProvenanceSchema).check;

export const CachedAdvisoryProvenanceSchema = advisoryProvenanceSchema({
  minFiles: 0,
  sha256Pattern: "",
});

export interface AdvisoryFileProvenance {
  path: string;
  role: AdvisoryFileRole;
  mtimeMs: number;
  size: number;
  sha256: string;
}

export interface AdvisoryProvenance {
  revision: {
    sessionId: string;
    projectSeq: number;
    turnIndex: number;
    generation: number;
    capturedAt: number;
  };
  files: AdvisoryFileProvenance[];
  truncated?: boolean;
}

export interface AdvisoryValidation {
  status: "current" | "superseded" | "unknown";
  reasons: string[];
  allFilesDeleted: boolean;
  changedPathCount: number;
}

export const MAX_ADVISORY_AFFECTED_FILES = 256;

export function advisoryPathKey(filePath: string, cwd: string): string {
  return normalizeMapKey(path.resolve(cwd, filePath));
}

export function advisoryFileHash(filePath: string): string {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch (error) {
    return unhashableMarker(error);
  }
}

export async function advisoryFileHashAsync(filePath: string): Promise<string> {
  try {
    return createHash("sha256")
      .update(await fsp.readFile(filePath))
      .digest("hex");
  } catch (error) {
    return unhashableMarker(error);
  }
}

function errorCodeOf(error: LspBoundaryValue): string {
  return hasErrorCode(error) ? (error.code ?? "unknown") : "unknown";
}

function unhashableMarker(error: LspBoundaryValue): string {
  const code = errorCodeOf(error);
  return code === "ENOENT" ? "missing" : `unreadable:${code}`;
}

function snapshotOne(
  filePath: string,
  cwd: string,
  role: AdvisoryFileRole,
): AdvisoryFileProvenance {
  const resolved = path.resolve(cwd, filePath);
  try {
    const stat = fs.statSync(resolved);
    return {
      path: resolved,
      role,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: advisoryFileHash(resolved),
    };
  } catch (error) {
    return unstattableProvenance(resolved, role, error);
  }
}

async function snapshotOneAsync(
  filePath: string,
  cwd: string,
  role: AdvisoryFileRole,
): Promise<AdvisoryFileProvenance> {
  const resolved = path.resolve(cwd, filePath);
  try {
    const stat = await fsp.stat(resolved);
    return {
      path: resolved,
      role,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: await advisoryFileHashAsync(resolved),
    };
  } catch (error) {
    return unstattableProvenance(resolved, role, error);
  }
}

function unstattableProvenance(
  resolved: string,
  role: AdvisoryFileRole,
  error: LspBoundaryValue,
): AdvisoryFileProvenance {
  return { path: resolved, role, mtimeMs: -1, size: -1, sha256: unhashableMarker(error) };
}

interface SnapshotAdvisoryProvenanceArgs {
  cwd: string;
  runtime: Pick<RuntimeCoordinator, "telemetrySessionId" | "projectSeq" | "turnIndex">;
  generation: number;
  files: Array<{ path: string; role: AdvisoryFileRole }>;
  capturedAt?: number;
  truncated?: boolean;
}

function uniqueProvenanceFiles(
  args: SnapshotAdvisoryProvenanceArgs,
): Array<{ path: string; role: AdvisoryFileRole }> {
  const seen = new Set<string>();
  return args.files.filter((file) => {
    const key = advisoryPathKey(file.path, args.cwd);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function provenanceFrom(
  args: SnapshotAdvisoryProvenanceArgs,
  files: AdvisoryFileProvenance[],
): AdvisoryProvenance {
  const provenance: AdvisoryProvenance = {
    revision: {
      sessionId: args.runtime.telemetrySessionId,
      projectSeq: args.runtime.projectSeq,
      turnIndex: args.runtime.turnIndex,
      generation: args.generation,
      capturedAt: args.capturedAt ?? Date.now(),
    },
    files,
  };
  if (args.truncated) provenance.truncated = true;
  return provenance;
}

export function snapshotAdvisoryProvenance(
  args: SnapshotAdvisoryProvenanceArgs,
): AdvisoryProvenance {
  const files = uniqueProvenanceFiles(args).map((file) =>
    snapshotOne(file.path, args.cwd, file.role),
  );
  return provenanceFrom(args, files);
}

export async function snapshotAdvisoryProvenanceAsync(
  args: SnapshotAdvisoryProvenanceArgs,
): Promise<AdvisoryProvenance> {
  const files = await mapBounded(uniqueProvenanceFiles(args), FS_FAN_OUT_LIMIT, (file) =>
    snapshotOneAsync(file.path, args.cwd, file.role),
  );
  return provenanceFrom(args, files);
}

function parseAdvisoryProvenance(value: LspBoundaryValue): AdvisoryProvenance | undefined {
  return isAdvisoryProvenanceRecord(value) ? value : undefined;
}

interface CapturedFileCheck {
  readonly key: string;
  readonly reasons: string[];
  readonly unknown: boolean;
  readonly deleted: boolean;
}

function unstattableFileCheck(
  captured: AdvisoryFileProvenance,
  key: string,
  code: string,
): CapturedFileCheck {
  if (code !== "ENOENT") {
    return { key, reasons: [`unreadable:${key}:${code}`], unknown: true, deleted: false };
  }
  if (captured.sha256 === "missing") return { key, reasons: [], unknown: false, deleted: false };
  return { key, reasons: [`missing:${key}`], unknown: false, deleted: true };
}

function capturedContentCheck(
  captured: AdvisoryFileProvenance,
  key: string,
  stat: fs.Stats,
  currentHash: string,
): CapturedFileCheck {
  const reasons: string[] = [];
  if (stat.mtimeMs !== captured.mtimeMs || stat.size !== captured.size) {
    reasons.push(`metadata-changed:${key}`);
  }
  const unknown = currentHash.startsWith("unreadable:");
  if (unknown) reasons.push(`${currentHash}:${key}`);
  else if (currentHash !== captured.sha256) reasons.push(`content-changed:${key}`);
  return { key, reasons, unknown, deleted: false };
}

function capturedMarkerCheck(
  captured: AdvisoryFileProvenance,
  key: string,
): CapturedFileCheck | undefined {
  if (captured.sha256.startsWith("unreadable:")) {
    return { key, reasons: [`capture-unreadable:${key}`], unknown: true, deleted: false };
  }
  if (captured.sha256 === "missing") {
    return { key, reasons: [`created:${key}`], unknown: false, deleted: false };
  }
  return undefined;
}

function checkCapturedFile(captured: AdvisoryFileProvenance, cwd: string): CapturedFileCheck {
  const resolved = path.resolve(cwd, captured.path);
  const key = advisoryPathKey(resolved, cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    return unstattableFileCheck(captured, key, errorCodeOf(error));
  }
  return (
    capturedMarkerCheck(captured, key) ??
    capturedContentCheck(captured, key, stat, advisoryFileHash(resolved))
  );
}

async function checkCapturedFileAsync(
  captured: AdvisoryFileProvenance,
  cwd: string,
): Promise<CapturedFileCheck> {
  const resolved = path.resolve(cwd, captured.path);
  const key = advisoryPathKey(resolved, cwd);
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolved);
  } catch (error) {
    return unstattableFileCheck(captured, key, errorCodeOf(error));
  }
  return (
    capturedMarkerCheck(captured, key) ??
    capturedContentCheck(captured, key, stat, await advisoryFileHashAsync(resolved))
  );
}

export function validateAdvisoryProvenance(
  record: { provenance?: unknown },
  cwd: string,
  runtime?: Pick<RuntimeCoordinator, "telemetrySessionId" | "projectSeq" | "turnIndex">,
): AdvisoryValidation {
  const provenance = parseAdvisoryProvenance(record.provenance);
  if (!provenance) return malformedProvenanceValidation();
  return summarizeProvenanceChecks(
    provenance,
    provenance.files.map((captured) => checkCapturedFile(captured, cwd)),
    runtime,
  );
}

export async function validateAdvisoryProvenanceAsync(
  record: { provenance?: unknown },
  cwd: string,
  runtime?: Pick<RuntimeCoordinator, "telemetrySessionId" | "projectSeq" | "turnIndex">,
): Promise<AdvisoryValidation> {
  const provenance = parseAdvisoryProvenance(record.provenance);
  if (!provenance) return malformedProvenanceValidation();
  const checks = await mapBounded(provenance.files, FS_FAN_OUT_LIMIT, (captured) =>
    checkCapturedFileAsync(captured, cwd),
  );
  return summarizeProvenanceChecks(provenance, checks, runtime);
}

function malformedProvenanceValidation(): AdvisoryValidation {
  return {
    status: "unknown",
    reasons: ["malformed-or-legacy-provenance"],
    allFilesDeleted: false,
    changedPathCount: 0,
  };
}

function summarizeProvenanceChecks(
  provenance: AdvisoryProvenance,
  checks: readonly CapturedFileCheck[],
  runtime: Pick<RuntimeCoordinator, "telemetrySessionId"> | undefined,
): AdvisoryValidation {
  const reasons: string[] = [];
  let unknown = provenance.truncated === true;
  if (unknown) reasons.push("truncated-provenance");
  if (runtime && provenance.revision.sessionId !== runtime.telemetrySessionId) {
    reasons.push("session-mismatch");
  }
  let deletedFiles = 0;
  const changedPaths = new Set<string>();
  for (const check of checks) {
    for (const reason of check.reasons) reasons.push(reason);
    if (check.unknown) unknown = true;
    if (check.deleted) deletedFiles += 1;
    if (check.reasons.length > 0) changedPaths.add(check.key);
  }
  const allFilesDeleted = deletedFiles === provenance.files.length;
  if (unknown)
    return { status: "unknown", reasons, allFilesDeleted, changedPathCount: changedPaths.size };
  return reasons.length > 0
    ? { status: "superseded", reasons, allFilesDeleted, changedPathCount: changedPaths.size }
    : { status: "current", reasons: [], allFilesDeleted, changedPathCount: 0 };
}

export const MAX_FINDING_PATH_STATS = MAX_ADVISORY_AFFECTED_FILES;

const MAX_LOGGED_DEAD_PATHS = 3;

export type FindingPathFreshness = "live" | "stale" | "missing" | "unknown";

export type FindingPathExistence = "live" | "missing" | "unknown";

export type FindingMissingPolicy = "drop" | "demote";

export function findingPathFreshness(
  resolvedPath: string,
  scannedAtMs?: number,
): FindingPathFreshness {
  try {
    const stat = fs.statSync(resolvedPath);
    return freshnessOf(stat, scannedAtMs);
  } catch (error) {
    return unstattableFreshness(error);
  }
}

export async function findingPathFreshnessAsync(
  resolvedPath: string,
  scannedAtMs?: number,
): Promise<FindingPathFreshness> {
  try {
    return freshnessOf(await fsp.stat(resolvedPath), scannedAtMs);
  } catch (error) {
    return unstattableFreshness(error);
  }
}

function freshnessOf(stat: fs.Stats, scannedAtMs: number | undefined): FindingPathFreshness {
  if (scannedAtMs !== undefined && stat.mtimeMs > scannedAtMs + MTIME_DRIFT_TOLERANCE_MS) {
    return "stale";
  }
  return "live";
}

function unstattableFreshness(error: LspBoundaryValue): FindingPathFreshness {
  const code = errorCodeOf(error);
  return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
}

export function findingPathExistence(resolvedPath: string): FindingPathExistence {
  const freshness = findingPathFreshness(resolvedPath);
  return freshness === "stale" ? "live" : freshness;
}

export function parseScannedAtMs(scannedAt: string | number | undefined): number | undefined {
  if (scannedAt === undefined || scannedAt === null || scannedAt === "") {
    return undefined;
  }
  const ms = isFiniteNumber(scannedAt) ? scannedAt : Date.parse(scannedAt);
  return Number.isFinite(ms) ? ms : undefined;
}

export interface FindingPathPartition<T> {
  live: T[];
  stale: T[];
  dropped: T[];
  deadPaths: string[];
  stalePaths: string[];
  statCount: number;
  truncated: boolean;
}

interface CitedPathProbe {
  readonly limit: number;
  readonly probe: (resolvedPath: string, scannedAtMs?: number) => FindingPathFreshness;
  readonly scannedAtMs: number | undefined;
  readonly onMissing: FindingMissingPolicy;
  readonly verdicts: Map<string, FindingPathFreshness>;
  readonly deadPaths: string[];
  readonly stalePaths: string[];
  truncated: boolean;
}

function probeCitedPath(state: CitedPathProbe, cwd: string, cited: string): FindingPathFreshness {
  const resolved = resolveRunnerPath(cwd, cited);
  const known = state.verdicts.get(resolved);
  if (known !== undefined) return known;
  if (state.verdicts.size >= state.limit) {
    state.truncated = true;
    return "live";
  }
  let verdict = state.probe(resolved, state.scannedAtMs);
  if (verdict === "missing" && state.onMissing === "demote") verdict = "stale";
  state.verdicts.set(resolved, verdict);
  if (verdict === "missing") state.deadPaths.push(resolved);
  else if (verdict === "stale") state.stalePaths.push(resolved);
  return verdict;
}

interface PartitionFindingsArgs<T> {
  findings: readonly T[];
  cwd: string;
  citedPath: (finding: T) => string | undefined;
  maxUniquePaths?: number;
  scannedAt?: string | number;
  onMissing?: FindingMissingPolicy;
  existence?: (resolvedPath: string, scannedAtMs?: number) => FindingPathFreshness;
}

interface PartitionFindingsAsyncArgs<T> extends Omit<PartitionFindingsArgs<T>, "existence"> {
  existence?: (resolvedPath: string, scannedAtMs?: number) => Promise<FindingPathFreshness>;
}

export function partitionFindingsByCitedPath<T>(
  args: PartitionFindingsArgs<T>,
): FindingPathPartition<T> {
  const state: CitedPathProbe = {
    limit: args.maxUniquePaths ?? MAX_FINDING_PATH_STATS,
    probe: args.existence ?? findingPathFreshness,
    scannedAtMs: parseScannedAtMs(args.scannedAt),
    onMissing: args.onMissing ?? "drop",
    verdicts: new Map(),
    deadPaths: [],
    stalePaths: [],
    truncated: false,
  };
  const rawVerdicts = new Map<string, FindingPathFreshness>();
  const live: T[] = [];
  const stale: T[] = [];
  const dropped: T[] = [];
  for (const finding of args.findings) {
    const cited = args.citedPath(finding);
    if (!cited) {
      live.push(finding);
      continue;
    }
    let verdict = rawVerdicts.get(cited);
    if (verdict === undefined) {
      verdict = probeCitedPath(state, args.cwd, cited);
      rawVerdicts.set(cited, verdict);
    }
    if (verdict === "missing") dropped.push(finding);
    else if (verdict === "stale") stale.push(finding);
    else live.push(finding);
  }
  return {
    live,
    stale,
    dropped,
    deadPaths: state.deadPaths,
    stalePaths: state.stalePaths,
    statCount: state.verdicts.size,
    truncated: state.truncated,
  };
}

function pathsToProbe<T>(args: PartitionFindingsAsyncArgs<T>, limit: number): string[] {
  const ordered = new Set<string>();
  for (const finding of args.findings) {
    const cited = args.citedPath(finding);
    if (!cited) continue;
    const resolved = resolveRunnerPath(args.cwd, cited);
    if (ordered.has(resolved) || ordered.size >= limit) continue;
    ordered.add(resolved);
  }
  return [...ordered];
}

export async function partitionFindingsByCitedPathAsync<T>(
  args: PartitionFindingsAsyncArgs<T>,
): Promise<FindingPathPartition<T>> {
  const limit = args.maxUniquePaths ?? MAX_FINDING_PATH_STATS;
  const scannedAtMs = parseScannedAtMs(args.scannedAt);
  const probe = args.existence ?? findingPathFreshnessAsync;
  const resolvedPaths = pathsToProbe(args, limit);
  const verdicts = await mapBounded(resolvedPaths, FS_FAN_OUT_LIMIT, (resolved) =>
    probe(resolved, scannedAtMs),
  );
  const probed = new Map(resolvedPaths.map((resolved, i) => [resolved, verdicts[i]] as const));
  return partitionFindingsByCitedPath({
    ...args,
    maxUniquePaths: limit,
    existence: (resolved) => probed.get(resolved) ?? "live",
  });
}

export function dropFindingsForMissingPaths<T>(args: {
  store: string;
  findings: readonly T[];
  cwd: string;
  citedPath: (finding: T) => string | undefined;
  maxUniquePaths?: number;
  existence?: (resolvedPath: string, scannedAtMs?: number) => FindingPathFreshness;
}): T[] {
  const partition = partitionFindingsByCitedPath(args);
  emitDeadPathDropRecord(args.store, args.cwd, partition);
  return partition.live;
}

export interface FindingFreshnessGate<T> {
  live: T[];
  stale: T[];
}

export function gateFindingsByPathFreshness<T>(args: {
  store: string;
  findings: readonly T[];
  cwd: string;
  scannedAt?: string | number;
  citedPath: (finding: T) => string | undefined;
  maxUniquePaths?: number;
  onMissing?: FindingMissingPolicy;
  existence?: (resolvedPath: string, scannedAtMs?: number) => FindingPathFreshness;
}): FindingFreshnessGate<T> {
  const partition = partitionFindingsByCitedPath(args);
  emitDeadPathDropRecord(args.store, args.cwd, partition);
  emitStaleLineDemoteRecord(args.store, args.cwd, args.scannedAt, partition);
  return { live: partition.live, stale: partition.stale };
}

export async function gateFindingsByPathFreshnessAsync<T>(
  args: PartitionFindingsAsyncArgs<T> & { store: string },
): Promise<FindingFreshnessGate<T>> {
  const partition = await partitionFindingsByCitedPathAsync(args);
  emitDeadPathDropRecord(args.store, args.cwd, partition);
  emitStaleLineDemoteRecord(args.store, args.cwd, args.scannedAt, partition);
  return { live: partition.live, stale: partition.stale };
}

interface DeadPathMetadata {
  store: string;
  droppedDeadPaths: number;
  deadPathCount: number;
  deliveredCount: number;
  statCount: number;
  samplePaths: string[];
  truncated?: boolean;
}

interface StalePathMetadata {
  store: string;
  demotedStalePaths: number;
  stalePathCount: number;
  deliveredCount: number;
  statCount: number;
  samplePaths: string[];
  scannedAt?: string;
  truncated?: boolean;
}

function emitDeadPathDropRecord<T>(
  store: string,
  cwd: string,
  partition: FindingPathPartition<T>,
): void {
  if (partition.dropped.length === 0) return;
  let metadata: DeadPathMetadata = {
    store,
    droppedDeadPaths: partition.dropped.length,
    deadPathCount: partition.deadPaths.length,
    deliveredCount: partition.live.length,
    statCount: partition.statCount,
    samplePaths: partition.deadPaths
      .slice(0, MAX_LOGGED_DEAD_PATHS)
      .map((deadPath) => toProjectRelativePath(deadPath, cwd)),
  };
  if (partition.truncated) metadata = { ...metadata, truncated: true };
  logLatency({
    type: "phase",
    phase: "finding_dead_path_drop",
    filePath: cwd,
    durationMs: 0,
    metadata: { ...metadata },
  });
}

function emitStaleLineDemoteRecord<T>(
  store: string,
  cwd: string,
  scannedAt: string | number | undefined,
  partition: FindingPathPartition<T>,
): void {
  if (partition.stale.length === 0) return;
  let metadata: StalePathMetadata = {
    store,
    demotedStalePaths: partition.stale.length,
    stalePathCount: partition.stalePaths.length,
    deliveredCount: partition.live.length,
    statCount: partition.statCount,
    samplePaths: partition.stalePaths
      .slice(0, MAX_LOGGED_DEAD_PATHS)
      .map((stalePath) => toProjectRelativePath(stalePath, cwd)),
  };
  if (scannedAt !== undefined) metadata = { ...metadata, scannedAt: String(scannedAt) };
  if (partition.truncated) metadata = { ...metadata, truncated: true };
  logLatency({
    type: "phase",
    phase: "finding_stale_line_demote",
    filePath: cwd,
    durationMs: 0,
    metadata: { ...metadata },
  });
}

export function provenanceStamp(provenance: LspBoundaryValue): string {
  const parsed = parseAdvisoryProvenance(provenance);
  if (!parsed) return "session unknown / turn unknown / generation unknown";
  return `session ${parsed.revision.sessionId} / turn ${parsed.revision.turnIndex} / generation ${parsed.revision.generation}`;
}
