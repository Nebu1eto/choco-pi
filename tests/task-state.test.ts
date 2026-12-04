import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AgentEndEvent,
  ExtensionContext,
  ExtensionEvent,
  SessionEntry,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";
import {
  TASK_BOUNDARY_CUSTOM_TYPE,
  TASK_OUTCOME_CUSTOM_TYPE,
  TASK_PARTICIPANT_CUSTOM_TYPE,
  auditTaskLineage,
  TaskLineageOperationalError,
  type JsonObject,
  type JsonValue,
  type TaskLineageSummary,
  type TaskSessionSnapshot,
} from "../profile/extensions/task-lineage/store.ts";
import {
  createTaskLineageExtension,
  type TaskLineageDependencies,
} from "../profile/extensions/task-lineage.ts";
import { isJsonData, jsonObjectOf } from "@choco-pi/shared/json";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  defaultExtensionContext,
  loadFixtureExtension,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";
import { makeAssistantMessage } from "./test-fixtures.ts";

type Appended = { customType: string; data: JsonValue };

type Deferred<Value> = { promise: Promise<Value>; resolve(value: Value): void };

const rootSessionId = "root-session";
const childSessionId = "child-session";
const rootFile = "/sessions/root.jsonl";
const snapshot: TaskSessionSnapshot = {
  capturedAt: "2026-09-01T00:00:00.000Z",
  sessions: [{ sessionId: rootSessionId, cursor: 10 }],
  truncated: false,
};

