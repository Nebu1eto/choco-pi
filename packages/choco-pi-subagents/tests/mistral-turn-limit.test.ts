import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import {
  installRunnerTurnLimit,
  setGraceTurns,
  TURN_LIMIT_TOOL_BLOCK_REASON,
  TURN_LIMIT_STEER as STEER,
  type TurnLimitSession,
} from "../src/runner/turn-limit.ts";
import { promiseFrom } from "../src/promise-from.ts";

type Hook = NonNullable<NonNullable<TurnLimitSession["agent"]>["beforeToolCall"]>;
type HookContext = Parameters<Hook>[0];

const toolCall = { type: "toolCall" as const, id: "c", name: "exec", arguments: {} };

function producer(provider: string, model: string): AssistantMessage {
  return {
    role: "assistant",
    content: [toolCall],
    api: "mistral-conversations",
    provider,
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 0,
  };
}

function callBy(message: AssistantMessage): HookContext {
  return { assistantMessage: message, toolCall, args: {}, context: { messages: [] } };
}

function fakeSession() {
  const listeners = new Set<AgentSessionEventListener>();
  const steers: string[] = [];
  let priorCalls = 0;
  const prior: Hook = () =>
    promiseFrom(() => {
      priorCalls += 1;
      return undefined;
    });
  const agent: NonNullable<TurnLimitSession["agent"]> = { beforeToolCall: prior };
  const session: TurnLimitSession = {
    subscribe(listener: AgentSessionEventListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    steer(text: string) {
      return promiseFrom(() => {
        steers.push(text);
        return "queued" as const;
      });
    },
    async abort() {},
    clearQueue() {
      return { steering: [], followUp: [] };
    },
    agent,
  };
  const endTurn = (provider = "mistral", model = "mistral-small-latest") => {
    const message = producer(provider, model);
    for (const listener of listeners) listener({ type: "turn_end", message, toolResults: [] });
  };
  return { session, agent, prior, steers, endTurn, priorCalls: () => priorCalls };
}

const NON_TARGETS: Array<[string, string]> = [
  ["anthropic", "claude-opus-5-5"],
  ["mistral", "mistral-large-latest"],
  ["mistral", "codestral-latest"],
  ["synthetic", "mistral-small-latest"],
];

test("calls by non-target producers pass through after the threshold, with the original steer", async () => {
  setGraceTurns(5);
  const fake = fakeSession();
  const limit = installRunnerTurnLimit(fake.session, { maxTurns: 2 });
  for (let turn = 0; turn < 6; turn += 1) fake.endTurn("anthropic", "claude-opus-5-5");
  const hook = fake.agent.beforeToolCall;
  assert.ok(hook);
  for (const [provider, model] of NON_TARGETS) {
    assert.equal(await hook(callBy(producer(provider, model))), undefined, provider + "/" + model);
  }
  assert.equal(fake.priorCalls(), NON_TARGETS.length);
  assert.deepEqual(fake.steers, [STEER]);
  limit.unsubscribe();
  assert.equal(fake.agent.beforeToolCall, fake.prior);
});

test("calls by target producers are blocked from the second-to-last grace turn", async () => {
  setGraceTurns(5);
  const fake = fakeSession();
  const limit = installRunnerTurnLimit(fake.session, { maxTurns: 15 });
  const hook = fake.agent.beforeToolCall;
  assert.ok(hook);
  const medium = callBy(producer("mistral", "mistral-medium-latest"));
  const decisions: Array<boolean> = [];
  for (let turn = 1; turn <= 20; turn += 1) {
    const decision: Awaited<ReturnType<Hook>> = await hook(medium);
    decisions.push(decision?.block === true);
    if (decision?.block) assert.equal(decision.reason, TURN_LIMIT_TOOL_BLOCK_REASON);
    fake.endTurn();
  }
  const blockedTurns = decisions.flatMap((blocked, index) => (blocked ? [index + 1] : []));
  assert.deepEqual(blockedTurns, [19, 20]);
  assert.equal(fake.priorCalls(), 18);
  assert.deepEqual(fake.steers, [STEER]);
  assert.equal(limit.getAborted(), true);
  limit.unsubscribe();
  assert.equal(fake.agent.beforeToolCall, fake.prior);
});
