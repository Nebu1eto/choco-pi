import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import cacheProbe from "../profile/extensions/cache-probe.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compile, num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  loadFixtureExtension,
  makeExtensionContext,
  makeReadonlySessionManager,
  testModel,
} from "./helpers/host-fixtures.ts";
import { parseJsonValue } from "@choco-pi/shared/json";
import { globalPropertyValue, hasFunctions } from "./helpers/runtime-load.ts";
import { assertValid } from "./helpers/schema-assert.ts";
import {
  cachePayloadMetadata,
  cacheProbeLogPath,
  createRequestLinker,
  cacheableSegments,
  canonicalJson,
  changedSystemRegions,
  diffCacheableSegments,
  providerPrefixMetricsFromPayload,
  prefixAttribution,
  systemRegionHashes,
  systemText,
  toolNamesHash,
} from "../profile/extensions/cache-probe.ts";

const probeRecordSchema = obj(
  {
    type: str(),
    linkStatus: opt(str()),
    continuation: opt(str()),
    sentInputItemCount: opt(num()),
    probeInstance: opt(str()),
    requestId: opt(num()),
  },
  { open: true },
);

const probeRecordValidator = compile(probeRecordSchema);

const probeInstanceValidator = compile(obj({ probeInstance: str() }, { open: true }));

function parseProbeRecord(line: string): Static<typeof probeRecordSchema> {
  return assertValid(probeRecordValidator, parseJsonValue(line), "cache-probe record");
}

function probeContext(provider: string, modelId: string, sessionId: string): ExtensionContext {
  return makeExtensionContext({
    model: testModel(provider, modelId),
    sessionManager: makeReadonlySessionManager({ getSessionId: () => sessionId }),
  });
}

function transportProbeRegistry<Name extends string>(
  methods: readonly Name[],
): Record<Name, (...args: RuntimeValue[]) => RuntimeValue> {
  const registry = globalPropertyValue(Symbol.for("choco-pi.transport-probe"));
  assert.ok(hasFunctions(registry, methods), "the transport probe registry is published");
  return registry;
}

function isolateHome(home: string): () => void {
  const keys = ["HOME", "PI_CODING_AGENT_DIR", "CHOCO_PI_STANDALONE", "CHOCO_PI_HOME"] as const;
  const previous = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) delete process.env[key];
  process.env.HOME = home;
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test("probe logs live under CHOCO_PI_HOME in standalone mode and ~/.pi in legacy mode", () => {
  const now = new Date("2026-01-02T03:04:05Z");
  assert.equal(
    cacheProbeLogPath(now, { CHOCO_PI_STANDALONE: "1", CHOCO_PI_HOME: "/choco" }, "/home/user"),
    path.join("/choco", "agent", "cache-probe", "2026-01-02.jsonl"),
  );
  assert.equal(
    cacheProbeLogPath(now, {}, "/home/user"),
    path.join("/home/user", ".pi", "agent", "cache-probe", "2026-01-02.jsonl"),
  );
  assert.equal(
    cacheProbeLogPath(now, { PI_CODING_AGENT_DIR: "/agent" }, "/home/user"),
    path.join("/agent", "cache-probe", "2026-01-02.jsonl"),
  );
});

test("canonicalJson is stable across object key order", () => {
  assert.equal(
    canonicalJson({ b: [2, { z: true, a: null }], a: "value" }),
    canonicalJson({ a: "value", b: [2, { a: null, z: true }] }),
  );
});

test("Anthropic cacheableSegments stops at the last explicit cache breakpoint", () => {
  const snapshot = cacheableSegments({
    system: [{ type: "text", text: "system" }],
    tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "first", cache_control: { type: "ephemeral" } }],
      },
      { role: "assistant", content: [{ type: "text", text: "cached history" }] },
      { role: "user", content: [{ type: "text", text: "latest" }] },
    ],
  });

  assert.deepEqual(
    snapshot.segments.map((segment) => segment.kind),
    ["system", "tools", "message"],
  );
  assert.deepEqual(snapshot.toolNames, ["read"]);
});

