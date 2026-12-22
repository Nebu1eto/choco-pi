import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import { createReadStream, type BigIntStats } from "node:fs";
import { opendir, stat } from "node:fs/promises";
import path from "node:path";
import { isString } from "../lib/runtime-values.ts";
import {
  createTaskSessionSnapshot,
  emptyFindings,
  parseBoundary,
  parseHeader,
  parseOutcome,
  parseParticipant,
  safeIdentifier,
  safeNonNegativeNumber,
  safeString,
  safeTimestamp,
} from "./records.ts";
import {
  MAX_HEADER_BYTES,
  MAX_JSONL_LINE_BYTES,
  MAX_SESSIONS,
  TASK_BOUNDARY_CUSTOM_TYPE,
  TASK_OUTCOME_CUSTOM_TYPE,
  TASK_PARTICIPANT_CUSTOM_TYPE,
  TaskLineageOperationalError,
  type AuditTaskOptions,
  type CoverageEntry,
  type DiscoveredParticipant,
  type ExpectedSpawn,
  type FindingCounts,
  type JsonValue,
  type OutcomeCandidate,
  type ParticipantRetryRecord,
  type ParticipantStartRecord,
  type ParsedLine,
  type ParticipantSummary,
  type RetryCandidate,
  type RuntimeRecord,
  type SessionAssignment,
  type SessionJsonlHeader,
  type SessionScan,
  type TaskBoundaryRecord,
  type TaskLineageSummary,
  type TaskSessionSnapshot,
  type UnavailableSessionHeader,
} from "./types.ts";

type FirstLine = { readable: boolean; value?: JsonValue };

async function firstJsonLine(filePath: string, maxBytes: number): Promise<FirstLine> {
  const stablePath = filePath;
  const stableMax = Math.max(1, Math.floor(maxBytes));
  let bytes = Buffer.alloc(0);
  const stream = createReadStream(stablePath, { start: 0, end: stableMax - 1 });
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const newline = buffer.indexOf(0x0a);
      bytes = Buffer.concat([bytes, newline === -1 ? buffer : buffer.subarray(0, newline)]);
      if (newline !== -1 || bytes.length >= stableMax) break;
    }
  } catch {
    return { readable: false };
  } finally {
    stream.destroy();
  }
  if (bytes.length === 0 || bytes.length >= stableMax) return { readable: true };
  try {
    return { readable: true, value: parseJsonValue(bytes.toString("utf8")) };
  } catch {
    return { readable: true };
  }
}

type ListedSessions = {
  sessions: SessionJsonlHeader[];
  unavailable: UnavailableSessionHeader[];
  truncated: boolean;
};

async function collectDirectoryJsonl(
  current: string,
  pending: string[],
  files: string[],
  limit: number,
): Promise<boolean> {
  let handle;
  try {
    handle = await opendir(current);
  } catch {
    return false;
  }
  for await (const entry of handle) {
    if (entry.isDirectory()) {
      pending.push(path.join(current, entry.name));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    files.push(path.join(current, entry.name));
    if (files.length >= limit) return true;
  }
  return false;
}

async function collectJsonlFiles(
  directory: string,
  limit: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const root = path.resolve(directory);
  const stableLimit = Math.max(1, Math.min(MAX_SESSIONS, Math.floor(limit)));
  const files: string[] = [];
  const pending = [root];
  let truncated = false;
  while (pending.length > 0 && !truncated) {
    const current = pending.pop();
    if (!current) break;
    truncated = await collectDirectoryJsonl(current, pending, files, stableLimit);
  }
  files.sort((left, right) => left.localeCompare(right));
  return { files, truncated };
}

function unavailableHeader(
  filePath: string,
  firstLine: JsonValue | undefined,
): UnavailableSessionHeader {
  const header: UnavailableSessionHeader = { filePath, reason: "session-header-unavailable" };
  const record = jsonObjectOf(firstLine);
  if (!record) return header;
  const sessionId = safeIdentifier(record.id);
  if (sessionId) header.sessionId = sessionId;
  return header;
}

function supersedes(header: SessionJsonlHeader, previous: SessionJsonlHeader | undefined): boolean {
  if (!previous || previous.cursor < header.cursor) return true;
  return previous.cursor === header.cursor && previous.filePath > header.filePath;
}

type FileVersion = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

type CachedSession = {
  version: FileVersion;
  header?: SessionJsonlHeader;
  unavailable?: UnavailableSessionHeader;
};

type SessionCache = Map<string, CachedSession>;

const sessionCaches = new Map<string, SessionCache>();

async function fileVersion(filePath: string): Promise<FileVersion | undefined> {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await stat(filePath, { bigint: true });
    return { dev, ino, size, mtimeNs, ctimeNs };
  } catch {
    return undefined;
  }
}

