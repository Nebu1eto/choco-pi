import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "./parsing.ts";

export interface SnapshotOptionsIdentity {
  compact?: boolean;
  cursor?: boolean;
  depth?: number;
  interactive?: boolean;
  selector?: string;
  urls?: boolean;
}

export interface SnapshotRevisionContext {
  document: string;
  namespace?: string;
  options: SnapshotOptionsIdentity;
  session: string;
  tab: string;
  url: string;
}

export interface NormalizedSnapshotData extends RuntimeRecord<RuntimeValue> {
  origin: string;
  refs: RuntimeRecord<RuntimeValue>;
  revision?: number;
  snapshot: string;
}

export type SnapshotRefreshReason =
  | "base-revision-mismatch"
  | "invalid-delta"
  | "missing-baseline"
  | "out-of-order"
  | "scope-mismatch";

export type SnapshotNormalizationOutcome =
  | {
      data: NormalizedSnapshotData;
      kind: "normalized";
      source: "delta" | "full" | "legacy" | "unchanged";
    }
  | {
      expectedBaseRevision?: number;
      kind: "refresh-required";
      reason: SnapshotRefreshReason;
      receivedBaseRevision?: number;
    }
  | { kind: "unrecognized"; reason: string };

interface SnapshotBaseline {
  contextKey: string;
  data: NormalizedSnapshotData;
  namespace: string;
  revision: number;
  sessionKey: string;
}

const DEFAULT_MAX_BASELINES = 32;

function isNonNegativeInteger(value: RuntimeValue): value is number {
  return hasRuntimeType(value, "number") && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: RuntimeValue): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function normalizeNamespace(namespace: string | undefined): string {
  return namespace ?? "";
}

function sessionKey(context: SnapshotRevisionContext): string {
  return JSON.stringify([normalizeNamespace(context.namespace), context.session]);
}

function contextKey(context: SnapshotRevisionContext): string {
  return JSON.stringify([
    normalizeNamespace(context.namespace),
    context.session,
    context.tab,
    context.document,
    context.url,
    context.options.selector ?? null,
    context.options.interactive ?? false,
    context.options.compact ?? false,
    context.options.cursor ?? false,
    context.options.depth ?? null,
    context.options.urls ?? false,
  ]);
}

function cloneRecord(record: RuntimeRecord<RuntimeValue>): RuntimeRecord<RuntimeValue> {
  return { ...record };
}

function getOrigin(data: RuntimeRecord<RuntimeValue>): string | undefined {
  return hasRuntimeType(data.origin, "string") ? data.origin : undefined;
}

function normalizedData(
  original: RuntimeRecord<RuntimeValue>,
  origin: string,
  snapshot: string,
  refs: RuntimeRecord<RuntimeValue>,
  revision?: number,
): NormalizedSnapshotData {
  const base = { ...original, origin, refs: cloneRecord(refs), snapshot };
  return revision === undefined ? base : { ...base, revision };
}

function stripRefPrefix(value: RuntimeValue): string | undefined {
  if (!hasRuntimeType(value, "string") || !/^@e\d+$/.test(value)) return undefined;
  return value.slice(1);
}

function getScopedBaseline(
  baselines: Map<string, SnapshotBaseline>,
  context: SnapshotRevisionContext,
): SnapshotBaseline | { reason: "missing-baseline" | "scope-mismatch" } {
  const exact = baselines.get(contextKey(context));
  if (exact) return exact;
  const sameSession = [...baselines.values()].some(
    (baseline) => baseline.sessionKey === sessionKey(context),
  );
  return { reason: sameSession ? "scope-mismatch" : "missing-baseline" };
}

function applyTreeChange(tree: string, change: RuntimeValue): string | undefined {
  if (!isRecord(change)) return undefined;
  const startLine = change.startLine;
  const deleteCount = change.deleteCount;
  if (!isNonNegativeInteger(startLine) || !isNonNegativeInteger(deleteCount)) return undefined;
  if (!isRuntimeArray(change.lines)) return undefined;
  const lines: string[] = [];
  for (const line of change.lines) {
    if (!hasRuntimeType(line, "string")) return undefined;
    lines.push(line);
  }
  const current = tree.split("\n");
  if (startLine > current.length || deleteCount > current.length - startLine) return undefined;
  current.splice(startLine, deleteCount, ...lines);
  return current.join("\n");
}

