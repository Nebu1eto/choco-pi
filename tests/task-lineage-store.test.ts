import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { parseJsonValue } from "@choco-pi/shared/json";
import {
  TASK_BOUNDARY_CUSTOM_TYPE,
  TASK_OUTCOME_CUSTOM_TYPE,
  TASK_PARTICIPANT_CUSTOM_TYPE,
  auditTaskLineage,
  createParticipantSpawnRecord,
  createParticipantStartRecord,
  createTaskArchiveRecord,
  createTaskOutcomeRecord,
  createTaskSessionSnapshot,
  createTaskStartRecord,
  listProjectSessionJsonl,
  paginateTaskSummaries,
  snapshotProjectSessions,
  writeTaskSummary,
  TaskLineageOperationalError,
  type FindingCounts,
  type TaskLineageSummary,
} from "../profile/extensions/task-lineage/store.ts";

const START = "2026-08-28T10:00:00.000Z";
const END = "2026-08-28T10:05:00.000Z";

type SessionHeaderFixture = {
  type: "session";
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
};

function jsonLine(value: RuntimeValue): string {
  return `${JSON.stringify(value)}\n`;
}

function header(id: string, parentSession?: string, timestamp = START): SessionHeaderFixture {
  const record: SessionHeaderFixture = {
    type: "session",
    version: 3,
    id,
    timestamp,
    cwd: "/privacy-safe/project",
  };
  if (parentSession !== undefined) record.parentSession = parentSession;
  return record;
}

function custom<Data>(id: string, customType: string, data: Data, timestamp = START) {
  return { type: "custom", id, timestamp, customType, data };
}

function assistant(id: string, cost: number, secret: string) {
  return {
    type: "message",
    id,
    timestamp: START,
    message: {
      role: "assistant",
      provider: "test",
      model: "test",
      content: [{ type: "text", text: secret }],
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
      },
    },
  };
}

function toolFailure(id: string, secret: string) {
  return {
    type: "message",
    id,
    timestamp: START,
    message: {
      role: "toolResult",
      toolCallId: `tool-${id}`,
      toolName: "shell",
      isError: true,
      content: [{ type: "text", text: secret }],
    },
  };
}

function outcome(
  taskId: string,
  participantKey: string,
  durationMs: number,
  retryCount: number,
  findings: FindingCounts,
  result: "completed" | "failed" = "completed",
): object {
  return createTaskOutcomeRecord({
    taskId,
    participantKey,
    outcome: result,
    finishedAt: END,
    durationMs,
    retryCount,
    findings,
  });
}

async function writeSession(
  file: string,
  id: string,
  parentSession: string | undefined,
  records: readonly RuntimeValue[],
  timestamp = START,
): Promise<void> {
  const lines = [header(id, parentSession, timestamp), ...records].map(jsonLine).join("");
  await writeFile(file, lines, { mode: 0o600 });
}