function isSameVersion(left: FileVersion, right: FileVersion): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function readSession(
  filePath: string,
  previous: SessionCache | undefined,
  next: SessionCache,
): Promise<CachedSession | undefined> {
  const version = await fileVersion(filePath);
  if (!version) return undefined;
  const cached = previous?.get(filePath);
  if (cached && isSameVersion(cached.version, version)) {
    next.set(filePath, cached);
    return cached;
  }
  const cursor = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number(version.size)));
  const firstLine = await firstJsonLine(filePath, Math.min(MAX_HEADER_BYTES, cursor + 1));
  const header = parseHeader(firstLine.value, filePath, cursor);
  const session: CachedSession = header
    ? { version, header }
    : { version, unavailable: unavailableHeader(filePath, firstLine.value) };
  if (firstLine.readable) next.set(filePath, session);
  return session;
}

export async function listProjectSessionJsonl(
  projectSessionDirectory: string,
  limit = MAX_SESSIONS,
  sessionFiles: readonly string[] = [],
): Promise<ListedSessions> {
  const directory = path.resolve(projectSessionDirectory);
  const boundedLimit = Math.max(1, Math.min(MAX_SESSIONS, Math.floor(limit)));
  const listing = await collectJsonlFiles(directory, boundedLimit);
  const listed = new Set(listing.files);
  for (const sessionFile of sessionFiles) {
    const resolved = path.resolve(sessionFile);
    if (listed.has(resolved)) continue;
    listed.add(resolved);
    listing.files.push(resolved);
  }
  const byId = new Map<string, SessionJsonlHeader>();
  const unavailable: UnavailableSessionHeader[] = [];
  const previousCache = sessionCaches.get(directory);
  const nextCache: SessionCache = new Map();
  for (const filePath of listing.files) {
    const session = await readSession(filePath, previousCache, nextCache);
    if (session?.unavailable) unavailable.push(session.unavailable);
    const header = session?.header;
    if (header && supersedes(header, byId.get(header.sessionId)))
      byId.set(header.sessionId, header);
  }
  sessionCaches.set(directory, nextCache);
  return {
    sessions: [...byId.values()].sort((left, right) =>
      left.sessionId.localeCompare(right.sessionId),
    ),
    unavailable,
    truncated: listing.truncated,
  };
}

export async function snapshotProjectSessions(
  projectSessionDirectory: string,
  capturedAt: string,
  sessionFile?: string,
  limit = MAX_SESSIONS,
): Promise<TaskSessionSnapshot> {
  const directory = path.resolve(projectSessionDirectory);
  const timestamp = capturedAt;
  const boundedLimit = Math.max(1, Math.min(MAX_SESSIONS, Math.floor(limit)));
  const sessionFiles = sessionFile === undefined ? [] : [sessionFile];
  const listing = await listProjectSessionJsonl(directory, boundedLimit, sessionFiles);
  return createTaskSessionSnapshot(listing, timestamp);
}

type LineAssembly = {
  buffered: Buffer;
  discarding: boolean;
  lineStart: number;
  position: number;
};

function appendLinePiece(assembly: LineAssembly, piece: Buffer): void {
  assembly.position += piece.length;
  if (assembly.discarding) return;
  if (assembly.buffered.length + piece.length <= MAX_JSONL_LINE_BYTES) {
    assembly.buffered = Buffer.concat([assembly.buffered, piece]);
    return;
  }
  assembly.buffered = Buffer.alloc(0);
  assembly.discarding = true;
}

