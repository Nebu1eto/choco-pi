import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  isTerminalOutcome,
  parseFindings,
  parsePurpose,
  parseRole,
  safeCount,
  safeIdentifier,
  safeNonNegativeNumber,
  safeRevision,
  safeString,
  safeTimestamp,
} from "./records.ts";
import {
  LOCK_ATTEMPTS,
  LOCK_RETRY_MS,
  LOCK_STALE_MS,
  MAX_PAGE_SIZE,
  SUMMARY_SUFFIX,
  TASK_LINEAGE_SCHEMA_VERSION,
  TaskLineageOperationalError,
  type CoverageEntry,
  type JsonObject,
  type JsonValue,
  type LineageRole,
  type ParticipantSummary,
  type SummaryPage,
  type SummaryPageFilters,
  type TaskLineageSummary,
  type TaskMetrics,
} from "./types.ts";

function summaryFileName(taskId: string): string {
  return `${createHash("sha256").update(taskId).digest("hex")}${SUMMARY_SUFFIX}`;
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  const stableDirectory = path.resolve(directory);
  await mkdir(stableDirectory, { recursive: true, mode: 0o700 });
  await chmod(stableDirectory, 0o700);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function acquireSummaryLock(lockDirectory: string): Promise<void> {
  const stableLockDirectory = path.resolve(lockDirectory);
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      await mkdir(stableLockDirectory, { mode: 0o700 });
      await chmod(stableLockDirectory, 0o700);
      return;
    } catch {}
    try {
      const metadata = await stat(stableLockDirectory);
      if (Date.now() - metadata.mtimeMs > LOCK_STALE_MS)
        await rm(stableLockDirectory, { recursive: true, force: true });
    } catch {}
    await delay(LOCK_RETRY_MS);
  }
  throw new TaskLineageOperationalError(
    "summary-lock-timeout",
    "timed out acquiring task summary lock",
  );
}

async function readStoredSummary(filePath: string): Promise<TaskLineageSummary | undefined> {
  const stablePath = filePath;
  try {
    const body = await readFile(stablePath, "utf8");
    if (body.length > 1024 * 1024) return undefined;
    return validateSummary(parseJsonValue(body));
  } catch {
    return undefined;
  }
}

function summaryAsJsonValue(summary: TaskLineageSummary): JsonValue | undefined {
  try {
    const encoded = JSON.stringify(summary);
    return parseJsonValue(encoded);
  } catch {
    return undefined;
  }
}

