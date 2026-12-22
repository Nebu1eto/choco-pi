import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compile, obj, str } from "@earendil-works/pi-schema";
import runtimeModelPrompt from "../profile/extensions/runtime-model-prompt.ts";
import {
  composeModelGuidancePrompt,
  MODEL_GUIDANCE_START,
  parseModelGuidance,
} from "../profile/extensions/lib/model-guidance.ts";
import { loadFixtureExtension, makeExtensionContext, testModel } from "./helpers/host-fixtures.ts";

const guidanceSource = readFileSync(
  new URL("../profile/model-guidance.md", import.meta.url),
  "utf8",
);
const parsedGuidance = parseModelGuidance(guidanceSource);
if (!parsedGuidance) throw new Error("profile/model-guidance.md must parse");
const guidance = parsedGuidance;
const modelBodies = [...new Set(guidance.models.values())];

const [first, second] = [...guidance.models.entries()]
  .filter(([, body], index, entries) => entries.findIndex(([, other]) => other === body) === index)
  .map(([key]) => {
    const separator = key.indexOf("/");
    return { provider: key.slice(0, separator), id: key.slice(separator + 1) };
  });
assert.ok(first && second, "the guidance file configures at least two distinct sections");
const keyOf = (model: { provider: string; id: string }) => model.provider + "/" + model.id;

const BeforeAgentStartResult = compile(obj({ systemPrompt: str() }, { open: true }));

const extension = await loadFixtureExtension(runtimeModelPrompt);
const [beforeAgentStart] = extension.handlers("before_agent_start");
assert.ok(beforeAgentStart, "the extension registers a before_agent_start hook");

function runtimeResult(systemPrompt: string, model?: { provider: string; id: string }): string {
  const ctx = makeExtensionContext({
    model: model ? testModel(model.provider, model.id) : undefined,
  });
  const result: unknown = beforeAgentStart(
    { type: "before_agent_start", prompt: "test", systemPrompt },
    ctx,
  );
  assert.ok(BeforeAgentStartResult.check(result), "the hook returns a system prompt synchronously");
  return result.systemPrompt;
}

function assertOnlySection(prompt: string, expected: string | undefined): void {
  assert.ok(prompt.includes(guidance.shared), "shared guidance is always present");
  for (const body of modelBodies) {
    assert.equal(prompt.includes(body), body === expected);
  }
}

test("production hook injects exactly the configured section for every routed model", () => {
  for (const [key, body] of guidance.models) {
    const separator = key.indexOf("/");
    const model = { provider: key.slice(0, separator), id: key.slice(separator + 1) };
    const prompt = runtimeResult("Base {{PI_CURRENT_MODEL}}", model);
    assertOnlySection(prompt, body);
    assert.ok(prompt.includes("Current model: " + JSON.stringify(key)), key);
  }
});

test("unrouted and provider-mismatched models receive shared guidance only", () => {
  for (const model of [
    { provider: "future", id: "unknown" },
    { provider: "future", id: first.id },
  ]) {
    assertOnlySection(runtimeResult("Base", model), undefined);
  }
});

test("repeated injection and model switches replace the owned region", () => {
  const foreign = "<foreign_prompt>keep me</foreign_prompt>";
  const initial = runtimeResult(foreign, first);
  assert.equal(runtimeResult(initial, first), initial);

  const switched = runtimeResult(initial, second);
  assert.equal(switched.split(MODEL_GUIDANCE_START).length - 1, 1);
  assertOnlySection(switched, guidance.models.get(keyOf(second)));
  assert.ok(!switched.includes(JSON.stringify(keyOf(first))));
  assert.ok(switched.includes(foreign));
});

test("real SYSTEM composition replaces model identity across switches", () => {
  const systemPrompt = readFileSync(new URL("../profile/SYSTEM.md", import.meta.url), "utf8");
  const switched = runtimeResult(runtimeResult(systemPrompt, first), second);
  assert.equal(switched.split(MODEL_GUIDANCE_START).length - 1, 1);
  assert.ok(switched.includes("Current model: " + JSON.stringify(keyOf(second))));
  assert.ok(!switched.includes(JSON.stringify(keyOf(first))));
});

test("legacy real SYSTEM identity is safely replaced", () => {
  const systemPrompt = readFileSync(new URL("../profile/SYSTEM.md", import.meta.url), "utf8");
  const legacySystem = systemPrompt.replace("{{PI_CURRENT_MODEL}}", JSON.stringify(keyOf(first)));
  const prompt = runtimeResult(legacySystem, second);
  assert.ok(!prompt.includes(JSON.stringify(keyOf(first))));
  assert.ok(prompt.includes("Current model: " + JSON.stringify(keyOf(second))));
});

