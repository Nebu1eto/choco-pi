import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { type BoundaryValue, parseJsonLine } from "../src/boundary.ts";
import { numberField, recordField, stringField } from "../src/pi-rpc/protocol.ts";

const RESPONSE_TIMEOUT_MS = 10_000;

type WireFixture = {
  root: string;
  projectDir: string;
  child: ChildProcessWithoutNullStreams;
  wire: AcpWire;
};

function fakePiSource(modelsJson: string): string {
  return [
    "#!/usr/bin/env node",
    'if (process.argv.includes("--version")) { process.stdout.write("0.0.0-wire\\n"); process.exit(0); }',
    'const readline = require("node:readline");',
    "const rl = readline.createInterface({ input: process.stdin });",
    'rl.on("line", (line) => {',
    "  const request = JSON.parse(line);",
    "  let data = {};",
    '  if (request.type === "get_state") data = { sessionId: "wire-session", thinkingLevel: "medium", model: { provider: "test", id: "model" } };',
    `  if (request.type === "get_available_models") data = { models: ${modelsJson} };`,
    '  if (request.type === "get_commands") data = { commands: [] };',
    '  if (request.type === "prompt") data = { disposition: "started" };',
    '  process.stdout.write(JSON.stringify({ type: "response", id: request.id, command: request.type, success: true, data }) + "\\n");',
    '  if (request.type === "prompt") process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "confirm", method: "confirm", title: "Proceed?" }) + "\\n");',
    "});",
    'process.on("SIGTERM", () => process.exit(0));',
    "",
  ].join("\n");
}

