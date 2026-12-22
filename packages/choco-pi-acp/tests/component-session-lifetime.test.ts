import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { SessionManager } from "../src/acp/session-manager.ts";
import type { BoundaryValue } from "../src/boundary.ts";
import type { PiRpcExit } from "../src/pi-rpc/process.ts";
import { decodePiRpcEvent } from "../src/pi-rpc/protocol.ts";
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from "./helpers-fakes.ts";

const IDLE_MS = 60_000;

class ClosablePiProcess extends FakePiRpcProcess {
  closed = false;

  frame(value: BoundaryValue): void {
    this.emit(decodePiRpcEvent(value));
  }

  shutdown(): Promise<PiRpcExit> {
    this.closed = true;
    return Promise.resolve({ code: 0, signal: null });
  }

  dispose(): void {
    this.closed = true;
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createManager(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const manager = new SessionManager({ sessionIdleMs: IDLE_MS });
  const open = (sessionId: string) => {
    const proc = new ClosablePiProcess();
    const session = manager.getOrCreate(sessionId, {
      cwd: process.cwd(),
      mcpServers: [],
      conn: asAgentConn(new FakeAgentSideConnection()),
      proc,
    });
    return { proc, session };
  };
  const advance = async (ms: number) => {
    await flush();
    t.mock.timers.tick(ms);
    await flush();
  };
  return { manager, open, advance };
}

function subagentEntry(id: string, status: string, live: string[]): BoundaryValue {
  return {
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "choco-pi:host-bridge/subagent",
      data: { schema: 1, at: 0, event: status, agent: { id, status }, live },
    },
  };
}

function shellEntry(id: string, event: string, live: string[]): BoundaryValue {
  return {
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "choco-pi:host-bridge/shell",
      data: { schema: 1, at: 0, event, shell: { id }, live },
    },
  };
}

function statusFrame(subagents: BoundaryValue[], shells: BoundaryValue[]): BoundaryValue {
  return {
    type: "extension_ui_request",
    id: "progress",
    method: "setStatus",
    statusKey: "choco-pi.host-bridge",
    statusText: JSON.stringify({ schema: 1, at: 0, subagents, shells }),
  };
}

test("a run Pi starts itself holds the idle timer until it settles", async (t) => {
  const { open, advance } = createManager(t);
  const { proc } = open("self-started");

  proc.emit({ type: "agent_start" });
  await advance(IDLE_MS * 3);
  assert.equal(proc.closed, false, "a running agent must not be reaped");

  proc.emit({ type: "agent_settled" });
  await advance(IDLE_MS - 1);
  assert.equal(proc.closed, false, "the idle period starts when the run settles");
  await advance(1);
  assert.equal(proc.closed, true);
});

const backgroundWork: Array<{ name: string; started: BoundaryValue; finished: BoundaryValue }> = [
  {
    name: "a subagent entry",
    started: subagentEntry("a1", "running", ["a1"]),
    finished: subagentEntry("a1", "completed", ["a1"]),
  },
  {
    name: "a shell entry",
    started: shellEntry("s1", "started", ["s1"]),
    finished: shellEntry("s1", "exited", []),
  },
  {
    name: "a progress frame",
    started: statusFrame([{ id: "a1", status: "queued" }], []),
    finished: statusFrame([], []),
  },
];

for (const { name, started, finished } of backgroundWork) {
  test(`background work reported by ${name} holds the idle timer after the run settles`, async (t) => {
    const { open, advance } = createManager(t);
    const { proc } = open("background");

    proc.emit({ type: "agent_start" });
    proc.frame(started);
    proc.emit({ type: "agent_settled" });
    await advance(IDLE_MS * 3);
    assert.equal(proc.closed, false, "live background work must not be reaped");

    proc.frame(finished);
    await advance(IDLE_MS - 1);
    assert.equal(proc.closed, false, "the idle period starts when the work ends");
    await advance(1);
    assert.equal(proc.closed, true);
  });
}

test("the live-session cap closes only idle sessions and is restored once a busy one settles", async (t) => {
  const { manager, open, advance } = createManager(t);
  const turn = open("turn");
  const command = open("command");
  const idle = open("idle");
  const running = open("running");
  const reply = turn.session.prompt("long turn");
  command.session.beginClientPrompt();
  running.proc.emit({ type: "agent_start" });

  const first = open("first-opened");
  assert.deepEqual(manager.retainRecent("first-opened", 4), ["idle"]);
  await advance(0);
  assert.equal(idle.proc.closed, true);

  first.proc.frame(shellEntry("s1", "started", ["s1"]));
  const second = open("second-opened");
  assert.deepEqual(manager.retainRecent("second-opened", 4), [], "every other session is busy");
  await advance(0);
  assert.deepEqual(
    [turn, command, running, first, second].map(({ proc }) => proc.closed),
    [false, false, false, false, false],
  );

  turn.proc.emit({ type: "agent_settled" });
  assert.equal(await reply, "end_turn");
  await advance(5_000);
  assert.deepEqual(
    [turn, command, running, first, second].map(({ proc }) => proc.closed),
    [true, false, false, false, false],
  );
});

test("a run that starts right after settling keeps its session above the cap", async (t) => {
  const { manager, open, advance } = createManager(t);
  const goal = open("goal");
  goal.proc.emit({ type: "agent_start" });
  open("opened");
  assert.deepEqual(manager.retainRecent("opened", 1), []);

  goal.proc.emit({ type: "agent_settled" });
  await flush();
  goal.proc.emit({ type: "agent_start" });
  await advance(5_000);
  assert.equal(goal.proc.closed, false);
});
