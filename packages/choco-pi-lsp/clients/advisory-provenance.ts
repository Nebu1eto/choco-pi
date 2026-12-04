import { arr, bool, compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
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
    const code = hasErrorCode(error) ? (error.code ?? "unknown") : "unknown";
    return code === "ENOENT" ? "missing" : `unreadable:${code}`;
  }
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
    const code = hasErrorCode(error) ? (error.code ?? "unknown") : "unknown";
    return {
      path: resolved,
      role,
      mtimeMs: -1,
      size: -1,
      sha256: code === "ENOENT" ? "missing" : `unreadable:${code}`,
    };
  }
}

export function snapshotAdvisoryProvenance(args: {
  cwd: string;
  runtime: Pick<RuntimeCoordinator, "telemetrySessionId" | "projectSeq" | "turnIndex">;
  generation: number;
  files: Array<{ path: string; role: AdvisoryFileRole }>;
  capturedAt?: number;
  truncated?: boolean;
}): AdvisoryProvenance {
  const seen = new Set<string>();
  const files: AdvisoryFileProvenance[] = [];
  for (const file of args.files) {
    const key = advisoryPathKey(file.path, args.cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(snapshotOne(file.path, args.cwd, file.role));
  }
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
  resolved: string,
  key: string,
  stat: fs.Stats,
): CapturedFileCheck {
  const reasons: string[] = [];
  if (stat.mtimeMs !== captured.mtimeMs || stat.size !== captured.size) {
    reasons.push(`metadata-changed:${key}`);
  }
  const currentHash = advisoryFileHash(resolved);
  const unknown = currentHash.startsWith("unreadable:");
  if (unknown) reasons.push(`${currentHash}:${key}`);
  else if (currentHash !== captured.sha256) reasons.push(`content-changed:${key}`);
  return { key, reasons, unknown, deleted: false };
}

function checkCapturedFile(captured: AdvisoryFileProvenance, cwd: string): CapturedFileCheck {
  const resolved = path.resolve(cwd, captured.path);
  const key = advisoryPathKey(resolved, cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    const code = hasErrorCode(error) ? (error.code ?? "unknown") : "unknown";
    return unstattableFileCheck(captured, key, code);
  }
  if (captured.sha256.startsWith("unreadable:")) {
    return { key, reasons: [`capture-unreadable:${key}`], unknown: true, deleted: false };
  }
  if (captured.sha256 === "missing") {
    return { key, reasons: [`created:${key}`], unknown: false, deleted: false };
  }
  return capturedContentCheck(captured, resolved, key, stat);
}

export function validateAdvisoryProvenance(
  record: { provenance?: unknown },
  cwd: string,
  runtime?: Pick<RuntimeCoordinator, "telemetrySessionId" | "projectSeq" | "turnIndex">,
): AdvisoryValidation {
  const provenance = parseAdvisoryProvenance(record.provenance);
  if (!provenance) {
    return {
      status: "unknown",
      reasons: ["malformed-or-legacy-provenance"],
      allFilesDeleted: false,
      changedPathCount: 0,
    };
  }
  const reasons: string[] = [];
  let unknown = provenance.truncated === true;
  if (unknown) reasons.push("truncated-provenance");
  if (runtime && provenance.revision.sessionId !== runtime.telemetrySessionId) {
    reasons.push("session-mismatch");
  }
  let deletedFiles = 0;
  const changedPaths = new Set<string>();
  for (const captured of provenance.files) {
    const check = checkCapturedFile(captured, cwd);
    reasons.push(...check.reasons);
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
    if (scannedAtMs !== undefined && stat.mtimeMs > scannedAtMs + MTIME_DRIFT_TOLERANCE_MS) {
      return "stale";
    }
    return "live";
  } catch (error) {
    const code = hasErrorCode(error) ? (error.code ?? "unknown") : "unknown";
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
  }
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

export function partitionFindingsByCitedPath<T>(args: {
  findings: readonly T[];
  cwd: string;
  citedPath: (finding: T) => string | undefined;
  maxUniquePaths?: number;
  scannedAt?: string | number;
  onMissing?: FindingMissingPolicy;
  existence?: (resolvedPath: string, scannedAtMs?: number) => FindingPathFreshness;
}): FindingPathPartition<T> {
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
