import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLazyCodexDiagnostics } from "../src/diagnostics/lazy.ts";
import { createCodexDiagnosticsLog } from "../src/diagnostics/logger.ts";
import { createCodexDiagnosticsRuntime } from "../src/diagnostics/runtime.ts";
import type { CodexDiagnosticsEvent } from "../src/providers/openai-codex/types.ts";
import {
  makeExtensionContext,
  makeExtensionUIContext,
} from "../../../tests/helpers/host-fixtures.ts";

const MISS_HOLD_MS = 20;

interface UiRecorder {
  ctx: ExtensionContext;
  statuses: Array<string | undefined>;
  notices: string[];
}

function recordingContext(): UiRecorder {
  const statuses: Array<string | undefined> = [];
  const notices: string[] = [];
  const ui = makeExtensionUIContext({
    setStatus: (_key, text) => {
      statuses.push(text);
    },
    notify: (message, level) => {
      notices.push(`${level ?? "info"}: ${message}`);
    },
  });
  return { ctx: makeExtensionContext({ ui }), statuses, notices };
}

const requestDelta: CodexDiagnosticsEvent = {
  type: "request",
  lane: "response",
  transport: "websocket",
  attempt: 1,
  fullInputItems: 12,
  sentInputItems: 2,
  model: "gpt-test",
  socketReused: true,
  continuation: "delta",
  canonicalHistory: "validated",
  previousResponseId: true,
  nativeSteering: "automatic",
  compaction: {
    inputSource: "canonical",
    canonicalReplay: "validated",
    checkpointReused: false,
    checkpointModel: "gpt-checkpoint",
    rewrittenToolOutputs: 3,
  },
};

const compactionRequestFull: CodexDiagnosticsEvent = {
  type: "request",
  lane: "compaction",
  transport: "websocket",
  attempt: 2,
  fullInputItems: 4,
  sentInputItems: 4,
  socketReused: false,
  continuation: "input_prefix_mismatch",
};

const sseRequest: CodexDiagnosticsEvent = {
  type: "request",
  lane: "prewarm",
  transport: "sse",
  attempt: 1,
  fullInputItems: 1,
  sentInputItems: 1,
};

function usage(
  lane: "response" | "compaction",
  transport: "websocket" | "sse",
  tokens: { input: number; cached: number; written?: number },
): CodexDiagnosticsEvent {
  return {
    type: "usage",
    lane,
    transport,
    inputTokens: tokens.input,
    cachedInputTokens: tokens.cached,
    cacheWriteInputTokens: tokens.written ?? 0,
    outputTokens: 7,
  };
}

const prewarmReused: CodexDiagnosticsEvent = {
  type: "prewarm-ready",
  transport: "websocket",
  socketReused: true,
};

const transportEvents: CodexDiagnosticsEvent[] = [
  prewarmReused,
  { type: "prewarm-ready", transport: "websocket", socketReused: false },
  {
    type: "retry",
    lane: "response",
    transport: "websocket",
    attempt: 2,
    delayMs: 250,
    failure: { category: "connection", code: "ECONNRESET" },
  },
  {
    type: "retry",
    lane: "compaction",
    transport: "sse",
    attempt: 3,
    failure: { category: "overload", status: 529 },
  },
  {
    type: "fallback",
    lane: "response",
    from: "websocket",
    to: "sse",
    reason: "upgrade_required",
  },
  {
    type: "fallback",
    lane: "compaction",
    from: "websocket",
    to: "sse",
    reason: "message_too_big",
  },
  {
    type: "failure",
    lane: "prewarm",
    transport: "websocket",
    failure: { category: "previous_response_missing", code: "missing", status: 400 },
  },
  {
    type: "failure",
    lane: "response",
    transport: "sse",
    failure: { category: "authentication" },
  },
];

test("cache status line names each request, usage, and transport event", async () => {
  const ui = recordingContext();
  const runtime = await createCodexDiagnosticsRuntime({
    mode: "status",
    ctx: ui.ctx,
    agentDir: tmpdir(),
    missHoldMs: MISS_HOLD_MS,
  });
  runtime.record({ type: "native-steering", phase: "sent" });
  runtime.record(requestDelta);
  runtime.record(usage("response", "websocket", { input: 10, cached: 90 }));
  runtime.record(compactionRequestFull);
  runtime.record(usage("compaction", "sse", { input: 0, cached: 0 }));
  runtime.record(sseRequest);
  for (const event of transportEvents) runtime.record(event);
  await runtime.shutdown();

  assert.deepEqual(ui.statuses, [
    "Codex Cache • waiting",
    "Codex Cache • WS delta",
    "Codex Cache • HIT • WS delta",
    "Codex Cache • compaction • WS full (input prefix mismatch)",
    "Codex Cache • compaction • cache unavailable • WS full (input prefix mismatch)",
    "Codex Cache • prewarm • SSE full",
    "Codex Cache • prewarm ready • WS reused",
    "Codex Cache • prewarm ready • WS new",
    "Codex Cache • WS retry 2",
    "Codex Cache • compaction • SSE retry 3",
    "Codex Cache • WS → SSE",
    "Codex Cache • compaction • WS → SSE",
    "Codex Cache • prewarm • WS failed: previous response missing • missing • 400",
    "Codex Cache • SSE failed: authentication",
    undefined,
  ]);
  assert.deepEqual(ui.notices, []);
});

