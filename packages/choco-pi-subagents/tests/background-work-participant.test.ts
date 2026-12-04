import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { type AgentSession, createEventBus } from "@earendil-works/pi-coding-agent";
import {
  BACKGROUND_WORK_CHANGED_CHANNEL,
  BACKGROUND_WORK_REGISTRY_KEY,
  isBackgroundWorkChanged,
  readBackgroundWork,
} from "@choco-pi/shared/background-work";

import { AgentManager, type AgentManagerRunner } from "../src/agent-manager.ts";
import subagentsExtension from "../src/index.ts";
import { SubagentScheduler } from "../src/schedule.ts";
import { ScheduleStore, resolveStorePath } from "../src/schedule-store.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { loadExtension } from "./fixtures/load-extension.ts";
import { useProfileAgents } from "./fixtures/profile-agents.ts";
import { makeExtensionContext, modellessHost, sessionManagerWithId } from "./sdk-fixture.ts";
import { waitFor } from "./wait-for.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { ownMethod } from "./fixtures/own-method.ts";

type RuntimeValue = {} | null | undefined;
type BusHandler = (data: RuntimeValue) => void;

interface ChangeLogEntry {
  kind: "changed" | "notice";
  root?: string;
  total?: number;
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

function participantNames(): string[] {
  const slot: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    BACKGROUND_WORK_REGISTRY_KEY,
  )?.value;
  return slot instanceof Map ? [...slot.keys()].map(String) : [];
}

async function scratchCwd(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "bg-work-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function recordingBus(log: ChangeLogEntry[], events: { channel: string; data: RuntimeValue }[]) {
  const bus = createEventBus();
  const emit = (channel: string, data: RuntimeValue): void => {
    events.push({ channel, data });
    bus.emit(channel, data);
  };
  const on = (channel: string, handler: BusHandler): (() => void) => bus.on(channel, handler);
  on(BACKGROUND_WORK_CHANGED_CHANNEL, (data) => {
    assert.ok(isBackgroundWorkChanged(data), "changed events match the contract");
    log.push({
      kind: "changed",
      root: data.rootSessionId,
      total: readBackgroundWork(data.rootSessionId).total,
    });
  });
  return { emit, on };
}

