import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  jsonObjectOf,
  parseJsonValue,
  type JsonData,
  type JsonObject,
} from "@choco-pi/shared/json";
import {
  isBoolean,
  isRuntimeArray,
  isRuntimeRecord,
  type RuntimeRecord,
  type RuntimeValue,
} from "../runtime-values.ts";
import {
  COMPACTION_CANDIDATE_TYPE,
  COMPACTION_LANE_TYPE,
  compactionMethod,
  strategyOf,
  triggerOfField,
  triggerOfRoute,
  type CompactionEvent,
  type LaneEvent,
} from "./compaction.ts";
import {
  FEATURE_CACHE_WARMING,
  FEATURE_COMPACTION,
  FEATURE_SUBAGENTS,
  FEATURE_TOOL_INTERNAL,
  featureForTrigger,
  mcpServerOf,
  type NestedCall,
  type TriggerTool,
} from "./features.ts";
import {
  numberField,
  readCallUsage,
  recordedModelId,
  stringField,
  totalTokens,
  type CallKind,
  type CallRecord,
} from "./records.ts";

export const SUBAGENT_MARKER_TYPE = "choco-pi:subagent";
export const TIMING_ENTRY_TYPE = "choco-pi:stats/timing";
export const FAST_MODE_ENTRY_TYPE = "choco-pi-fast-mode";
const SUBAGENT_USAGE_KIND = "subagent";

type SessionScan = {
  path: string;
  size: number;
  mtimeMs: number;
  offset: number;
  headerBytes: Buffer;
  sessionId: string;
  cwd: string;
  parentSession: string | undefined;
  parentSessionId: string | undefined;
  rootSessionId: string | undefined;
  startedAt: number;
  isSubagent: boolean;
  reportsSubagentUsage: boolean;
  records: CallRecord[];
  parents: Map<string, TriggerTool>;
  timings: Map<string, number>;
  untimed: Map<string, CallRecord>;
  lastModel: { provider: string; model: string } | undefined;
  fastRequested: boolean | undefined;
  malformedLines: number;
  compactions: CompactionEvent[];
  laneEvents: LaneEvent[];
  candidates: Map<string, string>;
  laneRoutes: Map<string, string>;
};

export type ScanCache = Map<string, SessionScan>;

export type ScanResult = {
  sessions: SessionScan[];
  files: number;
};

const READ_CONCURRENCY = 8;
const READ_CHUNK_BYTES = 1 << 20;

function timingKey(provider: string, model: string, at: number): string {
  return `${provider}|${model}|${at}`;
}

function newScan(path: string): SessionScan {
  return {
    path,
    size: 0,
    mtimeMs: 0,
    offset: 0,
    headerBytes: Buffer.alloc(0),
    sessionId: "",
    cwd: "",
    parentSession: undefined,
    parentSessionId: undefined,
    rootSessionId: undefined,
    startedAt: 0,
    isSubagent: false,
    reportsSubagentUsage: false,
    records: [],
    parents: new Map(),
    timings: new Map(),
    untimed: new Map(),
    lastModel: undefined,
    fastRequested: undefined,
    malformedLines: 0,
    compactions: [],
    laneEvents: [],
    candidates: new Map(),
    laneRoutes: new Map(),
  };
}

function nestedMcpServers(message: RuntimeValue): string[] {
  if (!isRuntimeRecord(message)) return [];
  const nested = message.nestedCalls;
  if (!isRuntimeRecord(nested)) return [];
  const calls = nested.calls;
  if (!isRuntimeArray(calls)) return [];
  const servers: string[] = [];
  for (const call of calls) {
    const name = stringField(call, "name");
    const server = name === undefined ? undefined : mcpServerOf(name);
    if (server !== undefined && !servers.includes(server)) servers.push(server);
  }
  return servers;
}