test("Anthropic breakpoints bound system, tools, and messages as one ordered prefix", () => {
  const snapshot = cacheableSegments(
    {
      provider: "anthropic",
      system: [
        { type: "text", text: "cached", cache_control: { type: "ephemeral" } },
        { type: "text", text: "not cached" },
      ],
      tools: [{ name: "read", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: "latest" }],
    },
    "anthropic",
  );

  assert.deepEqual(
    snapshot.segments.map((segment) => segment.kind),
    ["system"],
  );
});

test("diffCacheableSegments identifies tool changes and segment growth", () => {
  const previous = cacheableSegments(
    {
      system: "system",
      tools: [{ name: "read", description: "Read", input_schema: { type: "object" } }],
    },
    "openai",
  );
  const changedTools = cacheableSegments(
    {
      system: "system",
      tools: [{ name: "grep", description: "Search", input_schema: { type: "object" } }],
    },
    "openai",
  );
  const grownMessages = cacheableSegments(
    {
      system: "system",
      tools: [{ name: "read", description: "Read", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "cached", cache_control: {} }] }],
    },
    "openai",
  );

  assert.deepEqual(diffCacheableSegments(previous.segments, changedTools.segments), {
    firstDivergence: 1,
    divergedKind: "tools",
    segmentsAdded: 0,
    segmentsRemoved: 0,
  });
  assert.deepEqual(diffCacheableSegments(previous.segments, grownMessages.segments), {
    firstDivergence: 2,
    divergedKind: "message",
    segmentsAdded: 1,
    segmentsRemoved: 0,
  });
});

const SYSTEM = [
  "<runtime_environment>",
  'Current model: "anthropic/claude-opus-5"',
  "</runtime_environment>",
  "Base rules and project context files.",
  "<choco_pi_writing_policy>",
  "Be concise.",
  "</choco_pi_writing_policy>",
].join("\n");

test("systemText reads the prompt from a string or a block array", () => {
  assert.equal(systemText({ system: "plain" }), "plain");
  assert.equal(
    systemText({
      system: [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ],
    }),
    "first\nsecond",
  );
  assert.equal(systemText({}), "");
  assert.equal(systemText({ instructions: "codex instructions" }), "codex instructions");
});

test("Codex Responses instructions and tools contribute provider prefix metrics", () => {
  const payload = {
    instructions: "x".repeat(40),
    tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
    input: [{ role: "user", content: "hello" }],
  };

  const metrics = providerPrefixMetricsFromPayload(payload);
  const snapshot = cacheableSegments(payload);

  assert.equal(metrics.systemTokens, 10);
  assert.equal(metrics.toolCount, 1);
  assert.ok(metrics.toolsTokens > 0);
  assert.deepEqual(
    snapshot.segments.map((segment) => segment.kind),
    ["system", "tools", "message"],
  );
});

test("OpenAI Responses fingerprints the complete append-only input history", () => {
  const before = cacheableSegments(
    {
      provider: "openai",
      instructions: "system",
      input: [
        { role: "user", content: "first" },
        { role: "assistant", content: "second" },
      ],
    },
    "openai",
  );
  const after = cacheableSegments(
    {
      provider: "openai",
      instructions: "system",
      input: [
        { role: "user", content: "first" },
        { role: "assistant", content: "second" },
        { role: "user", content: "third" },
      ],
    },
    "openai",
  );

  assert.deepEqual(
    before.segments.map((segment) => segment.kind),
    ["system", "message", "message"],
  );
  assert.deepEqual(diffCacheableSegments(before.segments, after.segments), {
    firstDivergence: 3,
    divergedKind: "message",
    segmentsAdded: 1,
    segmentsRemoved: 0,
  });
});

test("OpenAI Chat system messages and nested tools contribute provider prefix metrics", () => {
  const systemPrompt = "x".repeat(40);
  const functionDefinition = {
    name: "read",
    description: "Read a file",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  };
  const payload = {
    messages: [
      { role: "developer", content: systemPrompt },
      { role: "user", content: "hello" },
      { role: "system", tools: [{ type: "function", function: functionDefinition }] },
    ],
    tools: [{ type: "function", function: functionDefinition }],
  };

  const metrics = providerPrefixMetricsFromPayload(payload);
  const flatMetrics = providerPrefixMetricsFromPayload({
    tools: [functionDefinition],
  });
  const snapshot = cacheableSegments(payload);

  assert.equal(systemText(payload), systemPrompt);
  assert.equal(metrics.systemTokens, 10);
  assert.equal(metrics.toolCount, 1);
  assert.equal(metrics.toolsTokens, flatMetrics.toolsTokens);
  assert.deepEqual(snapshot.toolNames, ["read"]);
  assert.deepEqual(
    snapshot.segments.map((segment) => segment.kind),
    ["tools", "system", "message", "system"],
  );
});

