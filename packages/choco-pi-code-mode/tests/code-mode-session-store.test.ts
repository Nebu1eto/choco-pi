import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { readCodemodeStore } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/execute.js";
import { jsonValueType } from "../src/adapter/runtime-values.ts";
import {
  isObjectValue,
  isStringValue,
  type BoundaryRecord,
  type BoundaryValue,
} from "../src/tools/boundary.ts";
import {
  CODEMODE_STORE_ENTRY_TYPE,
  MAX_STORE_BYTES,
  MAX_STORE_KEYS,
  STORE_BRIDGE_TOOL_NAME,
  StagedStoreManager,
  createExitStoreFlushMarker,
  extractExitStoreFlush,
  readBranchStore,
  storeBridgeToolDefinition,
  wrapRestrictedCodeModeSource,
} from "../src/tools/code-mode/session-store.ts";

type AsyncFunctionConstructor = new (
  ...args: string[]
) => (...values: BoundaryValue[]) => Promise<void>;

function isAsyncFunctionConstructor(value: BoundaryValue): value is AsyncFunctionConstructor {
  return value instanceof Function && value.name === "AsyncFunction";
}

const asyncFunctionCandidate = async function () {}.constructor;
if (!isAsyncFunctionConstructor(asyncFunctionCandidate)) {
  throw new Error("AsyncFunction constructor is unavailable");
}
const AsyncFunction = asyncFunctionCandidate;

function emittedText(value: BoundaryValue): string {
  return isStringValue(value) ? value : `[non-string ${jsonValueType(value)}]`;
}

function customEntry(id: string, customType: string, data: BoundaryValue): CustomEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    customType,
    data,
  };
}

test("readBranchStore replays codemode-store entries and ignores unrelated entries", () => {
  assert.deepEqual(readBranchStore([]), {});

  const branch: SessionEntry[] = [
    {
      type: "session_info",
      id: "e1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      name: "demo",
    },
    customEntry("e2", "other-extension", { entries: { ignored: true } }),
    customEntry("e3", CODEMODE_STORE_ENTRY_TYPE, { entries: { a: 1, b: "first" } }),
    customEntry("e4", CODEMODE_STORE_ENTRY_TYPE, "malformed"),
    customEntry("e5", CODEMODE_STORE_ENTRY_TYPE, { entries: { b: "second", c: [1, 2] } }),
    customEntry("e6", CODEMODE_STORE_ENTRY_TYPE, { set: { d: true }, delete: ["a"] }),
  ];

  assert.deepEqual(readBranchStore(branch), {
    b: "second",
    c: [1, 2],
    d: true,
  });
});

test("StagedStoreManager stages per cell, commits, discards, and enforces limits", () => {
  const manager = new StagedStoreManager();
  manager.stage("cell-1", "x", { nested: 1 });
  manager.stage("cell-2", "y", "hello");

  manager.discard("cell-2");
  assert.equal(manager.takeCommitted("cell-2"), undefined);
  assert.deepEqual(manager.takeCommitted("cell-1"), { set: { x: { nested: 1 } }, delete: [] });
  assert.equal(manager.takeCommitted("cell-1"), undefined);

  manager.stage("cell-del", "a", 1);
  manager.stage("cell-del", "b", 2);
  manager.stage("cell-del", "a", undefined);
  manager.stage("cell-del", "c", undefined);
  assert.deepEqual(manager.takeCommitted("cell-del"), { set: { b: 2 }, delete: ["a", "c"] });

  manager.stage("cell-readd", "k", undefined);
  manager.stage("cell-readd", "k", "restored");
  assert.deepEqual(manager.takeCommitted("cell-readd"), { set: { k: "restored" }, delete: [] });

  manager.stage("cell-3", "z", 42);
  manager.clear();
  assert.equal(manager.takeCommitted("cell-3"), undefined);

  for (let i = 0; i < MAX_STORE_KEYS; i += 1) {
    manager.stage("limit-keys", `k${i}`, i);
  }
  manager.stage("limit-keys", "k0", 999);
  assert.throws(() => {
    manager.stage("limit-keys", "overflow", 1);
  }, /Store key limit exceeded/);
  manager.discard("limit-keys");

  const oversized = "a".repeat(MAX_STORE_BYTES);
  assert.throws(() => {
    manager.stage("limit-bytes", "big", oversized);
  }, /Store size limit exceeded/);
  assert.equal(manager.takeCommitted("limit-bytes"), undefined);

  const circular: BoundaryRecord = {};
  circular.self = circular;
  assert.throws(() => {
    manager.stage("bad", "circ", circular);
  }, /JSON-serializable/);
});