function deferred<Value>(): Deferred<Value> {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function summary(taskId: string, coverageUnavailable = 0): TaskLineageSummary {
  const unavailable =
    coverageUnavailable === 0
      ? []
      : [
          {
            toolCallId: "agent-gap",
            role: "implementation" as const,
            status: "unavailable" as const,
            reason: "session-jsonl-unavailable" as const,
          },
        ];
  return {
    schemaVersion: 1,
    taskId,
    rootSessionId,
    parentSessionId: null,
    role: "root",
    purpose: "coordination",
    startedAt: "2026-09-01T00:00:00.000Z",
    completedAt: "2026-09-01T00:00:01.000Z",
    updatedAt: "2026-09-01T00:00:01.000Z",
    terminalOutcome: "completed",
    roles: ["root"],
    participants: [{ sessionId: rootSessionId, role: "root", purpose: "coordination" }],
    metrics: {
      participantDurationMs: 1000,
      usageCost: 2,
      toolResultFailures: 0,
      retries: 0,
      findings: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    },
    coverage: {
      expected: unavailable.length,
      available: 0,
      unavailable: unavailable.length,
      entries: unavailable,
    },
  };
}

function event<Type extends ExtensionEvent["type"]>(
  value: Extract<ExtensionEvent, { type: Type }>,
): Extract<ExtensionEvent, { type: Type }> {
  return value;
}

function agentEnd(stopReason: "stop" | "error" | "aborted" | "length"): AgentEndEvent {
  return { type: "agent_end", messages: [makeAssistantMessage({ stopReason })] };
}

async function createHarness(
  options: {
    sessionId?: string;
    sessionFile?: string;
    parentSession?: string;
    sessionName?: string;
    sessionDirectory?: string;
    branch?: SessionEntry[];
    overrides?: Partial<TaskLineageDependencies>;
  } = {},
) {
  const entries: Appended[] = [];
  const branch = options.branch ?? [];
  const writes: Array<{ directory: string; summary: TaskLineageSummary }> = [];
  let taskCounter = 0;
  const dependencies: Partial<TaskLineageDependencies> = {
    now: () => `2026-09-01T00:00:0${Math.min(taskCounter, 9)}.000Z`,
    createTaskId: () => `task-${++taskCounter}`,
    snapshotProjectSessions: () => Promise.resolve(snapshot),
    auditTaskLineage: ({ taskId }) => Promise.resolve(summary(taskId)),
    writeTaskSummary: (directory, value) => {
      writes.push({ directory, summary: value });
      return Promise.resolve(`${directory}/${value.taskId}.summary.json`);
    },
    ...options.overrides,
  };
  const appendEntry = (customType: string, data?: RuntimeValue) => {
    assert.ok(isJsonData(data), `${customType} entries carry JSON data`);
    entries.push({ customType, data });
    branch.push({
      type: "custom",
      id: `entry-${branch.length}`,
      parentId: null,
      timestamp: "2026-09-01T00:00:01.000Z",
      customType,
      data,
    });
  };
  const extension = await loadFixtureExtension(createTaskLineageExtension(dependencies), {
    appendEntry,
  });
  const sessionId = options.sessionId ?? rootSessionId;
  const header: SessionHeader = {
    type: "session" as const,
    id: sessionId,
    timestamp: "2026-09-01T00:00:00.000Z",
    cwd: "/project",
  };
  if (options.parentSession) header.parentSession = options.parentSession;
  let contextAccesses = 0;
  const sessionManagerFixture = makeReadonlySessionManager({
    getSessionId: () => sessionId,
    getSessionFile: () => options.sessionFile ?? rootFile,
    getSessionDir: () => options.sessionDirectory ?? "/sessions",
    getHeader: () => header,
    getBranch: () => branch,
    getSessionName: () => options.sessionName,
  });
  const ctx: ExtensionContext = {
    ...defaultExtensionContext(),
    get sessionManager() {
      contextAccesses += 1;
      return sessionManagerFixture;
    },
  };
  async function emit(name: string, value: ExtensionEvent): Promise<void> {
    const handlers = extension.handlers(name);
    assert.ok(handlers.length > 0, `registered ${name}`);
    for (const handler of handlers) await handler(value, ctx);
  }
  return {
    branch,
    entries,
    writes,
    emit,
    ctx,
    contextAccesses: () => contextAccesses,
  };
}

async function startRootTask(
  harness: Awaited<ReturnType<typeof createHarness>>,
  prompt: string,
): Promise<void> {
  await harness.emit("input", event({ type: "input", text: prompt, source: "interactive" }));
  await harness.emit(
    "message_start",
    event({
      type: "message_start",
      message: { role: "user", content: prompt, timestamp: 1 },
    }),
  );
}

function records(
  harness: Awaited<ReturnType<typeof createHarness>>,
  customType: string,
): JsonObject[] {
  return harness.entries
    .filter((entry) => entry.customType === customType)
    .map((entry) => {
      const data = jsonObjectOf(entry.data);
      assert.ok(data, `${customType} records are objects`);
      return data;
    });
}

type TaskHarness = Awaited<ReturnType<typeof createHarness>>;

async function callTool(
  harness: TaskHarness,
  toolCallId: string,
  toolName: string,
  input: Record<string, string>,
): Promise<void> {
  await harness.emit("tool_call", event({ type: "tool_call", toolCallId, toolName, input }));
}

async function toolSucceeded(
  harness: TaskHarness,
  toolCallId: string,
  toolName: string,
  details: Record<string, string>,
): Promise<void> {
  await harness.emit(
    "tool_result",
    event({
      type: "tool_result",
      toolCallId,
      toolName,
      input: {},
      content: [],
      details,
      isError: false,
    }),
  );
}

async function runFirstTaskWithEveryResourceKind(harness: TaskHarness): Promise<void> {
  await startRootTask(harness, "first private prompt");
  await callTool(harness, "agent-review", "Agent", {
    subagent_type: "reviewer",
    reviewRevision: "abcdef1",
    prompt: "private agent prompt",
  });
  await toolSucceeded(harness, "agent-review", "Agent", { agentId: "agent-review-id" });
  await callTool(harness, "session-e2e", "session_create", {
    role: "e2e",
    purpose: "e2e",
    initial_prompt: "private e2e prompt",
  });
  await toolSucceeded(harness, "session-e2e", "session_create", { sessionId: "e2e-session" });
  await callTool(harness, "session-reused", "session_send", {
    session_id: "reused-session",
    message: "private mailbox message",
  });
  await callTool(harness, "ledger-create", "TaskCreate", {
    title: "private title",
    body: "private body",
  });
  await harness.emit("agent_end", agentEnd("stop"));
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
}

function assertFirstTaskRecords(harness: TaskHarness): void {
  assert.deepEqual(
    records(harness, TASK_BOUNDARY_CUSTOM_TYPE).map((entry) => entry.event),
    ["start", "archive"],
  );
  assert.equal(records(harness, TASK_OUTCOME_CUSTOM_TYPE).length, 1);
  assert.equal(records(harness, TASK_OUTCOME_CUSTOM_TYPE)[0]?.outcome, "completed");
  const resources = records(harness, TASK_PARTICIPANT_CUSTOM_TYPE);
  assert.equal(resources[0]?.linkedSessionId, "agent-review-id");
  assert.deepEqual(
    resources.map((entry) => entry.toolCallId),
    ["agent-review", "session-e2e", "session-reused"],
  );
  assert.equal(resources[1]?.linkedSessionId, "e2e-session");
  assert.equal(resources[2]?.linkedSessionId, "reused-session");
  assert.deepEqual(records(harness, "choco-pi:task-lineage:resource"), [
    {
      schemaVersion: 1,
      taskId: "task-1",
      toolCallId: "ledger-create",
      kind: "create",
    },
  ]);
  assert.equal(harness.writes[0]?.directory, "/sessions/.task-lineage");
}

test("task boundaries isolate child resources, completion, index state, and the next task", async () => {
  const harness = await createHarness();
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await runFirstTaskWithEveryResourceKind(harness);
  assertFirstTaskRecords(harness);

  await startRootTask(harness, "second private prompt");
  await callTool(harness, "ledger-update", "TaskUpdate", { task_id: "private" });
  assert.deepEqual(
    records(harness, TASK_BOUNDARY_CUSTOM_TYPE)
      .filter((entry) => entry.event === "start")
      .map((entry) => entry.taskId),
    ["task-1", "task-2"],
  );
  assert.deepEqual(
    records(harness, "choco-pi:task-lineage:resource").map((entry) => entry.taskId),
    ["task-1", "task-2"],
  );
});

test("reload reconstructs an active task and terminalizes each boundary once", async () => {
  const harness = await createHarness();
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "before reload");
  await harness.emit(
    "tool_call",
    event({
      type: "tool_call",
      toolCallId: "agent-retry",
      toolName: "Agent",
      input: { resume: "agent-run" },
    }),
  );
  await harness.emit("session_shutdown", event({ type: "session_shutdown", reason: "reload" }));
  await harness.emit("session_start", event({ type: "session_start", reason: "reload" }));
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));

  assert.equal(
    records(harness, TASK_BOUNDARY_CUSTOM_TYPE).filter((entry) => entry.event === "start").length,
    1,
  );
  assert.equal(
    records(harness, TASK_BOUNDARY_CUSTOM_TYPE).filter((entry) => entry.event === "archive").length,
    1,
  );
  assert.equal(records(harness, TASK_OUTCOME_CUSTOM_TYPE).length, 1);
  assert.equal(records(harness, TASK_OUTCOME_CUSTOM_TYPE)[0]?.retryCount, 1);
});