test("OpenAI Chat fingerprints all history and nested tool definitions", () => {
  const payload = {
    provider: "openai",
    messages: [
      { role: "system", content: "system" },
      { role: "developer", content: [{ type: "text", text: "developer" }] },
      { role: "user", content: "question" },
      { role: "assistant", content: "answer" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Lookup",
          parameters: {
            type: "object",
            properties: { query: { type: "string", enum: ["a", "b"] } },
          },
        },
      },
    ],
  };
  const snapshot = cacheableSegments(payload, "openai");

  assert.deepEqual(
    snapshot.segments.map((segment) => segment.kind),
    ["tools", "system", "system", "message", "message"],
  );
  assert.deepEqual(snapshot.toolNames, ["lookup"]);

  const changedNestedTool = cacheableSegments(
    {
      ...payload,
      tools: [{ ...payload.tools[0], function: { ...payload.tools[0].function, strict: true } }],
    },
    "openai",
  );
  assert.equal(
    diffCacheableSegments(snapshot.segments, changedNestedTool.segments).divergedKind,
    "tools",
  );
});

const ATTRIBUTION_PAYLOAD = {
  provider: "openai",
  model: "gpt-5",
  instructions: SYSTEM,
  tools: [{ name: "read", parameters: { type: "object" } }],
  input: [{ role: "user", content: "hello" }],
};

function attributeSameModelChange(
  change: Partial<typeof ATTRIBUTION_PAYLOAD>,
  currentRegions = systemRegionHashes(SYSTEM),
) {
  return prefixAttribution({
    previous: cacheableSegments(ATTRIBUTION_PAYLOAD, "openai").segments,
    current: cacheableSegments({ ...ATTRIBUTION_PAYLOAD, ...change }, "openai").segments,
    previousRegions: systemRegionHashes(SYSTEM),
    currentRegions,
    previousModel: "gpt-5",
    currentModel: "gpt-5",
  });
}

test("prefix attribution distinguishes initial, model, system, tool, and message changes", () => {
  const base = cacheableSegments(ATTRIBUTION_PAYLOAD, "openai");
  const regions = systemRegionHashes(SYSTEM);
  assert.deepEqual(
    prefixAttribution({
      previous: undefined,
      current: base.segments,
      previousRegions: undefined,
      currentRegions: regions,
      previousModel: undefined,
      currentModel: "gpt-5",
    }),
    {
      firstDivergence: null,
      divergedKind: null,
      segmentsAdded: 0,
      segmentsRemoved: 0,
      state: "initial",
      systemRegions: [],
      modelChanged: false,
    },
  );

  const changedSystemText = SYSTEM.replace("Be concise.", "Be precise.");
  const systemChange = attributeSameModelChange(
    { instructions: changedSystemText },
    systemRegionHashes(changedSystemText),
  );
  assert.equal(systemChange.state, "restart");
  assert.equal(systemChange.divergedKind, "system");
  assert.deepEqual(systemChange.systemRegions, ["writing-policy"]);

  assert.equal(
    attributeSameModelChange({ tools: [{ name: "search", parameters: { type: "object" } }] })
      .divergedKind,
    "tools",
  );
  assert.equal(
    attributeSameModelChange({ input: [{ role: "user", content: "changed" }] }).divergedKind,
    "message",
  );

  const modelRestart = prefixAttribution({
    previous: undefined,
    current: base.segments,
    previousRegions: undefined,
    currentRegions: regions,
    previousModel: "gpt-5",
    currentModel: "gpt-6",
  });
  assert.equal(modelRestart.state, "restart");
  assert.equal(modelRestart.modelChanged, true);
});