test("takeCommitted omits writes and deletes that would not change the existing branch store", () => {
  const manager = new StagedStoreManager();
  const existing = readBranchStore([
    customEntry("s1", CODEMODE_STORE_ENTRY_TYPE, {
      set: { same: { nested: [1, 2] }, other: "old", ["__proto__"]: 1 },
      delete: [],
    }),
  ]);

  assert.equal(manager.hasStaged("unchanged"), false);
  manager.stage("unchanged", "same", { nested: [1, 2] });
  manager.stage("unchanged", "__proto__", 1);
  assert.equal(manager.hasStaged("unchanged"), true);
  assert.equal(manager.takeCommitted("unchanged", existing), undefined);
  assert.equal(manager.hasStaged("unchanged"), false);

  manager.stage("absent-delete", "missing", undefined);
  manager.stage("absent-delete", "toString", undefined);
  assert.equal(manager.takeCommitted("absent-delete", existing), undefined);

  manager.stage("one-changed", "same", { nested: [1, 2] });
  manager.stage("one-changed", "other", "new");
  assert.deepEqual(manager.takeCommitted("one-changed", existing), {
    set: { other: "new" },
    delete: [],
  });

  manager.stage("real-delete", "other", undefined);
  manager.stage("real-delete", "missing", undefined);
  assert.deepEqual(manager.takeCommitted("real-delete", existing), {
    set: {},
    delete: ["other"],
  });

  manager.stage("no-existing", "same", { nested: [1, 2] });
  manager.stage("no-existing", "missing", undefined);
  assert.deepEqual(manager.takeCommitted("no-existing"), {
    set: { same: { nested: [1, 2] } },
    delete: ["missing"],
  });
});

test("storeBridgeToolDefinition validates input and stages into manager", async () => {
  const manager = new StagedStoreManager();
  const tool = storeBridgeToolDefinition(manager);
  assert.equal(tool.name, STORE_BRIDGE_TOOL_NAME);

  const controller = new AbortController();
  await tool.invoke(
    { key: "token", value: { ok: true }, cell_id: "cell-a" },
    { cwd: "/tmp", toolCallId: "fallback" },
    controller.signal,
  );
  assert.deepEqual(manager.takeCommitted("cell-a"), { set: { token: { ok: true } }, delete: [] });

  await assert.rejects(
    () => tool.invoke({ value: 123 }, { cwd: "/tmp" }, controller.signal),
    /invalid request/,
  );
});

test("wrapRestrictedCodeModeSource preserves exact 1-based line numbers and trailing comments", async () => {
  const initialStore = { note: "line1\nline2\u2028sep\u2029para" };
  const line1Code = 'throw new Error("err-line-1"); // trailing comment';
  const wrappedLine1 = wrapRestrictedCodeModeSource(line1Code, initialStore);
  const prefix1 = wrappedLine1.slice(0, wrappedLine1.indexOf(line1Code));
  assert.equal(/[\n\r\u2028\u2029]/.test(prefix1), false);

  const multiLineCode = [
    "const a = 1;",
    "const b = 2;",
    'throw new Error("err-line-3"); // end',
  ].join("\n");
  const wrappedMulti = wrapRestrictedCodeModeSource(multiLineCode, initialStore);
  const splitLines = wrappedMulti.split("\n");
  assert.ok(splitLines[0]?.endsWith("const a = 1;"));
  assert.equal(splitLines[1], "const b = 2;");
  assert.equal(splitLines[2], 'throw new Error("err-line-3"); // end');

  const runInVm = async (code: string) => {
    const script = new vm.Script(`(async () => {${code}})()`, { filename: "user-cell.js" });
    const sandbox = { text: () => {}, yield_control: () => {}, exit: () => {}, tools: {} };
    await script.runInNewContext(sandbox);
  };

  await Promise.all([
    assert.rejects(
      () => runInVm(wrappedLine1),
      (error: Error) => {
        assert.match(error.stack ?? "", /user-cell\.js:1:/);
        return true;
      },
    ),
    assert.rejects(
      () => runInVm(wrappedMulti),
      (error: Error) => {
        assert.match(error.stack ?? "", /user-cell\.js:3:/);
        return true;
      },
    ),
  ]);
});

