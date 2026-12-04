import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import {
  isMistralTarget,
  mistralTargetIds,
  type MistralFeature,
} from "@choco-pi/shared/mistral-model";
import {
  installRunnerTurnLimit,
  type TurnLimitSession,
} from "../packages/choco-pi-subagents/src/runner/turn-limit.ts";
import { parseModelGuidance } from "../profile/extensions/lib/model-guidance.ts";
import { loadModelFallbacks } from "../profile/extensions/lib/usage-limit/fallbacks.ts";
import {
  hintMistralToolResult,
  normalizeMistralOverflow,
  SUBAGENT_TURN_LIMIT_STEER,
} from "../profile/extensions/lib/mistral-compat.ts";
import { createMistralContextHandler } from "../profile/extensions/mistral-compat.ts";

const FEATURES: MistralFeature[] = ["overflow", "tool_hints", "turn_limit"];
const ALLOWLIST = new Set(
  FEATURES.flatMap((feature) => mistralTargetIds(feature).map((id) => "mistral/" + id)),
);

async function profileModels() {
  const guidance = parseModelGuidance(
    await readFile(new URL("../profile/model-guidance.md", import.meta.url), "utf8"),
  );
  assert.ok(guidance);
  const table = await loadModelFallbacks(await mkdtemp(join(tmpdir(), "mistral-isolation-")));
  const routed = new Set<string>([
    ...Object.values(table.tiers).flatMap((tier) => [
      ...tier.primary,
      ...(tier.secondary ?? []),
      ...(tier.next === undefined ? [] : [tier.next]),
    ]),
    ...Object.entries(table.preferWhenAvailable ?? {}).flat(),
    ...table.lastResort,
  ]);
  return { guidance, routed };
}

const LOOK_ALIKES = [
  "mistral/codestral-latest",
  "mistral/codestral-2508",
  "mistral/devstral-latest",
  "mistral/mistral-large-2512",
  "mistral/ministral-8b-latest",
  "mistral/voxtral-small-latest",
  "synthetic/mistral-medium-latest",
  "my-proxy/mistral-small-latest",
  "faux/mistral-medium-latest",
];

function split(key: string) {
  const index = key.indexOf("/");
  return { provider: key.slice(0, index), id: key.slice(index + 1) };
}

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const OVERFLOW =
  'Mistral API error (400): {"message":"Prompt 777916 > 262144 maximum context length","type":"invalid_request_prompt_too_long","code":"3059"}';

type CheckedModel = { key: string; provider: string; id: string };

const EXEC_TOOL_CALL = {
  type: "toolCall" as const,
  id: "c1",
  name: "exec",
  arguments: { code: 'tools.exec_command({cmd: "x"});' },
};

const TOOL_RESULTS: ToolResultMessage[] = [
  {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "bash",
    content: [{ type: "text", text: "Tool bash not found" }],
    isError: true,
    timestamp: 2,
  },
  {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "exec",
    content: [{ type: "text", text: "Script completed" }],
    isError: false,
    timestamp: 2,
  },
];

function assistantBase({ provider, id }: CheckedModel) {
  return {
    role: "assistant" as const,
    api: "mistral-conversations",
    provider,
    model: id,
    usage,
    timestamp: 1,
  };
}

function assertOverflowUntouched(model: CheckedModel): void {
  const overflow: AssistantMessage = {
    ...assistantBase(model),
    content: [],
    stopReason: "error",
    errorMessage: OVERFLOW,
  };
  assert.equal(normalizeMistralOverflow(overflow), undefined, model.key);
}

function assertToolHintsUntouched(model: CheckedModel, producer: AssistantMessage): void {
  const { key, provider, id } = model;
  for (const message of TOOL_RESULTS) {
    assert.equal(
      hintMistralToolResult(message, { activeTools: ["exec", "wait"], producer }),
      undefined,
      key,
    );
    const targetProducer = { ...producer, provider: "mistral", model: "mistral-medium-latest" };
    const handler = createMistralContextHandler(() => ["exec", "wait"]);
    const event = { type: "context" as const, messages: [targetProducer, message] };
    assert.equal(handler(event, { model: { provider, id } }), undefined, key);
  }
}