test("cache metadata hashes and bounds cache keys and validates retention without raw values", () => {
  const secret = "secret-cache-key";
  const metadata = cachePayloadMetadata({
    prompt_cache_key: secret,
    prompt_cache_retention: "24h",
    input: [{ role: "user", content: "raw prompt" }],
    credentials: "never-record-this",
  });
  assert.equal(metadata.promptCacheKeyPresent, true);
  assert.match(metadata.promptCacheKeyHash ?? "", /^[a-f0-9]{64}$/);
  assert.equal(metadata.promptCacheKeyTruncated, false);
  assert.equal(metadata.promptCacheRetention, "24h");
  assert.equal(metadata.promptCacheRetentionValid, true);
  assert.doesNotMatch(JSON.stringify(metadata), /secret-cache-key|raw prompt|never-record-this/);

  const invalid = cachePayloadMetadata({ prompt_cache_retention: "credential-like-value" });
  assert.deepEqual(invalid, {
    promptCacheKeyPresent: false,
    promptCacheRetentionPresent: true,
    promptCacheRetentionValid: false,
  });

  const longKey = "x".repeat(1_024);
  const cappedA = cachePayloadMetadata({ prompt_cache_key: `${longKey}A` });
  const cappedB = cachePayloadMetadata({ prompt_cache_key: `${longKey}B` });
  assert.equal(cappedA.promptCacheKeyHash, cappedB.promptCacheKeyHash);
  assert.equal(cappedA.promptCacheKeyTruncated, true);
});

test("request linker is deterministic and refuses ambiguous overlap linkage", () => {
  const linker = createRequestLinker();
  assert.deepEqual(linker.begin("a"), { requestId: 1, overlap: false });
  assert.deepEqual(linker.begin("b"), { requestId: 2, overlap: false });
  assert.deepEqual(linker.finish("a"), { requestId: 1, note: null, linkStatus: "linked" });
  assert.deepEqual(linker.finish("missing"), {
    note: "unmatched-assistant-message",
    linkStatus: "unmatched",
  });

  assert.deepEqual(linker.begin("b"), { requestId: 3, overlap: true });
  assert.deepEqual(linker.finish("b"), {
    note: "overlapping-requests-unlinked",
    linkStatus: "ambiguous",
  });
  assert.deepEqual(linker.finish("b"), {
    note: "overlapping-requests-unlinked",
    linkStatus: "ambiguous",
  });
});

test("tool name hashes preserve ordered active-tool identity", () => {
  assert.equal(toolNamesHash(["exec", "read"]), toolNamesHash(["exec", "read"]));
  assert.notEqual(toolNamesHash(["exec", "read"]), toolNamesHash(["read", "exec"]));
  assert.match(toolNamesHash([]), /^[a-f0-9]{40}$/);
});

test("transport observations stay bounded and the newest links to later usage", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cache-probe-transport-"));
  const restoreEnv = isolateHome(home);
  try {
    const fixture = await loadFixtureExtension(cacheProbe);
    const ctx = probeContext("openai-codex", "gpt-5", "transport-stream");
    await fixture.handler("before_provider_request")(
      {
        payload: {
          provider: "openai-codex",
          model: "gpt-5",
          instructions: "system",
          input: [{ role: "user", content: "hello" }],
          tools: [{ name: "exec" }],
        },
      },
      ctx,
    );
    const registry = transportProbeRegistry(["publish", "pendingCount"]);
    for (let requestId = 1; requestId <= 64; requestId += 1) {
      registry.publish({
        requestId,
        stream: `abandoned-${requestId}`,
        ts: new Date().toISOString(),
        provider: "openai-codex",
        model: "gpt-5",
        continuation: "full",
        previousResponseId: false,
        fullInputItemCount: 2,
        sentInputItemCount: 2,
      });
    }
    registry.publish({
      stream: "transport-stream",
      ts: new Date().toISOString(),
      provider: "openai-codex",
      model: "gpt-5",
      continuation: "delta",
      previousResponseId: true,
      fullInputItemCount: 4,
      sentInputItemCount: 1,
    });
    assert.equal(registry.pendingCount(), 64);
    await fixture.handler("message_end")(
      {
        message: {
          role: "assistant",
          provider: "openai-codex",
          model: "gpt-5",
          usage: { cacheRead: 9 },
        },
      },
      ctx,
    );
    const day = new Date().toISOString().slice(0, 10);
    const records = (
      await readFile(path.join(home, ".pi", "agent", "cache-probe", `${day}.jsonl`), "utf8")
    )
      .trim()
      .split("\n")
      .map(parseProbeRecord);
    const usage = records.find((record) => record.type === "usage");
    assert.equal(usage?.linkStatus, "linked");
    assert.equal(usage?.continuation, "delta");
    assert.equal(usage?.sentInputItemCount, 1);
    assert.equal(usage?.probeInstance, records[0]?.probeInstance);
  } finally {
    restoreEnv();
    await rm(home, { recursive: true, force: true });
  }
});

