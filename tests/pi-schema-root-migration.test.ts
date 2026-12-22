import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { JsonObject } from "@choco-pi/shared/json";
import {
  readNativeContextWindow,
  NATIVE_CONTEXT_WINDOW_KEY,
} from "../profile/extensions/lib/context-policy.ts";
import {
  createProcessSources,
  SHELL_MANAGER_SYMBOL,
  SUBAGENT_REGISTRY_SYMBOL,
} from "../profile/extensions/lib/host-bridge/sources.ts";
import { hostParams } from "../profile/extensions/lib/schema-bridge.ts";
import { loadModelFallbacks, MODEL_FALLBACKS_FILE } from "../profile/extensions/lib/usage-limit.ts";
import {
  isString,
  type RuntimeRecord,
  type RuntimeValue,
} from "../profile/extensions/lib/runtime-values.ts";

type FallbackFile = JsonObject | string;
import {
  parseSubagentUsageLimit,
  parseUsageLimitPendingEntry,
} from "../profile/extensions/lib/usage-limit-contract.ts";

const baseTable = {
  tiers: { workhorse: { primary: ["anthropic/a"], secondary: ["openai-codex/b"] } },
  lastResort: ["synthetic/c"],
};

const overridingTiers = { tiers: { fast: { primary: ["x/y"] } }, lastResort: ["z/w"] };
const loaded: readonly {
  name: string;
  override?: FallbackFile;
  expected: JsonObject;
}[] = [
  { name: "no override returns the base table unchanged", expected: baseTable },
  {
    name: "a valid override merges over the base table",
    override: overridingTiers,
    expected: { tiers: { ...baseTable.tiers, ...overridingTiers.tiers }, lastResort: ["z/w"] },
  },
  { name: "an empty override keeps the base", override: {}, expected: baseTable },
  {
    name: "an override tier replaces the base tier of that name",
    override: { tiers: { workhorse: { primary: ["q/r"] } } },
    expected: { ...baseTable, tiers: { workhorse: { primary: ["q/r"] } } },
  },
];

const rejected: readonly {
  name: string;
  table: FallbackFile;
  override?: FallbackFile;
  error: RegExp;
}[] = [
  {
    name: "an unknown table key",
    table: { ...baseTable, surprise: 1 },
    error: /Invalid model fallback table/,
  },
  {
    name: "a table value of the wrong type",
    table: { ...baseTable, lastResort: "synthetic/c" },
    error: /Invalid model fallback table/,
  },
  {
    name: "an unknown key inside a tier",
    table: { ...baseTable, tiers: { workhorse: { primary: [], surprise: true } } },
    error: /Invalid model fallback table/,
  },
  {
    name: "an override value of the wrong type",
    table: baseTable,
    override: { lastResort: [1] },
    error: /Invalid model fallback override/,
  },
  {
    name: "an unknown override key",
    table: baseTable,
    override: { other: [] },
    error: /Invalid model fallback override/,
  },
];

