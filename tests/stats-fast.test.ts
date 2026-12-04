import assert from "node:assert/strict";
import test from "node:test";
import {
  baseModelId,
  fastFromPrice,
  fastStateOf,
  isKnownFreeModel,
  listOutputRate,
  type ModelPrices,
  type PriceLookup,
} from "../profile/extensions/lib/stats/fast.ts";
import type { CallRecord } from "../profile/extensions/lib/stats/records.ts";

const ASTRA: ModelPrices = {
  input: 10,
  output: 50,
  cacheRead: 1,
  cacheWrite: 12.5,
  tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
};
const GROK: ModelPrices = {
  input: 2,
  output: 6,
  cacheRead: 0.5,
  cacheWrite: 0,
  tiers: [{ inputTokensAbove: 200_000, input: 4, output: 12, cacheRead: 1, cacheWrite: 0 }],
};
function lookup(provider: string, model: string): ModelPrices | undefined {
  if (provider === "openai-codex" && model === "gpt-6-astra") return ASTRA;
  if (provider === "xai" && model === "grok-4.7") return GROK;
  return undefined;
}

function call(overrides: Partial<CallRecord>, outputRatePerMtok: number): CallRecord {
  const output = 1000;
  return {
    key: "k",
    sessionId: "s",
    file: "/s.jsonl",
    cwd: "/w",
    at: 0,
    kind: "assistant",
    provider: "openai-codex",
    model: "gpt-6-astra",
    tokens: { input: 100, output, cacheRead: 0, cacheWrite: 0 },
    cost: {
      input: 0,
      output: (output * outputRatePerMtok) / 1e6,
      cacheRead: 0,
      cacheWrite: 0,
      total: 1,
    },
    durationMs: 1000,
    ttftMs: undefined,
    stopReason: "stop",
    responseModel: undefined,
    fastRequested: undefined,
    feature: "conversation",
    nestedCalls: [],
    isSubagent: false,
    failed: false,
    ...overrides,
  };
}

test("the recorded output rate against the list rate tells Fast from standard, tier-aware", () => {
  assert.equal(fastFromPrice(call({}, 100), ASTRA), "on", "twice the list rate is Fast");
  assert.equal(fastFromPrice(call({}, 50), ASTRA), "off", "the list rate is standard");
  const longContext = { input: 300_000, output: 1000, cacheRead: 0, cacheWrite: 0 };
  assert.equal(
    listOutputRate(ASTRA, call({ tokens: longContext }, 0)),
    75,
    "above the tier threshold the tier rate applies",
  );
  assert.equal(
    fastFromPrice(call({ tokens: longContext }, 75), ASTRA),
    "off",
    "tier pricing alone is not Fast",
  );
  assert.equal(
    fastFromPrice(call({ tokens: longContext }, 150), ASTRA),
    "on",
    "tier pricing doubled is Fast",
  );
  assert.equal(
    fastFromPrice(call({}, 125), ASTRA),
    "on",
    "a 2.5x multiple (gpt-5.5 priority) is Fast",
  );
  assert.equal(
    fastFromPrice(call({}, 85), ASTRA),
    undefined,
    "a rate between the bands is no evidence",
  );
  assert.equal(
    fastFromPrice(
      call({ tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } }, 100),
      ASTRA,
    ),
    undefined,
    "no output tokens, no evidence",
  );
  assert.equal(
    fastFromPrice(call({}, 100), undefined),
    undefined,
    "an unpriced model gives no evidence",
  );
});

test("fastStateOf: price evidence first, then the requested state", () => {
  assert.equal(
    fastStateOf(call({ fastRequested: false }, 100), lookup),
    "on",
    "price beats a stale requested state",
  );
  assert.equal(
    fastStateOf(call({ fastRequested: true }, 50), lookup),
    "off",
    "requested but priced at list was not applied",
  );
  assert.equal(
    fastStateOf(call({ model: "gpt-daybreak-blue-latest", fastRequested: true }, 0), lookup),
    "unknown",
    "requested without price evidence stays unknown",
  );
  assert.equal(
    fastStateOf(call({ model: "gpt-daybreak-blue-latest", fastRequested: false }, 0), lookup),
    "off",
    "not requested cannot have been applied",
  );
  assert.equal(
    fastStateOf(call({ model: "gpt-daybreak-blue-latest" }, 0), lookup),
    "unknown",
    "no entry in the log stays unknown",
  );
});