test("reload creates a fresh instance and cannot link the old pending request", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cache-probe-reload-"));
  const restoreEnv = isolateHome(home);
  try {
    const install = () => loadFixtureExtension(cacheProbe);
    const ctx = probeContext("openai-codex", "gpt-5", "reload-stream");
    const first = await install();
    await first.handler("before_provider_request")(
      {
        payload: {
          provider: "openai-codex",
          model: "gpt-5",
          instructions: "system",
          input: [],
        },
      },
      ctx,
    );
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(home, ".pi", "agent", "cache-probe", `${day}.jsonl`);
    const oldInstance = assertValid(
      probeInstanceValidator,
      parseJsonValue((await readFile(file, "utf8")).trim()),
    ).probeInstance;

    const second = await install();
    const registry = transportProbeRegistry(["publish"]);
    registry.publish({
      probeInstance: oldInstance,
      requestId: 1,
      stream: "reload-stream",
      ts: new Date().toISOString(),
      provider: "openai-codex",
      model: "gpt-5",
      continuation: "delta",
      previousResponseId: true,
      fullInputItemCount: 2,
      sentInputItemCount: 1,
    });
    await second.handler("message_end")(
      {
        message: {
          role: "assistant",
          provider: "openai-codex",
          model: "gpt-5",
          usage: { cacheRead: 1 },
        },
      },
      ctx,
    );
    const records = (await readFile(file, "utf8")).trim().split("\n").map(parseProbeRecord);
    const usage = records.at(-1);
    assert.equal(usage?.type, "usage");
    assert.equal(usage?.linkStatus, "unmatched");
    assert.notEqual(usage?.probeInstance, oldInstance);
    assert.equal(usage?.continuation, undefined);
  } finally {
    restoreEnv();
    await rm(home, { recursive: true, force: true });
  }
});

test("cache-less assistant events do not consume observable usage linkage", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cache-probe-test-"));
  const restoreEnv = isolateHome(home);
  try {
    const fixture = await loadFixtureExtension(cacheProbe);
    const ctx = probeContext("openai", "gpt-5", "linkage-stream");
    await fixture.handler("before_provider_request")(
      { payload: { provider: "openai", model: "gpt-5", instructions: "system", input: [] } },
      ctx,
    );
    await fixture.handler("message_end")(
      { message: { role: "assistant", provider: "openai", model: "gpt-5", usage: {} } },
      ctx,
    );
    await fixture.handler("message_end")(
      {
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-5",
          usage: { cacheRead: 7 },
        },
      },
      ctx,
    );

    const day = new Date().toISOString().slice(0, 10);
    const records = (
      await readFile(path.join(home, ".pi", "agent", "cache-probe", `${day}.jsonl`), "utf8")
    )
      .trim()
      .split("\n")
      .map(parseProbeRecord);
    const usageRecords = records.filter((record) => record.type === "usage");
    assert.equal(usageRecords.length, 1);
    assert.equal(usageRecords[0]?.requestId, 1);
  } finally {
    restoreEnv();
    await rm(home, { recursive: true, force: true });
  }
});

test("a system change names the region that moved, not just the block", () => {
  const before = systemRegionHashes(SYSTEM);

  const switched = systemRegionHashes(SYSTEM.replace("claude-opus-5", "claude-fable-5"));
  assert.deepEqual(changedSystemRegions(before, switched), ["runtime-environment"]);

  const policy = systemRegionHashes(SYSTEM.replace("Be concise.", "Be extremely concise."));
  assert.deepEqual(changedSystemRegions(before, policy), ["writing-policy"]);

  const context = systemRegionHashes(`${SYSTEM}\nAn added AGENTS.md section.`);
  assert.deepEqual(changedSystemRegions(before, context), ["base"]);

  assert.deepEqual(changedSystemRegions(before, systemRegionHashes(SYSTEM)), []);
  assert.deepEqual(changedSystemRegions(undefined, before), [], "the first turn has no baseline");
});