describe("loadModelFallbacks (replaces three Value.Check + Value.Parse sites)", () => {
  const directories: string[] = [];

  async function fixture(baseValue: FallbackFile, overrideValue?: FallbackFile) {
    const root = await mkdtemp(join(tmpdir(), "choco-pi-fallbacks-"));
    directories.push(root);
    const basePath = join(root, "base.json");
    const stringify = (value: FallbackFile) => (isString(value) ? value : JSON.stringify(value));
    await writeFile(basePath, stringify(baseValue));
    if (overrideValue !== undefined) {
      await writeFile(join(root, MODEL_FALLBACKS_FILE), stringify(overrideValue));
    }
    return { agentDir: root, basePath };
  }

  afterEach(async () => {
    for (const directory of directories.splice(0)) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  for (const { name, override, expected } of loaded) {
    it(name, async () => {
      const { agentDir, basePath } = await fixture(baseTable, override);
      assert.deepEqual(await loadModelFallbacks(agentDir, basePath), expected);
    });
  }

  for (const { name, table, override, error } of rejected) {
    it(`rejects ${name}`, async () => {
      const { agentDir, basePath } = await fixture(table, override);
      await assert.rejects(loadModelFallbacks(agentDir, basePath), error);
    });
  }
});

describe("hostParams registration bridge", () => {
  const schema = obj(
    { name: str({ description: "n" }), limit: opt(int({ minimum: 1 })) },
    { open: true },
  );

  it("keeps the pi-schema JSON Schema as the host-facing parameters object", () => {
    const wrapped = hostParams(schema);
    assert.equal(Object.getOwnPropertyDescriptor(wrapped, "type")?.value, "object");
    assert.deepEqual(Object.getOwnPropertyDescriptor(wrapped, "required")?.value, ["name"]);
    assert.equal(
      Object.getOwnPropertyDescriptor(wrapped, "additionalProperties")?.value !== false,
      true,
    );
  });

  it("validates as before: required, bounds, optional absent, extra keys allowed", () => {
    const check = compile(hostParams(schema)).check;
    assert.equal(check({ name: "a" }), true);
    assert.equal(check({ name: "a", limit: 2, extra: 1 }), true);
    assert.equal(check({ limit: 2 }), false);
    assert.equal(check({ name: "a", limit: 0 }), false);
    assert.equal(check({ name: "a", limit: 1.5 }), false);
  });
});

describe("source guards (function members are predicates, data is pi-schema)", () => {
  const symbols = [SUBAGENT_REGISTRY_SYMBOL, SHELL_MANAGER_SYMBOL];
  afterEach(() => {
    for (const symbol of symbols) Reflect.deleteProperty(globalThis, symbol);
  });

  function publish(symbol: symbol, value: RuntimeValue): void {
    Object.defineProperty(globalThis, symbol, { value, configurable: true });
  }

  const record = (id: string, extra: RuntimeRecord = {}) => ({
    id,
    type: "general",
    description: "d",
    status: "running",
    toolUses: 0,
    startedAt: 1,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    ...extra,
  });
  const registry = (records: RuntimeRecord[], overrides: { stop?: RuntimeValue } = {}) => ({
    getAllRecords: () => records,
    stop: () => true,
    isChildSessionContext: () => false,
    isChildSessionId: () => false,
    ...overrides,
  });

  it("a registry missing a function member is unavailable; a complete one is available", () => {
    publish(SUBAGENT_REGISTRY_SYMBOL, registry([], { stop: "not a function" }));
    assert.equal(createProcessSources().subagents("root", () => true).available, false);
    publish(SUBAGENT_REGISTRY_SYMBOL, registry([]));
    assert.equal(createProcessSources().subagents("root", () => true).available, true);
  });

  it("records are open: unknown keys pass; a missing required field or wrong type is skipped", () => {
    publish(
      SUBAGENT_REGISTRY_SYMBOL,
      registry([
        record("ok", { unknownKey: { nested: true } }),
        record("optional-wrong", { completedAt: "later" }),
        { ...record("missing"), lifetimeUsage: undefined },
        record("ok-optional", { completedAt: 5, spawnModel: { provider: "p", id: "m", extra: 1 } }),
      ]),
    );
    const ids = createProcessSources()
      .subagents("root", () => true)
      .records()
      .map((entry) => entry.id);
    assert.deepEqual(ids, ["ok", "ok-optional"]);
  });

  it("shell list results are open; entries missing a field make the list empty", () => {
    const shell = (overrides: RuntimeRecord = {}) => ({
      shellId: "s1",
      ownerId: "root",
      command: "echo",
      cwd: "/",
      state: "running",
      startedAt: 1,
      ...overrides,
    });
    const manager = (listed: RuntimeRecord) => ({
      list: () => listed,
      read: () => ({ stdout: { endOffset: 1 }, stderr: { endOffset: 2, extra: true } }),
      stop: () => undefined,
      toolCallIdOf: () => null,
    });
    publish(SHELL_MANAGER_SYMBOL, manager({ shells: [shell({ extra: 1 })], more: true }));
    const source = createProcessSources().shells("root");
    assert.equal(source.shells().length, 1);
    assert.equal(source.bytes("s1"), 3);
    publish(SHELL_MANAGER_SYMBOL, manager({ shells: [shell({ command: undefined })] }));
    assert.deepEqual(createProcessSources().shells("root").shells(), []);
  });
});

describe("usage-limit contract validators keep open objects", () => {
  it("accepts unknown keys, rejects wrong types and missing required fields", () => {
    const pending = {
      recoveryId: "r",
      modelId: "m",
      provider: "p",
      accountId: "a",
      attempts: 1,
    };
    assert.deepEqual(parseUsageLimitPendingEntry({ ...pending, future: true }), {
      ...pending,
      future: true,
    });
    assert.equal(parseUsageLimitPendingEntry({ ...pending, attempts: "1" }), undefined);
    assert.equal(parseUsageLimitPendingEntry({ ...pending, recoveryId: undefined }), undefined);
    assert.equal(parseUsageLimitPendingEntry(null), undefined);
    const limit = { provider: "p", accountId: "a", kind: "quota", status: "reported" };
    assert.deepEqual(parseSubagentUsageLimit(limit), limit);
    assert.equal(parseSubagentUsageLimit({ ...limit, kind: "other" }), undefined);
  });
});

describe("native context window record", () => {
  it("requires positive integers on both fields; extra keys are tolerated", () => {
    const model = (record: RuntimeRecord, contextWindow = 100) =>
      Object.defineProperty({ contextWindow }, NATIVE_CONTEXT_WINDOW_KEY, {
        value: record,
        enumerable: true,
      });
    assert.equal(readNativeContextWindow(model({ native: 200, applied: 100, extra: 1 })), 200);
    assert.equal(readNativeContextWindow(model({ native: 200.5, applied: 100 })), undefined);
    assert.equal(readNativeContextWindow(model({ native: 0, applied: 100 })), undefined);
    assert.equal(readNativeContextWindow(model({ native: 200 })), undefined);
  });
});