test("wrapRestrictedCodeModeSource executes store/load, console, yield_control, exit, and return", async () => {
  const runWrapped = async (userCode: string, initialStore: Readonly<BoundaryRecord> = {}) => {
    const emitted: string[] = [];
    const stagedCalls: BoundaryValue[] = [];
    let yieldCount = 0;
    let exitCount = 0;
    const wrapped = wrapRestrictedCodeModeSource(userCode, initialStore);
    const fn = new AsyncFunction("text", "yield_control", "exit", "tools", wrapped);
    const mockTools: BoundaryRecord = {
      [STORE_BRIDGE_TOOL_NAME]: (payload: BoundaryValue) => {
        stagedCalls.push(payload);
        return Promise.resolve({ ok: true });
      },
    };
    await fn(
      (value: BoundaryValue) => emitted.push(emittedText(value)),
      () => {
        yieldCount += 1;
      },
      () => {
        exitCount += 1;
      },
      mockTools,
    );
    return { emitted, stagedCalls, yieldCount, exitCount, mockTools };
  };

  const storeRun = await runWrapped(
    [
      'const prev = load("count");',
      'store("count", prev + 1);',
      'console.log("count", load("count"));',
      'console.warn("warn-msg");',
      'return { next: load("count") }; // trailing comment',
    ].join("\n"),
    { count: 4 },
  );
  assert.equal(STORE_BRIDGE_TOOL_NAME in storeRun.mockTools, false);
  assert.deepEqual(storeRun.stagedCalls, [{ key: "count", value: 5 }]);
  assert.deepEqual(storeRun.emitted, [
    '{"next":5}',
    "<console_output>\ncount 5\nwarn-msg\n</console_output>",
  ]);

  const stringReturn = await runWrapped('return "plain-string";');
  assert.deepEqual(stringReturn.emitted, ["plain-string"]);

  const undefinedReturn = await runWrapped("const x = 1; return undefined;");
  assert.deepEqual(undefinedReturn.emitted, []);

  const yieldRun = await runWrapped(
    ['console.info("before-yield");', "yield_control();", 'console.debug("after-yield");'].join(
      "\n",
    ),
  );
  assert.equal(yieldRun.yieldCount, 1);
  assert.deepEqual(yieldRun.emitted, [
    "<console_output>\nbefore-yield\n</console_output>",
    "<console_output>\nafter-yield\n</console_output>",
  ]);

  const exitRun = await runWrapped(['console.error("before-exit");', "exit();"].join("\n"));
  assert.equal(exitRun.exitCount, 1);
  assert.deepEqual(exitRun.emitted, ["<console_output>\nbefore-exit\n</console_output>"]);

  const errorEmitted: string[] = [];
  const errorWrapped = wrapRestrictedCodeModeSource(
    ['console.log("before-throw");', 'throw new Error("boom");'].join("\n"),
    {},
  );
  const errorFn = new AsyncFunction("text", "yield_control", "exit", "tools", errorWrapped);
  await assert.rejects(
    () =>
      errorFn(
        (v: BoundaryValue) => errorEmitted.push(emittedText(v)),
        () => {},
        () => {},
        {},
      ),
    /boom/,
  );
  assert.deepEqual(errorEmitted, ["<console_output>\nbefore-throw\n</console_output>"]);
});

