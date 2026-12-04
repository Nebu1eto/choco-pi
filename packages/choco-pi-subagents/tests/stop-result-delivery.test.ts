import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentSession, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import type { QueuedInputDisposition } from "../src/agent-message.ts";
import subagentsExtension from "../src/index.ts";
import { NUDGE_HOLD_MS } from "../src/notification-gate.ts";
import { ReviewRoundStore } from "../src/review-rounds.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { ownMethod } from "./fixtures/own-method.ts";
import { reasonValidator } from "./fixtures/json-shapes.ts";
import { parseJson } from "./fixtures/parse-json.ts";
import { loadExtensionHost } from "./fixtures/extension-host.ts";
import { modellessHost } from "./sdk-fixture.ts";

type RuntimeValue = {} | null | undefined;
async function spareSession(t: TestContext): Promise<AgentSession> {
  const { session } = await modellessHost(t);
  return session;
}

interface RunnerControl {
  maxConcurrent: number;
  aborts: number;
  stopCalls: number;
  actual?: AgentManager;
}

async function useProfileAgentDir(t: TestContext): Promise<void> {
  const agentDir = await mkdtemp(join(tmpdir(), "stop-result-delivery-agent-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });
  await symlink(
    join(import.meta.dirname, "..", "..", "..", "profile", "agents"),
    join(agentDir, "agents"),
  );
}

function pendingRunner(
  session: AgentSession,
  pending: Array<() => void>,
  control: RunnerControl,
): AgentManagerRunner {
  return {
    runAgent(_ctx, _type, _prompt, options) {
      options.signal?.addEventListener(
        "abort",
        () => {
          control.aborts += 1;
        },
        { once: true },
      );
      return new Promise((resolve) => {
        pending.push(() => {
          resolve({
            responseText: "preserved partial output",
            session,
            aborted: options.signal?.aborted === true,
            steered: false,
          });
        });
      });
    },
    resumeAgent() {
      return promiseFrom(() => {
        throw new Error("unexpected resume");
      });
    },
  };
}

function instrumentManager(t: TestContext, runner: AgentManagerRunner, control: RunnerControl) {
  const spawn = ownMethod(AgentManager.prototype, "spawn");
  t.mock.method(
    AgentManager.prototype,
    "spawn",
    function (this: AgentManager, ...args: Parameters<AgentManager["spawn"]>) {
      control.actual = this;
      assert.equal(Reflect.set(this, "runner", runner), true);
      this.setMaxConcurrent(control.maxConcurrent);
      return spawn.apply(this, args);
    },
  );
  const abort = ownMethod(AgentManager.prototype, "abort");
  t.mock.method(AgentManager.prototype, "abort", function (this: AgentManager, id: string) {
    control.stopCalls += 1;
    return abort.call(this, id);
  });
}

async function fixture(t: TestContext, initialMaxConcurrent = 1) {
  await useProfileAgentDir(t);
  const notices: RuntimeValue[] = [];
  const deliveryOptions: Array<Parameters<ExtensionAPI["sendMessage"]>[1]> = [];
  const events: string[] = [];
  const loaded = await loadExtensionHost(t, subagentsExtension, {
    sessionId: "stop-result-delivery",
    overrides: {
      events: {
        emit: (name: string) => {
          events.push(name);
        },
        on: () => () => undefined,
      },
      appendEntry: () => undefined,
      sendMessage: (message, options) => {
        notices.push(message);
        deliveryOptions.push(options);
      },
    },
  });
  const { pi, ctx, session } = loaded;
  session.dispose = () => undefined;
  const key = Symbol.for("pi-subagents:manager");
  // SAFETY: Root activation owns this documented manager slot in this isolated test process.
  const registry = globalThis as typeof globalThis & {
    [key: symbol]: Pick<AgentManager, "spawn" | "getRecord" | "waitForAll"> | undefined;
  };
  const manager = registry[key];
  assert.ok(manager);
  const control: RunnerControl = { maxConcurrent: initialMaxConcurrent, aborts: 0, stopCalls: 0 };
  const pending: Array<() => void> = [];
  instrumentManager(t, pendingRunner(session, pending, control), control);
  await loaded.start();
  const toolCtx = toolContext(ctx);
  return {
    manager,
    notices,
    deliveryOptions,
    tool: loaded.tool,
    ctx,
    toolCtx,
    pi,
    events,
    pending,
    aborts: () => control.aborts,
    stopCalls: () => control.stopCalls,
    setMaxConcurrent(value: number) {
      control.maxConcurrent = value;
    },
    actualManager() {
      assert.ok(control.actual);
      return control.actual;
    },
    spawn() {
      return manager.spawn(pi, ctx, "implementer", "delayed cancellation", {
        description: "delayed cancellation",
        isBackground: true,
        isolated: true,
      });
    },
    async call(name: string, id: string) {
      const tool = loaded.tool(name);
      assert.ok(tool);
      const result = await tool.execute(name, { agent_id: id }, undefined, undefined, toolCtx);
      const first = result.content[0];
      assert.equal(first?.type, "text");
      return first.type === "text" ? first.text : "";
    },
    async close() {
      for (const settle of pending) settle();
      await manager.waitForAll();
      await loaded.shutdown();
      assert.equal(registry[key], undefined);
    },
  };
}

const waitForGate = () => new Promise<void>((resolve) => setTimeout(resolve, NUDGE_HOLD_MS + 50));

async function bounded<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error(message));
      }, ms),
    ),
  ]);
}

