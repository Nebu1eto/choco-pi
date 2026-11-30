import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import {
  isMistralTarget,
  MISTRAL_TARGETS,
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
} from "../profile/extensions/lib/mistral-compat.ts";

// The Mistral shims must change nothing for any model other than the evaluated allowlist.
const FEATURES: MistralFeature[] = ["overflow", "tool_hints", "turn_limit"];
const ALLOWLIST = new Set(
  FEATURES.flatMap((feature) => [...MISTRAL_TARGETS[feature]].map((id) => "mistral/" + id)),
);

async function profileModels() {
  const guidance = parseModelGuidance(
    await readFile(new URL("../profile/model-guidance.md", import.meta.url), "utf8"),
  );
  assert.ok(guidance);
  // An empty agent directory has no override, so this is exactly the repository table.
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

async function assertUnchanged(key: string): Promise<void> {
  const { provider, id } = split(key);
  for (const feature of FEATURES)
    assert.equal(isMistralTarget({ provider, id }, feature), false, key + " " + feature);
  const base = {
    role: "assistant" as const,
    api: "mistral-conversations",
    provider,
    model: id,
    usage,
    timestamp: 1,
  };
  const overflow: AssistantMessage = {
    ...base,
    content: [],
    stopReason: "error",
    errorMessage: OVERFLOW,
  };
  assert.equal(normalizeMistralOverflow(overflow), undefined, key);
  const producer: AssistantMessage = {
    ...base,
    stopReason: "toolUse",
    content: [
      {
        type: "toolCall",
        id: "c1",
        name: "exec",
        arguments: { code: 'tools.exec_command({cmd: "x"});' },
      },
    ],
  };
  const results: ToolResultMessage[] = [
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
  for (const message of results) {
    assert.equal(
      hintMistralToolResult(message, { activeTools: ["exec", "wait"], producer }),
      undefined,
      key,
    );
  }
  const listeners = new Set<AgentSessionEventListener>();
  const steers: string[] = [];
  const prior: NonNullable<NonNullable<TurnLimitSession["agent"]>["beforeToolCall"]> = async () =>
    undefined;
  const agent: NonNullable<TurnLimitSession["agent"]> = { beforeToolCall: prior };
  const session: TurnLimitSession = {
    subscribe: (listener: AgentSessionEventListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    steer: async (text: string) => (steers.push(text), "queued" as const),
    abort: async () => {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    agent,
    model: { provider, id },
  };
  const limit = installRunnerTurnLimit(session, { maxTurns: 1 });
  assert.equal(agent.beforeToolCall, prior, key);
  for (const listener of listeners)
    listener({ type: "turn_end", message: producer, toolResults: [] });
  assert.deepEqual(
    steers,
    ["You have reached your turn limit. Wrap up immediately — provide your final answer now."],
    key,
  );
  limit.unsubscribe();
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