function assertTurnLimitSteerUntouched(model: CheckedModel, producer: AssistantMessage): void {
  const steerTurn = {
    type: "context" as const,
    messages: [
      { ...producer, provider: "mistral", model: "mistral-medium-latest" },
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: SUBAGENT_TURN_LIMIT_STEER }],
        timestamp: 3,
      },
    ],
  };
  assert.equal(
    createMistralContextHandler(() => ["exec"])(steerTurn, {
      model: { provider: model.provider, id: model.id },
    }),
    undefined,
    model.key,
  );
}

function turnLimitFixture() {
  const listeners = new Set<AgentSessionEventListener>();
  const steers: string[] = [];
  const calls = { prior: 0 };
  const prior: NonNullable<NonNullable<TurnLimitSession["agent"]>["beforeToolCall"]> = () => {
    calls.prior += 1;
    return Promise.resolve(undefined);
  };
  const agent: NonNullable<TurnLimitSession["agent"]> = { beforeToolCall: prior };
  const session: TurnLimitSession = {
    subscribe: (listener: AgentSessionEventListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    steer: (text: string) => Promise.resolve((steers.push(text), "queued" as const)),
    abort: async () => {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    agent,
  };
  return { listeners, steers, calls, agent, session };
}

async function assertRunnerTurnLimitUntouched(
  model: CheckedModel,
  producer: AssistantMessage,
): Promise<void> {
  const { listeners, steers, calls, agent, session } = turnLimitFixture();
  const limit = installRunnerTurnLimit(session, { maxTurns: 1 });
  for (let turn = 0; turn < 6; turn += 1)
    for (const listener of listeners)
      listener({ type: "turn_end", message: producer, toolResults: [] });
  const call = {
    assistantMessage: producer,
    toolCall: EXEC_TOOL_CALL,
    args: {},
    context: { messages: [] },
  };
  assert.equal(await agent.beforeToolCall?.(call), undefined, model.key);
  assert.equal(calls.prior, 1, model.key);
  assert.deepEqual(
    steers,
    ["You have reached your turn limit. Wrap up immediately — provide your final answer now."],
    model.key,
  );
  limit.unsubscribe();
}

async function assertUnchanged(key: string): Promise<void> {
  const model = { key, ...split(key) };
  for (const feature of FEATURES)
    assert.equal(
      isMistralTarget({ provider: model.provider, id: model.id }, feature),
      false,
      key + " " + feature,
    );
  assertOverflowUntouched(model);
  const producer: AssistantMessage = {
    ...assistantBase(model),
    stopReason: "toolUse",
    content: [EXEC_TOOL_CALL],
  };
  assertToolHintsUntouched(model, producer);
  assertTurnLimitSteerUntouched(model, producer);
  await assertRunnerTurnLimitUntouched(model, producer);
}

test("every profile model and every look-alike is untouched by the Mistral shims", async () => {
  const { guidance, routed } = await profileModels();
  const keys = new Set([...guidance.models.keys(), ...routed, ...LOOK_ALIKES]);
  let checked = 0;
  for (const key of keys) {
    if (ALLOWLIST.has(key)) continue;
    await assertUnchanged(key);
    checked += 1;
  }
  assert.ok(checked >= LOOK_ALIKES.length + routed.size, "matrix covers the routed profile models");
});

test("no Mistral model is routed: no fallback entry and no routing text names one", async () => {
  const { guidance, routed } = await profileModels();
  assert.deepEqual(
    [...routed].filter((key) => key.startsWith("mistral/")),
    [],
  );
  assert.doesNotMatch(guidance.shared, /mistral/i);
  const mistralSections = [...guidance.models.keys()].filter((key) => key.startsWith("mistral/"));
  for (const key of mistralSections)
    assert.ok(ALLOWLIST.has(key), key + " has guidance but is not allowlisted");
});