function parentSpawn(fields: Record<string, string | boolean>) {
  return {
    type: "custom",
    customType: TASK_PARTICIPANT_CUSTOM_TYPE,
    data: { schemaVersion: 1, event: "spawn", taskId: "task-parent", ...fields },
  };
}

async function writeParentJsonl(parentFile: string): Promise<void> {
  const parentStart = {
    schemaVersion: 1,
    event: "start",
    taskId: "task-parent",
    rootSessionId,
    parentSessionId: null,
    role: "root",
    purpose: "coordination",
    startedAt: "2026-09-01T00:00:00.000Z",
    snapshot,
  };
  const lines = [
    {
      type: "session",
      id: rootSessionId,
      timestamp: "2026-09-01T00:00:00.000Z",
      cwd: "/project",
    },
    { type: "custom", customType: TASK_BOUNDARY_CUSTOM_TYPE, data: parentStart },
    parentSpawn({
      toolCallId: "spawn-review-child",
      role: "review",
      purpose: "review",
      reviewRevision: "refs/heads/review-child",
      linkedSessionId: "agent-review-id",
      auditWorker: false,
    }),
    parentSpawn({
      toolCallId: "spawn-audit-child",
      role: "review",
      purpose: "audit",
      linkedSessionId: "audit-child",
      auditWorker: true,
    }),
  ];
  await writeFile(parentFile, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

async function startedChild(
  directory: string,
  parentFile: string,
  sessionId: string,
  sessionName: string,
): Promise<TaskHarness> {
  const child = await createHarness({
    sessionId,
    sessionFile: path.join(directory, `${sessionId}.jsonl`),
    parentSession: parentFile,
    sessionName,
    sessionDirectory: directory,
  });
  await child.emit("session_start", event({ type: "session_start", reason: "startup" }));
  return child;
}

function firstParticipant(harness: TaskHarness): JsonObject | undefined {
  return records(harness, TASK_PARTICIPANT_CUSTOM_TYPE)[0];
}

test("a child reads real parent JSONL, classifies itself, and writes only its outcome", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-child-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parentFile = path.join(directory, "parent.jsonl");
  await writeParentJsonl(parentFile);
  let audits = 0;
  const harness = await createHarness({
    sessionId: childSessionId,
    sessionFile: path.join(directory, "child.jsonl"),
    parentSession: parentFile,
    sessionName: "reviewer-task-parent#agent-review-id",
    sessionDirectory: directory,
    overrides: {
      auditTaskLineage: ({ taskId }) => {
        audits += 1;
        return Promise.resolve(summary(taskId));
      },
    },
  });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  const secondChild = await startedChild(
    directory,
    parentFile,
    "parallel-child",
    "implementer-task-parent",
  );
  const auditChild = await startedChild(directory, parentFile, "audit-child", "implementer-audit");

  assert.equal(firstParticipant(harness)?.event, "start");
  assert.equal(firstParticipant(harness)?.toolCallId, "spawn-review-child");
  assert.equal(firstParticipant(harness)?.role, "review");
  assert.equal(firstParticipant(harness)?.auditWorker, false);
  assert.equal(records(harness, TASK_OUTCOME_CUSTOM_TYPE)[0]?.participantKey, childSessionId);
  assert.equal(records(harness, TASK_BOUNDARY_CUSTOM_TYPE).length, 0);
  assert.equal(firstParticipant(secondChild)?.toolCallId, "parallel-child");
  assert.equal(firstParticipant(secondChild)?.role, "implementation");
  assert.equal(firstParticipant(auditChild)?.toolCallId, "spawn-audit-child");
  assert.equal(firstParticipant(auditChild)?.auditWorker, true);
  assert.equal(firstParticipant(auditChild)?.purpose, "audit");
  assert.equal(audits, 0);
});

test("a fork with an archived parent starts a root task carrying validated ancestry", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-fork-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parentFile = path.join(directory, "parent.jsonl");
  const forkFile = path.join(directory, "fork.jsonl");
  await writeFile(
    parentFile,
    [
      {
        type: "session",
        id: rootSessionId,
        timestamp: "2026-09-01T00:00:00.000Z",
        cwd: "/project",
      },
      {
        type: "custom",
        customType: TASK_BOUNDARY_CUSTOM_TYPE,
        data: {
          schemaVersion: 1,
          event: "start",
          taskId: "archived-task",
          rootSessionId,
          parentSessionId: null,
          role: "root",
          purpose: "coordination",
          startedAt: "2026-09-01T00:00:00.000Z",
          snapshot,
        },
      },
      {
        type: "custom",
        customType: TASK_BOUNDARY_CUSTOM_TYPE,
        data: {
          schemaVersion: 1,
          event: "archive",
          taskId: "archived-task",
          archivedAt: "2026-09-01T00:00:01.000Z",
          outcome: "completed",
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  );
  const harness = await createHarness({
    sessionId: "fork-session",
    sessionFile: forkFile,
    parentSession: parentFile,
    sessionDirectory: directory,
  });
  await harness.emit("session_start", event({ type: "session_start", reason: "fork" }));
  await startRootTask(harness, "new fork task");
  const start = records(harness, TASK_BOUNDARY_CUSTOM_TYPE)[0];
  assert.equal(start?.rootSessionId, "fork-session");
  assert.equal(start?.parentSessionId, rootSessionId);
});

test("an unavailable Agent child remains explicit in the written summary", async () => {
  const harness = await createHarness({
    overrides: { auditTaskLineage: ({ taskId }) => Promise.resolve(summary(taskId, 1)) },
  });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "task");
  await harness.emit(
    "tool_call",
    event({
      type: "tool_call",
      toolCallId: "agent-gap",
      toolName: "Agent",
      input: { subagent_type: "implementer", prompt: "never persisted" },
    }),
  );
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  assert.deepEqual(harness.writes[0]?.summary.coverage.entries, [
    {
      toolCallId: "agent-gap",
      role: "implementation",
      status: "unavailable",
      reason: "session-jsonl-unavailable",
    },
  ]);
});

test("finding counts accept only recognized records in the active task window", async () => {
  const branch: SessionEntry[] = [
    {
      type: "custom",
      id: "prior-finding",
      parentId: null,
      timestamp: "2026-09-01T00:00:00.000Z",
      customType: "choco-pi:review-finding",
      data: { schemaVersion: 1, taskId: "prior-task", severity: "critical" },
    },
  ];
  const harness = await createHarness({ branch });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "findings");
  branch.push(
    {
      type: "custom",
      id: "arbitrary",
      parentId: null,
      timestamp: "2026-09-01T00:00:01.000Z",
      customType: "unrelated:custom",
      data: { taskId: "task-1", severity: "high" },
    },
    {
      type: "custom",
      id: "wrong-task",
      parentId: null,
      timestamp: "2026-09-01T00:00:01.000Z",
      customType: "choco-pi:review-finding",
      data: { schemaVersion: 1, taskId: "prior-task", severity: "low" },
    },
    {
      type: "custom",
      id: "current-finding",
      parentId: null,
      timestamp: "2026-09-01T00:00:01.000Z",
      customType: "choco-pi:review-finding",
      data: {
        schemaVersion: 1,
        taskId: "task-1",
        severity: "medium",
        finding: "must not be copied",
      },
    },
  );
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  assert.deepEqual(records(harness, TASK_OUTCOME_CUSTOM_TYPE)[0]?.findings, {
    critical: 0,
    high: 0,
    medium: 1,
    low: 0,
    info: 0,
  });
});

test("a delayed start snapshot cannot append after shutdown and replacement", async () => {
  const delayed = deferred<TaskSessionSnapshot>();
  const harness = await createHarness({
    overrides: { snapshotProjectSessions: () => delayed.promise },
  });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await harness.emit("input", event({ type: "input", text: "private", source: "interactive" }));
  const pending = harness.emit(
    "message_start",
    event({
      type: "message_start",
      message: { role: "user", content: "private", timestamp: 1 },
    }),
  );
  await Promise.resolve();
  await harness.emit("session_shutdown", event({ type: "session_shutdown", reason: "reload" }));
  await harness.emit("session_start", event({ type: "session_start", reason: "reload" }));
  const accessesBeforeResolution = harness.contextAccesses();
  delayed.resolve(snapshot);
  await pending;
  assert.equal(harness.entries.length, 0);
  assert.equal(harness.contextAccesses(), accessesBeforeResolution);
});

test("prompt, credential, tool output, and unrestricted descriptions never enter lineage or index", async () => {
  const secrets = [
    "RAW_PRIVATE_PROMPT",
    "PASSWORD=hunter2",
    "TOOL_OUTPUT_PRIVATE",
    "ARBITRARY_DESCRIPTION",
  ];
  const harness = await createHarness();
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, secrets[0]);
  await harness.emit(
    "tool_call",
    event({
      type: "tool_call",
      toolCallId: "privacy-agent",
      toolName: "Agent",
      input: { subagent_type: "reviewer", prompt: secrets[1], description: secrets[3] },
    }),
  );
  await harness.emit(
    "tool_result",
    event({
      type: "tool_result",
      toolCallId: "privacy-agent",
      toolName: "Agent",
      input: {},
      content: [{ type: "text", text: secrets[2] }],
      details: { output: secrets[2] },
      isError: false,
    }),
  );
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  const persisted = JSON.stringify({ entries: harness.entries, writes: harness.writes });
  for (const secret of secrets) assert.equal(persisted.includes(secret), false);
});