export async function writeTaskSummary(
  indexDirectory: string,
  summary: TaskLineageSummary,
): Promise<string> {
  const directory = path.resolve(indexDirectory);
  const external = summaryAsJsonValue(summary);
  if (!external) throw new TypeError("invalid task summary");
  const stableSummary = validateSummary(external);
  if (!stableSummary) throw new TypeError("invalid task summary");
  const body = `${JSON.stringify(stableSummary)}\n`;
  const destination = path.join(directory, summaryFileName(stableSummary.taskId));
  const lockDirectory = `${destination}.lock`;
  const temporary = path.join(
    directory,
    `.${summaryFileName(stableSummary.taskId)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await ensurePrivateDirectory(directory);
  await acquireSummaryLock(lockDirectory);
  let handle;
  try {
    const current = await readStoredSummary(destination);
    if (current && current.updatedAt >= stableSummary.updatedAt) return destination;
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(body, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, destination);
    await chmod(destination, 0o600);
  } finally {
    try {
      await handle?.close();
    } catch {}
    try {
      await rm(temporary, { force: true });
    } catch {}
    try {
      await rm(lockDirectory, { recursive: true, force: true });
    } catch {}
  }
  return destination;
}

function validateParticipantSummary(raw: JsonValue): ParticipantSummary | undefined {
  const value = jsonObjectOf(raw);
  if (!value) return undefined;
  const sessionId = safeIdentifier(value.sessionId);
  const role = parseRole(value.role);
  const purpose = parsePurpose(value.purpose);
  const toolCallId =
    value.toolCallId === undefined ? undefined : (safeIdentifier(value.toolCallId) ?? null);
  const reviewRevision = safeRevision(value.reviewRevision);
  const outcome = value.outcome;
  if (
    !sessionId ||
    !role ||
    !purpose ||
    toolCallId === null ||
    reviewRevision === null ||
    (outcome !== undefined && !isTerminalOutcome(outcome))
  )
    return undefined;
  const participant: ParticipantSummary = { sessionId, role, purpose };
  if (toolCallId !== undefined) participant.toolCallId = toolCallId;
  if (reviewRevision !== undefined) participant.reviewRevision = reviewRevision;
  if (outcome !== undefined) participant.outcome = outcome;
  return participant;
}

function isCoverageReason(value: JsonValue): value is NonNullable<CoverageEntry["reason"]> {
  return value === "session-header-unavailable" || value === "session-jsonl-unavailable";
}

function coverageAvailability(
  value: JsonObject,
  sessionId: string | undefined,
): Pick<CoverageEntry, "status" | "reason"> | undefined {
  const { status, reason } = value;
  if (status === "available") return reason === undefined ? { status } : undefined;
  if (status !== "unavailable" || sessionId !== undefined) return undefined;
  return isCoverageReason(reason) ? { status, reason } : undefined;
}

function validateCoverageEntry(raw: JsonValue): CoverageEntry | undefined {
  const value = jsonObjectOf(raw);
  if (!value) return undefined;
  const toolCallId = safeIdentifier(value.toolCallId);
  const role = parseRole(value.role);
  const sessionId =
    value.sessionId === undefined ? undefined : (safeIdentifier(value.sessionId) ?? null);
  const reviewRevision = safeRevision(value.reviewRevision);
  if (!toolCallId || !role || sessionId === null || reviewRevision === null) return undefined;
  const availability = coverageAvailability(value, sessionId);
  if (!availability) return undefined;
  const entry: CoverageEntry = { toolCallId, role, status: availability.status };
  if (sessionId !== undefined) entry.sessionId = sessionId;
  if (reviewRevision !== undefined) entry.reviewRevision = reviewRevision;
  if (availability.reason !== undefined) entry.reason = availability.reason;
  return entry;
}

type SummaryIdentity = Pick<
  TaskLineageSummary,
  "taskId" | "rootSessionId" | "parentSessionId" | "role" | "purpose" | "startedAt" | "updatedAt"
> & {
  reviewRevision: string | undefined;
  completedAt: string | undefined;
  terminalOutcome: TaskLineageSummary["terminalOutcome"];
};

function optionalTimestamp(value: JsonValue | undefined): string | undefined | null {
  if (value === undefined) return undefined;
  return safeTimestamp(value) ?? null;
}

function optionalTerminalOutcome(
  value: JsonValue | undefined,
): TaskLineageSummary["terminalOutcome"] | null {
  if (value === undefined) return undefined;
  return isTerminalOutcome(value) ? value : null;
}

function summaryIdentity(value: JsonObject): SummaryIdentity | undefined {
  const taskId = safeIdentifier(value.taskId);
  const rootSessionId = safeIdentifier(value.rootSessionId);
  const rawParentSessionId = value.parentSessionId;
  const parentSessionId = rawParentSessionId === null ? null : safeIdentifier(rawParentSessionId);
  const role = parseRole(value.role);
  const purpose = parsePurpose(value.purpose);
  if (!taskId || !rootSessionId || parentSessionId === undefined || !role || !purpose)
    return undefined;
  const reviewRevision = safeRevision(value.reviewRevision);
  const startedAt = safeTimestamp(value.startedAt);
  const completedAt = optionalTimestamp(value.completedAt);
  const updatedAt = safeTimestamp(value.updatedAt);
  const terminalOutcome = optionalTerminalOutcome(value.terminalOutcome);
  if (reviewRevision === null || !startedAt || completedAt === null || !updatedAt) return undefined;
  if (terminalOutcome === null) return undefined;
  return {
    taskId,
    rootSessionId,
    parentSessionId,
    role,
    purpose,
    reviewRevision,
    startedAt,
    completedAt,
    updatedAt,
    terminalOutcome,
  };
}

function validEach<T>(
  values: readonly JsonValue[],
  validate: (value: JsonValue) => T | undefined,
): T[] | undefined {
  const valid: T[] = [];
  for (const value of values) {
    const item = validate(value);
    if (!item) return undefined;
    valid.push(item);
  }
  return valid;
}

function validMetrics(raw: JsonValue): TaskMetrics | undefined {
  const metrics = jsonObjectOf(raw);
  if (!metrics) return undefined;
  const participantDurationMs = safeNonNegativeNumber(metrics.participantDurationMs);
  const usageCost = safeNonNegativeNumber(metrics.usageCost);
  const toolResultFailures = safeCount(metrics.toolResultFailures);
  const retries = safeCount(metrics.retries);
  const findings = parseFindings(metrics.findings);
  if (participantDurationMs === undefined || usageCost === undefined) return undefined;
  if (toolResultFailures === undefined || retries === undefined || !findings) return undefined;
  return { participantDurationMs, usageCost, toolResultFailures, retries, findings };
}

function validCoverage(raw: JsonValue): TaskLineageSummary["coverage"] | undefined {
  const coverage = jsonObjectOf(raw);
  if (!coverage || !Array.isArray(coverage.entries)) return undefined;
  const expected = safeCount(coverage.expected);
  const available = safeCount(coverage.available);
  const unavailable = safeCount(coverage.unavailable);
  if (expected === undefined || available === undefined || unavailable === undefined)
    return undefined;
  const entries = validEach(coverage.entries, validateCoverageEntry);
  if (!entries) return undefined;
  if (
    expected !== entries.length ||
    available + unavailable !== expected ||
    available !== entries.filter((entry) => entry.status === "available").length
  )
    return undefined;
  return { expected, available, unavailable, entries };
}

function summaryLists(
  value: JsonObject,
): Pick<TaskLineageSummary, "roles" | "participants"> | undefined {
  if (!Array.isArray(value.roles) || !Array.isArray(value.participants)) return undefined;
  const roles = validEach(value.roles, parseRole);
  if (!roles) return undefined;
  const participants = validEach(value.participants, validateParticipantSummary);
  return participants ? { roles, participants } : undefined;
}

export function validateSummary(raw: JsonValue): TaskLineageSummary | undefined {
  const value = jsonObjectOf(raw);
  if (!value || value.schemaVersion !== TASK_LINEAGE_SCHEMA_VERSION) return undefined;
  const identity = summaryIdentity(value);
  if (!identity) return undefined;
  const lists = summaryLists(value);
  if (!lists) return undefined;
  const metrics = validMetrics(value.metrics);
  const coverage = metrics && validCoverage(value.coverage);
  if (!metrics || !coverage) return undefined;
  const { reviewRevision, completedAt, terminalOutcome, ...required } = identity;
  if ((completedAt === undefined) !== (terminalOutcome === undefined)) return undefined;
  const summary: TaskLineageSummary = {
    schemaVersion: 1,
    taskId: required.taskId,
    rootSessionId: required.rootSessionId,
    parentSessionId: required.parentSessionId,
    role: required.role,
    purpose: required.purpose,
    startedAt: required.startedAt,
    updatedAt: required.updatedAt,
    roles: lists.roles,
    participants: lists.participants,
    metrics,
    coverage,
  };
  if (reviewRevision !== undefined) summary.reviewRevision = reviewRevision;
  if (completedAt !== undefined) summary.completedAt = completedAt;
  if (terminalOutcome !== undefined) summary.terminalOutcome = terminalOutcome;
  return summary;
}

function encodeCursor(summary: TaskLineageSummary): string {
  return Buffer.from(
    JSON.stringify({ v: 1, startedAt: summary.startedAt, taskId: summary.taskId }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(
  value: string | undefined,
): { startedAt: string; taskId: string } | undefined {
  if (value === undefined) return undefined;
  if (value.length === 0 || value.length > 1024) return undefined;
  try {
    const parsed = jsonObjectOf(parseJsonValue(Buffer.from(value, "base64url").toString("utf8")));
    if (parsed?.v !== 1) return undefined;
    const startedAt = safeTimestamp(parsed.startedAt);
    const taskId = safeString(parsed.taskId);
    return startedAt && taskId ? { startedAt, taskId } : undefined;
  } catch {
    return undefined;
  }
}

function compareSummaries(left: TaskLineageSummary, right: TaskLineageSummary): number {
  const byTime = right.startedAt.localeCompare(left.startedAt);
  return byTime === 0 ? left.taskId.localeCompare(right.taskId) : byTime;
}

function isAfterCursor(
  summary: TaskLineageSummary,
  cursor: { startedAt: string; taskId: string },
): boolean {
  if (summary.startedAt < cursor.startedAt) return true;
  if (summary.startedAt > cursor.startedAt) return false;
  return summary.taskId > cursor.taskId;
}

type SummaryFilters = {
  from: string | undefined;
  to: string | undefined;
  taskId: string | undefined;
  role: LineageRole | undefined;
  cursor: { startedAt: string; taskId: string } | undefined;
  limit: number;
};

function parsedFilter<Raw, Parsed>(
  raw: Raw | undefined,
  parse: (value: Raw) => Parsed | undefined,
): Parsed | undefined {
  if (raw === undefined) return undefined;
  const parsed = parse(raw);
  if (!parsed) throw new TypeError("invalid summary filters");
  return parsed;
}

function summaryFilters(filters: SummaryPageFilters): SummaryFilters {
  return {
    from: parsedFilter(filters.from, safeTimestamp),
    to: parsedFilter(filters.to, safeTimestamp),
    taskId: parsedFilter(filters.taskId, safeIdentifier),
    role: parsedFilter(filters.role, parseRole),
    cursor: parsedFilter(filters.cursor, decodeCursor),
    limit: Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(filters.limit ?? 25))),
  };
}

function matchesFilters(summary: TaskLineageSummary, filters: SummaryFilters): boolean {
  const { from, to, taskId, role, cursor } = filters;
  if (from && summary.startedAt < from) return false;
  if (to && summary.startedAt > to) return false;
  if (taskId && summary.taskId !== taskId) return false;
  if (role && !summary.roles.includes(role)) return false;
  return !cursor || isAfterCursor(summary, cursor);
}

async function readSummaryFile(file: string): Promise<TaskLineageSummary | undefined> {
  let parsed: JsonValue;
  try {
    const body = await readFile(file, "utf8");
    if (body.length > 1024 * 1024) return undefined;
    parsed = parseJsonValue(body);
  } catch {
    return undefined;
  }
  return validateSummary(parsed);
}

export async function paginateTaskSummaries(
  indexDirectory: string,
  filters: SummaryPageFilters = {},
): Promise<SummaryPage> {
  const directory = path.resolve(indexDirectory);
  const resolved = summaryFilters(filters);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return { items: [] };
  }
  const summaries: TaskLineageSummary[] = [];
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    if (!name.endsWith(SUMMARY_SUFFIX)) continue;
    const summary = await readSummaryFile(path.join(directory, name));
    if (summary && matchesFilters(summary, resolved)) summaries.push(summary);
  }
  summaries.sort(compareSummaries);
  const hasMore = summaries.length > resolved.limit;
  const items = summaries.slice(0, resolved.limit);
  const page: SummaryPage = { items };
  const lastItem = items.at(-1);
  if (hasMore && lastItem) page.nextCursor = encodeCursor(lastItem);
  return page;
}