test("legacy appended harness runtime identity is safely replaced", () => {
  const legacy = [
    "Foreign before",
    "<runtime_environment>",
    "Harness: choco-pi",
    "Current model: " + JSON.stringify(keyOf(first)),
    "</runtime_environment>",
    "Foreign after",
  ].join("\n");
  const prompt = runtimeResult(legacy, second);
  assert.ok(!prompt.includes(JSON.stringify(keyOf(first))));
  assert.ok(prompt.includes("Foreign before\nForeign after"));
});

test("absent model removes inherited advice without assigning another section", () => {
  const prompt = runtimeResult(runtimeResult("Base {{PI_CURRENT_MODEL}}", first));
  assert.ok(prompt.includes('Current model: "unknown"'));
  assertOnlySection(prompt, undefined);
  assert.ok(!prompt.includes(JSON.stringify(keyOf(first))));
});

test("malformed, missing, and oversized guidance fail neutral without stale advice", () => {
  const inherited = composeModelGuidancePrompt("Base", first, guidance);
  assert.equal(parseModelGuidance("not marked guidance"), undefined);
  assert.equal(parseModelGuidance("x".repeat(65_537)), undefined);
  const prompt = composeModelGuidancePrompt(
    inherited,
    { provider: "future", id: "unknown" },
    undefined,
  );
  assert.ok(prompt.includes('Current model: "future/unknown"'));
  assert.ok(!prompt.includes("<active_model_guidance>"));
  for (const body of modelBodies) assert.ok(!prompt.includes(body));
});

test("model identity is bounded and XML/JSON safe", () => {
  const prompt = runtimeResult("Base", {
    provider: '<provider&"',
    id: ">\u2028" + "x".repeat(600),
  });
  assert.doesNotMatch(prompt, /<provider/);
  assert.match(prompt, /&lt;provider&amp;\\"/);
  assert.match(prompt, /\\u2028/);
  assert.ok(prompt.length < 1_500);
});

test("mixed-case model IDs such as Kimi K3.1 Pro receive their exact guidance section", () => {
  const kimiKey = "synthetic/hf:moonshotai/Kimi-K3.1-Pro";
  const expected = guidance.models.get(kimiKey);
  assert.ok(expected, "Kimi K3.1 Pro guidance section must parse");
  const prompt = runtimeResult("Base {{PI_CURRENT_MODEL}}", {
    provider: "synthetic",
    id: "hf:moonshotai/Kimi-K3.1-Pro",
  });
  assertOnlySection(prompt, expected);
  assert.ok(prompt.includes("Current model: " + JSON.stringify(kimiKey)));
});

test("Claude 5.6 models get their own guidance without inheriting 5.5 or cross-family advice", () => {
  const opus = guidance.models.get("anthropic/claude-opus-5-6");
  assert.ok(opus, "Opus 5.6 guidance section must parse");
  assert.match(opus, /^Opus 5\.6: when the user fixes the reply format/u);
  assert.notEqual(opus, guidance.models.get("anthropic/claude-opus-5-5"));
  assertOnlySection(
    runtimeResult("Base {{PI_CURRENT_MODEL}}", { provider: "anthropic", id: "claude-opus-5-6" }),
    opus,
  );
  assert.equal(guidance.models.has("anthropic/claude-sonnet-5-6"), false);
  const sonnet = runtimeResult("Base {{PI_CURRENT_MODEL}}", {
    provider: "anthropic",
    id: "claude-sonnet-5-6",
  });
  assertOnlySection(sonnet, undefined);
  assert.ok(sonnet.includes('Current model: "anthropic/claude-sonnet-5-6"'));
});

test("google-ai-ultra Gemini 4 models receive the same section as their google counterparts", () => {
  for (const name of ["carbon", "neon", "hydrogen"]) {
    const expected = guidance.models.get("google/gemini-4-" + name);
    assert.ok(expected, name + " guidance section must parse");
    const prompt = runtimeResult("Base {{PI_CURRENT_MODEL}}", {
      provider: "google-ai-ultra",
      id: "gemini-4-" + name,
    });
    assertOnlySection(prompt, expected);
    assert.equal(guidance.models.get("google-ai-ultra/gemini-4-" + name), expected);
  }
  const hydrogenSection = guidance.models.get("google/gemini-4-hydrogen");
  for (const provider of ["google", "google-ai-ultra"]) {
    const prompt = runtimeResult("Base {{PI_CURRENT_MODEL}}", { provider, id: "gemini-helium" });
    assertOnlySection(prompt, hydrogenSection);
    assert.equal(guidance.models.get(`${provider}/gemini-helium`), hydrogenSection);
  }
  assertOnlySection(
    runtimeResult("Base", { provider: "google-ai-ultra", id: "gemini-3.5-flash-lite" }),
    undefined,
  );
});