test("a dropped region is reported rather than silently ignored", () => {
  const before = systemRegionHashes(SYSTEM);
  const withoutPolicy = systemRegionHashes(
    SYSTEM.slice(0, SYSTEM.indexOf("<choco_pi_writing_policy>")),
  );
  assert.deepEqual(changedSystemRegions(before, withoutPolicy), ["writing-policy"]);
});

const ANTHROPIC_SYSTEM = [
  { type: "text", text: "system", cache_control: { type: "ephemeral", ttl: "1h" } },
];
const ANTHROPIC_TOOLS = [{ name: "read", description: "Read", input_schema: { type: "object" } }];
const EFFORT_MARKER = { role: "system", content: [], output_config: { effort: "high" } };

function anthropicTurn(messages: readonly RuntimeValue[]) {
  return cacheableSegments(
    { system: ANTHROPIC_SYSTEM, tools: ANTHROPIC_TOOLS, messages: [...messages, EFFORT_MARKER] },
    "anthropic",
  );
}

function textTurn(role: "user" | "assistant", text: string, cacheControl?: RuntimeValue) {
  const block =
    cacheControl === undefined
      ? { type: "text", text }
      : { type: "text", text, cache_control: cacheControl };
  return { role, content: [block] };
}

function opusAttribution(
  previous: ReturnType<typeof cacheableSegments>,
  current: ReturnType<typeof cacheableSegments>,
) {
  return prefixAttribution({
    previous: previous.segments,
    current: current.segments,
    previousRegions: undefined,
    currentRegions: {},
    previousModel: "claude-opus-5",
    currentModel: "claude-opus-5",
  });
}

test("Anthropic moving cache_control and trailing effort marker report append, while mid-message mutation reports restart", () => {
  const turn1 = anthropicTurn([textTurn("user", "first", { type: "ephemeral" })]);
  const turn2 = anthropicTurn([
    textTurn("user", "first"),
    textTurn("assistant", "reply"),
    textTurn("user", "second", { type: "ephemeral", ttl: "5m" }),
  ]);
  const mutated = anthropicTurn([
    textTurn("user", "edited"),
    textTurn("assistant", "reply"),
    textTurn("user", "second", { type: "ephemeral" }),
  ]);

  assert.deepEqual(turn1.breakpointTtls, ["1h", "5m"]);
  assert.deepEqual(turn2.breakpointTtls, ["1h", "5m"]);
  assert.deepEqual(opusAttribution(turn1, turn2), {
    firstDivergence: 3,
    divergedKind: "message",
    segmentsAdded: 2,
    segmentsRemoved: 0,
    state: "append",
    systemRegions: [],
    modelChanged: false,
  });
  assert.deepEqual(opusAttribution(turn1, mutated), {
    firstDivergence: 2,
    divergedKind: "message",
    segmentsAdded: 2,
    segmentsRemoved: 0,
    state: "restart",
    systemRegions: [],
    modelChanged: false,
  });
});

test("Google Gemini payloads track segments across append and mutation", () => {
  const tools = [
    {
      functionDeclarations: [{ name: "read", description: "Read", parameters: { type: "OBJECT" } }],
    },
  ];
  const turn1 = cacheableSegments(
    {
      config: {
        systemInstruction: { role: "user", parts: [{ text: "system prompt" }] },
        tools,
      },
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    },
    "google",
  );
  const turn2 = cacheableSegments(
    {
      config: {
        systemInstruction: { role: "user", parts: [{ text: "system prompt" }] },
        tools,
      },
      contents: [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: "hi" }] },
        { role: "user", parts: [{ text: "next" }] },
      ],
    },
    "google",
  );
  const mutated = cacheableSegments(
    {
      systemInstruction: { role: "user", parts: [{ text: "changed system" }] },
      tools,
      contents: [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: "hi" }] },
        { role: "user", parts: [{ text: "next" }] },
      ],
    },
    "google",
  );

  assert.equal(turn1.segments.length, 3);
  assert.deepEqual(turn1.toolNames, ["read"]);
  assert.equal(
    systemText({
      config: { systemInstruction: { role: "user", parts: [{ text: "system prompt" }] } },
    }),
    "system prompt",
  );
  assert.equal(
    prefixAttribution({
      previous: turn1.segments,
      current: turn2.segments,
      previousRegions: undefined,
      currentRegions: {},
      previousModel: "gemini-2.5-pro",
      currentModel: "gemini-2.5-pro",
    }).state,
    "append",
  );
  const restart = prefixAttribution({
    previous: turn1.segments,
    current: mutated.segments,
    previousRegions: undefined,
    currentRegions: {},
    previousModel: "gemini-2.5-pro",
    currentModel: "gemini-2.5-pro",
  });
  assert.equal(restart.state, "restart");
  assert.equal(restart.firstDivergence, 0);
  assert.equal(restart.divergedKind, "system");
});