function traceResultSize(trace: RuntimeRecord): number {
  const result = trace.result;
  if (!isRuntimeRecord(result)) return 0;
  const content = result.content;
  if (!isRuntimeArray(content)) return 0;
  let size = 0;
  for (const part of content) {
    const text = stringField(part, "text");
    if (text !== undefined) size += text.length;
  }
  return size;
}

function nestedCallsOf(message: RuntimeValue): NestedCall[] {
  if (!isRuntimeRecord(message)) return [];
  const details = message.details;
  if (!isRuntimeRecord(details) || details.codeMode !== true) return [];
  const traces = details.traces;
  if (!isRuntimeArray(traces)) return [];
  const calls: NestedCall[] = [];
  for (const trace of traces) {
    const name = stringField(trace, "name");
    if (name === undefined || !isRuntimeRecord(trace)) continue;
    calls.push({ name, size: traceResultSize(trace) });
  }
  return calls;
}

function entryAt(entry: RuntimeValue): number | undefined {
  const timestamp = stringField(entry, "timestamp");
  if (timestamp === undefined) return undefined;
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function pushRecord(
  scan: SessionScan,
  entry: RuntimeValue,
  fields: {
    kind: CallKind;
    at: number;
    messageAt: number | undefined;
    provider: string;
    model: string;
    usage: CallUsage;
    durationMs?: number;
    ttftMs?: number;
    stopReason?: string;
    responseModel?: string;
    feature: string;
    nestedCalls?: readonly NestedCall[];
    failed: boolean;
  },
): CallRecord {
  const id = stringField(entry, "id") ?? "";
  const timestamp = stringField(entry, "timestamp") ?? "";
  const record: CallRecord = {
    key: `${id}|${timestamp}|${fields.messageAt ?? ""}`,
    sessionId: scan.sessionId,
    file: scan.path,
    cwd: scan.cwd,
    at: fields.at,
    kind: fields.kind,
    provider: fields.provider,
    model: fields.model,
    tokens: fields.usage.tokens,
    cost: fields.usage.cost,
    durationMs: fields.durationMs,
    ttftMs: fields.ttftMs,
    stopReason: fields.stopReason,
    responseModel: fields.responseModel,
    fastRequested: scan.fastRequested,
    feature: fields.feature,
    nestedCalls: fields.nestedCalls ?? [],
    isSubagent: scan.isSubagent,
    failed: fields.failed,
  };
  scan.records.push(record);
  return record;
}

type CallUsage = NonNullable<ReturnType<typeof readCallUsage>>;

type AssistantCall = {
  provider: string;
  model: string;
  responseModel: string | undefined;
  usage: CallUsage;
  messageAt: number | undefined;
  at: number;
};

function applyToolResult(scan: SessionScan, entry: JsonObject, message: JsonObject): void {
  const id = stringField(entry, "id");
  const toolName = stringField(message, "toolName") ?? "";
  if (id !== undefined)
    scan.parents.set(id, {
      toolName,
      nestedMcpServers: nestedMcpServers(message),
      nestedCalls: nestedCallsOf(message),
    });
  const usage = readCallUsage(message.usage);
  if (usage === undefined) return;
  const at = numberField(message, "timestamp") ?? entryAt(entry);
  if (at === undefined) return;
  pushRecord(scan, entry, {
    kind: "tool",
    at,
    messageAt: numberField(message, "timestamp"),
    provider: "tool",
    model: toolName,
    usage,
    feature: FEATURE_TOOL_INTERNAL,
    failed: false,
  });
}

function readAssistantCall(entry: JsonObject, message: JsonObject): AssistantCall | undefined {
  const usage = readCallUsage(message.usage);
  const provider = stringField(message, "provider");
  const rawModel = stringField(message, "model");
  const responseModel = stringField(message, "responseModel");
  const model =
    provider === undefined ? undefined : recordedModelId(provider, rawModel, responseModel);
  if (usage === undefined || provider === undefined || model === undefined) return undefined;
  const messageAt = numberField(message, "timestamp");
  const at = messageAt ?? entryAt(entry);
  if (at === undefined) return undefined;
  return { provider, model, responseModel, usage, messageAt, at };
}

function timingKeysOf(call: AssistantCall): string[] {
  const key = timingKey(call.provider, call.model, call.at);
  if (call.responseModel === undefined || call.responseModel === call.model) return [key];
  return [key, timingKey(call.provider, call.responseModel, call.at)];
}

function takeTiming(scan: SessionScan, keys: readonly string[]): number | undefined {
  const ttftMs = keys.map((key) => scan.timings.get(key)).find((value) => value !== undefined);
  for (const key of keys) scan.timings.delete(key);
  return ttftMs;
}

function applyAssistant(scan: SessionScan, entry: JsonObject, message: JsonObject): void {
  const call = readAssistantCall(entry, message);
  if (call === undefined) return;
  const parentId = stringField(entry, "parentId");
  const trigger = parentId === undefined ? undefined : scan.parents.get(parentId);
  const keys = timingKeysOf(call);
  const ttftMs = takeTiming(scan, keys);
  const failed = totalTokens(call.usage.tokens) === 0 && call.usage.cost.total === 0;
  scan.lastModel = { provider: call.provider, model: call.model };
  const record = pushRecord(scan, entry, {
    kind: "assistant",
    at: call.at,
    messageAt: call.messageAt,
    provider: call.provider,
    model: call.model,
    usage: call.usage,
    durationMs: numberField(message, "durationMs"),
    ttftMs,
    stopReason: stringField(message, "stopReason"),
    responseModel: call.responseModel,
    feature: featureForTrigger(trigger),
    nestedCalls: trigger?.nestedCalls ?? [],
    failed,
  });
  if (ttftMs !== undefined || failed) return;
  for (const key of keys) scan.untimed.set(key, record);
}

function applyMessage(scan: SessionScan, entry: JsonObject, value: JsonData | undefined): void {
  const message = jsonObjectOf(value);
  if (message === undefined) return;
  const role = stringField(message, "role");
  if (role === "toolResult") applyToolResult(scan, entry, message);
  else if (role === "assistant") applyAssistant(scan, entry, message);
}

function applySummary(scan: SessionScan, entry: RuntimeValue, kind: CallKind): void {
  if (!isRuntimeRecord(entry)) return;
  const usage = readCallUsage(entry.usage);
  const at = entryAt(entry);
  if (usage === undefined || at === undefined) return;
  pushRecord(scan, entry, {
    kind,
    at,
    messageAt: undefined,
    provider: scan.lastModel?.provider ?? "unknown",
    model: scan.lastModel?.model ?? "unknown",
    usage,
    feature: FEATURE_COMPACTION,
    failed: false,
  });
}

function usageFeature(kind: string): string {
  if (kind === SUBAGENT_USAGE_KIND) return FEATURE_SUBAGENTS;
  if (kind === "cache_warm") return FEATURE_CACHE_WARMING;
  return `usage: ${kind}`;
}

function applyUsageEntry(scan: SessionScan, entry: RuntimeValue): void {
  if (!isRuntimeRecord(entry)) return;
  const usage = readCallUsage(entry.usage);
  const at = entryAt(entry);
  const provider = stringField(entry, "provider");
  const model = stringField(entry, "model");
  if (usage === undefined || at === undefined || provider === undefined || model === undefined)
    return;
  const kind = stringField(entry, "kind") ?? "usage";
  const reportsSubagent = kind === SUBAGENT_USAGE_KIND;
  const record = pushRecord(scan, entry, {
    kind: "usage",
    at,
    messageAt: undefined,
    provider,
    model,
    usage,
    feature: usageFeature(kind),
    failed: false,
  });
  if (!reportsSubagent) return;
  record.isSubagent = true;
  scan.reportsSubagentUsage = true;
}

function applyCompactionEvent(scan: SessionScan, entry: RuntimeValue): void {
  if (!isRuntimeRecord(entry)) return;
  const id = stringField(entry, "id");
  const at = entryAt(entry);
  if (id === undefined || at === undefined) return;
  const details = entry.details;
  const strategy = strategyOf(details);
  const candidateId = isRuntimeRecord(details) ? stringField(details, "candidateId") : undefined;
  const fromHook = entry.fromHook === true;
  const candidate = candidateId === undefined ? undefined : scan.candidates.get(candidateId);
  const recorded = isRuntimeRecord(details)
    ? triggerOfField(stringField(details, "trigger"))
    : undefined;
  const lane = candidateId === undefined ? undefined : scan.laneRoutes.get(candidateId);
  scan.compactions.push({
    key: `compaction|${id}|${stringField(entry, "timestamp") ?? ""}`,
    sessionId: scan.sessionId,
    cwd: scan.cwd,
    at,
    provider: candidate ?? scan.lastModel?.provider ?? "unknown",
    method: compactionMethod(strategy, fromHook),
    strategy,
    trigger: recorded ?? triggerOfRoute(lane) ?? "unknown",
    triggerRecorded: recorded !== undefined,
    tokensBefore: numberField(entry, "tokensBefore"),
    candidateId,
  });
}

function applyCandidate(scan: SessionScan, data: RuntimeValue): void {
  const candidateId = stringField(data, "candidateId");
  if (candidateId === undefined || !isRuntimeRecord(data)) return;
  const identity = data.identity;
  const scope = isRuntimeRecord(identity) ? identity.providerScope : undefined;
  const provider = stringField(scope, "provider");
  if (provider !== undefined) scan.candidates.set(candidateId, provider);
}

function applyLane(scan: SessionScan, entry: RuntimeValue, data: RuntimeValue): void {
  if (!isRuntimeRecord(entry)) return;
  const id = stringField(entry, "id");
  const at = numberField(data, "at") ?? entryAt(entry);
  const event = stringField(data, "event");
  if (id === undefined || at === undefined || event === undefined) return;
  const candidateId = stringField(data, "candidateId");
  const route = stringField(data, "route");
  if (candidateId !== undefined && route !== undefined) scan.laneRoutes.set(candidateId, route);
  scan.laneEvents.push({
    key: `lane|${id}|${stringField(entry, "timestamp") ?? ""}`,
    sessionId: scan.sessionId,
    cwd: scan.cwd,
    at,
    provider: stringField(data, "provider") ?? "unknown",
    event,
    from: stringField(data, "from"),
    to: stringField(data, "to"),
    reason: stringField(data, "reason"),
    detail: stringField(data, "detail"),
    route,
    trigger: triggerOfField(stringField(data, "trigger")),
    candidateId,
  });
}

function applySubagentMarker(scan: SessionScan, entry: JsonObject): void {
  scan.isSubagent = true;
  scan.parentSessionId = stringField(entry.data, "parentSessionId");
  scan.rootSessionId = stringField(entry.data, "rootSessionId");
}

function applyFastMode(scan: SessionScan, entry: JsonObject): void {
  const data = entry.data;
  if (isRuntimeRecord(data) && isBoolean(data.enabled)) scan.fastRequested = data.enabled;
}

function applyTiming(scan: SessionScan, entry: JsonObject): void {
  const data = entry.data;
  const provider = stringField(data, "provider");
  const model = stringField(data, "model");
  const at = numberField(data, "at");
  const ttftMs = numberField(data, "ttftMs");
  if (provider === undefined || model === undefined || at === undefined || ttftMs === undefined)
    return;
  const key = timingKey(provider, model, at);
  const waiting = scan.untimed.get(key);
  if (waiting === undefined) {
    scan.timings.set(key, ttftMs);
    return;
  }
  waiting.ttftMs = ttftMs;
  scan.untimed.delete(key);
  if (waiting.responseModel === undefined || waiting.responseModel === waiting.model) return;
  scan.untimed.delete(timingKey(waiting.provider, waiting.model, at));
  scan.untimed.delete(timingKey(waiting.provider, waiting.responseModel, at));
}

type EntryHandler = (scan: SessionScan, entry: JsonObject) => void;

function applyCandidateEntry(scan: SessionScan, entry: JsonObject): void {
  applyCandidate(scan, entry.data);
}

function applyLaneEntry(scan: SessionScan, entry: JsonObject): void {
  applyLane(scan, entry, entry.data);
}

const CUSTOM_ENTRY_HANDLERS = new Map<string, EntryHandler>([
  [SUBAGENT_MARKER_TYPE, applySubagentMarker],
  [COMPACTION_CANDIDATE_TYPE, applyCandidateEntry],
  [COMPACTION_LANE_TYPE, applyLaneEntry],
  [FAST_MODE_ENTRY_TYPE, applyFastMode],
  [TIMING_ENTRY_TYPE, applyTiming],
]);

function applyCustom(scan: SessionScan, entry: JsonObject): void {
  const customType = stringField(entry, "customType");
  if (customType === undefined) return;
  CUSTOM_ENTRY_HANDLERS.get(customType)?.(scan, entry);
}

function applyHeader(scan: SessionScan, entry: RuntimeValue): boolean {
  if (!isRuntimeRecord(entry) || entry.type !== "session") return false;
  const id = stringField(entry, "id");
  if (id === undefined) return false;
  scan.sessionId = id;
  scan.cwd = stringField(entry, "cwd") ?? "";
  scan.parentSession = stringField(entry, "parentSession");
  scan.startedAt = entryAt(entry) ?? 0;
  return true;
}

function applyMessageEntry(scan: SessionScan, entry: JsonObject): void {
  applyMessage(scan, entry, entry.message);
}

function applyCompactionEntry(scan: SessionScan, entry: JsonObject): void {
  applySummary(scan, entry, "compaction");
  applyCompactionEvent(scan, entry);
}

function applyBranchSummary(scan: SessionScan, entry: JsonObject): void {
  applySummary(scan, entry, "branch_summary");
}

const ENTRY_HANDLERS = new Map<string, EntryHandler>([
  ["message", applyMessageEntry],
  ["compaction", applyCompactionEntry],
  ["branch_summary", applyBranchSummary],
  ["usage", applyUsageEntry],
  ["custom", applyCustom],
]);

function parseEntry(scan: SessionScan, line: string): JsonData | undefined {
  try {
    return parseJsonValue(line);
  } catch {
    scan.malformedLines += 1;
    return undefined;
  }
}

function applyEntry(scan: SessionScan, entry: JsonObject, line: string): boolean {
  const type = stringField(entry, "type");
  if (type === "session") {
    if (scan.sessionId.length > 0) return false;
    if (applyHeader(scan, entry)) scan.headerBytes = Buffer.from(line, "utf8");
    return true;
  }
  if (scan.sessionId.length === 0 || type === undefined) return true;
  ENTRY_HANDLERS.get(type)?.(scan, entry);
  return true;
}

function applyLines(scan: SessionScan, lines: readonly string[]): boolean {
  for (const line of lines) {
    if (line.length === 0) continue;
    const entry = jsonObjectOf(parseEntry(scan, line));
    if (entry === undefined) continue;
    if (!applyEntry(scan, entry, line)) return false;
  }
  if (scan.isSubagent) {
    for (const record of scan.records) record.isSubagent = true;
  }
  return true;
}

async function headerUnchanged(path: string, expected: Buffer): Promise<boolean> {
  if (expected.length === 0) return false;
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(expected.length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead === expected.length && buffer.equals(expected);
  } finally {
    await handle.close();
  }
}

type ChunkLines = { lines: string[]; carry: Buffer[]; lineEnd: number | undefined };

function joinLine(carry: readonly Buffer[], tail: Buffer): string {
  if (carry.length === 0) return tail.toString("utf8");
  return Buffer.concat([...carry, tail]).toString("utf8");
}

function splitChunk(view: Buffer, carry: Buffer[], collect: boolean): ChunkLines {
  const lines: string[] = [];
  let pending = carry;
  let start = 0;
  let lineEnd: number | undefined;
  for (let end = view.indexOf(0x0a); end >= 0; end = view.indexOf(0x0a, start)) {
    if (collect) lines.push(joinLine(pending, view.subarray(start, end)));
    pending = [];
    start = end + 1;
    lineEnd = start;
  }
  if (collect && start < view.length) pending.push(Buffer.from(view.subarray(start)));
  return { lines, carry: pending, lineEnd };
}

async function parseCompleteLines(
  scan: SessionScan,
  path: string,
  offset: number,
  size: number,
  stopOnRewrite: boolean,
): Promise<{ ok: boolean; nextOffset: number }> {
  if (size <= offset) return { ok: true, nextOffset: offset };
  const handle = await open(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - offset));
    let carry: Buffer[] = [];
    let position = offset;
    let nextOffset = offset;
    let ok = true;
    while (position < size) {
      const want = Math.min(chunk.length, size - position);
      const { bytesRead } = await handle.read(chunk, 0, want, position);
      if (bytesRead === 0) break;
      const split = splitChunk(chunk.subarray(0, bytesRead), carry, ok);
      carry = split.carry;
      if (split.lineEnd !== undefined) nextOffset = position + split.lineEnd;
      position += bytesRead;
      if (!ok || applyLines(scan, split.lines)) continue;
      if (stopOnRewrite) return { ok: false, nextOffset };
      ok = false;
      carry = [];
    }
    return { ok, nextOffset };
  } finally {
    await handle.close();
  }
}