test("codemode-store { set, delete } entries replay identically in Pi 1.7.0 readCodemodeStore", () => {
  const manager = new StagedStoreManager();
  manager.stage("c1", "alpha", 1);
  manager.stage("c1", "beta", "keep");
  const delta1 = manager.takeCommitted("c1");
  assert.ok(delta1);
  manager.stage("c2", "alpha", undefined);
  manager.stage("c2", "gamma", [true]);
  const delta2 = manager.takeCommitted("c2");
  assert.ok(delta2);
  const branch: SessionEntry[] = [
    customEntry("e1", CODEMODE_STORE_ENTRY_TYPE, delta1),
    customEntry("e2", CODEMODE_STORE_ENTRY_TYPE, delta2),
  ];
  assert.deepEqual(readBranchStore(branch), { beta: "keep", gamma: [true] });
  assert.deepEqual(readCodemodeStore(branch), { beta: "keep", gamma: [true] });
});

test("session-store preserves own __proto__ JSON keys across replay, wrapper, and exit flush", async () => {
  const parsedProtoSet: unknown = JSON.parse('{"__proto__":{"safe":1},"ok":2}');
  assert.ok(isObjectValue(parsedProtoSet));
  const protoSet: BoundaryRecord = parsedProtoSet;
  const branch: SessionEntry[] = [
    customEntry("e1", CODEMODE_STORE_ENTRY_TYPE, { set: protoSet, delete: [] }),
  ];
  const replayed = readBranchStore(branch);
  assert.equal(Object.prototype.hasOwnProperty.call(replayed, "__proto__"), true);
  assert.deepEqual(replayed.__proto__, { safe: 1 });
  assert.equal(Object.getPrototypeOf(replayed), Object.prototype);
  assert.equal("safe" in {}, false);

  const marker = createExitStoreFlushMarker();
  const emitted: string[] = [];
  const wrapped = wrapRestrictedCodeModeSource(
    [
      'const before = load("__proto__");',
      'store("__proto__", { safe: before.safe + 1 });',
      'store("ok", undefined);',
      "exit();",
    ].join("\n"),
    replayed,
    marker,
  );
  const fn = new AsyncFunction("text", "yield_control", "exit", "tools", wrapped);
  await fn(
    (value: BoundaryValue) => emitted.push(emittedText(value)),
    () => {},
    () => {},
    {},
  );
  const extracted = extractExitStoreFlush(
    emitted.map((value) => ({ type: "input_text" as const, text: value })),
    marker,
  );
  assert.equal(extracted.stripped, true);
  assert.ok(extracted.flushed);
  assert.equal(Object.prototype.hasOwnProperty.call(extracted.flushed.set, "__proto__"), true);
  assert.deepEqual(extracted.flushed.set.__proto__, { safe: 2 });
  assert.deepEqual(extracted.flushed.del, ["ok"]);

  const manager = new StagedStoreManager();
  for (const key of extracted.flushed.del) manager.stage("c", key, undefined);
  for (const [key, value] of Object.entries(extracted.flushed.set)) manager.stage("c", key, value);
  const committed = manager.takeCommitted("c");
  assert.ok(committed);
  assert.equal(Object.prototype.hasOwnProperty.call(committed.set, "__proto__"), true);
  assert.deepEqual(committed.set.__proto__, { safe: 2 });
  assert.deepEqual(committed.delete, ["ok"]);
});

test("wrapRestrictedCodeModeSource allows user code to declare const load, store, console, yield_control, and exit", async () => {
  const emitted: string[] = [];
  const userCode = [
    "const load = 1;",
    "const store = 2;",
    "const console = 3;",
    "const yield_control = 4;",
    "const exit = 5;",
    "return [load, store, console, yield_control, exit];",
  ].join("\n");
  const wrapped = wrapRestrictedCodeModeSource(userCode, {});
  const prefix = wrapped.slice(0, wrapped.indexOf(userCode));
  assert.equal(/[\n\r\u2028\u2029]/.test(prefix), false);
  const fn = new AsyncFunction("text", "yield_control", "exit", "tools", wrapped);
  await fn(
    (value: BoundaryValue) => emitted.push(emittedText(value)),
    () => {},
    () => {},
    {},
  );
  assert.deepEqual(emitted, ["[1,2,3,4,5]"]);
});