function assembledLine(assembly: LineAssembly): ParsedLine | undefined {
  if (assembly.discarding || assembly.buffered.length === 0) return undefined;
  try {
    const value = jsonObjectOf(parseJsonValue(assembly.buffered.toString("utf8")));
    if (value) return { value, start: assembly.lineStart, end: assembly.position };
  } catch {}
  return undefined;
}

function* chunkLines(assembly: LineAssembly, chunk: Buffer): Generator<ParsedLine> {
  let rest = chunk;
  while (rest.length > 0) {
    const newline = rest.indexOf(0x0a);
    appendLinePiece(assembly, newline === -1 ? rest : rest.subarray(0, newline));
    if (newline === -1) return;
    assembly.position += 1;
    const line = assembledLine(assembly);
    if (line) yield line;
    assembly.buffered = Buffer.alloc(0);
    assembly.discarding = false;
    assembly.lineStart = assembly.position;
    rest = rest.subarray(newline + 1);
  }
}

async function* readJsonLines(
  filePath: string,
  maxBytes: number,
  startOffset = 0,
): AsyncGenerator<ParsedLine> {
  const stablePath = filePath;
  const stableMaximum = Math.max(0, Math.floor(maxBytes));
  const stableStart = Math.max(0, Math.floor(startOffset));
  if (stableStart >= stableMaximum) return;
  const stream = createReadStream(stablePath, { start: stableStart, end: stableMaximum - 1 });
  const assembly: LineAssembly = {
    buffered: Buffer.alloc(0),
    discarding: false,
    lineStart: stableStart,
    position: stableStart,
  };
  try {
    const chunks: AsyncIterable<Buffer | string> = stream;
    for await (const rawChunk of chunks) {
      yield* chunkLines(assembly, Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk));
    }
    const lastLine = assembledLine(assembly);
    if (lastLine) yield lastLine;
  } catch {
    return;
  }
}

function recordTypeLabel(value: JsonValue): string {
  return isString(value) ? value : JSON.stringify(value);
}

function recordIdentity(record: RuntimeRecord, fallback: string): string {
  return safeString(record.id) ?? fallback;
}

type TaskStart = TaskBoundaryRecord & { event: "start" };

type RecordedCursors = { taskId: string; cursors: Map<string, number> };

function recordedCursors(
  start: TaskStart,
  previous: RecordedCursors | undefined,
): RecordedCursors | undefined {
  const { baseTaskId, sessions } = start.snapshot;
  if (baseTaskId !== undefined && previous?.taskId !== baseTaskId) return undefined;
  const cursors =
    baseTaskId === undefined || !previous ? new Map<string, number>() : previous.cursors;
  for (const { sessionId, cursor } of sessions) cursors.set(sessionId, cursor);
  return { taskId: start.taskId, cursors };
}

async function findTaskStart(
  header: SessionJsonlHeader,
  taskId: string,
  rootSessionId: string,
): Promise<{ start: TaskStart; snapshotCursors: Map<string, number> }> {
  const stableHeader = { ...header };
  const stableTaskId = taskId;
  const stableRootId = rootSessionId;
  let recorded: RecordedCursors | undefined;
  let found: { start: TaskStart; snapshotCursors: Map<string, number> } | undefined;
  for await (const line of readJsonLines(stableHeader.filePath, stableHeader.cursor)) {
    if (line.value.type !== "custom" || line.value.customType !== TASK_BOUNDARY_CUSTOM_TYPE)
      continue;
    const boundary = parseBoundary(line.value.data);
    if (boundary?.event !== "start" || boundary.rootSessionId !== stableRootId) continue;
    recorded = recordedCursors(boundary, recorded);
    if (boundary.taskId === stableTaskId)
      found = recorded && { start: boundary, snapshotCursors: new Map(recorded.cursors) };
  }
  if (!found)
    throw new TaskLineageOperationalError(
      "task-start-unavailable",
      `task start record unavailable for ${stableTaskId}`,
    );
  return found;
}

function recordedCost(usage: JsonValue): number | undefined {
  const cost = jsonObjectOf(jsonObjectOf(usage)?.cost);
  if (!cost) return undefined;
  return safeNonNegativeNumber(cost.total) ?? 0;
}

function messageCost(record: RuntimeRecord): number {
  const message = jsonObjectOf(record.message);
  if (!message) return 0;
  const { role, usage } = message;
  if (role !== "assistant" && role !== "toolResult") return 0;
  return recordedCost(usage) ?? 0;
}

