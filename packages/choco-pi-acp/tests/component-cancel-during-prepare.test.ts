import assert from "node:assert/strict";
import test from "node:test";

import { PiAcpAgent, type SessionStoreLike } from "../src/acp/agent.ts";
import { SessionManager } from "../src/acp/session-manager.ts";
import {
  PiRpcProcess,
  type PiPromptDisposition,
  type PiRpcExit,
  type PiRpcProcessLike,
} from "../src/pi-rpc/process.ts";
import type { PiCommands } from "../src/pi-rpc/protocol.ts";
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from "./helpers-fakes.ts";

interface ProcessSpawner {
  spawn(params: Parameters<typeof PiRpcProcess.spawn>[0]): Promise<PiRpcProcessLike>;
}

class CommandPiRpcProcess extends FakePiRpcProcess {
  commands: Promise<PiCommands> = Promise.resolve({ commands: [] });
  crash: (exit: PiRpcExit) => void = () => {};

  onExit(handler: (exit: PiRpcExit) => void): () => void {
    this.crash = handler;
    return () => {
      this.crash = () => {};
    };
  }

  getCommands(): Promise<PiCommands> {
    return this.commands;
  }
}

const SESSION_ID = "cancel-during-prepare";

const store: SessionStoreLike = {
  get: (sessionId) => ({
    sessionId,
    cwd: process.cwd(),
    sessionFile: "/nonexistent/session.jsonl",
    updatedAt: "",
  }),
  upsert() {},
  delete() {},
};

function newAgent(proc?: CommandPiRpcProcess, client = new FakeAgentSideConnection()): PiAcpAgent {
  const conn = asAgentConn(client);
  const agent = new PiAcpAgent(conn);
  const sessions = new SessionManager();
  Object.assign(agent, { sessions, store });
  if (proc) sessions.getOrCreate(SESSION_ID, { cwd: process.cwd(), mcpServers: [], conn, proc });
  return agent;
}

function say(agent: PiAcpAgent, text: string) {
  return agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text }] });
}

function drain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function settleRun(proc: FakePiRpcProcess): void {
  proc.emit({ type: "agent_start" });
  proc.emit({ type: "agent_settled" });
}

test("cancel while the session is restored answers cancelled and sends nothing", async () => {
  const proc = new CommandPiRpcProcess();
  const spawned = Promise.withResolvers<PiRpcProcessLike>();
  const spawner: ProcessSpawner = PiRpcProcess;
  const originalSpawn = spawner.spawn.bind(spawner);
  spawner.spawn = () => spawned.promise;
  try {
    const agent = newAgent();
    const answer = say(agent, "delete the branch");
    await drain();
    await agent.cancel({ sessionId: SESSION_ID });
    spawned.resolve(proc);
    await drain();
    settleRun(proc);
    assert.deepEqual(await answer, { stopReason: "cancelled" });
    assert.deepEqual(proc.prompts, []);

    const next = say(agent, "keep the branch");
    await drain();
    settleRun(proc);
    assert.deepEqual(await next, { stopReason: "end_turn" });
    assert.equal(proc.prompts.length, 1);
  } finally {
    spawner.spawn = originalSpawn;
  }
});

test("cancel while slash commands are looked up answers cancelled and sends nothing", async () => {
  for (const source of ["prompt", "extension"]) {
    const proc = new CommandPiRpcProcess();
    const commands = Promise.withResolvers<PiCommands>();
    proc.commands = commands.promise;
    const agent = newAgent(proc);

    const answer = say(agent, "/review main");
    await drain();
    await agent.cancel({ sessionId: SESSION_ID });
    commands.resolve({ commands: [{ name: "review", description: "", source }] });
    await drain();
    settleRun(proc);
    assert.deepEqual(await answer, { stopReason: "cancelled" }, source);
    assert.deepEqual(proc.prompts, [], source);
  }
});

test("a prompt queued after a cancel reports Pi's exit instead of cancelled", async () => {
  const proc = new CommandPiRpcProcess();
  const client = new FakeAgentSideConnection();
  const agent = newAgent(proc, client);

  const first = say(agent, "one");
  await drain();
  await agent.cancel({ sessionId: SESSION_ID });
  const second = say(agent, "two");
  await drain();
  proc.crash({ code: 47, signal: null });
  assert.deepEqual(await first, { stopReason: "cancelled" });
  assert.deepEqual(await second, { stopReason: "end_turn" });
  assert.equal(proc.prompts.length, 1);
  const last = client.updates.at(-1)?.update;
  assert.ok(last?.sessionUpdate === "agent_message_chunk" && last.content.type === "text");
  assert.match(last.content.text, /pi process exited \(code=47.*Queued prompts were not sent/);
});

test("a cancelled extension command answers cancelled, also while Pi runs on its own", async () => {
  const proc = new CommandPiRpcProcess();
  proc.commands = Promise.resolve({
    commands: [{ name: "slow", description: "", source: "extension" }],
  });
  const handled = Promise.withResolvers<PiPromptDisposition>();
  proc.promptResponder = () => handled.promise;
  const agent = newAgent(proc);

  proc.emit({ type: "agent_start" });
  const answer = say(agent, "/slow");
  await drain();
  assert.equal(proc.prompts.length, 1, "an extension command does not wait for Pi's own run");
  await agent.cancel({ sessionId: SESSION_ID });
  handled.resolve("handled");
  assert.deepEqual(await answer, { stopReason: "cancelled" });

  assert.deepEqual(await say(agent, "/slow"), { stopReason: "end_turn" });
});