type RuntimeRefs = RuntimeRecord<RuntimeValue>;

function removeRef(next: RuntimeRefs, ref: string): boolean {
  if (!(ref in next)) return false;
  delete next[ref];
  return true;
}

function addRef(next: RuntimeRefs, ref: string, node: RuntimeValue): boolean {
  if (ref in next || !isRecord(node)) return false;
  next[ref] = cloneRecord(node);
  return true;
}

function replaceRefField(next: RuntimeRefs, ref: string, change: RuntimeRefs): boolean {
  const current = next[ref];
  if (!isRecord(current)) return false;
  const field = change.field;
  if (field !== "role" && field !== "name") return false;
  const value = change.value;
  if (value !== null && !hasRuntimeType(value, "string")) return false;
  const node = cloneRecord(current);
  if (value === null) delete node[field];
  else node[field] = value;
  next[ref] = node;
  return true;
}

function applyRefChange(next: RuntimeRefs, change: RuntimeValue): boolean {
  if (!isRecord(change) || !hasRuntimeType(change.op, "string")) return false;
  const ref = stripRefPrefix(change.ref);
  if (!ref) return false;
  if (change.op === "remove") return removeRef(next, ref);
  if (change.op === "add") return addRef(next, ref, change.node);
  if (change.op === "replace") return replaceRefField(next, ref, change);
  return false;
}

function applyRefChanges(refs: RuntimeRefs, changes: RuntimeValue): RuntimeRefs | undefined {
  if (!isRuntimeArray(changes)) return undefined;
  const next = cloneRecord(refs);
  for (const change of changes) {
    if (!applyRefChange(next, change)) return undefined;
  }
  return next;
}

type IncrementalRevisionCheck =
  | { accepted: true; revision: number }
  | { accepted: false; outcome: SnapshotNormalizationOutcome };

function rejectRevision(outcome: SnapshotNormalizationOutcome): IncrementalRevisionCheck {
  return { accepted: false, outcome };
}

function checkIncrementalRevision(
  snapshot: RuntimeRefs,
  baseline: SnapshotBaseline,
  origin: string,
  context: SnapshotRevisionContext,
): IncrementalRevisionCheck {
  const { baseRevision, revision } = snapshot;
  if (!isPositiveInteger(baseRevision) || !isPositiveInteger(revision)) {
    return rejectRevision({ kind: "refresh-required", reason: "invalid-delta" });
  }
  if (baseRevision !== baseline.revision) {
    return rejectRevision({
      expectedBaseRevision: baseline.revision,
      kind: "refresh-required",
      reason: baseRevision < baseline.revision ? "out-of-order" : "base-revision-mismatch",
      receivedBaseRevision: baseRevision,
    });
  }
  if (revision !== baseRevision + 1 || origin !== context.url) {
    return rejectRevision({ kind: "refresh-required", reason: "out-of-order" });
  }
  return { accepted: true, revision };
}

function normalizeLegacySnapshot(
  data: RuntimeRefs,
  origin: string,
  snapshot: string,
): SnapshotNormalizationOutcome {
  if (!isRecord(data.refs)) {
    return { kind: "unrecognized", reason: "Legacy snapshot has no valid refs object." };
  }
  return {
    data: normalizedData(data, origin, snapshot, data.refs),
    kind: "normalized",
    source: "legacy",
  };
}

