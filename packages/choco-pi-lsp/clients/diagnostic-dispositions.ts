import {
  compile,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { commitBoundedDurableStoreAsync, commitDurableStore } from "./durable-store.ts";
import { logDispositionEvent } from "./disposition-logger.ts";
import { publishDisposition } from "./disposition-publish.ts";
import { getProjectDataDir, getProjectDataDirAsync } from "./file-utils.ts";
import { normalizeMapKey } from "./path-utils.ts";
import { lineContentHash } from "./read-guard.ts";
import type { LspBoundaryValue } from "./runtime-guards.ts";
import type { RuntimeGuard } from "../tools/runtime-values.ts";

export interface DispositionCandidate {
  tool?: string;
  rule?: string;
  message: string;
  line?: number;
  semantic?: string;
}

export type Disposition = "false-positive" | "suppress" | "defer" | "flagged";
export type PersistedDisposition = Exclude<Disposition, "defer">;

export interface DispositionEntry {
  disposition: PersistedDisposition;
  reason?: string;
  createdAt: string;
  lastSeenAt: string;
  line?: number;
  lineText?: string;
}

interface DispositionStateFile {
  dispositions?: Record<string, DispositionEntry>;
}

const DispositionStateFileSchema = obj(
  { dispositions: opt(nullable(map(unknown()))) },
  { open: true },
);
const isDispositionStateFile = compile(DispositionStateFileSchema).check;

const isDispositionEntry: RuntimeGuard<DispositionEntry> = compile(
  obj(
    {
      disposition: oneOf(["false-positive", "suppress", "flagged"]),
      reason: opt(str()),
      createdAt: str(),
      lastSeenAt: str(),
      line: opt(num()),
      lineText: opt(str()),
    },
    { open: true },
  ),
).check;

function validDispositionEntries(
  dispositions: Static<typeof DispositionStateFileSchema>["dispositions"],
) {
  if (!dispositions) return undefined;
  const entries: Record<string, DispositionEntry> = {};
  for (const [anchor, entry] of Object.entries(dispositions)) {
    if (isDispositionEntry(entry)) entries[anchor] = entry;
  }
  return entries;
}

function parseDispositionState(parsed: LspBoundaryValue): DispositionStateFile {
  if (!isDispositionStateFile(parsed)) return {};
  return { ...parsed, dispositions: validDispositionEntries(parsed.dispositions) };
}

const deferredThisSession = new Set<string>();

function deferredKey(cwd: string, anchor: string): string {
  return `${normalizeMapKey(cwd)}::${anchor}`;
}

export function normalizeMessage(message: string): string {
  return message.replace(/\s+/g, " ").trim().toLowerCase();
}

function relativeFile(filePath: string, cwd: string): string {
  const canonicalCwd = normalizeMapKey(cwd);
  const canonicalFile = normalizeMapKey(filePath);
  const rel = path.relative(canonicalCwd, canonicalFile).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : canonicalFile;
}

export interface DispositionAnchorArgs {
  cwd: string;
  filePath: string;
  tool?: string;
  rule?: string;
  message: string;
  line?: number;
  content?: string;
}

export function computeStrictAnchor(args: DispositionAnchorArgs): string {
  const lines = args.content?.split(/\r?\n/);
  const lineText = args.line !== undefined && lines ? (lines[args.line - 1] ?? "") : "";
  const parts = [
    relativeFile(args.filePath, args.cwd),
    args.tool ?? "",
    args.rule ?? "",
    normalizeMessage(args.message),
    lineContentHash(lineText),
  ];
  return `dd:${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12)}`;
}

export function computeWeakAnchor(args: DispositionAnchorArgs): string {
  const parts = [
    relativeFile(args.filePath, args.cwd),
    args.tool ?? "",
    args.rule ?? "",
    normalizeMessage(args.message),
  ];
  return `ddw:${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12)}`;
}

export function anchorsForDiagnostic(
  cwd: string,
  filePath: string,
  diagnostic: DispositionCandidate,
  content: string,
) {
  const args: DispositionAnchorArgs = {
    cwd,
    filePath,
    tool: diagnostic.tool,
    rule: diagnostic.rule,
    message: diagnostic.message,
    line: diagnostic.line,
    content,
  };
  return { strict: computeStrictAnchor(args), weak: computeWeakAnchor(args) };
}

function statePathIn(dataDir: string): string {
  return path.join(dataDir, "cache", "diagnostic-dispositions.json");
}

function statePath(cwd: string): string {
  return statePathIn(getProjectDataDir(cwd));
}

async function statePathAsync(cwd: string): Promise<string> {
  return statePathIn(await getProjectDataDirAsync(cwd));
}

interface StateCache {
  path: string;
  missing: boolean;
  mtimeMs: number;
  size: number;
  state: DispositionStateFile;
}
let stateCache: StateCache | null = null;

const DISPOSITION_LOCK_WAIT_MS = 2_000;
const DISPOSITION_LOCK_RETRY_MS = 10;

let beforeDispositionCommitForTests: (() => void) | null = null;
let beforeDispositionCacheRefreshForTests: (() => void) | null = null;
let dispositionStatSync: typeof fs.statSync = fs.statSync;

export function _setBeforeDispositionCommitForTests(hook: (() => void) | null): void {
  beforeDispositionCommitForTests = hook;
}

export function _setBeforeDispositionCacheRefreshForTests(hook: (() => void) | null): void {
  beforeDispositionCacheRefreshForTests = hook;
}

export function _setDispositionStatForTests(statSync: typeof fs.statSync | null): void {
  dispositionStatSync = statSync ?? fs.statSync;
}

let multiFileReadFileSync: typeof fs.readFileSync = fs.readFileSync;

export function _setMultiFileReadForTests(readFileSync: typeof fs.readFileSync | null): void {
  multiFileReadFileSync = readFileSync ?? fs.readFileSync;
}
function readState(cwd: string): DispositionStateFile {
  const p = statePath(cwd);
  let stat: fs.Stats;
  try {
    stat = dispositionStatSync(p);
  } catch {
    if (stateCache?.path === p && stateCache.missing) {
      return stateCache.state;
    }
    const empty: DispositionStateFile = {};
    stateCache = { path: p, missing: true, mtimeMs: -1, size: -1, state: empty };
    return empty;
  }
  if (
    stateCache?.path === p &&
    !stateCache.missing &&
    stateCache.mtimeMs === stat.mtimeMs &&
    stateCache.size === stat.size
  ) {
    return stateCache.state;
  }
  let state: DispositionStateFile;
  try {
    state = parseDispositionState(JSON.parse(fs.readFileSync(p, "utf-8")));
  } catch {
    state = {};
  }
  stateCache = {
    path: p,
    missing: false,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    state,
  };
  return state;
}

const stateLoadsInFlight = new Map<string, Promise<DispositionStateFile>>();

async function readStateAsync(cwd: string): Promise<DispositionStateFile> {
  const p = await statePathAsync(cwd);
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(p);
  } catch {
    if (stateCache?.path === p && stateCache.missing) return stateCache.state;
    const empty: DispositionStateFile = {};
    stateCache = { path: p, missing: true, mtimeMs: -1, size: -1, state: empty };
    return empty;
  }
  const cached = stateCache;
  if (
    cached?.path === p &&
    !cached.missing &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return cached.state;
  }
  const signature = `${p}\0${stat.mtimeMs}\0${stat.size}`;
  const inFlight = stateLoadsInFlight.get(signature);
  if (inFlight) return inFlight;
  const load = loadStateFile(p, stat, cached).finally(() => {
    if (stateLoadsInFlight.get(signature) === load) stateLoadsInFlight.delete(signature);
  });
  stateLoadsInFlight.set(signature, load);
  return load;
}

