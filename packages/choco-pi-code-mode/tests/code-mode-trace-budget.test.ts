import assert from "node:assert/strict";
import test from "node:test";
import { Container } from "@earendil-works/pi-tui";
import { plainTheme } from "../../../tests/helpers/host-fixtures.ts";
import { isObjectValue } from "../src/tools/boundary.ts";
import {
  formatRunningExecSessionGuidance,
  formatRuntimeResponseWithArtifacts,
} from "../src/tools/code-mode/tool-result.ts";
import {
  budgetPersistedTraces,
  MAX_PERSISTED_TRACE_CHARS,
  TRACE_DETAILS_OMITTED,
} from "../src/tools/code-mode/trace-budget.ts";
import { renderTraceAndOutput } from "../src/tools/code-mode/trace-rendering.ts";
import { CodeModeTraceStore } from "../src/tools/code-mode/trace-store.ts";
import { cloneTrace } from "../src/tools/code-mode/trace-values.ts";
import type { RuntimeResponse, RuntimeToolTrace } from "../src/tools/code-mode/types.ts";

interface TraceSeed {
  name: string;
  input: unknown;
  details: unknown;
  status: "done" | "error";
  error?: string;
}

function seedTraces(
  store: CodeModeTraceStore,
  cellId: string,
  seeds: readonly TraceSeed[],
): RuntimeToolTrace[] {
  const started: RuntimeToolTrace[] = [];
  for (const [index, seed] of seeds.entries()) {
    const trace = store.start(cellId, `call-${index}`, seed.name, seed.input, `Label ${index}`);
    trace.result = store.captureResult(cellId, trace, {
      content: [
        { type: "text", text: `${index}:`.padEnd(40_000, "t") },
        { type: "image", data: "A".repeat(50_000), mimeType: "image/png" },
      ],
      details: seed.details,
    });
    trace.status = seed.status;
    if (seed.error !== undefined) trace.error = seed.error;
    started.push(trace);
  }
  return started;
}

function liveUpdateDetails(store: CodeModeTraceStore, cellId: string): string {
  let details = "";
  store.emitUpdate(cellId, {
    cwd: "/tmp",
    onUpdate: (update) => {
      details = JSON.stringify(update.details);
    },
  });
  return details;
}

function identity(trace: RuntimeToolTrace) {
  return {
    id: trace.id,
    name: trace.name,
    label: trace.label,
    status: trace.status,
    error: trace.error,
  };
}

function renderTraces(traces: RuntimeToolTrace[]): string {
  return renderTraceAndOutput(
    traces,
    0,
    [],
    new Container(),
    false,
    { expanded: true, isPartial: false },
    plainTheme(),
    { showImages: false },
    new Map(),
  )
    .render(240)
    .join("\n");
}

function largeSeeds(count: number): TraceSeed[] {
  const seeds: TraceSeed[] = [
    {
      name: "exec_command",
      input: { cmd: "c".repeat(20_000), description: "run server" },
      details: { session_id: 7, output: "o".repeat(70_000) },
      status: "done",
    },
    {
      name: "write_stdin",
      input: { session_id: 7, chars: "s".repeat(20_000) },
      details: { session_id: 7, output: "w".repeat(70_000) },
      status: "done",
    },
  ];
  for (let index = seeds.length; index < count; index += 1) {
    const failed = index % 3 === 0;
    const seed: TraceSeed = {
      name: `custom_tool_${index}`,
      input: { query: "q".repeat(20_000) },
      details: {
        items: Array.from({ length: 200 }, (_, item) => ({ item, text: "d".repeat(500) })),
      },
      status: failed ? "error" : "done",
    };
    if (failed) seed.error = `failure ${index}`;
    seeds.push(seed);
  }
  return seeds;
}

test("final attach bounds persisted traces while preserving identity, guidance, and content", async () => {
  const store = new CodeModeTraceStore();
  const full = seedTraces(store, "cell", largeSeeds(20)).map(cloneTrace);
  assert.ok(JSON.stringify(full).length > MAX_PERSISTED_TRACE_CHARS * 4);
  const response: RuntimeResponse = {
    kind: "result",
    cellId: "cell",
    contentItems: [{ type: "input_text", text: "model visible" }],
  };
  const attached = store.attach(response);
  const traces = attached.traces ?? [];
  assert.ok(JSON.stringify(traces).length <= MAX_PERSISTED_TRACE_CHARS);
  assert.equal(attached.droppedTraceCount, undefined);
  assert.deepEqual(traces.map(identity), full.map(identity));
  assert.equal(attached.contentItems, response.contentItems);
  assert.deepEqual(traces[0]?.result?.details, { session_id: 7, omitted: TRACE_DETAILS_OMITTED });
  assert.deepEqual((await formatRuntimeResponseWithArtifacts(attached)).content, [
    { type: "text", text: "Script completed" },
    { type: "text", text: formatRunningExecSessionGuidance(7) },
    { type: "text", text: "model visible" },
  ]);
  const rendered = renderTraces(traces);
  assert.match(rendered, /Label 19/);
  assert.match(rendered, /failure 3/);
  assert.doesNotMatch(rendered, /\[object Object\]/);
  assert.equal(
    store.attach({ kind: "result", cellId: "cell", contentItems: [] }).traces,
    undefined,
  );
});

