import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { afterEach, test } from "node:test";
import { promisify } from "node:util";
import {
  BACKGROUND_WORK_REGISTRY_KEY,
  type BackgroundWorkItem,
  type BackgroundWorkParticipant,
  isBackgroundWorkChanged,
  readBackgroundWork,
  registerBackgroundWorkParticipant,
} from "../src/background-work.ts";
import { isRuntimeMap, type RuntimeValue } from "../src/runtime-values.ts";

const execFileAsync = promisify(execFile);

function slotValue(): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    BACKGROUND_WORK_REGISTRY_KEY,
  )?.value;
  return value;
}

function participant(
  name: string,
  byRoot: Record<string, readonly BackgroundWorkItem[]>,
): BackgroundWorkParticipant {
  return { name, outstanding: (rootSessionId) => byRoot[rootSessionId] ?? [] };
}

function sharedRegistry(): Map<RuntimeValue, RuntimeValue> {
  const existing = slotValue();
  if (isRuntimeMap(existing)) return existing;
  const registry = new Map<RuntimeValue, RuntimeValue>();
  Object.defineProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: registry,
  });
  return registry;
}

function registerForeignParticipant(name: string, outstanding: () => RuntimeValue): () => void {
  const registry = sharedRegistry();
  registry.set(name, { name, outstanding });
  return () => {
    registry.delete(name);
  };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY);
});

test("aggregates participants for one root and isolates other roots", () => {
  const disposeAgents = registerBackgroundWorkParticipant(
    participant("subagents", {
      a: [
        { kind: "subagent", id: "s1", label: "agent", startedAt: 30 },
        { kind: "workflow", id: "w1", label: "flow", startedAt: 10 },
      ],
      b: [{ kind: "notification", id: "n1", label: "note", startedAt: 5 }],
    }),
  );
  const disposeShells = registerBackgroundWorkParticipant(
    participant("shells", { a: [{ kind: "shell", id: "sh1", label: "sh", startedAt: 20 }] }),
  );
  const a = readBackgroundWork("a");
  assert.equal(a.total, 3);
  assert.deepEqual(a.counts, { subagent: 1, workflow: 1, notification: 0, shell: 1 });
  assert.equal(a.oldestStartedAt, 10);
  assert.deepEqual(a.items.map((item) => item.id).sort(), ["s1", "sh1", "w1"]);
  const b = readBackgroundWork("b");
  assert.equal(b.total, 1);
  assert.deepEqual(b.counts, { subagent: 0, workflow: 0, notification: 1, shell: 0 });
  const empty = readBackgroundWork("c");
  assert.deepEqual(empty, {
    items: [],
    total: 0,
    counts: { subagent: 0, workflow: 0, notification: 0, shell: 0 },
    oldestStartedAt: null,
  });
  disposeAgents();
  disposeShells();
});

test("registering the same name replaces the previous participant", () => {
  const first = participant("p", { a: [{ kind: "shell", id: "old", label: "", startedAt: 1 }] });
  const second = participant("p", { a: [{ kind: "shell", id: "new", label: "", startedAt: 2 }] });
  const disposeFirst = registerBackgroundWorkParticipant(first);
  const disposeSecond = registerBackgroundWorkParticipant(second);
  assert.deepEqual(
    readBackgroundWork("a").items.map((item) => item.id),
    ["new"],
  );
  disposeFirst();
  assert.deepEqual(
    readBackgroundWork("a").items.map((item) => item.id),
    ["new"],
  );
  assert.ok(slotValue() instanceof Map);
  disposeSecond();
  assert.equal(slotValue(), undefined);
  assert.equal(readBackgroundWork("a").total, 0);
});

test("disposer removes only its own participant and clears the slot when empty", () => {
  const disposeOne = registerBackgroundWorkParticipant(
    participant("one", { a: [{ kind: "subagent", id: "1", label: "", startedAt: 1 }] }),
  );
  const disposeTwo = registerBackgroundWorkParticipant(
    participant("two", { a: [{ kind: "subagent", id: "2", label: "", startedAt: 2 }] }),
  );
  disposeOne();
  disposeOne();
  assert.deepEqual(
    readBackgroundWork("a").items.map((item) => item.id),
    ["2"],
  );
  assert.ok(slotValue() instanceof Map);
  disposeTwo();
  assert.equal(slotValue(), undefined);
  assert.equal(
    Object.getOwnPropertySymbols(globalThis).includes(BACKGROUND_WORK_REGISTRY_KEY),
    false,
  );
});

test("never clobbers a foreign slot value", () => {
  const foreign = { owner: "someone-else" };
  Object.defineProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: foreign,
  });
  const dispose = registerBackgroundWorkParticipant(
    participant("p", { a: [{ kind: "shell", id: "x", label: "", startedAt: 1 }] }),
  );
  assert.equal(slotValue(), foreign);
  assert.equal(readBackgroundWork("a").total, 0);
  dispose();
  assert.equal(slotValue(), foreign);
});

