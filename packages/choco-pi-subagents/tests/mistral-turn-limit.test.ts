import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import {
  installRunnerTurnLimit,
  setGraceTurns,
  TURN_LIMIT_TOOL_BLOCK_REASON,
  type TurnLimitSession,
} from "../src/runner/turn-limit.ts";

const STEER =
  "You have reached your turn limit. Wrap up immediately — provide your final answer now.";

const toolCall = { type: "toolCall" as const, id: "c", name: "exec", arguments: {} };

const message: AssistantMessage = {
  role: "assistant",
  content: [toolCall],
  api: "mistral-conversations",
  provider: "mistral",
  model: "mistral-small-latest",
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

type Hook = NonNullable<NonNullable<TurnLimitSession["agent"]>["beforeToolCall"]>;
type HookContext = Parameters<Hook>[0];

function fakeSession(model: { provider: string; id: string } | undefined) {
  const listeners = new Set<AgentSessionEventListener>();
  const steers: string[] = [];
  let priorCalls = 0;
  const prior: Hook = async () => {
    priorCalls += 1;
    return undefined;
  };
  const agent: NonNullable<TurnLimitSession["agent"]> = { beforeToolCall: prior };
  const session: TurnLimitSession = {
    subscribe(listener: AgentSessionEventListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async steer(text: string) {
      steers.push(text);
      return "queued" as const;
    },
    async abort() {},
    clearQueue() {
      return { steering: [], followUp: [] };
    },
    agent,
    model,
  };
  const endTurn = () => {
    for (const listener of listeners) listener({ type: "turn_end", message, toolResults: [] });
  };
  return { session, agent, prior, steers, endTurn, priorCalls: () => priorCalls };
}

const ctx: HookContext = {
  assistantMessage: message,
  toolCall,
  args: {},
  context: { messages: [] },
};

const NON_TARGETS = [
  undefined,
  { provider: "anthropic", id: "claude-opus-5-5" },
  { provider: "openai-codex", id: "gpt-6.2-sol" },
  { provider: "mistral", id: "mistral-large-latest" },
  { provider: "mistral", id: "codestral-latest" },
  { provider: "synthetic", id: "mistral-small-latest" },
];

test("non-target children keep the original hook object and steer text", () => {
  setGraceTurns(5);
  for (const model of NON_TARGETS) {
    const fake = fakeSession(model);
    const limit = installRunnerTurnLimit(fake.session, { maxTurns: 2 });
    assert.equal(fake.agent.beforeToolCall, fake.prior, JSON.stringify(model));
    for (let turn = 0; turn < 7; turn += 1) fake.endTurn();
    assert.equal(fake.agent.beforeToolCall, fake.prior);
    assert.deepEqual(fake.steers, [STEER]);
    limit.unsubscribe();
    assert.equal(fake.agent.beforeToolCall, fake.prior);
  }
});

test("target children are blocked from the second-to-last grace turn", async () => {
  setGraceTurns(5);
  const fake = fakeSession({ provider: "mistral", id: "mistral-medium-latest" });
  const limit = installRunnerTurnLimit(fake.session, { maxTurns: 15 });
  const hook = fake.agent.beforeToolCall;
  assert.ok(hook && hook !== fake.prior);
  const decisions: Array<boolean> = [];
  for (let turn = 1; turn <= 20; turn += 1) {
    const decision: Awaited<ReturnType<Hook>> = await hook(ctx);
    decisions.push(decision?.block === true);
    if (decision?.block) assert.equal(decision.reason, TURN_LIMIT_TOOL_BLOCK_REASON);
    fake.endTurn();
  }
  const blockedTurns = decisions.flatMap((blocked, index) => (blocked ? [index + 1] : []));
  assert.deepEqual(blockedTurns, [19, 20]);
  assert.equal(fake.priorCalls(), 18);
  assert.deepEqual(fake.steers, [STEER + "\nDo not call more tools."]);
  assert.equal(limit.getAborted(), true);
  limit.unsubscribe();
  assert.equal(fake.agent.beforeToolCall, fake.prior);
});