function noFindings(): FindingCounts {
  return { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
}

const LINEAGE_TASK_ID = "task-unit-5";
const RAW_SECRET = "credential=sk-do-not-copy";
const RAW_PROMPT = "raw prompt: deploy everything";
const RAW_TOOL_OUTPUT = "unrestricted tool output";

type LineageFiles = {
  directory: string;
  rootFile: string;
  implementationFile: string;
  reviewFile: string;
  e2eFile: string;
  auditFile: string;
  auditChildFile: string;
};

function lineageFiles(directory: string): LineageFiles {
  return {
    directory,
    rootFile: path.join(directory, "root.jsonl"),
    implementationFile: path.join(directory, "implementation.jsonl"),
    reviewFile: path.join(directory, "review.jsonl"),
    e2eFile: path.join(directory, "e2e.jsonl"),
    auditFile: path.join(directory, "audit.jsonl"),
    auditChildFile: path.join(directory, "audit-child.jsonl"),
  };
}

function findings(counts: Partial<FindingCounts>): FindingCounts {
  return { ...noFindings(), ...counts };
}

type SpawnFields = Omit<
  Parameters<typeof createParticipantSpawnRecord>[0],
  "taskId" | "toolCallId"
>;

function spawnEntry(toolCallId: string, fields: SpawnFields, taskId = LINEAGE_TASK_ID) {
  return custom(
    toolCallId,
    TASK_PARTICIPANT_CUSTOM_TYPE,
    createParticipantSpawnRecord({ taskId, toolCallId, ...fields }),
  );
}

function retryEntry(id: string) {
  return custom(id, TASK_PARTICIPANT_CUSTOM_TYPE, {
    schemaVersion: 1,
    event: "retry",
    taskId: LINEAGE_TASK_ID,
    toolCallId: "implementation-session",
  });
}

function outcomeEntry(
  id: string,
  participantKey: string,
  durationMs: number,
  retryCount: number,
  counts: FindingCounts,
) {
  return custom(
    id,
    TASK_OUTCOME_CUSTOM_TYPE,
    outcome(LINEAGE_TASK_ID, participantKey, durationMs, retryCount, counts),
  );
}

function assertUnsafeReviewRevisionsRejected(): void {
  for (const [toolCallId, reviewRevision] of [
    ["unsafe-revision", "secret-token"],
    ["token-shaped-revision", "ghp_0123456789abcdef0123456789abcdef"],
  ] as const) {
    assert.throws(() =>
      createParticipantSpawnRecord({
        taskId: LINEAGE_TASK_ID,
        toolCallId,
        role: "review",
        purpose: "review",
        reviewRevision,
        auditWorker: false,
      }),
    );
  }
}

async function snapshotBeforeTask(files: LineageFiles) {
  await writeSession(files.rootFile, "root-session", undefined, []);
  await writeSession(files.e2eFile, "e2e-session", undefined, [
    assistant("old-e2e-usage", 90, RAW_SECRET),
  ]);
  const before = await snapshotProjectSessions(files.directory, START);
  assert.deepEqual(
    before.sessions.map((entry) => entry.sessionId),
    ["e2e-session", "root-session"],
  );
  return before;
}

async function appendRootTask(
  files: LineageFiles,
  before: Awaited<ReturnType<typeof snapshotProjectSessions>>,
): Promise<void> {
  const start = createTaskStartRecord({
    taskId: LINEAGE_TASK_ID,
    rootSessionId: "root-session",
    parentSessionId: null,
    role: "root",
    purpose: "implementation",
    reviewRevision: "0123456789abcdef0123456789abcdef01234567",
    startedAt: START,
    snapshot: before,
  });
  const rootRecords = [
    custom("task-start", TASK_BOUNDARY_CUSTOM_TYPE, start),
    spawnEntry("spawn-implementation", {
      role: "implementation",
      purpose: "implementation",
      linkedSessionId: "implementation-session",
      auditWorker: false,
    }),
    spawnEntry("spawn-audit", {
      role: "review",
      purpose: "audit",
      linkedSessionId: "audit-session",
      auditWorker: true,
    }),
    spawnEntry("spawn-missing", { role: "review", purpose: "review", auditWorker: false }),
    retryEntry("retry-one"),
    retryEntry("retry-two"),
    assistant("root-usage", 1.25, RAW_SECRET),
    toolFailure("root-failure", RAW_TOOL_OUTPUT),
    outcomeEntry("root-outcome", "root-session", 100, 0, noFindings()),
    custom("archive", TASK_BOUNDARY_CUSTOM_TYPE, {
      schemaVersion: 1,
      event: "archive",
      taskId: LINEAGE_TASK_ID,
      archivedAt: END,
      outcome: "completed",
    }),
    assistant("after-archive", 99, "must not count"),
  ];
  await appendFile(files.rootFile, `${rootRecords.map(jsonLine).join("")}{malformed-json\n`);
}

async function writeImplementationAndReview(files: LineageFiles): Promise<void> {
  const implementationOutcome = outcomeEntry(
    "implementation-outcome",
    "implementation-session",
    200,
    0,
    findings({ high: 1 }),
  );
  await writeSession(
    files.implementationFile,
    "implementation-session",
    files.rootFile,
    [
      spawnEntry("spawn-review", {
        role: "review",
        purpose: "review",
        reviewRevision: "refs/heads/review-42",
        linkedSessionId: "review-session",
        auditWorker: false,
      }),
      assistant("implementation-usage", 2, RAW_PROMPT),
      toolFailure("implementation-failure", RAW_TOOL_OUTPUT),
      implementationOutcome,
      implementationOutcome,
    ],
    "2026-08-28T10:01:00.000Z",
  );
  await writeSession(
    files.reviewFile,
    "review-session",
    files.implementationFile,
    [
      spawnEntry("spawn-e2e", {
        role: "e2e",
        purpose: "e2e",
        linkedSessionId: "e2e-session",
        auditWorker: false,
      }),
      assistant("review-usage", 0.5, RAW_SECRET),
      outcomeEntry("review-outcome", "review-session", 300, 1, findings({ medium: 2 })),
    ],
    "2026-08-28T10:02:30.000Z",
  );
}

async function appendE2eAndWriteAudit(files: LineageFiles): Promise<void> {
  const duplicatedE2eUsage = assistant("e2e-usage", 0.25, RAW_PROMPT);
  await appendFile(
    files.e2eFile,
    [
      duplicatedE2eUsage,
      duplicatedE2eUsage,
      outcomeEntry("e2e-outcome", "e2e-session", 400, 0, findings({ low: 3, info: 4 })),
    ]
      .map(jsonLine)
      .join(""),
  );
  await writeSession(
    files.auditFile,
    "audit-session",
    files.rootFile,
    [
      custom(
        "audit-start",
        TASK_PARTICIPANT_CUSTOM_TYPE,
        createParticipantStartRecord({
          taskId: LINEAGE_TASK_ID,
          toolCallId: "spawn-audit",
          role: "review",
          purpose: "audit",
          auditWorker: true,
        }),
      ),
      assistant("audit-usage", 50, RAW_SECRET),
    ],
    "2026-08-28T10:00:30.000Z",
  );
  await writeSession(
    files.auditChildFile,
    "audit-child-session",
    files.auditFile,
    [assistant("audit-child-usage", 50, RAW_SECRET)],
    "2026-08-28T10:03:00.000Z",
  );
}

function assertLineageParticipantsAndMetrics(summary: TaskLineageSummary): void {
  assert.deepEqual(
    summary.participants.map((participant) => [
      participant.sessionId,
      participant.role,
      participant.purpose,
    ]),
    [
      ["e2e-session", "e2e", "e2e"],
      ["implementation-session", "implementation", "implementation"],
      ["review-session", "review", "review"],
      ["root-session", "root", "implementation"],
    ],
  );
  assert.equal(summary.parentSessionId, null);
  assert.equal(summary.reviewRevision, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(summary.terminalOutcome, "completed");
  assert.deepEqual(summary.roles, ["e2e", "implementation", "review", "root"]);
  assert.equal(summary.metrics.participantDurationMs, 1_000);
  assert.equal(summary.metrics.usageCost, 4);
  assert.equal(summary.metrics.toolResultFailures, 2);
  assert.equal(summary.metrics.retries, 3);
  assert.deepEqual(summary.metrics.findings, { critical: 0, high: 1, medium: 2, low: 3, info: 4 });
}

function assertLineageCoverage(summary: TaskLineageSummary): void {
  assert.deepEqual(
    summary.coverage.entries.map((entry) => [
      entry.toolCallId,
      entry.status,
      entry.sessionId,
      entry.reason,
    ]),
    [
      ["spawn-e2e", "available", "e2e-session", undefined],
      ["spawn-implementation", "available", "implementation-session", undefined],
      ["spawn-missing", "unavailable", undefined, "session-jsonl-unavailable"],
      ["spawn-review", "available", "review-session", undefined],
    ],
  );
  assert.deepEqual(summary.coverage, {
    expected: 4,
    available: 3,
    unavailable: 1,
    entries: summary.coverage.entries,
  });
  assert.equal(Object.hasOwn(summary.coverage.entries[2], "sessionId"), false);
  assert.equal(summary.completedAt, END);
}

function assertNoPrivateText(summary: TaskLineageSummary): void {
  const serialized = JSON.stringify(summary);
  for (const forbidden of [
    RAW_SECRET,
    RAW_PROMPT,
    RAW_TOOL_OUTPUT,
    "description",
    "content",
    "credential",
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
}

test("audits recursive implementation, review, and E2E lineage once with explicit gaps and privacy", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-jsonl-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const files = lineageFiles(directory);
  assertUnsafeReviewRevisionsRejected();

  const before = await snapshotBeforeTask(files);
  await appendRootTask(files, before);
  await writeImplementationAndReview(files);
  await appendE2eAndWriteAudit(files);

  const summary = await auditTaskLineage({
    projectSessionDirectory: directory,
    taskId: LINEAGE_TASK_ID,
    rootSessionId: "root-session",
    updatedAt: END,
  });
  assertLineageParticipantsAndMetrics(summary);
  assertLineageCoverage(summary);
  assertNoPrivateText(summary);
});

test("lists headers and bounded cursors without accepting malformed JSONL", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-list-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeSession(path.join(directory, "one.jsonl"), "one", undefined, [
    assistant("usage", 1, "private"),
  ]);
  await writeFile(path.join(directory, "invalid.jsonl"), "not-json\n", { mode: 0o600 });

  const listing = await listProjectSessionJsonl(directory);
  assert.equal(listing.truncated, false);
  assert.equal(listing.sessions.length, 1);
  assert.equal(listing.sessions[0]?.sessionId, "one");
  assert.equal(listing.sessions[0]?.cursor, (await stat(path.join(directory, "one.jsonl"))).size);
  const snapshot = createTaskSessionSnapshot(listing, START);
  assert.deepEqual(snapshot.sessions, [{ sessionId: "one", cursor: listing.sessions[0]?.cursor }]);
});

function historicalSummary(index: number): TaskLineageSummary {
  const day = String(1 + Math.floor(index / 20)).padStart(2, "0");
  const minute = String(index % 20).padStart(2, "0");
  const taskId = `history-${String(index).padStart(3, "0")}`;
  const role = index % 2 === 0 ? "review" : "implementation";
  return {
    schemaVersion: 1,
    taskId,
    rootSessionId: `root-${index}`,
    parentSessionId: null,
    role: "root",
    purpose: "implementation",
    startedAt: `2026-08-${day}T10:${minute}:00.000Z`,
    updatedAt: `2026-08-${day}T11:${minute}:00.000Z`,
    roles: ["root", role],
    participants: [{ sessionId: `root-${index}`, role: "root", purpose: "implementation" }],
    metrics: {
      participantDurationMs: index,
      usageCost: index / 100,
      toolResultFailures: 0,
      retries: 0,
      findings: noFindings(),
    },
    coverage: { expected: 0, available: 0, unavailable: 0, entries: [] },
  };
}

test("atomically writes private compact summaries and paginates a long history", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-index-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o755);
  const summaries = Array.from({ length: 47 }, (_, index) => historicalSummary(index));
  await Promise.all(summaries.map((summary) => writeTaskSummary(directory, summary)));

  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const firstPage = await paginateTaskSummaries(directory, { limit: 11 });
  assert.equal(firstPage.items.length, 11);
  assert.ok(firstPage.nextCursor);
  const secondPage = await paginateTaskSummaries(directory, {
    limit: 11,
    cursor: firstPage.nextCursor,
  });
  assert.equal(secondPage.items.length, 11);
  assert.equal(
    new Set([...firstPage.items, ...secondPage.items].map((summary) => summary.taskId)).size,
    22,
  );
  assert.ok(firstPage.items[0].startedAt >= firstPage.items[10].startedAt);

  const reviewPage = await paginateTaskSummaries(directory, { role: "review", limit: 100 });
  assert.equal(reviewPage.items.length, 24);
  assert.ok(reviewPage.items.every((summary) => summary.roles.includes("review")));
  const exact = await paginateTaskSummaries(directory, { taskId: "history-012" });
  assert.deepEqual(
    exact.items.map((summary) => summary.taskId),
    ["history-012"],
  );
  const ranged = await paginateTaskSummaries(directory, {
    from: "2026-08-02T10:00:00.000Z",
    to: "2026-08-02T10:05:00.000Z",
    limit: 100,
  });
  assert.equal(ranged.items.length, 6);

  const samplePath = await writeTaskSummary(directory, historicalSummary(46));
  assert.equal((await stat(samplePath)).mode & 0o777, 0o600);
  const sampleBody = await readFile(samplePath, "utf8");
  assert.doesNotThrow(() => JSON.parse(sampleBody));
});