test("three Agent resumes emitted by the extension aggregate as exactly three retries", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "task-lineage-retries-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionFile = path.join(directory, "root.jsonl");
  const harness = await createHarness({ sessionDirectory: directory, sessionFile });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "retry aggregation");
  for (let index = 1; index <= 3; index += 1) {
    await harness.emit(
      "tool_call",
      event({
        type: "tool_call",
        toolCallId: `agent-resume-${index}`,
        toolName: "Agent",
        input: { resume: "agent-run" },
      }),
    );
  }
  await harness.emit("agent_end", agentEnd("stop"));
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  await writeFile(
    sessionFile,
    [
      {
        type: "session",
        version: 3,
        id: rootSessionId,
        timestamp: "2026-09-01T00:00:00.000Z",
        cwd: "/project",
      },
      ...harness.branch,
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );

  const audited = await auditTaskLineage({
    projectSessionDirectory: directory,
    taskId: "task-1",
    rootSessionId,
    updatedAt: "2026-09-01T00:00:09.000Z",
  });
  assert.equal(audited.metrics.retries, 3);
  assert.deepEqual(
    records(harness, TASK_PARTICIPANT_CUSTOM_TYPE).map((record) => record.toolCallId),
    [rootSessionId, rootSessionId, rootSessionId],
  );
});