test("fastStateOf: the xAI variant id and tier-aware price decide, and Anthropic never splits", () => {
  assert.equal(
    fastStateOf(call({ provider: "xai", model: "grok-4.7-build-fast" }, 12), lookup),
    "on",
  );
  assert.equal(
    fastStateOf(
      call({ provider: "xai", model: "grok-4.7", responseModel: "grok-4.7-build-fast" }, 12),
      lookup,
    ),
    "on",
  );
  const tierGrok = { input: 250_000, output: 1000, cacheRead: 0, cacheWrite: 0 };
  assert.equal(
    fastStateOf(call({ provider: "xai", model: "grok-4.7", tokens: tierGrok }, 12), lookup),
    "off",
    "a long-context grok call at the tier rate is standard",
  );
  assert.equal(
    fastStateOf(call({ provider: "xai", model: "grok-4.7", tokens: tierGrok }, 24), lookup),
    "on",
  );
  assert.equal(
    fastStateOf(
      call({ provider: "anthropic", model: "claude-opus-5-5", fastRequested: true }, 100),
      lookup,
    ),
    undefined,
    "Anthropic never splits",
  );
});

test("baseModelId strips Fast variant markers, and a synthetic fast: id reads as Fast", () => {
  assert.equal(baseModelId("grok-4.7-build-fast"), "grok-4.7");
  assert.equal(baseModelId("fast:hf:moonshotai/Kimi-K3.1-Pro"), "hf:moonshotai/Kimi-K3.1-Pro");
  assert.equal(baseModelId("fast:syn:large:text"), "syn:large:text");
  assert.equal(baseModelId("gpt-6-astra"), "gpt-6-astra");
  assert.equal(
    fastStateOf(call({ provider: "synthetic", model: "fast:syn:large:text" }, 0), lookup),
    "on",
  );
  assert.equal(
    fastStateOf(
      call(
        {
          provider: "synthetic",
          model: "hf:moonshotai/Kimi-K3.1-Pro",
          responseModel: "fast:hf:moonshotai/Kimi-K3.1-Pro",
        },
        0,
      ),
      lookup,
    ),
    "on",
  );
  assert.equal(
    fastStateOf(
      call({ provider: "synthetic", model: "syn:large:text", fastRequested: false }, 0),
      lookup,
    ),
    "off",
  );
});

test("Synthetic Fast follows the requested state at list price, and free infinite: models carry no tag", () => {
  const synLookup: PriceLookup = (provider, model) =>
    provider === "synthetic" && model === "hf:zai-org/GLM-4.7-Flash"
      ? { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 }
      : undefined;
  assert.equal(
    fastStateOf(
      call(
        {
          provider: "synthetic",
          model: "hf:zai-org/GLM-4.7-Flash",
          responseModel: "zai-org/GLM-4.7-Flash",
          fastRequested: true,
        },
        0.5,
      ),
      synLookup,
    ),
    "on",
    "Synthetic Fast does not double dollar cost, so list-priced turns with fastRequested=true stay on",
  );
  assert.equal(
    fastStateOf(
      call({ provider: "synthetic", model: "hf:zai-org/GLM-4.7-Flash", fastRequested: false }, 0.5),
      synLookup,
    ),
    "off",
  );
  assert.equal(
    fastStateOf(
      call(
        { provider: "synthetic", model: "hf:zai-org/GLM-4.7-Flash", fastRequested: undefined },
        0.5,
      ),
      synLookup,
    ),
    "unknown",
  );
  assert.equal(
    fastStateOf(
      call({ provider: "synthetic", model: "infinite:small:vision", fastRequested: true }, 0),
      synLookup,
    ),
    undefined,
    "infinite: models are mutually exclusive with Synthetic Fast and carry no Fast tag",
  );
  assert.equal(isKnownFreeModel("synthetic", "infinite:small:vision"), true);
  assert.equal(isKnownFreeModel("synthetic", "hf:zai-org/GLM-4.7-Flash"), false);
});