function usageCost(record: RuntimeRecord): number {
  if (record.type === "message") return messageCost(record);
  if (record.type === "compaction" || record.type === "branch_summary") {
    return recordedCost(record.usage) ?? 0;
  }
  return 0;
}

function isToolFailure(record: RuntimeRecord): boolean {
  const message = jsonObjectOf(record.message);
  return record.type === "message" && message?.role === "toolResult" && message.isError === true;
}

type SessionScanState = {
  scan: SessionScan;
  taskId: string;
  archived: boolean;
  spawnOccurrence: number;
};

function discoveredParticipant(participant: ParticipantStartRecord): DiscoveredParticipant {
  const discovered: DiscoveredParticipant = {
    toolCallId: participant.toolCallId,
    role: participant.role,
    purpose: participant.purpose,
    auditWorker: participant.auditWorker,
  };
  if (participant.reviewRevision !== undefined)
    discovered.reviewRevision = participant.reviewRevision;
  return discovered;
}

function retryCandidate(participant: ParticipantRetryRecord, identity: string): RetryCandidate {
  const retry: RetryCandidate = { participantKey: participant.toolCallId, recordKey: identity };
  if (participant.retryCount !== undefined) retry.retryCount = participant.retryCount;
  return retry;
}

function scanBoundary(state: SessionScanState, data: JsonValue): void {
  const boundary = parseBoundary(data);
  if (boundary?.taskId !== state.taskId || boundary.event !== "archive") return;
  state.scan.archiveAt = boundary.archivedAt;
  state.scan.archiveOutcome = boundary.outcome;
  state.archived = true;
}

function scanParticipant(state: SessionScanState, data: JsonValue, identity: string): void {
  const participant = parseParticipant(data);
  if (!participant || participant.taskId !== state.taskId) return;
  const { scan } = state;
  if (participant.event === "spawn") {
    scan.expected.push({ ...participant, occurrence: state.spawnOccurrence });
    state.spawnOccurrence += 1;
    return;
  }
  if (participant.event === "start") {
    scan.participant = discoveredParticipant(participant);
    if (participant.auditWorker) scan.auditWorker = true;
    return;
  }
  scan.retries.push(retryCandidate(participant, identity));
}

function scanOutcome(state: SessionScanState, record: RuntimeRecord, identity: string): void {
  const outcome = parseOutcome(record.data);
  if (!outcome || outcome.taskId !== state.taskId) return;
  state.scan.outcomes.push({
    ...outcome,
    recordKey: identity,
    timestamp: safeTimestamp(record.timestamp) ?? outcome.finishedAt,
  });
}

function scanCustomRecord(state: SessionScanState, record: RuntimeRecord, identity: string): void {
  if (record.customType === TASK_BOUNDARY_CUSTOM_TYPE) scanBoundary(state, record.data);
  else if (record.customType === TASK_PARTICIPANT_CUSTOM_TYPE)
    scanParticipant(state, record.data, identity);
  else if (record.customType === TASK_OUTCOME_CUSTOM_TYPE) scanOutcome(state, record, identity);
}

async function scanSession(
  header: SessionJsonlHeader,
  taskId: string,
  lowerCursor: number,
): Promise<SessionScan> {
  const stableHeader = { ...header };
  const stableLower = Math.max(0, Math.min(stableHeader.cursor, Math.floor(lowerCursor)));
  const state: SessionScanState = {
    scan: {
      auditWorker: false,
      expected: [],
      outcomes: [],
      retries: [],
      usageCost: 0,
      toolResultFailures: 0,
    },
    taskId,
    archived: false,
    spawnOccurrence: 0,
  };
  const seenRecords = new Set<string>();
  for await (const line of readJsonLines(stableHeader.filePath, stableHeader.cursor, stableLower)) {
    const record = line.value;
    const fallback = `${recordTypeLabel(record.type ?? "unknown")}:${line.start}:${line.end}`;
    const identity = recordIdentity(record, fallback);
    if (seenRecords.has(identity)) continue;
    seenRecords.add(identity);
    if (!state.archived) {
      state.scan.usageCost += usageCost(record);
      if (isToolFailure(record)) state.scan.toolResultFailures += 1;
    }
    if (record.type === "custom") scanCustomRecord(state, record, identity);
  }
  return state.scan;
}