test("concurrent same-task writes preserve the newest summary against stale reloads", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-concurrent-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const versions = Array.from({ length: 30 }, (_, index) => {
    const summary = historicalSummary(99);
    summary.metrics.participantDurationMs = index;
    summary.updatedAt = `2026-08-28T12:${String(index).padStart(2, "0")}:00.000Z`;
    return summary;
  });
  await Promise.all(versions.map((summary) => writeTaskSummary(directory, summary)));
  await writeTaskSummary(directory, versions[0]);

  const page = await paginateTaskSummaries(directory, { taskId: versions[0].taskId });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.metrics.participantDurationMs, 29);
  assert.equal(page.items[0]?.updatedAt, "2026-08-28T12:29:00.000Z");
  const files = await readFile(await writeTaskSummary(directory, page.items[0]), "utf8");
  assert.deepEqual(JSON.parse(files), page.items[0]);
});

const PARALLEL_TASK_ID = "task-parallel";
const PARALLEL_REVIEW_REVISION = "refs/heads/review-parallel";

async function appendParallelRootTask(rootFile: string, directory: string): Promise<void> {
  const before = await snapshotProjectSessions(directory, START);
  const start = createTaskStartRecord({
    taskId: PARALLEL_TASK_ID,
    rootSessionId: "root-session",
    parentSessionId: null,
    role: "root",
    purpose: "coordination",
    startedAt: START,
    snapshot: before,
  });
  const records = [
    custom("task-start", TASK_BOUNDARY_CUSTOM_TYPE, start),
    spawnEntry(
      "spawn-implementation",
      {
        role: "implementation",
        purpose: "implementation",
        linkedSessionId: "z-implementation",
        auditWorker: false,
      },
      PARALLEL_TASK_ID,
    ),
    spawnEntry(
      "spawn-review",
      {
        role: "review",
        purpose: "review",
        reviewRevision: PARALLEL_REVIEW_REVISION,
        linkedSessionId: "agent-review-id",
        auditWorker: false,
      },
      PARALLEL_TASK_ID,
    ),
  ];
  await appendFile(rootFile, records.map(jsonLine).join(""));
}