test("records a stale index state when the summary lock times out", async () => {
  const harness = await createHarness({
    overrides: {
      writeTaskSummary: () => {
        return Promise.reject(
          new TaskLineageOperationalError(
            "summary-lock-timeout",
            "timed out acquiring task summary lock",
          ),
        );
      },
    },
  });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "lock timeout");
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  assert.deepEqual(records(harness, "choco-pi:task-state:resource"), [
    {
      schemaVersion: 1,
      taskId: "task-1",
      resource: "summary-index",
      status: "stale",
      reason: "summary-lock-timeout",
      updatedAt: "2026-09-01T00:00:01.000Z",
    },
  ]);
});

test("rejects token-shaped review revisions while accepting commit and refs shapes", async () => {
  const harness = await createHarness();
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "revision shapes");
  for (const [toolCallId, reviewRevision] of [
    ["review-one", "ghp_0123456789abcdef0123456789abcdef"],
    ["review-two", "abcdef1"],
    ["review-three", "refs/heads/review-safe"],
  ] as const) {
    await harness.emit(
      "tool_call",
      event({
        type: "tool_call",
        toolCallId,
        toolName: "Agent",
        input: { subagent_type: "reviewer", reviewRevision },
      }),
    );
    await harness.emit(
      "tool_result",
      event({
        type: "tool_result",
        toolCallId,
        toolName: "Agent",
        input: {},
        content: [],
        details: { sessionId: `${toolCallId}-session` },
        isError: false,
      }),
    );
  }
  const spawned = records(harness, TASK_PARTICIPANT_CUSTOM_TYPE);
  assert.equal(spawned[0]?.reviewRevision, undefined);
  assert.equal(spawned[1]?.reviewRevision, "abcdef1");
  assert.equal(spawned[2]?.reviewRevision, "refs/heads/review-safe");
});