function injectPendingRunner(t: TestContext, session: AgentSession, pending: Array<() => void>) {
  const runner: Pick<AgentManagerRunner, "runAgent" | "resumeAgent"> = {
    runAgent(_ctx, _type, _prompt, runOptions) {
      return new Promise((resolve) => {
        pending.push(() => {
          resolve({
            responseText: "done",
            session,
            aborted: runOptions.signal?.aborted === true,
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
  const spawn = ownMethod(AgentManager.prototype, "spawn");
  t.mock.method(
    AgentManager.prototype,
    "spawn",
    function (this: AgentManager, ...args: Parameters<AgentManager["spawn"]>) {
      Object.defineProperty(this, "runner", { value: runner, configurable: true, writable: true });
      return spawn.apply(this, args);
    },
  );
}

async function hostFixture(t: TestContext, options: { root?: string; cwd?: string } = {}) {
  const log: ChangeLogEntry[] = [];
  const events: { channel: string; data: RuntimeValue }[] = [];
  const root = options.root ?? "bg-root";
  const { emit, on } = recordingBus(log, events);
  const sdk = await modellessHost(t);
  sdk.session.dispose = () => undefined;
  const loaded = await loadExtension(subagentsExtension, {
    events: { emit, on },
    appendEntry: () => undefined,
    sendMessage: () => {
      log.push({ kind: "notice" });
    },
  });
  const pi = loaded.pi;

  const pending: Array<() => void> = [];
  injectPendingRunner(t, sdk.session, pending);
  const cwd = options.cwd ?? (await scratchCwd(t));
  const ctx = makeExtensionContext(sdk.ctx, {
    cwd,
    sessionManager: sessionManagerWithId(cwd, root),
  });
  const start = loaded.handlers.get("session_start");
  assert.ok(start);
  await start({ type: "session_start", reason: "startup" }, ctx);
  const key = Symbol.for("pi-subagents:manager");
  // SAFETY: The root activation owns this documented manager slot in this isolated test process.
  const registry = globalThis as typeof globalThis & {
    [key: symbol]:
      | (Pick<AgentManager, "spawn" | "getRecord" | "waitForAll"> & {
          getAllRecords(): readonly { id: string }[];
        })
      | undefined;
  };
  const manager = registry[key];
  assert.ok(manager);
  let closed = false;
  return {
    root,
    log,
    events,
    manager,
    pending,
    tool: loaded.tool,
    toolCtx: toolContext(ctx),
    spawnAgent: () =>
      manager.spawn(pi, ctx, "implementer", "p", {
        description: "background work",
        isBackground: true,
        isolated: true,
      }),
    async close() {
      if (closed) return;
      closed = true;
      for (const finish of pending) finish();
      await manager.waitForAll();
      const shutdown = loaded.handlers.get("session_shutdown");
      assert.ok(shutdown);
      await shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
    },
  };
}

const settleMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a running agent is outstanding for its own root only", async (t) => {
  const host = await hostFixture(t);
  try {
    assert.deepEqual(participantNames(), ["subagents"]);
    const id = host.spawnAgent();
    await settleMicrotasks();
    const work = readBackgroundWork(host.root);
    assert.equal(work.counts.subagent, 1);
    assert.equal(work.items[0]?.id, id);
    assert.equal(work.items[0]?.kind, "subagent");
    assert.equal(readBackgroundWork("another-root").total, 0);
    assert.ok(host.log.some((entry) => entry.kind === "changed" && entry.root === host.root));
  } finally {
    await host.close();
  }
});

test("a held completion notice stays outstanding until delivered, then a changed event reports it gone", async (t) => {
  const host = await hostFixture(t);
  try {
    const id = host.spawnAgent();
    await settleMicrotasks();
    const afterSpawn = host.log.length;
    for (const finish of host.pending) finish();
    await host.manager.waitForAll();
    await settleMicrotasks();
    const held = readBackgroundWork(host.root);
    assert.equal(held.counts.subagent, 0);
    assert.equal(held.counts.notification, 1);
    assert.equal(held.items[0]?.id, `notification:${id}`);

    await waitFor(() => host.log.some((entry) => entry.kind === "notice"), "notice delivered");
    await waitFor(
      () => host.log.at(-1)?.kind === "changed" && host.log.at(-1)?.total === 0,
      "changed event after delivery",
    );
    const sinceSpawn = host.log.slice(afterSpawn);
    const noticeAt = sinceSpawn.findIndex((entry) => entry.kind === "notice");
    const emptyAt = sinceSpawn.findIndex((entry) => entry.kind === "changed" && entry.total === 0);
    assert.ok(
      emptyAt > noticeAt,
      "no changed event reported an empty set before the notice was sent",
    );
    assert.equal(readBackgroundWork(host.root).total, 0);
  } finally {
    await host.close();
  }
});

test("a dynamic workflow counts while a step runs and stops counting once it idles awaiting workflow_update", async (t) => {
  await useProfileAgents(t);
  const host = await hostFixture(t);
  try {
    const run = host.tool("workflow_run");
    assert.ok(run);
    const started = await run.execute(
      "w",
      {
        name: "wf",
        dynamic: true,
        steps: [{ id: "a", subagent_type: "implementer", prompt: "do" }],
      },
      undefined,
      undefined,
      host.toolCtx,
    );
    const workflowId = /Workflow ID: (\S+)/.exec(textOf(started))?.[1];
    assert.ok(workflowId, textOf(started));
    await waitFor(() => host.pending.length > 0, "step agent started");
    await settleMicrotasks();
    const running = readBackgroundWork(host.root);
    assert.equal(running.counts.workflow, 1);
    assert.equal(running.counts.subagent, 1);
    assert.ok(running.items.some((item) => item.kind === "workflow" && item.id === workflowId));

    for (const finish of host.pending.splice(0)) finish();
    await waitFor(() => readBackgroundWork(host.root).total === 0, "workflow idle");
    const result = host.tool("get_workflow_result");
    assert.ok(result);
    const view = await result.execute(
      "r",
      { workflow_id: workflowId },
      undefined,
      undefined,
      host.toolCtx,
    );
    assert.match(textOf(view), /"status": "waiting"/);
    assert.equal(host.log.at(-1)?.kind === "changed" ? host.log.at(-1)?.total : undefined, 0);
  } finally {
    await host.close();
  }
});

test("a scheduled job that is not due yet is not outstanding work", async (t) => {
  const cwd = await scratchCwd(t);
  const root = "bg-schedule-root";
  const store = await ScheduleStore.open(resolveStorePath(cwd, root));
  const job = new SubagentScheduler().buildJob({
    name: "later",
    description: "later",
    schedule: "+1h",
    subagent_type: "implementer",
    prompt: "p",
  });
  assert.equal(await store.add(job), true);
  const host = await hostFixture(t, { root, cwd });
  try {
    const ready = () => host.events.find((event) => event.channel === "subagents:scheduler_ready");
    await waitFor(() => ready() !== undefined, "scheduler started");
    assert.deepEqual(ready()?.data, { sessionId: root, jobCount: 1 });
    await settleMicrotasks();
    assert.equal(host.manager.getAllRecords().length, 0);
    assert.equal(readBackgroundWork(root).total, 0);
  } finally {
    await host.close();
  }
});

test("session shutdown removes the participant and announces the change", async (t) => {
  const host = await hostFixture(t);
  host.spawnAgent();
  await settleMicrotasks();
  assert.equal(readBackgroundWork(host.root).counts.subagent, 1);
  const before = host.log.length;
  await host.close();
  assert.deepEqual(participantNames(), []);
  assert.equal(readBackgroundWork(host.root).total, 0);
  assert.ok(
    host.log.slice(before).some((entry) => entry.kind === "changed" && entry.root === host.root),
  );
});