async function writeTiedParallelChildren(directory: string, rootFile: string): Promise<void> {
  const tiedTimestamp = "2026-08-28T10:00:01.000Z";
  const implementationFile = path.join(directory, "implementation.jsonl");
  const reviewFile = path.join(directory, "review.jsonl");
  await writeSession(implementationFile, "z-implementation", rootFile, [], tiedTimestamp);
  const reviewStart = createParticipantStartRecord({
    taskId: PARALLEL_TASK_ID,
    toolCallId: "spawn-review",
    role: "review",
    purpose: "review",
    reviewRevision: PARALLEL_REVIEW_REVISION,
    auditWorker: false,
  });
  await writeSession(
    reviewFile,
    "a-review",
    rootFile,
    [custom("review-start", TASK_PARTICIPANT_CUSTOM_TYPE, reviewStart)],
    tiedTimestamp,
  );
}

test("linked parallel spawns preserve roles and review revisions across timestamp ties", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-parallel-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const rootFile = path.join(directory, "root.jsonl");
  await writeSession(rootFile, "root-session", undefined, []);
  await appendParallelRootTask(rootFile, directory);
  await writeTiedParallelChildren(directory, rootFile);

  const summary = await auditTaskLineage({
    projectSessionDirectory: directory,
    taskId: PARALLEL_TASK_ID,
    rootSessionId: "root-session",
    updatedAt: END,
  });
  const participant = (sessionId: string) =>
    summary.participants.find((entry) => entry.sessionId === sessionId);
  assert.equal(participant("z-implementation")?.role, "implementation");
  assert.equal(participant("z-implementation")?.reviewRevision, undefined);
  assert.equal(participant("a-review")?.role, "review");
  assert.equal(participant("a-review")?.reviewRevision, PARALLEL_REVIEW_REVISION);
});

