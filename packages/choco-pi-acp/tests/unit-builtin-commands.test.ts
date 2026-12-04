import test from "node:test";
import assert from "node:assert/strict";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { PiAcpAgent, type SessionManagerLike } from "../src/acp/agent.ts";
import { PiAcpSession } from "../src/acp/session.ts";
import type { PiRpcEvent, PiRpcProcessLike } from "../src/pi-rpc/process.ts";
import type { PiPromptDisposition, PiPromptImage, PiState } from "../src/pi-rpc/protocol.ts";
import { FakeAgentSideConnection, asAgentConn } from "./helpers-fakes.ts";

class SingleSessionManager implements SessionManagerLike {
  private readonly session: PiAcpSession;

  constructor(session: PiAcpSession) {
    this.session = session;
  }

  create(): Promise<PiAcpSession> {
    return Promise.resolve(this.session);
  }

  maybeGet(): PiAcpSession {
    return this.session;
  }

  get(): PiAcpSession {
    return this.session;
  }

  getOrCreate(): PiAcpSession {
    return this.session;
  }

  close(): void {}

  disposeAll(): void {}

  async shutdownAll(): Promise<void> {}
}

class BuiltinCommandProcess implements PiRpcProcessLike {
  readonly prompts: string[] = [];
  sessionName: string | null = null;

  private readonly state: PiState;

  constructor(state: PiState) {
    this.state = state;
  }

  onEvent(_handler: (ev: PiRpcEvent) => void): () => void {
    return () => {};
  }

  prompt(message: string, _images: PiPromptImage[] = []): Promise<PiPromptDisposition> {
    this.prompts.push(message);
    return Promise.resolve("started");
  }

  getState(): Promise<PiState> {
    return Promise.resolve(this.state);
  }

  setSessionName(name: string): Promise<void> {
    this.sessionName = name;

    return Promise.resolve();
  }
}

function agentWithSession(conn: FakeAgentSideConnection, proc: PiRpcProcessLike): PiAcpAgent {
  const agent = new PiAcpAgent(asAgentConn(conn));
  const session = new PiAcpSession({
    sessionId: "s1",
    cwd: process.cwd(),
    mcpServers: [],
    proc,
    conn: asAgentConn(conn),
    fileCommands: [],
  });
  const sessions: SessionManagerLike = new SingleSessionManager(session);
  Object.assign(agent, { sessions });
  return agent;
}

function agentMessageText(notification: SessionNotification | undefined): string {
  const update = notification?.update;
  if (update?.sessionUpdate !== "agent_message_chunk") {
    throw new Error(`expected agent_message_chunk, got ${String(update?.sessionUpdate)}`);
  }
  const content = update.content;
  if (content.type !== "text") {
    throw new Error(`expected text content, got ${content.type}`);
  }
  return content.text;
}

function sessionInfoTitle(updates: readonly SessionNotification[]): string | null {
  for (const notification of updates) {
    const update = notification.update;
    if (update.sessionUpdate === "session_info_update") return update.title ?? null;
  }
  return null;
}

test("PiAcpAgent: /steering is handled adapter-side", async () => {
  const conn = new FakeAgentSideConnection();
  const proc = new BuiltinCommandProcess({ steeringMode: "one-at-a-time" });
  const agent = agentWithSession(conn, proc);

  const res = await agent.prompt({
    sessionId: "s1",
    prompt: [{ type: "text", text: "/steering" }],
  });

  assert.equal(res.stopReason, "end_turn");
  assert.equal(proc.prompts.length, 0);
  assert.match(agentMessageText(conn.updates.at(-1)), /Steering mode: one-at-a-time/);
});

test("PiAcpAgent: /name sets session display name adapter-side", async () => {
  const conn = new FakeAgentSideConnection();
  const proc = new BuiltinCommandProcess({});
  const agent = agentWithSession(conn, proc);

  const res = await agent.prompt({
    sessionId: "s1",
    prompt: [{ type: "text", text: "/name My Session" }],
  });

  assert.equal(res.stopReason, "end_turn");
  assert.equal(proc.prompts.length, 0);
  assert.equal(proc.sessionName, "My Session");
  assert.equal(sessionInfoTitle(conn.updates), "My Session");
  assert.match(agentMessageText(conn.updates.at(-1)), /Session name set: My Session/);
});