function parentSessionId(
  header: SessionJsonlHeader,
  byPath: Map<string, string>,
  knownIds: Set<string>,
): string | undefined {
  if (!header.parentSession) return undefined;
  const resolved = path.resolve(header.parentSession);
  const direct = byPath.get(resolved);
  if (direct) return direct;
  const name = path.basename(resolved, ".jsonl");
  for (const id of knownIds) {
    if (name === id || name.endsWith(`_${id}`)) return id;
  }
  return undefined;
}

function laterOutcome(
  left: OutcomeCandidate | undefined,
  right: OutcomeCandidate,
): OutcomeCandidate {
  if (!left) return right;
  if (right.finishedAt > left.finishedAt) return right;
  if (right.finishedAt < left.finishedAt) return left;
  return right.timestamp >= left.timestamp ? right : left;
}

function addFindings(target: FindingCounts, source: FindingCounts): void {
  target.critical += source.critical;
  target.high += source.high;
  target.medium += source.medium;
  target.low += source.low;
  target.info += source.info;
}

type AuditRequest = {
  directory: string;
  sessionFiles: string[];
  taskId: string;
  rootSessionId: string;
  updatedAt: string;
};

type LineageGraph = {
  taskId: string;
  rootSessionId: string;
  listing: ListedSessions;
  headers: Map<string, SessionJsonlHeader>;
  start: TaskStart;
  snapshotCursors: Map<string, number>;
  children: Map<string, string[]>;
};

type LineageWalk = LineageGraph & {
  scans: Map<string, SessionScan>;
  eligibleIds: string[];
  assignments: Map<string, SessionAssignment>;
  usedSessionIds: Set<string>;
  queue: string[];
  coverageByToolCall: Map<string, CoverageEntry>;
};

type ChildCursor = { directChildren: string[]; directIndex: number };

type ScanTotals = {
  outcomesByParticipant: Map<string, OutcomeCandidate>;
  retryEvents: Map<string, Set<string>>;
  retryCounters: Map<string, number>;
  usageCost: number;
  toolResultFailures: number;
  completedAt: string | undefined;
};

function auditRequest(options: AuditTaskOptions): AuditRequest {
  const directory = path.resolve(options.projectSessionDirectory);
  const sessionFiles = options.sessionFile === undefined ? [] : [options.sessionFile];
  const { taskId, rootSessionId } = options;
  const requestedUpdatedAt = options.updatedAt ?? new Date().toISOString();
  const updatedAt = safeTimestamp(requestedUpdatedAt);
  if (!safeIdentifier(taskId) || !safeIdentifier(rootSessionId) || !updatedAt)
    throw new TypeError("invalid audit options");
  return { directory, sessionFiles, taskId, rootSessionId, updatedAt };
}

function childrenByParent(listing: ListedSessions, knownIds: Set<string>): Map<string, string[]> {
  const byPath = new Map(
    listing.sessions.map((header) => [path.resolve(header.filePath), header.sessionId]),
  );
  const children = new Map<string, string[]>();
  for (const header of listing.sessions) {
    const parent = parentSessionId(header, byPath, knownIds);
    if (!parent) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(header.sessionId);
    children.set(parent, siblings);
  }
  for (const siblings of children.values())
    siblings.sort((left, right) => left.localeCompare(right));
  return children;
}

async function loadLineageGraph(request: AuditRequest): Promise<LineageGraph> {
  const { taskId, rootSessionId } = request;
  const listing = await listProjectSessionJsonl(
    request.directory,
    MAX_SESSIONS,
    request.sessionFiles,
  );
  if (listing.truncated)
    throw new TaskLineageOperationalError(
      "audit-listing-truncated",
      "project session listing exceeded the audit limit",
    );
  const headers = new Map(listing.sessions.map((header) => [header.sessionId, header]));
  const root = headers.get(rootSessionId);
  if (!root)
    throw new TaskLineageOperationalError(
      "root-session-unavailable",
      `root session JSONL unavailable for ${rootSessionId}`,
    );
  const { start, snapshotCursors } = await findTaskStart(root, taskId, rootSessionId);
  const children = childrenByParent(listing, new Set(headers.keys()));
  return { taskId, rootSessionId, listing, headers, start, snapshotCursors, children };
}