test("audits a root session file outside the not-yet-created session directory", async (context) => {
  const base = await mkdtemp(path.join(tmpdir(), "task-lineage-outside-"));
  context.after(() => rm(base, { recursive: true, force: true }));
  const outside = path.join(base, "outside");
  const directory = path.join(base, "sessions");
  await mkdir(outside);
  const rootFile = path.join(outside, "root.jsonl");
  const taskId = "task-outside";
  await writeSession(rootFile, "root-session", undefined, []);
  const before = await snapshotProjectSessions(directory, START, rootFile);
  assert.deepEqual(
    before.sessions.map((entry) => entry.sessionId),
    ["root-session"],
  );
  await appendFile(
    rootFile,
    [
      custom(
        "task-start",
        TASK_BOUNDARY_CUSTOM_TYPE,
        createTaskStartRecord({
          taskId,
          rootSessionId: "root-session",
          parentSessionId: null,
          role: "root",
          purpose: "coordination",
          startedAt: START,
          snapshot: before,
        }),
      ),
      custom(
        "spawn-implementation",
        TASK_PARTICIPANT_CUSTOM_TYPE,
        createParticipantSpawnRecord({
          taskId,
          toolCallId: "spawn-implementation",
          role: "implementation",
          purpose: "implementation",
          linkedSessionId: "child-session",
          auditWorker: false,
        }),
      ),
    ]
      .map(jsonLine)
      .join(""),
  );
  await mkdir(directory);
  await writeSession(path.join(directory, "child.jsonl"), "child-session", rootFile, []);

  const summary = await auditTaskLineage({
    projectSessionDirectory: directory,
    sessionFile: rootFile,
    taskId,
    rootSessionId: "root-session",
    updatedAt: END,
  });
  assert.deepEqual(
    summary.participants.map((participant) => [participant.sessionId, participant.role]),
    [
      ["child-session", "implementation"],
      ["root-session", "root"],
    ],
  );
});