async function loadStateFile(
  p: string,
  stat: fs.Stats,
  cachedBeforeLoad: StateCache | null,
): Promise<DispositionStateFile> {
  let state: DispositionStateFile;
  try {
    state = parseDispositionState(JSON.parse(await fsp.readFile(p, "utf-8")));
  } catch {
    state = {};
  }
  if (stateCache === cachedBeforeLoad) {
    stateCache = { path: p, missing: false, mtimeMs: stat.mtimeMs, size: stat.size, state };
  }
  return state;
}

function deserializeState(contents: string | undefined): DispositionStateFile {
  try {
    return parseDispositionState(JSON.parse(contents ?? ""));
  } catch {
    return {};
  }
}

function refreshStateCache(p: string, state: DispositionStateFile): void {
  const stat = fs.statSync(p);
  stateCache = {
    path: p,
    missing: false,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    state,
  };
}

function commitDisposition(cwd: string, anchor: string, entry: DispositionEntry): void {
  const p = statePath(cwd);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const hook = beforeDispositionCommitForTests;
  beforeDispositionCommitForTests = null;
  hook?.();
  commitDurableStore({
    path: p,
    deserialize: deserializeState,
    merge: (state) => {
      state.dispositions ??= {};
      state.dispositions[anchor] = entry;
      return state;
    },
    serialize: (state) => JSON.stringify(state, null, 2),
    waitMs: DISPOSITION_LOCK_WAIT_MS,
    retryMs: DISPOSITION_LOCK_RETRY_MS,
    timeoutMessage: "timed out acquiring diagnostic disposition store lock",
    onContention: "throw",
    afterWriteLocked: (state) => {
      const cacheHook = beforeDispositionCacheRefreshForTests;
      beforeDispositionCacheRefreshForTests = null;
      cacheHook?.();
      refreshStateCache(p, state);
    },
  });
}