async function scanForSession(
  walk: LineageWalk,
  sessionId: string,
): Promise<SessionScan | undefined> {
  const existing = walk.scans.get(sessionId);
  if (existing) return existing;
  const header = walk.headers.get(sessionId);
  if (!header) return undefined;
  const scanned = await scanSession(header, walk.taskId, walk.snapshotCursors.get(sessionId) ?? 0);
  walk.scans.set(sessionId, scanned);
  return scanned;
}

function unclaimedChildren(walk: LineageWalk, sessionId: string): string[] {
  return (walk.children.get(sessionId) ?? [])
    .filter((childId) => !walk.snapshotCursors.has(childId) && !walk.usedSessionIds.has(childId))
    .sort((leftId, rightId) => {
      const left = walk.headers.get(leftId);
      const right = walk.headers.get(rightId);
      const byTime = (left?.timestamp ?? "").localeCompare(right?.timestamp ?? "");
      return byTime === 0 ? leftId.localeCompare(rightId) : byTime;
    });
}

async function linkedChild(
  walk: LineageWalk,
  cursor: ChildCursor,
  toolCallId: string,
): Promise<string | undefined> {
  for (const childId of cursor.directChildren) {
    if (walk.usedSessionIds.has(childId)) continue;
    const childScan = await scanForSession(walk, childId);
    if (childScan?.participant?.toolCallId === toolCallId) return childId;
  }
  return undefined;
}

function nextDirectChild(walk: LineageWalk, cursor: ChildCursor): string | undefined {
  let candidate = cursor.directChildren[cursor.directIndex];
  while (candidate && walk.usedSessionIds.has(candidate)) {
    cursor.directIndex += 1;
    candidate = cursor.directChildren[cursor.directIndex];
  }
  const target = cursor.directChildren[cursor.directIndex];
  cursor.directIndex += 1;
  return target;
}

async function spawnTarget(
  walk: LineageWalk,
  cursor: ChildCursor,
  expected: ExpectedSpawn,
): Promise<string | undefined> {
  const linked = expected.linkedSessionId;
  if (linked && walk.headers.has(linked)) return linked;
  if (linked) return linkedChild(walk, cursor, expected.toolCallId);
  return nextDirectChild(walk, cursor);
}

function unavailableReason(
  listing: ListedSessions,
  expected: ExpectedSpawn,
): NonNullable<CoverageEntry["reason"]> {
  const linked = expected.linkedSessionId;
  const rejectedLinkedSession = linked
    ? listing.unavailable.some((entry) => entry.sessionId === linked)
    : false;
  return rejectedLinkedSession || (!linked && listing.unavailable.length > 0)
    ? "session-header-unavailable"
    : "session-jsonl-unavailable";
}

function spawnCoverage(
  listing: ListedSessions,
  expected: ExpectedSpawn,
  targetSessionId: string | undefined,
): CoverageEntry {
  const coverage: CoverageEntry = {
    toolCallId: expected.toolCallId,
    role: expected.role,
    status: targetSessionId ? "available" : "unavailable",
  };
  if (expected.reviewRevision !== undefined) coverage.reviewRevision = expected.reviewRevision;
  if (targetSessionId) coverage.sessionId = targetSessionId;
  else coverage.reason = unavailableReason(listing, expected);
  return coverage;
}

async function assignSpawn(
  walk: LineageWalk,
  cursor: ChildCursor,
  expected: ExpectedSpawn,
): Promise<void> {
  if (walk.coverageByToolCall.has(expected.toolCallId)) return;
  const targetSessionId = await spawnTarget(walk, cursor, expected);
  if (expected.auditWorker) {
    if (targetSessionId) walk.usedSessionIds.add(targetSessionId);
    return;
  }
  walk.coverageByToolCall.set(
    expected.toolCallId,
    spawnCoverage(walk.listing, expected, targetSessionId),
  );
  if (!targetSessionId || walk.usedSessionIds.has(targetSessionId)) return;
  walk.usedSessionIds.add(targetSessionId);
  walk.assignments.set(targetSessionId, { spawn: expected });
  walk.queue.push(targetSessionId);
}