export class SnapshotRevisionStore {
  private readonly baselines = new Map<string, SnapshotBaseline>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_BASELINES) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("Snapshot revision cache size must be a positive integer.");
    }
    this.maxEntries = maxEntries;
  }

  normalize(data: RuntimeValue, context?: SnapshotRevisionContext): SnapshotNormalizationOutcome {
    if (!isRecord(data))
      return { kind: "unrecognized", reason: "Snapshot result is not an object." };
    const origin = getOrigin(data);
    if (!origin) return { kind: "unrecognized", reason: "Snapshot result has no string origin." };
    if (hasRuntimeType(data.snapshot, "string")) {
      return normalizeLegacySnapshot(data, origin, data.snapshot);
    }
    const snapshot = data.snapshot;
    if (!isRecord(snapshot) || !hasRuntimeType(snapshot.kind, "string")) {
      return { kind: "unrecognized", reason: "Snapshot result has an unknown shape." };
    }
    if (snapshot.kind === "full") return this.normalizeFull(data, origin, snapshot, context);
    if (snapshot.kind !== "delta" && snapshot.kind !== "unchanged") {
      return { kind: "unrecognized", reason: `Unknown snapshot kind: ${snapshot.kind}` };
    }
    if (!context) return { kind: "refresh-required", reason: "missing-baseline" };
    return this.normalizeIncremental(data, origin, snapshot, context);
  }

  private normalizeFull(
    data: RuntimeRefs,
    origin: string,
    snapshot: RuntimeRefs,
    context: SnapshotRevisionContext | undefined,
  ): SnapshotNormalizationOutcome {
    if (
      !isPositiveInteger(snapshot.revision) ||
      !hasRuntimeType(snapshot.tree, "string") ||
      !isRecord(snapshot.refs)
    ) {
      return { kind: "unrecognized", reason: "Full snapshot fields are invalid." };
    }
    const result = normalizedData(data, origin, snapshot.tree, snapshot.refs, snapshot.revision);
    if (context) this.setBaseline(context, result, snapshot.revision);
    return { data: result, kind: "normalized", source: "full" };
  }

  private normalizeIncremental(
    data: RuntimeRefs,
    origin: string,
    snapshot: RuntimeRefs,
    context: SnapshotRevisionContext,
  ): SnapshotNormalizationOutcome {
    const baseline = getScopedBaseline(this.baselines, context);
    if ("reason" in baseline) {
      if (baseline.reason === "scope-mismatch")
        this.invalidateSession(context.namespace, context.session);
      return { kind: "refresh-required", reason: baseline.reason };
    }
    const revisionCheck = checkIncrementalRevision(snapshot, baseline, origin, context);
    if (!revisionCheck.accepted) {
      this.baselines.delete(baseline.contextKey);
      return revisionCheck.outcome;
    }
    const { revision } = revisionCheck;
    if (snapshot.kind === "unchanged") {
      const result = normalizedData(
        data,
        origin,
        baseline.data.snapshot,
        baseline.data.refs,
        revision,
      );
      this.setBaseline(context, result, revision);
      return { data: result, kind: "normalized", source: "unchanged" };
    }
    const tree = applyTreeChange(baseline.data.snapshot, snapshot.treeChange);
    const refs = applyRefChanges(baseline.data.refs, snapshot.changes);
    if (tree === undefined || refs === undefined) {
      this.baselines.delete(baseline.contextKey);
      return { kind: "refresh-required", reason: "invalid-delta" };
    }
    const result = normalizedData(data, origin, tree, refs, revision);
    this.setBaseline(context, result, revision);
    return { data: result, kind: "normalized", source: "delta" };
  }

  invalidateSession(namespace: string | undefined, session: string): void {
    const key = JSON.stringify([normalizeNamespace(namespace), session]);
    for (const [cacheKey, baseline] of this.baselines) {
      if (baseline.sessionKey === key) this.baselines.delete(cacheKey);
    }
  }

  invalidateNamespace(namespace?: string): void {
    const normalized = normalizeNamespace(namespace);
    for (const [cacheKey, baseline] of this.baselines) {
      if (baseline.namespace === normalized) this.baselines.delete(cacheKey);
    }
  }

  clear(): void {
    this.baselines.clear();
  }

  private setBaseline(
    context: SnapshotRevisionContext,
    data: NormalizedSnapshotData,
    revision: number,
  ): void {
    const key = contextKey(context);
    this.baselines.delete(key);
    this.baselines.set(key, {
      contextKey: key,
      data,
      namespace: normalizeNamespace(context.namespace),
      revision,
      sessionKey: sessionKey(context),
    });
    while (this.baselines.size > this.maxEntries) {
      const oldest = this.baselines.keys().next().value;
      if (oldest === undefined) break;
      this.baselines.delete(oldest);
    }
  }
}

export function normalizeSnapshotResult(
  data: RuntimeValue,
  context?: SnapshotRevisionContext,
  store = new SnapshotRevisionStore(),
): SnapshotNormalizationOutcome {
  return store.normalize(data, context);
}