test("a cache miss holds the status line, then shows the latest status", async () => {
  const ui = recordingContext();
  const runtime = await createCodexDiagnosticsRuntime({
    mode: "status",
    ctx: ui.ctx,
    agentDir: tmpdir(),
    missHoldMs: MISS_HOLD_MS,
  });
  runtime.record(usage("response", "sse", { input: 50, cached: 0, written: 5 }));
  runtime.record(requestDelta);
  runtime.record(prewarmReused);
  assert.deepEqual(ui.statuses, ["Codex Cache • waiting", "Codex Cache • MISS • SSE"]);

  await delay(MISS_HOLD_MS * 4);
  assert.deepEqual(ui.statuses.slice(2), ["Codex Cache • prewarm ready • WS reused"]);

  runtime.record(usage("compaction", "websocket", { input: 3, cached: 0 }));
  await runtime.shutdown();
  await delay(MISS_HOLD_MS * 2);
  assert.deepEqual(ui.statuses.slice(3), ["Codex Cache • compaction • MISS • WS", undefined]);
});

test("status-and-log mode announces the log and writes one metadata line per event", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-diagnostics-"));
  try {
    const ui = recordingContext();
    const runtime = await createCodexDiagnosticsRuntime({
      mode: "status-and-log",
      ctx: ui.ctx,
      agentDir: directory,
      announceLog: true,
      missHoldMs: MISS_HOLD_MS,
    });
    const events: CodexDiagnosticsEvent[] = [
      {
        type: "native-steering",
        phase: "failed",
        failure: { category: "protocol", code: "bad", status: 409 },
      },
      requestDelta,
      compactionRequestFull,
      usage("response", "websocket", { input: 10, cached: 90, written: 4 }),
      ...transportEvents,
    ];
    for (const event of events) runtime.record(event);
    await runtime.shutdown();

    assert.equal(ui.notices.length, 1);
    assert.match(ui.notices[0] ?? "", /^info: Codex cache log: .+\.log$/);
    assert.deepEqual(ui.statuses.slice(0, 2), [
      "Codex Cache • waiting • log",
      "Codex Cache • WS delta • log",
    ]);
    const logPath = (ui.notices[0] ?? "").replace("info: Codex cache log: ", "");
    assert.deepEqual(await loggedEventLines(logPath), [
      'event="native-steering" phase="failed" failure="protocol" code="bad" status=409',
      'event="request" lane="response" transport="websocket" attempt=1 socket="reused" continuation="delta" canonical_history="validated" native_steering="automatic" previous_response_id=true full_input_items=12 sent_input_items=2 model="gpt-test" compaction_source="canonical" compaction_replay="validated" checkpoint_reused=false checkpoint_model="gpt-checkpoint" rewritten_tool_outputs=3',
      'event="request" lane="compaction" transport="websocket" attempt=2 socket="new" continuation="input_prefix_mismatch" full_input_items=4 sent_input_items=4',
      'event="usage" lane="response" transport="websocket" input_tokens=104 cache_read=90 cache_write=4 output_tokens=7',
      'event="prewarm-ready" transport="websocket" socket="reused"',
      'event="prewarm-ready" transport="websocket" socket="new"',
      'event="retry" lane="response" transport="websocket" attempt=2 delay_ms=250 failure="connection" code="ECONNRESET"',
      'event="retry" lane="compaction" transport="sse" attempt=3 failure="overload" status=529',
      'event="fallback" lane="response" from="websocket" to="sse" reason="upgrade_required"',
      'event="fallback" lane="compaction" from="websocket" to="sse" reason="message_too_big"',
      'event="failure" lane="prewarm" transport="websocket" failure="previous_response_missing" code="missing" status=400',
      'event="failure" lane="response" transport="sse" failure="authentication"',
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function loggedEventLines(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.replace(/^\S+ /, ""));
}

test("a log that cannot be opened stops logging once and keeps the status line", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-diagnostics-"));
  try {
    const log = await createCodexDiagnosticsLog({
      sessionId: "fixture",
      cwd: directory,
      agentDir: directory,
      onError: () => undefined,
    });
    await log.close();
    const ui = recordingContext();
    const runtime = await createCodexDiagnosticsRuntime({
      mode: "status-and-log",
      ctx: ui.ctx,
      agentDir: log.path,
      missHoldMs: MISS_HOLD_MS,
    });
    runtime.record(requestDelta);
    await runtime.shutdown();
    assert.equal(ui.notices.length, 1);
    assert.match(ui.notices[0] ?? "", /^warning: Codex cache logging stopped: /);
    assert.deepEqual(ui.statuses, ["Codex Cache • waiting", "Codex Cache • WS delta", undefined]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("lazy diagnostics start, reuse, and stop the runtime by configuration key", async () => {
  const ui = recordingContext();
  const lazy = createLazyCodexDiagnostics();
  const options = { mode: "status" as const, active: true, ctx: ui.ctx, agentDir: tmpdir() };

  await lazy.configure({ ...options, active: false });
  assert.equal(lazy.sink(), undefined);

  await lazy.configure(options);
  const sink = lazy.sink();
  assert.ok(sink);
  await lazy.configure(options);
  assert.equal(lazy.sink(), sink);
  sink(requestDelta);

  await lazy.configure({ ...options, mode: "off" });
  assert.equal(lazy.sink(), undefined);
  sink(sseRequest);

  await lazy.configure(options);
  await lazy.shutdown();
  assert.equal(lazy.sink(), undefined);
  assert.deepEqual(ui.statuses, [
    "Codex Cache • waiting",
    "Codex Cache • WS delta",
    undefined,
    "Codex Cache • waiting",
    undefined,
  ]);
});
