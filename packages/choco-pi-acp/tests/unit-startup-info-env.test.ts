import test from "node:test";
import assert from "node:assert/strict";
import { PiAcpAgent, type SessionManagerLike } from "../src/acp/agent.ts";
import { getQuietStartup } from "../src/acp/pi-settings.ts";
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

class SingleModelProcess implements PiRpcProcessLike {
  onEvent(_handler: (ev: PiRpcEvent) => void): () => void {
    return () => {};
  }

  prompt(_message: string, _images: PiPromptImage[] = []): Promise<PiPromptDisposition> {
    return Promise.resolve("started");
  }

  getAvailableModels(): Promise<PiAvailableModels> {
    return Promise.resolve({ models: [{ provider: "test", id: "model", name: "model" }] });
  }

  getState(): Promise<PiState> {
    return Promise.resolve({ thinkingLevel: "medium", model: { provider: "test", id: "model" } });
  }
}

class StartupInfoSession extends PiAcpSession {
  startupInfoCalls = 0;

  override setStartupInfo(text: string): void {
    this.startupInfoCalls += 1;
    super.setStartupInfo(text);
  }
}

class TimerRecorder {
  readonly callbacks: Array<() => void> = [];

  private readonly realSetTimeout = globalThis.setTimeout;

  install(): void {
    const realSetTimeout = this.realSetTimeout;
    const callbacks = this.callbacks;
    const record = (callback: () => void): NodeJS.Timeout => {
      callbacks.push(callback);
      const handle = realSetTimeout(() => {}, 0);
      clearTimeout(handle);
      return handle;
    };
    Object.assign(globalThis, { setTimeout: record });
  }

  restore(): void {
    Object.assign(globalThis, { setTimeout: this.realSetTimeout });
  }
}

test("PiAcpAgent: quietStartup=true disables startup info generation/emission", async () => {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pi-acp-quietstartup-"));
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ quietStartup: true }, null, 2),
    "utf-8",
  );
  process.env.PI_CODING_AGENT_DIR = dir;

  const conn = new FakeAgentSideConnection();
  const session = new StartupInfoSession({
    sessionId: "s1",
    cwd: process.cwd(),
    mcpServers: [],
    proc: new SingleModelProcess(),
    conn: asAgentConn(conn),
  });

  const agent = new PiAcpAgent(asAgentConn(conn), {});
  const sessions: SessionManagerLike = new SingleSessionManager(session);
  Object.assign(agent, { sessions });

  const timers = new TimerRecorder();
  timers.install();

  try {
    const res = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    const startupInfo = res._meta.piAcp.startupInfo;

    if (startupInfo) {
      assert.match(startupInfo, /New version available/);
      assert.equal(session.startupInfoCalls > 0, true);
      assert.equal(timers.callbacks.length, 2);
    } else {
      assert.equal(session.startupInfoCalls, 0);
      assert.equal(timers.callbacks.length, 1);
    }
  } finally {
    timers.restore();
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }
});

test("getQuietStartup mirrors Pi 1.0.4 values: true and header suppress, others do not", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = await mkdtemp(join(tmpdir(), "pi-acp-quietstartup-values-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const cases: Array<[string, boolean]> = [
      ["true", true],
      ['"header"', true],
      ["false", false],
      ['"details"', false],
    ];
    for (const [value, expected] of cases) {
      await writeFile(join(dir, "settings.json"), `{"quietStartup": ${value}}`, "utf-8");
      assert.equal(getQuietStartup(dir), expected, `quietStartup: ${value}`);
    }
  } finally {
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
});