async function waitForPendingRunner(pending: Array<() => void>, priorLength: number) {
  const deadline = Date.now() + 1_000;
  while (pending.length === priorLength && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(pending.length, priorLength + 1, "child runner did not start");
  return pending[priorLength];
}

test("registered root MESSAGE/TASK/FINAL use safe-boundary steering with idle wakeup", async (t) => {
  const host = await fixture(t);
  try {
    const tool = host.tool("agent_message");
    assert.ok(tool);
    for (const type of ["MESSAGE", "TASK", "FINAL"]) {
      await tool.execute(
        "message",
        { to: "/root", message: "coordination", type },
        undefined,
        undefined,
        host.toolCtx,
      );
      assert.deepEqual(host.notices.at(-1), {
        customType: "subagent-message",
        content: `<agent-message from="/root" type="${type}">\ncoordination\n</agent-message>`,
        display: true,
      });
      assert.deepEqual(host.deliveryOptions.at(-1), { deliverAs: "steer", triggerTurn: true });
    }
  } finally {
    await host.close();
  }
});

type DeliveryHost = Awaited<ReturnType<typeof fixture>>;

async function messageReply(
  tool: ToolDefinition,
  host: DeliveryHost,
  toolCallId: string,
  message: { to: string; message: string },
): Promise<string> {
  const result = await tool.execute(toolCallId, message, undefined, undefined, host.toolCtx);
  const first = result.content[0];
  assert.equal(first?.type, "text");
  return first?.type === "text" ? first.text : "";
}

interface CountingSession {
  session: AgentSession;
  steers: () => number;
  disposed: () => boolean;
}

async function countingSession(t: TestContext): Promise<CountingSession> {
  let steers = 0;
  let disposed = false;
  const session = await spareSession(t);
  session.steer = (): Promise<QueuedInputDisposition> =>
    promiseFrom(() => {
      steers += 1;
      return "queued";
    });
  session.dispose = () => {
    disposed = true;
  };
  return { session, steers: () => steers, disposed: () => disposed };
}

test("registered peer message rejects unpublished cancellation, then reports published settlement", async (t) => {
  const host = await fixture(t);
  try {
    const id = host.spawn();
    const record = host.manager.getRecord(id);
    assert.ok(record);
    const tool = host.tool("agent_message");
    assert.ok(tool);
    const generation = record.resultGeneration ?? 1;
    assert.equal(record.status, "running");
    assert.equal(record.session, undefined);
    assert.notEqual(record.terminalResultGeneration, generation);
    assert.ok(record.promise);
    record.cancellation = {
      generation,
      cause: "user_stop",
      reason: "stop",
      requestedAt: Date.now(),
    };

    assert.match(
      await messageReply(tool, host, "message-before-session", {
        to: id,
        message: "must not queue",
      }),
      /is cancelling and cannot receive new work/,
    );
    assert.equal(record.pendingSteers, undefined);

    const counting = await countingSession(t);
    record.session = counting.session;
    assert.match(
      await messageReply(tool, host, "message-live-session", { to: id, message: "must not steer" }),
      /is cancelling and cannot receive new work/,
    );
    assert.equal(counting.steers(), 0);
    assert.equal(record.pendingSteers, undefined);
    assert.notEqual(record.resultConsumed, true);
    assert.equal(host.events.includes("subagents:message"), false);

    record.session = undefined;
    counting.session.dispose();
    assert.equal(counting.disposed(), true);
    host.pending[0]();
    await record.promise;
    assert.equal(record.status, "completed");
    assert.equal(record.cancellation?.generation, generation);
    assert.equal(record.terminalResultGeneration, generation);
    assert.notEqual(record.resultConsumed, true);

    assert.match(
      await messageReply(tool, host, "message-after-publication", {
        to: id,
        message: "must remain finished",
      }),
      /already finished \(status: completed\)/,
    );
    assert.equal(counting.steers(), 0);
    assert.equal(record.pendingSteers, undefined);
    assert.equal(host.events.includes("subagents:message"), false);
  } finally {
    await host.close();
  }
});

test(
  "nested completion steers only an uncancelled parent and never consumes its durable result",
  { timeout: 3_000 },
  async (t) => {
    const host = await fixture(t, 2);
    try {
      const parentId = host.spawn();
      const parent = host.manager.getRecord(parentId);
      assert.ok(parent);
      const deliveries: Array<Parameters<AgentSession["sendCustomMessage"]>> = [];
      const parentSession = await spareSession(t);
      parentSession.sendCustomMessage = (...args: Parameters<AgentSession["sendCustomMessage"]>) =>
        promiseFrom(() => {
          deliveries.push(args);
        });
      parentSession.dispose = () => undefined;
      parent.session = parentSession;
      parent.status = "running";
      assert.equal(parent.session !== undefined, true);
      for (const cancelled of [false, true]) {
        if (cancelled)
          parent.cancellation = {
            generation: parent.resultGeneration ?? 1,
            cause: "parent_signal",
            reason: "cancelled",
            requestedAt: Date.now(),
          };
        const pendingBefore = host.pending.length;
        const childId = host
          .actualManager()
          .spawn(host.pi, host.ctx, "implementer", "nested completion", {
            description: "nested completion",
            parentAgentId: parentId,
            depth: 2,
            isBackground: true,
            isolated: true,
          });
        const settleChild = await waitForPendingRunner(host.pending, pendingBefore);
        settleChild();
        const child = host.actualManager().getRecord(childId);
        assert.ok(child);
        assert.equal(child.parentAgentId, parentId);
        assert.ok(child.promise);
        await bounded(
          child.promise,
          500,
          `nested child ${cancelled ? "cancelled" : "active"} did not settle`,
        );
        assert.equal(child.terminalResultGeneration, child.resultGeneration);
        assert.notEqual(child.resultConsumed, true);
        assert.equal(parent.status, "running");
        assert.equal(parent.session !== undefined, true);
        await Promise.resolve();
        assert.equal(deliveries.length, 1);
      }
      assert.equal(deliveries[0]?.[0].customType, "subagent-notification");
      assert.deepEqual(deliveries[0]?.[1], { deliverAs: "steer", triggerTurn: true });
      host.pending[0]();
      assert.ok(parent.promise);
      await bounded(parent.promise, 500, "parent fixture did not settle");
    } finally {
      await host.close();
    }
  },
);

test("registered stop preserves pending result ownership, one terminal notice and one terminal read", async (t) => {
  const host = await fixture(t);
  try {
    const id = host.spawn();
    const record = host.manager.getRecord(id);
    assert.ok(record);
    assert.match(await host.call("stop_subagent", id), /Cancellation requested.*pending/);
    const cancellation = record.cancellation;
    assert.notEqual(record.resultConsumed, true);
    assert.equal(record.consumedResultGeneration, undefined);
    assert.notEqual(record.terminalResultGeneration, record.resultGeneration);
    const repeated = await host.call("stop_subagent", id);
    assert.match(repeated, /terminal completion notification/);
    assert.doesNotMatch(repeated, /already settled/);
    assert.equal(host.stopCalls(), 1);
    assert.equal(host.aborts(), 1);
    assert.equal(record.cancellation, cancellation);
    assert.equal(
      parseJson(await host.call("get_subagent_result", id), reasonValidator).reason,
      "terminal_result_not_published",
    );
    await waitForGate();
    assert.equal(host.notices.length, 0);
    assert.notEqual(record.resultConsumed, true);

    host.pending[0]();
    await record.promise;
    assert.equal(record.terminalResultGeneration, record.resultGeneration);
    assert.notEqual(record.resultConsumed, true);
    assert.match(await host.call("stop_subagent", id), /already settled/);
    await waitForGate();
    assert.equal(host.notices.length, 1);
    assert.match(JSON.stringify(host.notices[0]), /stopped/);
    assert.equal(host.events.filter((name) => name === "subagents:stopped").length, 1);
    assert.match(await host.call("get_subagent_result", id), /preserved partial output/);
    assert.equal(record.consumedResultGeneration, record.resultGeneration);
    assert.equal(
      parseJson(await host.call("get_subagent_result", id), reasonValidator).reason,
      "terminal_generation_already_consumed",
    );
    await waitForGate();
    assert.equal(host.notices.length, 1);
  } finally {
    await host.close();
  }
});

test("registered terminal read before gate delivery suppresses the stopped notice", async (t) => {
  const host = await fixture(t);
  try {
    const id = host.spawn();
    await host.call("stop_subagent", id);
    host.pending[0]();
    const record = host.manager.getRecord(id);
    assert.ok(record);
    await record.promise;
    assert.equal(record.terminalResultGeneration, record.resultGeneration);
    assert.equal(host.notices.length, 0);
    assert.match(await host.call("get_subagent_result", id), /preserved partial output/);
    assert.equal(record.resultConsumed, true);
    await waitForGate();
    assert.equal(host.notices.length, 0);
    assert.equal(
      parseJson(await host.call("get_subagent_result", id), reasonValidator).reason,
      "terminal_generation_already_consumed",
    );
  } finally {
    await host.close();
  }
});

test("registered queued stop settles immediately without waiting for a nonexistent notice", async (t) => {
  const host = await fixture(t);
  try {
    host.spawn();
    const id = host.spawn();
    const record = host.manager.getRecord(id);
    assert.ok(record);
    assert.equal(record.status, "queued");
    const stopped = await host.call("stop_subagent", id);
    assert.match(stopped, /stopped and settled/);
    assert.doesNotMatch(stopped, /pending|wait.*notification/i);
    assert.equal(record.terminalResultGeneration, record.resultGeneration);
    assert.notEqual(record.resultConsumed, true);
    assert.equal(host.pending.length, 1, "queued cancellation never starts its runner");
    assert.match(await host.call("stop_subagent", id), /already settled/);
    await waitForGate();
    assert.equal(host.notices.length, 0);
    assert.match(await host.call("get_subagent_result", id), /Status: stopped/);
    assert.equal(
      parseJson(await host.call("get_subagent_result", id), reasonValidator).reason,
      "terminal_generation_already_consumed",
    );
  } finally {
    await host.close();
  }
});

test("a user-stopped epoch delivers the stopped notice by steer without triggering a turn", async (t) => {
  const host = await fixture(t);
  const registryKey = Symbol.for("choco-pi:stop-control/v1");
  let latchClosed = false;
  Object.defineProperty(globalThis, registryKey, {
    value: {
      protocol: "choco-pi:stop-control/v1",
      state: () => ({ epoch: 1, closed: latchClosed }),
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, registryKey);
  });
  try {
    const id = host.spawn();
    latchClosed = true;
    await host.call("stop_subagent", id);
    host.pending[0]();
    const record = host.manager.getRecord(id);
    assert.ok(record);
    await record.promise;
    await waitForGate();
    assert.equal(host.notices.length, 1);
    assert.deepEqual(host.deliveryOptions.at(-1), { deliverAs: "steer", triggerTurn: false });
    assert.match(await host.call("get_subagent_result", id), /preserved partial output/);
    assert.equal(record.consumedResultGeneration, record.resultGeneration);
  } finally {
    await host.close();
  }
});

test("after a root stop, late verdict-role completions reach the context like any other, never as a turn", async (t) => {
  const host = await fixture(t);
  const registryKey = Symbol.for("choco-pi:stop-control/v1");
  let latchClosed = false;
  Object.defineProperty(globalThis, registryKey, {
    value: {
      protocol: "choco-pi:stop-control/v1",
      state: () => ({ epoch: latchClosed ? 1 : 0, closed: latchClosed }),
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, registryKey);
  });
  const dir = await mkdtemp(join(tmpdir(), "stop-result-delivery-verdict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ReviewRoundStore(join(dir, "rounds"));
  const admit = async (agentType: string) => {
    const result = await store.admit({
      rootSessionId: "stop-result-delivery",
      workTask: "stop-delivery-task",
      agentType,
      entry: "agent",
    });
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("unreachable");
    return result.ticket;
  };
  try {
    const filler = host.spawn();
    host.actualManager().setVerdictScratchResolver(() => join(dir, "scratch"));
    const ids = [filler];
    for (const type of ["reviewer", "verifier"]) {
      ids.push(
        host.manager.spawn(host.pi, host.ctx, type, "check", {
          description: type,
          isBackground: true,
          isolated: true,
          reviewTicket: await admit(type),
        }),
      );
    }
    assert.deepEqual(
      ids.map((id) => host.manager.getRecord(id)?.status),
      ["running", "queued", "queued"],
    );
    latchClosed = true;
    const stop = host.actualManager().stopAllForRoot("stop-result-delivery");
    assert.equal(stop.agents, 3);
    host.pending[0]();
    await bounded(stop.settled, 5_000, "stop never settled");
    await waitForGate();
    const sent = host.notices.map((notice) => JSON.stringify(notice));
    t.diagnostic("completion messages sent: " + sent.length);
    for (const id of ids) {
      assert.equal(
        sent.filter((text) => text.includes("<task-id>" + id + "</task-id>")).length,
        1,
        "one context notification for " + id,
      );
    }
    for (const options of host.deliveryOptions) {
      assert.deepEqual(options, { deliverAs: "steer", triggerTurn: false });
    }
    assert.equal(
      sent.filter((text) => text.includes("Verdict record: MISSING - the run ended stopped"))
        .length > 0,
      true,
      "the verdict lines travel in the context message",
    );
  } finally {
    await host.close();
  }
});