test("yielded attach returns a bounded copy and keeps live traces intact", () => {
  const store = new CodeModeTraceStore();
  const before = seedTraces(store, "cell", largeSeeds(12)).map(cloneTrace);
  const liveBefore = liveUpdateDetails(store, "cell");
  assert.ok(liveBefore.length > MAX_PERSISTED_TRACE_CHARS * 2);
  const yielded = store.attach({ kind: "yielded", cellId: "cell", contentItems: [] });
  assert.ok(JSON.stringify(yielded.traces).length <= MAX_PERSISTED_TRACE_CHARS);
  assert.deepEqual((yielded.traces ?? []).map(identity), before.map(identity));
  assert.deepEqual(liveUpdateDetails(store, "cell"), liveBefore);
  const final = store.attach({ kind: "result", cellId: "cell", contentItems: [] });
  assert.ok(JSON.stringify(final.traces).length <= MAX_PERSISTED_TRACE_CHARS);
  assert.deepEqual((final.traces ?? []).map(identity), before.map(identity));
});

function storeWithRunningSession(): CodeModeTraceStore {
  const store = new CodeModeTraceStore();
  const exec = store.start("cell", "exec", "exec_command", {});
  exec.result = store.captureResult("cell", exec, { content: [], details: { session_id: 7 } });
  exec.status = "done";
  return store;
}

async function assertRunningSession(attached: RuntimeResponse): Promise<void> {
  assert.ok(JSON.stringify(attached.traces ?? []).length <= MAX_PERSISTED_TRACE_CHARS);
  const result = await formatRuntimeResponseWithArtifacts(attached);
  assert.match(JSON.stringify(result.content), /Session 7 still running/);
  assert.ok(!("runningExecSessionIds" in result.details));
}

test("JSON-escaped text compacts without evicting the running session trace", async () => {
  const store = storeWithRunningSession();
  for (let index = 0; index < 49; index++) {
    const trace = store.start("cell", String(index), "custom_tool", {});
    trace.result = store.captureResult("cell", trace, {
      content: [{ type: "text", text: "\u0000".repeat(1_024) }],
    });
    trace.status = "done";
  }
  for (const kind of ["yielded", "result"] as const) {
    const attached = store.attach({ kind, cellId: "cell", contentItems: [] });
    await assertRunningSession(attached);
    assert.equal(attached.traces?.length, 50);
    assert.equal(attached.droppedTraceCount, undefined);
  }
});

test("escaped inputs and errors retain a prefix instead of forcing omission or eviction", () => {
  const escaped = "prefix" + "\u0000".repeat(1_024);
  const trace: RuntimeToolTrace = { id: "1", name: "custom_tool", status: "error", input: escaped };
  const input = budgetPersistedTraces([trace], 700).traces[0]?.input;
  assert.match(JSON.stringify(input), /prefix/);
  assert.ok(JSON.stringify(input).length <= 512);
  const error = budgetPersistedTraces([{ ...trace, input: {}, error: escaped }], 2_200).traces[0]
    ?.error;
  assert.ok(error?.startsWith("prefix"));
  assert.ok(JSON.stringify(error).length <= 2_048);
});

test("large commands compact before a smaller command naming a nested directory", () => {
  const cmd = "ls" + " ".repeat(600) + "sub";
  const { traces, droppedTraceCount } = budgetPersistedTraces([
    { id: "ls", name: "exec_command", status: "done", input: { cmd } },
    ...Array.from({ length: 17 }, (_, index): RuntimeToolTrace => ({
      id: String(index),
      name: "exec_command",
      status: "done",
      input: { cmd: ": " + "x".repeat(15_500) },
    })),
  ]);
  assert.ok(JSON.stringify(traces).length <= MAX_PERSISTED_TRACE_CHARS);
  assert.equal(droppedTraceCount, 0);
  assert.deepEqual(traces[0]?.input, { cmd });
});

