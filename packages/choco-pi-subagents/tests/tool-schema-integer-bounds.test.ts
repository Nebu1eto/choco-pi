import assert from "node:assert/strict";
import test from "node:test";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { compile, num } from "@earendil-works/pi-schema";

import subagentsExtension from "../src/index.ts";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.ts";
import { isHostObject } from "../src/value-guards.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { loadExtensionHost } from "./fixtures/extension-host.ts";
import { modellessHost } from "./sdk-fixture.ts";

type RuntimeValue = {} | null | undefined;

const INTEGER_BOUND_KEYS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"];
const isNumber = compile(num()).check;

interface IntegerBoundScan {
  unsafe: string[];
  integers: number;
}

function isIntegerSchema(type: RuntimeValue): boolean {
  return type === "integer" || (Array.isArray(type) && type.includes("integer"));
}

function integerBounds(schema: RuntimeValue, path: string): IntegerBoundScan {
  const unsafe: string[] = [];
  const found: IntegerBoundScan = { unsafe, integers: 0 };
  if (!isHostObject(schema)) return found;
  const entries: [string, RuntimeValue][] = Object.entries(schema);
  const fields = new Map(entries);
  if (isIntegerSchema(fields.get("type"))) {
    found.integers += 1;
    for (const key of INTEGER_BOUND_KEYS) {
      const bound = fields.get(key);
      if (isNumber(bound) && !Number.isSafeInteger(bound)) {
        unsafe.push(`${path}.${key}=${bound}`);
      }
    }
  }
  for (const [key, child] of entries) {
    const nested = integerBounds(child, `${path}.${key}`);
    unsafe.push(...nested.unsafe);
    found.integers += nested.integers;
  }
  return found;
}

function assertProviderSafeIntegers(tools: Iterable<ToolDefinition>, expected: string[]): void {
  const byName = new Map([...tools].map((tool) => [tool.name, tool]));
  for (const name of expected) assert.ok(byName.has(name), `${name} must be registered`);
  let integers = 0;
  const unsafe: string[] = [];
  for (const tool of byName.values()) {
    const bounds = integerBounds(tool.parameters, tool.name);
    integers += bounds.integers;
    unsafe.push(...bounds.unsafe);
  }
  assert.ok(integers > 0, "the scan must reach integer parameters");
  assert.deepEqual(unsafe, []);
}

test("root tool schemas keep integer bounds within the safe integer range", async (t) => {
  const noop = () => undefined;
  const host = await loadExtensionHost(t, subagentsExtension, {
    sessionId: "tool-schema-integer-bounds",
    overrides: {
      events: { emit: noop, on: () => noop },
      appendEntry: noop,
      sendMessage: noop,
    },
  });
  await host.start();
  try {
    assertProviderSafeIntegers(host.tools(), ["Agent", "subagent_limits", "workflow_run"]);
  } finally {
    await host.shutdown();
  }
});

test("nested tool schemas keep integer bounds within the safe integer range", async (t) => {
  const { pi } = await modellessHost(t);
  const manager: NestedAgentManager = {
    spawn: () => assert.fail("must not spawn"),
    spawnAndWait: () => assert.fail("must not spawn and wait"),
    getRecord: () => undefined,
    listAgents: () => [],
    getActiveCount: () => 0,
    getScheduledActiveCount: () => 0,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: () => promiseFrom(() => undefined),
  };
  const tools = await createNestedSubagentTools({
    manager,
    pi,
    parentAgentId: "parent",
    depth: 1,
    maxSubagentDepth: 3,
    allowedSubagents: "all",
    configCwd: process.cwd(),
  });
  assertProviderSafeIntegers(tools, ["Agent"]);
});