async function commitDispositionAsync(
  cwd: string,
  anchor: string,
  entry: DispositionEntry,
): Promise<void> {
  const p = await statePathAsync(cwd);
  await fsp.mkdir(path.dirname(p), { recursive: true });
  const hook = beforeDispositionCommitForTests;
  beforeDispositionCommitForTests = null;
  hook?.();
  await commitBoundedDurableStoreAsync({
    path: p,
    deserialize: deserializeState,
    merge: (state) => {
      state.dispositions ??= {};
      state.dispositions[anchor] = entry;
      return state;
    },
    serialize: (state) => JSON.stringify(state, null, 2),
    waitMs: DISPOSITION_LOCK_WAIT_MS,
    retryMs: DISPOSITION_LOCK_RETRY_MS,
    timeoutMessage: "timed out acquiring diagnostic disposition store lock",
    onContention: "throw",
    afterWriteLocked: async (state) => {
      const cacheHook = beforeDispositionCacheRefreshForTests;
      beforeDispositionCacheRefreshForTests = null;
      cacheHook?.();
      const stat = await fsp.stat(p);
      stateCache = { path: p, missing: false, mtimeMs: stat.mtimeMs, size: stat.size, state };
    },
  });
}

export function _resetStateCacheForTests(): void {
  stateCache = null;
}

export type DispositionMarkTarget = DispositionAnchorArgs;

function emitMarkTelemetry(
  cwd: string,
  target: DispositionMarkTarget,
  disposition: Disposition,
  anchor: string,
  reason: string | undefined,
  existing: DispositionEntry | undefined,
  identity: { model?: string; provider?: string } | undefined,
): void {
  try {
    logDispositionEvent({
      event: "mark",
      disposition,
      tool: target.tool,
      rule: target.rule,
      filePath: relativeFile(target.filePath, cwd),
      line: target.line,
      reason,
      anchor,
      previousDisposition: existing?.disposition,
      model: (identity?.model ?? "") || undefined,
      provider: (identity?.provider ?? "") || undefined,
    });
    publishDisposition({
      cwd,
      filePath: target.filePath,
      disposition,
      tool: target.tool,
      rule: target.rule,
      line: target.line,
      anchor,
      reason,
    });
  } catch {}
}