function unarchivedStartBranch(): SessionEntry[] {
  return [
    {
      type: "custom",
      id: "orphan-start",
      parentId: null,
      timestamp: "2026-09-01T00:00:00.000Z",
      customType: TASK_BOUNDARY_CUSTOM_TYPE,
      data: {
        schemaVersion: 1,
        event: "start",
        taskId: "orphan-task",
        rootSessionId,
        parentSessionId: null,
        role: "root",
        purpose: "coordination",
        startedAt: "2026-09-01T00:00:00.000Z",
        snapshot,
      },
    },
  ];
}

test("replayed unarchived start: a later prompt joins it and agent_settled archives it", async () => {
  const harness = await createHarness({ branch: unarchivedStartBranch() });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "after replay");
  assert.equal(
    records(harness, TASK_BOUNDARY_CUSTOM_TYPE).filter((entry) => entry.event === "start").length,
    0,
  );
  await harness.emit("agent_end", agentEnd("stop"));
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
  const archives = records(harness, TASK_BOUNDARY_CUSTOM_TYPE).filter(
    (entry) => entry.event === "archive",
  );
  assert.equal(archives.length, 1);
  assert.equal(archives[0]?.taskId, "orphan-task");
  assert.equal(archives[0]?.outcome, "completed");
});

test("replayed unarchived start: session_shutdown archives it as partial", async () => {
  const harness = await createHarness({ branch: unarchivedStartBranch() });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await harness.emit("session_shutdown", event({ type: "session_shutdown", reason: "quit" }));
  const archives = records(harness, TASK_BOUNDARY_CUSTOM_TYPE).filter(
    (entry) => entry.event === "archive",
  );
  assert.equal(archives.length, 1);
  assert.equal(archives[0]?.taskId, "orphan-task");
  assert.equal(archives[0]?.outcome, "partial");
});