class AcpWire {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #messages: BoundaryValue[] = [];
  readonly #listeners = new Set<() => void>();
  #buffered = "";
  #exited = false;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    child.stdout.on("data", (chunk: Buffer) => {
      this.#buffered += chunk.toString("utf8");
      const lines = this.#buffered.split("\n");
      this.#buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) this.#messages.push(parseJsonLine(line));
      }
      this.#notify();
    });
    child.once("exit", () => {
      this.#exited = true;
      this.#notify();
    });
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  send(id: string, method: string, params: BoundaryValue): void {
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  }

  methods(): string[] {
    return this.#messages.flatMap((message) => stringField(message, "method") ?? []);
  }

  response(id: string): Promise<BoundaryValue> {
    return this.#waitFor((message) => stringField(message, "id") === id, `response ${id}`);
  }

  incomingRequest(method: string): Promise<BoundaryValue> {
    return this.#waitFor(
      (message) =>
        stringField(message, "method") === method && numberField(message, "id") !== undefined,
      `request ${method}`,
    );
  }

  #waitFor(predicate: (message: BoundaryValue) => boolean, label: string): Promise<BoundaryValue> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = this.#messages.find(predicate);
        if (found !== undefined) {
          cleanup();
          resolve(found);
        } else if (this.#exited) {
          cleanup();
          reject(new Error(`adapter exited before ${label}`));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${label}`));
      }, RESPONSE_TIMEOUT_MS);
      const cleanup = () => {
        clearTimeout(timer);
        this.#listeners.delete(check);
      };
      this.#listeners.add(check);
      check();
    });
  }

  exit(): Promise<[number | null, NodeJS.Signals | null]> {
    const child = this.#child;
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve([child.exitCode, child.signalCode]);
    }
    return new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        resolve([code, signal]);
      });
    });
  }
}

async function startAdapter(label: string, modelsJson: string): Promise<WireFixture> {
  const root = await mkdtemp(join(tmpdir(), `choco-pi-acp-wire-${label}-`));
  const projectDir = join(root, "project");
  const chocoHome = join(root, "choco-home");
  await Promise.all([mkdir(projectDir), mkdir(chocoHome)]);
  const fakePi = join(root, "fake-pi");
  await writeFile(fakePi, fakePiSource(modelsJson), { mode: 0o755 });
  await chmod(fakePi, 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    CHOCO_PI_STANDALONE: "1",
    CHOCO_PI_HOME: chocoHome,
    PI_ACP_PI_COMMAND: fakePi,
  };
  delete env.CHOCO_PI_LAUNCHER;

  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "..", "bin", "choco-pi-acp.ts")],
    {
      cwd: projectDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    },
  );
  return { root, projectDir, child, wire: new AcpWire(child) };
}

async function stopAdapter(fixture: WireFixture): Promise<void> {
  const { child, wire } = fixture;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await wire.exit();
  await rm(fixture.root, { recursive: true, force: true });
}

async function openSessionAndPrompt(
  fixture: WireFixture,
  clientCapabilities: BoundaryValue,
): Promise<void> {
  const { wire } = fixture;
  wire.send("init", "initialize", { protocolVersion: 1, clientCapabilities });
  const initialized = await wire.response("init");
  const initResult = recordField(initialized, "result");
  assert.equal(numberField(initResult, "protocolVersion"), 1);
  assert.equal(stringField(recordField(initResult, "agentInfo"), "title"), "pi ACP adapter");

  wire.send("new", "session/new", { cwd: fixture.projectDir, mcpServers: [] });
  const created = await wire.response("new");
  assert.equal(recordField(created, "error"), undefined);
  assert.equal(stringField(recordField(created, "result"), "sessionId"), "wire-session");

  wire.send("prompt", "session/prompt", {
    sessionId: "wire-session",
    prompt: [{ type: "text", text: "hello" }],
  });
}

test("stdio wire: ACP v1 session over stdio routes extension confirm through advertised form elicitation", async () => {
  const fixture = await startAdapter(
    "session",
    '[{ provider: "test", id: "model", name: "Model" }]',
  );
  try {
    const { wire } = fixture;
    await openSessionAndPrompt(fixture, { elicitation: { form: {} } });
    const elicitation = await wire.incomingRequest("elicitation/create");
    const params = recordField(elicitation, "params");
    assert.equal(stringField(params, "mode"), "form");
    assert.equal(stringField(params, "sessionId"), "wire-session");
    assert.equal(wire.methods().includes("session/request_permission"), false);

    fixture.child.stdin.end();
    assert.deepEqual(await wire.exit(), [0, null]);
  } finally {
    await stopAdapter(fixture);
  }
});

test("stdio wire: without an elicitation capability extension confirm falls back to session/request_permission", async () => {
  const fixture = await startAdapter(
    "fallback",
    '[{ provider: "test", id: "model", name: "Model" }]',
  );
  try {
    const { wire } = fixture;
    await openSessionAndPrompt(fixture, {});
    const permission = await wire.incomingRequest("session/request_permission");
    assert.equal(stringField(recordField(permission, "params"), "sessionId"), "wire-session");
    assert.equal(wire.methods().includes("elicitation/create"), false);

    fixture.child.stdin.end();
    assert.deepEqual(await wire.exit(), [0, null]);
  } finally {
    await stopAdapter(fixture);
  }
});

test("stdio wire: a newer client protocol still negotiates v1 and session/new keeps the auth-required error", async () => {
  const fixture = await startAdapter("auth", "[]");
  try {
    const { wire } = fixture;
    wire.send("init", "initialize", { protocolVersion: 2, clientCapabilities: {} });
    const initialized = await wire.response("init");
    assert.equal(numberField(recordField(initialized, "result"), "protocolVersion"), 1);

    wire.send("new", "session/new", { cwd: fixture.projectDir, mcpServers: [] });
    const rejected = await wire.response("new");
    assert.equal(recordField(rejected, "result"), undefined);
    assert.equal(numberField(recordField(rejected, "error"), "code"), -32000);

    fixture.child.stdin.end();
    assert.deepEqual(await wire.exit(), [0, null]);
  } finally {
    await stopAdapter(fixture);
  }
});