function capturedLineText(
  target: DispositionMarkTarget,
  existing: DispositionEntry | undefined,
  capturesFixContext: boolean,
): string | undefined {
  if (!capturesFixContext) return existing?.lineText;
  const lineIndex = target.line !== undefined ? target.line - 1 : -1;
  return (target.content?.split(/\r?\n/)[lineIndex] ?? existing?.lineText)?.trim();
}

function nextDispositionEntry(
  target: DispositionMarkTarget,
  disposition: PersistedDisposition,
  reason: string | undefined,
  existing: DispositionEntry | undefined,
): DispositionEntry {
  const now = new Date().toISOString();
  const capturesFixContext = disposition === "flagged";
  const lineText = capturedLineText(target, existing, capturesFixContext);
  return {
    disposition,
    reason: reason ?? existing?.reason,
    createdAt: existing?.createdAt ?? now,
    lastSeenAt: now,
    line: capturesFixContext ? (target.line ?? existing?.line) : existing?.line,
    lineText,
  };
}

export function markDisposition(
  cwd: string,
  target: DispositionMarkTarget,
  disposition: Disposition,
  reason?: string,
  identity?: { model?: string; provider?: string },
): string {
  const anchor = markAnchor(target, disposition);
  const existing = readState(cwd).dispositions?.[anchor];
  if (disposition === "defer") {
    deferredThisSession.add(deferredKey(cwd, anchor));
    emitMarkTelemetry(cwd, target, disposition, anchor, reason, existing, identity);
    return anchor;
  }

  commitDisposition(cwd, anchor, nextDispositionEntry(target, disposition, reason, existing));
  emitMarkTelemetry(cwd, target, disposition, anchor, reason, existing, identity);
  return anchor;
}

export async function markDispositionAsync(
  cwd: string,
  target: DispositionMarkTarget,
  disposition: Disposition,
  reason?: string,
  identity?: { model?: string; provider?: string },
): Promise<string> {
  const anchor = markAnchor(target, disposition);
  const existing = (await readStateAsync(cwd)).dispositions?.[anchor];
  if (disposition === "defer") {
    deferredThisSession.add(deferredKey(cwd, anchor));
    emitMarkTelemetry(cwd, target, disposition, anchor, reason, existing, identity);
    return anchor;
  }
  await commitDispositionAsync(
    cwd,
    anchor,
    nextDispositionEntry(target, disposition, reason, existing),
  );
  emitMarkTelemetry(cwd, target, disposition, anchor, reason, existing, identity);
  return anchor;
}

function markAnchor(target: DispositionMarkTarget, disposition: Disposition): string {
  return disposition === "false-positive" ? computeStrictAnchor(target) : computeWeakAnchor(target);
}

export function getDisposition(cwd: string, anchor: string): DispositionEntry | undefined {
  return readState(cwd).dispositions?.[anchor];
}

export async function getDispositionAsync(
  cwd: string,
  anchor: string,
): Promise<DispositionEntry | undefined> {
  return (await readStateAsync(cwd)).dispositions?.[anchor];
}

export function isDeferredThisSession(cwd: string, anchor: string): boolean {
  return deferredThisSession.has(deferredKey(cwd, anchor));
}

export function _resetDeferredForTests(): void {
  deferredThisSession.clear();
}

export function applyDispositions<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePath: string,
  content: string,
): T[] {
  if (!diagnostics.length) return diagnostics;
  return filterByDispositions(diagnostics, cwd, filePath, content, readState(cwd).dispositions);
}

export async function applyDispositionsAsync<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePath: string,
  content: string,
): Promise<T[]> {
  if (!diagnostics.length) return diagnostics;
  const { dispositions } = await readStateAsync(cwd);
  return filterByDispositions(diagnostics, cwd, filePath, content, dispositions);
}

