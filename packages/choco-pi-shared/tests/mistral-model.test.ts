import assert from "node:assert/strict";
import test from "node:test";
import { isMistralTarget, MISTRAL_TARGETS, type MistralFeature } from "../src/mistral-model.ts";

const FEATURES: MistralFeature[] = ["overflow", "tool_hints", "turn_limit"];
const expected = {
  "mistral-large-latest": ["overflow"],
  "mistral-large-4": ["overflow"],
  "mistral-medium-latest": FEATURES,
  "mistral-medium-2604": FEATURES,
  "magistral-medium-latest": FEATURES,
  "mistral-small-latest": FEATURES,
  "mistral-small-2603": FEATURES,
} satisfies Record<string, readonly MistralFeature[]>;

test("each evaluated Mistral ID matches exactly its features", () => {
  for (const [id, features] of Object.entries(expected)) {
    for (const feature of FEATURES) {
      assert.equal(
        isMistralTarget({ provider: "mistral", id }, feature),
        new Set<MistralFeature>(features).has(feature),
        id + " " + feature,
      );
    }
  }
  const listed = new Set(FEATURES.flatMap((feature) => [...MISTRAL_TARGETS[feature]]));
  assert.deepEqual([...listed].sort(), Object.keys(expected).sort());
});

test("unevaluated Mistral models, other providers, and malformed refs fail closed", () => {
  const rejected = [
    { provider: "mistral", id: "codestral-latest" },
    { provider: "mistral", id: "devstral-latest" },
    { provider: "mistral", id: "mistral-large-2512" },
    { provider: "mistral", id: "ministral-8b-latest" },
    { provider: "mistral", id: "voxtral-small-latest" },
    { provider: "mistral", id: "MISTRAL-MEDIUM-LATEST" },
    { provider: "synthetic", id: "mistral-medium-latest" },
    { provider: "my-proxy", id: "mistral-small-latest" },
    { provider: "Mistral", id: "mistral-small-latest" },
    { id: "mistral-small-latest" },
    { provider: "mistral" },
  ];
  for (const model of [...rejected, undefined, null]) {
    for (const feature of FEATURES) {
      assert.equal(isMistralTarget(model, feature), false, JSON.stringify(model) + " " + feature);
    }
  }
});
