import test from "node:test";
import assert from "node:assert/strict";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { PiAcpAgent, type SessionManagerLike } from "../src/acp/agent.ts";
import { PiAcpSession } from "../src/acp/session.ts";
import type { PiRpcEvent, PiRpcProcessLike } from "../src/pi-rpc/process.ts";
import type {
  PiPromptDisposition,
  PiPromptImage,
  PiState,
  PiTurnMode,
} from "../src/pi-rpc/protocol.ts";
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

class TurnModeProcess implements PiRpcProcessLike {
  readonly prompts: string[] = [];
  steeringMode: PiTurnMode | null = null;
  followUpMode: PiTurnMode | null = null;
  setSteeringModeCalls = 0;
  setFollowUpModeCalls = 0;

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

  setSteeringMode(mode: PiTurnMode): Promise<void> {
    this.setSteeringModeCalls += 1;
    this.steeringMode = mode;

    return Promise.resolve();
  }

  setFollowUpMode(mode: PiTurnMode): Promise<void> {
    this.setFollowUpModeCalls += 1;
    this.followUpMode = mode;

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

const MODE_COMMANDS = [
  {
    command: "/steering",
    state: { steeringMode: "all" },
    next: "one-at-a-time",
    current: /Steering mode: all/,
    changed: /Steering mode set to: one-at-a-time/,
    usage: /Usage: \/steering/,
    applied: (proc: TurnModeProcess) => proc.steeringMode,
    calls: (proc: TurnModeProcess) => proc.setSteeringModeCalls,
  },
  {
    command: "/follow-up",
    state: { followUpMode: "one-at-a-time" },
    next: "all",
    current: /Follow-up mode: one-at-a-time/,
    changed: /Follow-up mode set to: all/,
    usage: /Usage: \/follow-up/,
    applied: (proc: TurnModeProcess) => proc.followUpMode,
    calls: (proc: TurnModeProcess) => proc.setFollowUpModeCalls,
  },
] as const;

for (const { command, state, next, current, changed, usage, applied, calls } of MODE_COMMANDS) {
  for (const { behavior, text, reply, mode } of [
    { behavior: "reports the current mode", text: command, reply: current, mode: null },
    { behavior: "sets the mode", text: `${command} ${next}`, reply: changed, mode: next },
    { behavior: "rejects an invalid value", text: `${command} nope`, reply: usage, mode: null },
  ]) {
    test(`PiAcpAgent: ${command} ${behavior}`, async () => {
      const conn = new FakeAgentSideConnection();
      const proc = new TurnModeProcess(state);
      const agent = agentWithSession(conn, proc);

      const res = await agent.prompt({ sessionId: "s1", prompt: [{ type: "text", text }] });

      assert.equal(res.stopReason, "end_turn");
      assert.match(agentMessageText(conn.updates.at(-1)), reply);
      assert.equal(applied(proc), mode);
      assert.equal(calls(proc), mode === null ? 0 : 1);
    });
  }
}