test("ignores throwing participants and malformed items", () => {
  const malformed: RuntimeValue[] = [
    { kind: "shell", id: "good", label: "ok", startedAt: 7 },
    { kind: "shell", id: "", label: "empty id", startedAt: 1 },
    { kind: "unknown", id: "bad-kind", label: "", startedAt: 1 },
    { kind: "shell", id: "nan", label: "", startedAt: Number.NaN },
    { kind: "shell", id: "inf", label: "", startedAt: Number.NEGATIVE_INFINITY },
    { kind: "shell", id: "no-label", startedAt: 1 },
    null,
    "text",
  ];
  const disposeThrowing = registerBackgroundWorkParticipant({
    name: "throwing",
    outstanding: () => {
      throw new Error("boom");
    },
  });
  const disposeNonArray = registerForeignParticipant("non-array", () => ({ length: 1 }));
  const disposeMalformed = registerForeignParticipant("malformed", () => malformed);
  const snapshot = readBackgroundWork("a");
  assert.deepEqual(snapshot.items, [{ kind: "shell", id: "good", label: "ok", startedAt: 7 }]);
  assert.equal(snapshot.total, 1);
  assert.equal(snapshot.oldestStartedAt, 7);
  disposeThrowing();
  disposeNonArray();
  disposeMalformed();
});

test("isBackgroundWorkChanged validates the changed payload", () => {
  assert.equal(isBackgroundWorkChanged({ rootSessionId: "x" }), true);
  assert.equal(isBackgroundWorkChanged({ rootSessionId: "" }), false);
  assert.equal(isBackgroundWorkChanged({ rootSessionId: 1 }), false);
  assert.equal(isBackgroundWorkChanged({}), false);
  assert.equal(isBackgroundWorkChanged(null), false);
  assert.equal(isBackgroundWorkChanged("x"), false);
});

test("a participant with a throwing outstanding getter contributes nothing", () => {
  const disposeHealthy = registerBackgroundWorkParticipant(
    participant("healthy", { a: [{ kind: "subagent", id: "ok", label: "", startedAt: 3 }] }),
  );
  const disposeThrowingGetter = registerBackgroundWorkParticipant({
    name: "throwing-getter",
    get outstanding(): BackgroundWorkParticipant["outstanding"] {
      throw new Error("getter boom");
    },
  });
  const snapshot = readBackgroundWork("a");
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    ["ok"],
  );
  assert.equal(snapshot.total, 1);
  disposeThrowingGetter();
  disposeHealthy();
});

test("never redefines a configurable accessor or an undefined data slot", () => {
  const hidden = new Map<string, BackgroundWorkParticipant>([
    ["hidden", participant("hidden", { a: [{ kind: "shell", id: "h", label: "", startedAt: 1 }] })],
  ]);
  const getter = () => hidden;
  Object.defineProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY, {
    configurable: true,
    enumerable: false,
    get: getter,
  });
  const dispose = registerBackgroundWorkParticipant(
    participant("p", { a: [{ kind: "shell", id: "x", label: "", startedAt: 1 }] }),
  );
  assert.equal(
    Object.getOwnPropertyDescriptor(globalThis, BACKGROUND_WORK_REGISTRY_KEY)?.get === getter,
    true,
  );
  assert.equal(readBackgroundWork("a").total, 0);
  dispose();
  assert.equal(
    Object.getOwnPropertyDescriptor(globalThis, BACKGROUND_WORK_REGISTRY_KEY)?.get === getter,
    true,
  );
  assert.equal(hidden.size, 1);

  Reflect.deleteProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY);
  Object.defineProperty(globalThis, BACKGROUND_WORK_REGISTRY_KEY, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: undefined,
  });
  const disposeUndefined = registerBackgroundWorkParticipant(
    participant("p", { a: [{ kind: "shell", id: "x", label: "", startedAt: 1 }] }),
  );
  assert.equal(slotValue(), undefined);
  assert.equal(readBackgroundWork("a").total, 0);
  disposeUndefined();
  assert.ok(Object.getOwnPropertySymbols(globalThis).includes(BACKGROUND_WORK_REGISTRY_KEY));
});

test("never redefines a non-configurable accessor (isolated child process)", async () => {
  const moduleUrl = new URL("../src/background-work.ts", import.meta.url).href;
  const script = [
    `const work = await import(${JSON.stringify(moduleUrl)});`,
    "const key = work.BACKGROUND_WORK_REGISTRY_KEY;",
    "const getter = () => new Map();",
    "Object.defineProperty(globalThis, key, { configurable: false, enumerable: false, get: getter });",
    "const dispose = work.registerBackgroundWorkParticipant({ name: 'p', outstanding: () => [{ kind: 'shell', id: 'x', label: '', startedAt: 1 }] });",
    "const total = work.readBackgroundWork('a').total;",
    "dispose();",
    "const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);",
    "process.stdout.write(JSON.stringify({ total, sameGetter: descriptor.get === getter }));",
  ].join("\n");
  const { stdout } = await execFileAsync(process.execPath, [
    "--input-type=module",
    "--eval",
    script,
  ]);
  assert.deepEqual(JSON.parse(stdout), { total: 0, sameGetter: true });
});
