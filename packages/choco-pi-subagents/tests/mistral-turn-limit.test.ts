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

const message: AssistantMessage = {
  role: "assistant",
  content: [{ type: "toolCall", id: "c", name: "exec", arguments: {} }],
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

// SAFETY: the blocking hook never reads the context; the prior fake ignores it too.
const ctx = {} as HookContext;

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
  // Turn k runs with k - 1 completed turns; the abort follows turn 20.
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

test("one grace turn blocks at the soft limit; unknown maxTurns installs nothing", async () => {
  setGraceTurns(1);
  const fake = fakeSession({ provider: "mistral", id: "mistral-small-latest" });
  const limit = installRunnerTurnLimit(fake.session, { maxTurns: 3 });
  const hook = fake.agent.beforeToolCall;
  assert.ok(hook);
  for (let turn = 0; turn < 3; turn += 1) fake.endTurn();
  assert.equal((await hook(ctx))?.block, true);
  limit.unsubscribe();
  const unlimited = fakeSession({ provider: "mistral", id: "mistral-small-latest" });
  installRunnerTurnLimit(unlimited.session, { maxTurns: undefined }).unsubscribe();
  assert.equal(unlimited.agent.beforeToolCall, unlimited.prior);
  setGraceTurns(5);
});

test("unsubscribe leaves a hook replaced by someone else untouched", () => {
  setGraceTurns(5);
  const fake = fakeSession({ provider: "mistral", id: "mistral-small-latest" });
  const limit = installRunnerTurnLimit(fake.session, { maxTurns: 4 });
  const replacement: Hook = async () => undefined;
  fake.agent.beforeToolCall = replacement;
  limit.unsubscribe();
  assert.equal(fake.agent.beforeToolCall, replacement);
});
