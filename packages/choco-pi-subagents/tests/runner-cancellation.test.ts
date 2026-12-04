import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionEventListener,
} from "@earendil-works/pi-coding-agent";

import type { QueuedInputDisposition } from "../src/agent-message.ts";
import { installRunnerTurnLimit, resumeAgent, setGraceTurns } from "../src/agent-runner.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { makeAssistantMessage } from "./fixtures/messages.ts";
import { modellessHost } from "./sdk-fixture.ts";

async function quietSession(t: TestContext): Promise<AgentSession> {
  const { session } = await modellessHost(t);
  session.subscribe = () => () => {};
  return session;
}

function turnLimitFixture(maxTurns: number, signal?: AbortSignal) {
  const listeners = new Set<AgentSessionEventListener>();
  let steers = 0;
  let aborts = 0;
  let clears = 0;
  const session: Pick<AgentSession, "subscribe" | "steer" | "abort" | "clearQueue"> = {
    subscribe(listener: AgentSessionEventListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    steer(): Promise<QueuedInputDisposition> {
      return promiseFrom(() => {
        steers++;
        return "queued";
      });
    },
    abort() {
      return promiseFrom(() => {
        aborts++;
      });
    },
    clearQueue() {
      clears++;
      return { steering: [], followUp: [] };
    },
  };
  const limit = installRunnerTurnLimit(session, { maxTurns, signal });
  const turnEnd: AgentSessionEvent = {
    type: "turn_end",
    message: makeAssistantMessage(),
    toolResults: [],
  };
  return {
    emitTurnEnd() {
      for (const listener of listeners) listener(turnEnd);
    },
    limit,
    counts: () => ({ steers, aborts, clears }),
  };
}

test("cancelled provider turn cannot trigger soft or hard turn-limit actions", () => {
  setGraceTurns(2);
  const beforeCap = new AbortController();
  const atCap = turnLimitFixture(1, beforeCap.signal);
  beforeCap.abort();
  atCap.emitTurnEnd();
  assert.deepEqual(atCap.counts(), { steers: 0, aborts: 0, clears: 1 });
  assert.equal(atCap.limit.getSteered(), false);

  const duringGrace = new AbortController();
  const afterSoftLimit = turnLimitFixture(1, duringGrace.signal);
  afterSoftLimit.emitTurnEnd();
  assert.deepEqual(afterSoftLimit.counts(), { steers: 1, aborts: 0, clears: 0 });
  duringGrace.abort();
  afterSoftLimit.emitTurnEnd();
  afterSoftLimit.emitTurnEnd();
  assert.deepEqual(afterSoftLimit.counts(), { steers: 1, aborts: 0, clears: 2 });
  assert.equal(afterSoftLimit.limit.getAborted(), false);
});

test("uncancelled runs retain soft limit and grace hard abort", () => {
  setGraceTurns(2);
  const fixture = turnLimitFixture(1);
  fixture.emitTurnEnd();
  assert.deepEqual(fixture.counts(), { steers: 1, aborts: 0, clears: 0 });
  fixture.emitTurnEnd();
  assert.deepEqual(fixture.counts(), { steers: 1, aborts: 0, clears: 0 });
  fixture.emitTurnEnd();
  assert.deepEqual(fixture.counts(), { steers: 1, aborts: 1, clears: 0 });
  assert.equal(fixture.limit.getSteered(), true);
  assert.equal(fixture.limit.getAborted(), true);
});

test("pre-aborted resume aborts once without starting a provider turn", async (t) => {
  const controller = new AbortController();
  controller.abort();
  let aborts = 0;
  let prompts = 0;
  let clears = 0;
  const session = await quietSession(t);
  session.abort = () =>
    promiseFrom(() => {
      aborts++;
    });
  session.clearQueue = () => {
    clears++;
    return { steering: ["queued"], followUp: ["queued"] };
  };
  session.prompt = () =>
    promiseFrom(() => {
      prompts++;
    });

  assert.deepEqual(await resumeAgent(session, "do not send", { signal: controller.signal }), {
    text: "",
    failure: undefined,
  });
  assert.equal(aborts, 1);
  assert.equal(clears, 1);
  assert.equal(prompts, 0);
});

test("external abort clears a queued continuation before the provider can continue", async (t) => {
  const controller = new AbortController();
  let queued = true;
  let clears = 0;
  let aborts = 0;
  let prompts = 0;
  const session = await quietSession(t);
  session.clearQueue = () => {
    clears++;
    const steering = queued ? ["parent steer"] : [];
    queued = false;
    return { steering, followUp: [] };
  };
  session.abort = () =>
    promiseFrom(() => {
      aborts++;
    });
  session.prompt = () =>
    promiseFrom(() => {
      prompts++;
      controller.abort();
    });

  await resumeAgent(session, "start", { signal: controller.signal });
  assert.equal(prompts, 1);
  assert.equal(queued, false);
  assert.equal(clears, 1);
  assert.equal(aborts, 1);
});

test("uncancelled resume leaves the child queue untouched", async (t) => {
  let clears = 0;
  const session = await quietSession(t);
  session.clearQueue = () => {
    clears++;
    return { steering: [], followUp: [] };
  };
  session.prompt = () => Promise.resolve();

  await resumeAgent(session, "normal");
  assert.equal(clears, 0);
});