function filterByDispositions<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePath: string,
  content: string,
  dispositions: DispositionStateFile["dispositions"],
): T[] {
  if (!dispositions && deferredThisSession.size === 0) return diagnostics;
  return diagnostics.filter((d) => {
    const { strict, weak } = anchorsForDiagnostic(cwd, filePath, d, content);
    const isBlocking = d.semantic === "blocking";
    if (!isBlocking && deferredThisSession.has(deferredKey(cwd, weak))) {
      return false;
    }
    if (dispositions?.[strict]?.disposition === "false-positive") return false;
    if (!isBlocking && dispositions?.[weak]?.disposition === "suppress") {
      return false;
    }
    return true;
  });
}

export function applyWeakDispositions<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePath: string,
): T[] {
  if (!diagnostics.length) return diagnostics;
  return filterByWeakDispositions(diagnostics, cwd, filePath, readState(cwd).dispositions);
}

export async function applyWeakDispositionsAsync<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePath: string,
): Promise<T[]> {
  if (!diagnostics.length) return diagnostics;
  const { dispositions } = await readStateAsync(cwd);
  return filterByWeakDispositions(diagnostics, cwd, filePath, dispositions);
}

function filterByWeakDispositions<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePath: string,
  dispositions: DispositionStateFile["dispositions"],
): T[] {
  if (!dispositions && deferredThisSession.size === 0) return diagnostics;
  return diagnostics.filter((d) => {
    if (d.semantic === "blocking") return true;
    const weak = computeWeakAnchor({
      cwd,
      filePath,
      tool: d.tool,
      rule: d.rule,
      message: d.message,
      line: d.line,
    });
    if (deferredThisSession.has(deferredKey(cwd, weak))) return false;
    if (dispositions?.[weak]?.disposition === "suppress") return false;
    return true;
  });
}

export function applyDispositionsMultiFile<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePathOf: (diagnostic: T) => string,
): T[] {
  if (!diagnostics.length) return diagnostics;
  const dispositions = readState(cwd).dispositions;
  if (!dispositions && deferredThisSession.size === 0) return diagnostics;
  const groups = groupByFile(diagnostics, filePathOf);
  const kept = new Set<T>();
  for (const [filePath, group] of groups) {
    let content = "";
    try {
      content = multiFileReadFileSync(filePath, "utf-8");
    } catch {}
    for (const d of filterByDispositions(group, cwd, filePath, content, dispositions)) {
      kept.add(d);
    }
  }
  return diagnostics.filter((d) => kept.has(d));
}

export async function applyDispositionsMultiFileAsync<T extends DispositionCandidate>(
  diagnostics: T[],
  cwd: string,
  filePathOf: (diagnostic: T) => string,
): Promise<T[]> {
  if (!diagnostics.length) return diagnostics;
  const { dispositions } = await readStateAsync(cwd);
  if (!dispositions && deferredThisSession.size === 0) return diagnostics;
  const groups = [...groupByFile(diagnostics, filePathOf)];
  const contents = await mapBounded(groups, FS_FAN_OUT_LIMIT, ([filePath]) =>
    fsp.readFile(filePath, "utf-8").catch(() => ""),
  );
  const kept = new Set<T>();
  groups.forEach(([filePath, group], position) => {
    const content = contents[position] ?? "";
    for (const d of filterByDispositions(group, cwd, filePath, content, dispositions)) {
      kept.add(d);
    }
  });
  return diagnostics.filter((d) => kept.has(d));
}

function groupByFile<T>(diagnostics: T[], filePathOf: (diagnostic: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const d of diagnostics) {
    const filePath = filePathOf(d);
    const group = groups.get(filePath);
    if (group) group.push(d);
    else groups.set(filePath, [d]);
  }
  return groups;
}