test("cache_control stripping ignores tool schema fields while preserving append across moved breakpoints", () => {
  const system = [{ type: "text", text: "system", cache_control: { type: "ephemeral" } }];
  const makeTools = (schemaType: string, withBreakpoint: boolean) => {
    const base = {
      name: "configure",
      description: "Configure cache",
      input_schema: {
        type: "object",
        properties: { cache_control: { type: schemaType } },
      },
    };
    return withBreakpoint ? [{ ...base, cache_control: { type: "ephemeral" } }] : [base];
  };

  const turn1 = cacheableSegments(
    {
      system,
      tools: makeTools("string", true),
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "first", cache_control: { type: "ephemeral" } }],
        },
      ],
    },
    "anthropic",
  );
  const movedBreakpoint = cacheableSegments(
    {
      system,
      tools: makeTools("string", false),
      messages: [
        { role: "user", content: [{ type: "text", text: "first" }] },
        {
          role: "user",
          content: [{ type: "text", text: "second", cache_control: { type: "ephemeral" } }],
        },
      ],
    },
    "anthropic",
  );
  const mutatedSchema = cacheableSegments(
    {
      system,
      tools: makeTools("number", false),
      messages: [
        { role: "user", content: [{ type: "text", text: "first" }] },
        {
          role: "user",
          content: [{ type: "text", text: "second", cache_control: { type: "ephemeral" } }],
        },
      ],
    },
    "anthropic",
  );

  assert.equal(
    prefixAttribution({
      previous: turn1.segments,
      current: movedBreakpoint.segments,
      previousRegions: undefined,
      currentRegions: {},
      previousModel: "claude-opus-5",
      currentModel: "claude-opus-5",
    }).state,
    "append",
  );
  const restart = prefixAttribution({
    previous: turn1.segments,
    current: mutatedSchema.segments,
    previousRegions: undefined,
    currentRegions: {},
    previousModel: "claude-opus-5",
    currentModel: "claude-opus-5",
  });
  assert.equal(restart.state, "restart");
  assert.equal(restart.divergedKind, "tools");
});

test("breakpoint TTL collection ignores tool_use.input, tool schemas, and unrecognized TTLs", () => {
  const noRealBreakpoints = cacheableSegments(
    {
      system: [{ type: "text", text: "system" }],
      tools: [
        {
          name: "configure",
          input_schema: {
            type: "object",
            properties: { cache_control: { type: "ephemeral", ttl: "1h" } },
          },
        },
      ],
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tool_1",
              name: "configure",
              input: { cache_control: { type: "ephemeral", ttl: "application-value" } },
            },
          ],
        },
      ],
    },
    "anthropic",
  );
  assert.equal(noRealBreakpoints.segments.length, 0);
  assert.deepEqual(noRealBreakpoints.breakpointTtls, []);

  const withRealAndIgnored = cacheableSegments(
    {
      system: [{ type: "text", text: "system", cache_control: { type: "ephemeral" } }],
      tools: [
        {
          name: "configure",
          cache_control: { type: "ephemeral", ttl: "application-value" },
          input_schema: {
            type: "object",
            properties: { cache_control: { type: "ephemeral", ttl: "1h" } },
          },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool_1",
              content: [
                { type: "text", text: "ok", cache_control: { type: "ephemeral", ttl: "1h" } },
              ],
            },
          ],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tool_2",
              name: "configure",
              input: { cache_control: { type: "ephemeral", ttl: "application-value" } },
            },
          ],
        },
      ],
    },
    "anthropic",
  );
  assert.deepEqual(
    withRealAndIgnored.segments.map((segment) => segment.kind),
    ["system", "tools", "message"],
  );
  assert.deepEqual(withRealAndIgnored.breakpointTtls, ["5m", "1h"]);
});