async function scanFile(path: string, previous: SessionScan | undefined): Promise<SessionScan> {
  const info = await stat(path);
  const size = info.size;
  const mtimeMs = info.mtimeMs;
  if (previous?.size === size && previous.mtimeMs === mtimeMs) return previous;
  const appended =
    previous !== undefined &&
    size >= previous.size &&
    (await headerUnchanged(path, previous.headerBytes));
  let scan = appended ? previous : newScan(path);
  let read = await parseCompleteLines(scan, path, scan.offset, size, true);
  if (!read.ok) {
    scan = newScan(path);
    read = await parseCompleteLines(scan, path, 0, size, false);
  }
  scan.offset = read.nextOffset;
  scan.size = size;
  scan.mtimeMs = mtimeMs;
  return scan;
}

async function readEntriesOrNone(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function readNamesOrNone(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function addNestedSessionFiles(dir: string, files: Set<string>): Promise<void> {
  for (const name of await readNamesOrNone(dir)) {
    if (name.endsWith(".jsonl")) files.add(join(dir, name));
  }
}

async function addRootSessionFiles(root: string, files: Set<string>): Promise<void> {
  for (const entry of await readEntriesOrNone(root)) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) files.add(join(root, entry.name));
    if (entry.isDirectory()) await addNestedSessionFiles(join(root, entry.name), files);
  }
}