function enqueueRemainingChildren(walk: LineageWalk, cursor: ChildCursor): void {
  for (const childId of cursor.directChildren.slice(cursor.directIndex)) {
    if (walk.usedSessionIds.has(childId)) continue;
    walk.usedSessionIds.add(childId);
    walk.assignments.set(childId, {});
    walk.queue.push(childId);
  }
}

async function visitSession(walk: LineageWalk, sessionId: string): Promise<void> {
  const scan = await scanForSession(walk, sessionId);
  if (!scan) return;
  if (sessionId !== walk.rootSessionId && scan.auditWorker) {
    const assignedSpawn = walk.assignments.get(sessionId)?.spawn;
    if (assignedSpawn) walk.coverageByToolCall.delete(assignedSpawn.toolCallId);
    return;
  }
  walk.eligibleIds.push(sessionId);
  const cursor: ChildCursor = {
    directChildren: unclaimedChildren(walk, sessionId),
    directIndex: 0,
  };
  for (const expected of scan.expected.sort((left, right) => left.occurrence - right.occurrence)) {
    await assignSpawn(walk, cursor, expected);
  }
  enqueueRemainingChildren(walk, cursor);
}

async function walkLineage(graph: LineageGraph): Promise<LineageWalk> {
  const { rootSessionId } = graph;
  const walk: LineageWalk = {
    ...graph,
    scans: new Map(),
    eligibleIds: [],
    assignments: new Map([[rootSessionId, {}]]),
    usedSessionIds: new Set([rootSessionId]),
    queue: [rootSessionId],
    coverageByToolCall: new Map(),
  };
  while (walk.queue.length > 0) {
    const sessionId = walk.queue.shift();
    if (sessionId) await visitSession(walk, sessionId);
  }
  return walk;
}

function addRetry(totals: ScanTotals, retry: RetryCandidate): void {
  if (retry.retryCount !== undefined) {
    totals.retryCounters.set(
      retry.participantKey,
      Math.max(totals.retryCounters.get(retry.participantKey) ?? 0, retry.retryCount),
    );
    return;
  }
  const events = totals.retryEvents.get(retry.participantKey) ?? new Set<string>();
  events.add(retry.recordKey);
  totals.retryEvents.set(retry.participantKey, events);
}

function addScan(totals: ScanTotals, scan: SessionScan): void {
  totals.usageCost += scan.usageCost;
  totals.toolResultFailures += scan.toolResultFailures;
  if (scan.archiveAt && (!totals.completedAt || scan.archiveAt > totals.completedAt))
    totals.completedAt = scan.archiveAt;
  for (const outcome of scan.outcomes)
    totals.outcomesByParticipant.set(
      outcome.participantKey,
      laterOutcome(totals.outcomesByParticipant.get(outcome.participantKey), outcome),
    );
  for (const retry of scan.retries) addRetry(totals, retry);
}

function totalScans(walk: LineageWalk): ScanTotals {
  const totals: ScanTotals = {
    outcomesByParticipant: new Map(),
    retryEvents: new Map(),
    retryCounters: new Map(),
    usageCost: 0,
    toolResultFailures: 0,
    completedAt: undefined,
  };
  for (const sessionId of walk.eligibleIds) {
    const scan = walk.scans.get(sessionId);
    if (scan) addScan(totals, scan);
  }
  return totals;
}

function countRetries(totals: ScanTotals): number {
  const { outcomesByParticipant, retryCounters, retryEvents } = totals;
  let retries = 0;
  for (const [participantKey, outcome] of outcomesByParticipant) {
    const explicit = Math.max(outcome.retryCount, retryCounters.get(participantKey) ?? 0);
    retries += Math.max(explicit, retryEvents.get(participantKey)?.size ?? 0);
  }
  for (const [participantKey, counter] of retryCounters) {
    if (!outcomesByParticipant.has(participantKey))
      retries += Math.max(counter, retryEvents.get(participantKey)?.size ?? 0);
  }
  for (const [participantKey, events] of retryEvents) {
    if (!outcomesByParticipant.has(participantKey) && !retryCounters.has(participantKey))
      retries += events.size;
  }
  return retries;
}