function readSkill(harness: Awaited<ReturnType<typeof createHarness>>, id: string, skill: string) {
  return harness.emit(
    "tool_call",
    event({
      type: "tool_call",
      toolCallId: id,
      toolName: "Read",
      input: { path: skill },
    }),
  );
}

function archiveOf(harness: Awaited<ReturnType<typeof createHarness>>): JsonObject | undefined {
  return records(harness, TASK_BOUNDARY_CUSTOM_TYPE).find((entry) => entry.event === "archive");
}

async function settle(harness: Awaited<ReturnType<typeof createHarness>>): Promise<void> {
  await harness.emit("agent_end", agentEnd("stop"));
  await harness.emit("agent_settled", event({ type: "agent_settled", aborted: false }));
}

for (const kind of ["task", "task-inline", "task-hotfix", "task-dynamic"]) {
  test(`archive records workflowKind ${kind} from a loaded skill`, async () => {
    const harness = await createHarness();
    await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
    await startRootTask(harness, "work");
    await readSkill(harness, "r1", `/repo/profile/skills/${kind}/SKILL.md`);
    await settle(harness);
    assert.equal(archiveOf(harness)?.workflowKind, kind);
    assert.equal(archiveOf(harness)?.workflowKindChanges, undefined);
  });
}

test("archive records workflowKind none when no workflow skill loads", async () => {
  const harness = await createHarness();
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "work");
  await readSkill(harness, "r1", "/repo/profile/skills/commit/SKILL.md");
  await readSkill(harness, "r2", "/repo/src/skills/task/notes.md");
  await settle(harness);
  assert.equal(archiveOf(harness)?.workflowKind, "none");
});

test("first workflow kind wins and later different kinds only bump the counter", async () => {
  const harness = await createHarness();
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "work");
  await readSkill(harness, "r1", "/repo/profile/skills/task-inline/SKILL.md");
  await readSkill(harness, "r2", "/repo/profile/skills/task-inline/SKILL.md");
  await readSkill(harness, "r3", "/home/u/.pi/agent/skills/task-hotfix/SKILL.md");
  await settle(harness);
  assert.equal(archiveOf(harness)?.workflowKind, "task-inline");
  assert.equal(archiveOf(harness)?.workflowKindChanges, 1);
});

test("a /skill: command at the prompt seeds the start record and survives reload", async () => {
  const harness = await createHarness();
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await startRootTask(harness, "/skill:task-hotfix fix it");
  await readSkill(harness, "r1", "/repo/profile/skills/task/SKILL.md");
  await harness.emit("session_shutdown", event({ type: "session_shutdown", reason: "reload" }));
  await harness.emit("session_start", event({ type: "session_start", reason: "reload" }));
  await settle(harness);
  const start = records(harness, TASK_BOUNDARY_CUSTOM_TYPE).find((e) => e.event === "start");
  assert.equal(start?.workflowKind, "task-hotfix");
  assert.equal(archiveOf(harness)?.workflowKind, "task-hotfix");
  assert.equal(archiveOf(harness)?.workflowKindChanges, 1);
});

test("a journal start without workflowKind (old format) replays and archives as none", async () => {
  const harness = await createHarness({ branch: unarchivedStartBranch() });
  await harness.emit("session_start", event({ type: "session_start", reason: "startup" }));
  await harness.emit("session_shutdown", event({ type: "session_shutdown", reason: "quit" }));
  assert.equal(archiveOf(harness)?.workflowKind, "none");
});