async function listSessionFiles(roots: readonly string[]): Promise<string[]> {
  const files = new Set<string>();
  for (const root of roots) await addRootSessionFiles(root, files);
  return [...files];
}

async function mapWithConcurrency<Item, Result>(
  items: readonly Item[],
  limit: number,
  work: (item: Item) => Promise<Result>,
): Promise<PromiseSettledResult<Result>[]> {
  const results: PromiseSettledResult<Result>[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      try {
        results[index] = { status: "fulfilled", value: await work(item) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function scanSessions(
  roots: readonly string[],
  cache: ScanCache,
): Promise<ScanResult> {
  const files = await listSessionFiles(roots);
  const seen = new Set(files);
  for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
  const results = await mapWithConcurrency(files, READ_CONCURRENCY, (path) =>
    scanFile(path, cache.get(path)),
  );
  const sessions: SessionScan[] = [];
  results.forEach((result, index) => {
    const path = files[index];
    if (path === undefined) return;
    if (result.status === "rejected") {
      cache.delete(path);
      return;
    }
    cache.set(path, result.value);
    if (result.value.sessionId.length > 0) sessions.push(result.value);
  });
  sessions.sort((a, b) => a.startedAt - b.startedAt || a.path.localeCompare(b.path));
  return { sessions, files: files.length };
}

function itemizedReports(
  sessions: readonly SessionScan[],
  reporterOf: (scan: SessionScan) => SessionScan | undefined,
): ReadonlySet<string> {
  const modelOf = (record: CallRecord): string => `${record.provider}/${record.model}`;
  const modelsByReporter = new Map<SessionScan, Set<string>>();
  for (const scan of sessions) {
    const reporter = reporterOf(scan);
    if (reporter === undefined) continue;
    const models = modelsByReporter.get(reporter) ?? new Set<string>();
    for (const record of scan.records)
      if (record.kind === "assistant" && !record.failed) models.add(modelOf(record));
    modelsByReporter.set(reporter, models);
  }
  const keys = new Set<string>();
  for (const [reporter, models] of modelsByReporter)
    for (const record of reporter.records) {
      const isReport = record.kind === "usage" && record.feature === FEATURE_SUBAGENTS;
      if (isReport && models.has(modelOf(record))) keys.add(record.key);
    }
  return keys;
}

export function statsRecords(sessions: readonly SessionScan[]): CallRecord[] {
  const byId = new Map<string, SessionScan[]>();
  const byPath = new Map<string, SessionScan>();
  for (const scan of sessions) {
    const sameId = byId.get(scan.sessionId);
    if (sameId === undefined) byId.set(scan.sessionId, [scan]);
    else sameId.push(scan);
    byPath.set(scan.path, scan);
  }
  const parentsOf = (scan: SessionScan): SessionScan[] => {
    const parents =
      scan.parentSessionId === undefined ? [] : [...(byId.get(scan.parentSessionId) ?? [])];
    const byHeader = scan.parentSession === undefined ? undefined : byPath.get(scan.parentSession);
    if (byHeader !== undefined && !parents.includes(byHeader)) parents.push(byHeader);
    return parents;
  };
  const reporters = new Map<SessionScan, SessionScan | undefined>();
  const reporterOf = (scan: SessionScan): SessionScan | undefined => {
    if (reporters.has(scan)) return reporters.get(scan);
    reporters.set(scan, undefined);
    const roots = scan.rootSessionId === undefined ? undefined : byId.get(scan.rootSessionId);
    const reporter =
      roots === undefined
        ? parentsOf(scan)
            .map((parent) => {
              if (parent.reportsSubagentUsage) return parent;
              return parent.isSubagent ? reporterOf(parent) : undefined;
            })
            .find((found) => found !== undefined)
        : roots.find((root) => root.reportsSubagentUsage);
    reporters.set(scan, reporter);
    return reporter;
  };
  const reporterOfCalls = (scan: SessionScan): SessionScan | undefined =>
    scan.isSubagent ? reporterOf(scan) : undefined;
  const itemized = itemizedReports(sessions, reporterOfCalls);
  const records: CallRecord[] = [];
  for (const scan of sessions) {
    const isReported = reporterOfCalls(scan) !== undefined;
    for (const record of scan.records) {
      if (itemized.has(record.key)) records.push({ ...record, countsOnly: "usage" });
      else if (isReported && record.kind === "assistant")
        records.push({ ...record, countsOnly: "call" });
      else records.push(record);
    }
  }
  return records;
}