function taskMetrics(totals: ScanTotals): TaskLineageSummary["metrics"] {
  const findings = emptyFindings();
  let participantDurationMs = 0;
  for (const outcome of totals.outcomesByParticipant.values()) {
    participantDurationMs += outcome.durationMs;
    addFindings(findings, outcome.findings);
  }
  return {
    participantDurationMs,
    usageCost: totals.usageCost,
    toolResultFailures: totals.toolResultFailures,
    retries: countRetries(totals),
    findings,
  };
}

function participantRole(
  walk: LineageWalk,
  sessionId: string,
  spawn: ExpectedSpawn | undefined,
  fallback: DiscoveredParticipant | undefined,
): Pick<ParticipantSummary, "role" | "purpose"> {
  if (sessionId === walk.rootSessionId)
    return { role: walk.start.role, purpose: walk.start.purpose };
  return {
    role: spawn?.role ?? fallback?.role ?? "independent",
    purpose: spawn?.purpose ?? fallback?.purpose ?? "coordination",
  };
}

function participantOutcome(
  totals: ScanTotals,
  sessionId: string,
  toolCallId: string | undefined,
): ParticipantSummary["outcome"] {
  const bySession = totals.outcomesByParticipant.get(sessionId)?.outcome;
  if (bySession !== undefined || !toolCallId) return bySession;
  return totals.outcomesByParticipant.get(toolCallId)?.outcome;
}

function participantSummary(
  walk: LineageWalk,
  totals: ScanTotals,
  sessionId: string,
): ParticipantSummary {
  const spawn = walk.assignments.get(sessionId)?.spawn;
  const fallback = walk.scans.get(sessionId)?.participant;
  const { role, purpose } = participantRole(walk, sessionId, spawn, fallback);
  const toolCallId = spawn?.toolCallId ?? fallback?.toolCallId;
  const outcome = participantOutcome(totals, sessionId, toolCallId);
  const summary: ParticipantSummary = { sessionId, role, purpose };
  if (toolCallId !== undefined) summary.toolCallId = toolCallId;
  const reviewRevision = spawn?.reviewRevision ?? fallback?.reviewRevision;
  if (reviewRevision !== undefined) summary.reviewRevision = reviewRevision;
  if (outcome !== undefined) summary.outcome = outcome;
  return summary;
}

function coverageSummary(walk: LineageWalk): TaskLineageSummary["coverage"] {
  const entries = [...walk.coverageByToolCall.values()];
  entries.sort((left, right) => left.toolCallId.localeCompare(right.toolCallId));
  const available = entries.filter((entry) => entry.status === "available").length;
  return { expected: entries.length, available, unavailable: entries.length - available, entries };
}

export async function auditTaskLineage(options: AuditTaskOptions): Promise<TaskLineageSummary> {
  const request = auditRequest(options);
  const walk = await walkLineage(await loadLineageGraph(request));
  const { start, taskId, rootSessionId } = walk;
  const totals = totalScans(walk);
  const metrics = taskMetrics(totals);
  const participants = walk.eligibleIds.map((sessionId) =>
    participantSummary(walk, totals, sessionId),
  );
  participants.sort((left, right) => left.sessionId.localeCompare(right.sessionId));
  const coverage = coverageSummary(walk);
  const roles = [...new Set(participants.map((participant) => participant.role))].sort(
    (left, right) => left.localeCompare(right),
  );
  const terminalOutcome = walk.scans.get(rootSessionId)?.archiveOutcome;

  const summary: TaskLineageSummary = {
    schemaVersion: 1,
    taskId,
    rootSessionId,
    parentSessionId: start.parentSessionId,
    role: start.role,
    purpose: start.purpose,
    startedAt: start.startedAt,
    updatedAt: request.updatedAt,
    roles,
    participants,
    metrics,
    coverage,
  };
  if (start.reviewRevision !== undefined) summary.reviewRevision = start.reviewRevision;
  if (totals.completedAt !== undefined) summary.completedAt = totals.completedAt;
  if (terminalOutcome !== undefined) summary.terminalOutcome = terminalOutcome;
  return summary;
}