test("compacting large inputs preserves file and working directory context", () => {
  const paths = { path: "src/foo.ts", workdir: "src", cwd: "sub", working_directory: "lib" };
  const { traces } = budgetPersistedTraces([
    {
      id: "write",
      name: "write",
      status: "done",
      input: { content: "x".repeat(300_000), ...paths },
    },
  ]);
  assert.ok(JSON.stringify(traces).length <= MAX_PERSISTED_TRACE_CHARS);
  const input = traces[0]?.input;
  assert.ok(isObjectValue(input));
  for (const [field, value] of Object.entries(paths)) assert.equal(input[field], value);
});

for (const [status, traceStatus] of [
  ["success", "done"],
  ["partial_failure", "error"],
] as const)
  test(`compacted ${status} patch results retain only file mutations for LSP dispatch`, () => {
    const files = { changedFiles: ["src/example.ts"], createdFiles: ["src/new.ts"] };
    const { traces } = budgetPersistedTraces([
      {
        id: "patch",
        name: "apply_patch",
        status: traceStatus,
        input: {},
        result: {
          content: [],
          details: { status, result: { ...files, extraBlob: "x".repeat(10_000) } },
        },
      },
      ...Array.from({ length: 11 }, (_, index): RuntimeToolTrace => ({
        id: String(index),
        name: "read",
        status: "done",
        input: {},
        result: { content: [{ type: "text", text: "x".repeat(25_000) }] },
      })),
    ]);
    assert.ok(JSON.stringify(traces).length <= MAX_PERSISTED_TRACE_CHARS);
    assert.equal(traces[0]?.name, "apply_patch");
    assert.deepEqual(traces[0].result?.details, { status, result: files });
  });

test("a cell with many calls drops other calls before its file changes", () => {
  const store = new CodeModeTraceStore();
  store.start("cell", "patch", "apply_patch", {}).status = "done";
  for (let index = 0; index < 60; index += 1)
    store.start("cell", String(index), "read", {}).status = "done";
  const attached = store.attach({ kind: "result", cellId: "cell", contentItems: [] });
  const ids = (attached.traces ?? []).map((trace) => trace.id);
  assert.equal(ids.length, 50);
  assert.deepEqual(ids.slice(0, 2), ["patch", "11"]);
  assert.equal(attached.droppedTraceCount, 11);
});

test("eviction discards non-mutations before older mutations", () => {
  const traces = ["apply_patch", "read", "edit", "write"].map((name): RuntimeToolTrace => ({
    id: name,
    name,
    status: "done",
    input: {},
  }));
  const mutations = traces.filter((trace) => trace.name !== "read");
  assert.deepEqual(budgetPersistedTraces(traces, JSON.stringify(mutations).length), {
    traces: mutations,
    droppedTraceCount: 1,
  });
});

test("running session guidance survives FIFO eviction of the exec trace", async () => {
  const store = storeWithRunningSession();
  store.start("cell", "large", "custom_tool", {}, "x".repeat(MAX_PERSISTED_TRACE_CHARS)).status =
    "done";
  store.start("cell", "last", "custom_tool", {}).status = "done";
  for (const kind of ["yielded", "result"] as const) {
    const attached = store.attach({ kind, cellId: "cell", contentItems: [] });
    assert.equal(attached.droppedTraceCount, 2);
    assert.deepEqual(
      attached.traces?.map((trace) => trace.id),
      ["last"],
    );
    await assertRunningSession(attached);
  }
});

test("worst-case cell with maxed traces and huge errors stays within the persisted budget", () => {
  const store = new CodeModeTraceStore();
  const seeds = Array.from({ length: 60 }, (_, index): TraceSeed => ({
    name: `custom_tool_${index}`,
    input: { query: "q".repeat(20_000), extra: Array.from({ length: 300 }, (_, item) => item) },
    details: { text: "d".repeat(70_000) },
    status: "error",
    error: `error ${index} `.padEnd(100_000, "e"),
  }));
  const full = seedTraces(store, "cell", seeds).slice(-50).map(cloneTrace);
  const attached = store.attach({ kind: "result", cellId: "cell", contentItems: [] });
  const traces = attached.traces ?? [];
  assert.ok(JSON.stringify(traces).length <= MAX_PERSISTED_TRACE_CHARS);
  assert.equal(traces.length, 50);
  assert.equal(attached.droppedTraceCount, 10);
  assert.deepEqual(
    traces.map((trace) => [trace.id, trace.name, trace.label, trace.status]),
    full.map((trace) => [trace.id, trace.name, trace.label, trace.status]),
  );
  for (const [index, trace] of traces.entries()) {
    assert.ok(trace.error?.startsWith(`error ${index + 10} `));
  }
  assert.doesNotMatch(renderTraces(traces), /\[object Object\]/);
});