test("surfaces rejected oversized headers as unavailable coverage", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-header-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const rootFile = path.join(directory, "root.jsonl");
  await writeSession(rootFile, "root-session", undefined, []);
  const before = await snapshotProjectSessions(directory, START);
  await appendFile(
    rootFile,
    [
      custom(
        "task-start",
        TASK_BOUNDARY_CUSTOM_TYPE,
        createTaskStartRecord({
          taskId: "task-oversized-header",
          rootSessionId: "root-session",
          parentSessionId: null,
          role: "root",
          purpose: "coordination",
          startedAt: START,
          snapshot: before,
        }),
      ),
      custom(
        "spawn-child",
        TASK_PARTICIPANT_CUSTOM_TYPE,
        createParticipantSpawnRecord({
          taskId: "task-oversized-header",
          toolCallId: "spawn-child",
          role: "implementation",
          purpose: "implementation",
          auditWorker: false,
        }),
      ),
    ]
      .map(jsonLine)
      .join(""),
  );
  await writeFile(
    path.join(directory, "oversized.jsonl"),
    `${JSON.stringify({ ...header("oversized-child", rootFile), padding: "x".repeat(70_000) })}\n`,
  );

  const summary = await auditTaskLineage({
    projectSessionDirectory: directory,
    taskId: "task-oversized-header",
    rootSessionId: "root-session",
    updatedAt: END,
  });
  assert.deepEqual(summary.coverage.entries, [
    {
      toolCallId: "spawn-child",
      role: "implementation",
      status: "unavailable",
      reason: "session-header-unavailable",
    },
  ]);
});

