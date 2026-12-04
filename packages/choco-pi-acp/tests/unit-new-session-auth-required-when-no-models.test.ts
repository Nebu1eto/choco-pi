import test from "node:test";
import assert from "node:assert/strict";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { PiAcpAgent, type SessionManagerLike } from "../src/acp/agent.ts";
import { PiAcpSession } from "../src/acp/session.ts";
import type { PiRpcEvent, PiRpcProcessLike } from "../src/pi-rpc/process.ts";
import type {
  PiAvailableModels,
  PiPromptDisposition,
  PiPromptImage,
  PiState,
} from "../src/pi-rpc/protocol.ts";
import { FakeAgentSideConnection, asAgentConn } from "./helpers-fakes.ts";

class SingleSessionManager implements SessionManagerLike {
  readonly closeCalls: string[] = [];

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

  close(sessionId: string): void {
    this.closeCalls.push(sessionId);
  }

  disposeAll(): void {}

  async shutdownAll(): Promise<void> {}
}

class NoModelsProcess implements PiRpcProcessLike {
  onEvent(_handler: (ev: PiRpcEvent) => void): () => void {
    return () => {};
  }

  prompt(_message: string, _images: PiPromptImage[] = []): Promise<PiPromptDisposition> {
    return Promise.resolve("started");
  }

  getAvailableModels(): Promise<PiAvailableModels> {
    return Promise.resolve({ models: [] });
  }

  getState(): Promise<PiState> {
    return Promise.resolve({ thinkingLevel: "medium" });
  }
}

test("PiAcpAgent: newSession throws AUTH_REQUIRED when pi reports zero available models", async () => {
  const conn = new FakeAgentSideConnection();

  const session = new PiAcpSession({
    sessionId: "s1",
    cwd: process.cwd(),
    mcpServers: [],
    proc: new NoModelsProcess(),
    conn: asAgentConn(conn),
  });

  const sessions = new SingleSessionManager(session);
  const agent = new PiAcpAgent(asAgentConn(conn), {});
  Object.assign(agent, { sessions });

  let threw = false;
  try {
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    threw = true;
    assert.equal(error.code, -32000);
    assert.match(error.message, /Configure an API key or log in with an OAuth provider/i);
  }

  assert.equal(threw, true);
  assert.deepEqual(sessions.closeCalls, ["s1"]);
});