test("reports a fresh per-task lock as an operational timeout", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-lock-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const initial = historicalSummary(88);
  const destination = await writeTaskSummary(directory, initial);
  await mkdir(`${destination}.lock`, { mode: 0o700 });
  const newer = historicalSummary(88);
  newer.updatedAt = "2026-08-28T23:59:00.000Z";
  await assert.rejects(
    writeTaskSummary(directory, newer),
    (error: RuntimeValue) =>
      error instanceof TaskLineageOperationalError && error.code === "summary-lock-timeout",
  );
});

test("audit ignores boundary data whose fields are hostile objects instead of throwing", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-hostile-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const rootFile = path.join(directory, "root.jsonl");
  await writeSession(rootFile, "root-session", undefined, []);
  const hostile = parseJsonValue('{"toString":1,"valueOf":2}');
  await appendFile(
    rootFile,
    [
      custom("hostile-start", TASK_BOUNDARY_CUSTOM_TYPE, {
        event: "start",
        taskId: "task-hostile",
        rootSessionId: hostile,
        startedAt: hostile,
        schemaVersion: hostile,
      }),
    ]
      .map(jsonLine)
      .join(""),
  );
  await assert.rejects(
    auditTaskLineage({
      projectSessionDirectory: directory,
      taskId: "task-hostile",
      rootSessionId: "root-session",
      updatedAt: END,
    }),
    (error) => error instanceof TaskLineageOperationalError,
  );
});

test("workflowKind round-trips on start and archive records and stays optional", () => {
  const base = {
    taskId: "task-kind",
    rootSessionId: "root-session",
    parentSessionId: null,
    role: "root" as const,
    purpose: "coordination" as const,
    startedAt: START,
    snapshot: createTaskSessionSnapshot({ sessions: [], truncated: false }, START),
  };
  assert.equal(Object.hasOwn(createTaskStartRecord(base), "workflowKind"), false);
  const withKind = createTaskStartRecord({ ...base, workflowKind: "task-inline" });
  assert.equal(withKind.event === "start" ? withKind.workflowKind : undefined, "task-inline");
  const legacy = createTaskArchiveRecord("task-kind", END, "completed");
  assert.deepEqual(legacy, {
    schemaVersion: 1,
    event: "archive",
    taskId: "task-kind",
    archivedAt: END,
    outcome: "completed",
  });
  const archive = createTaskArchiveRecord("task-kind", END, "completed", {
    workflowKind: "none",
    workflowKindChanges: 2,
  });
  assert.deepEqual(archive, {
    schemaVersion: 1,
    event: "archive",
    taskId: "task-kind",
    archivedAt: END,
    outcome: "completed",
    workflowKind: "none",
    workflowKindChanges: 2,
  });
});
