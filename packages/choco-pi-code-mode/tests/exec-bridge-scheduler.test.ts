import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import v8 from "node:v8";
import vm from "node:vm";

import {
  createBridgeSessionRuntime,
  type BridgeExecSession,
} from "../src/tools/exec/bridge-session.ts";
import {
  createExecSessionManager,
  type ExecSessionManager,
} from "../src/tools/exec/session-manager.ts";

const MIB = 1024 * 1024;

const FAKE_BRIDGE = `#!/usr/bin/env node
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chunk = (seq, text) => ({ seq, stream: "stdout", chunk: Buffer.from(text).toString("base64") });
const processes = new Map();
const respond = (request, result) =>
  process.stdout.write(JSON.stringify({ request_id: request.request_id, ok: true, result, error: null }) + "\\n");

function start(command) {
  const [kind, size, tag] = command.split(" ");
  const entry = { chunks: [], closed: false, kind, held: undefined };
  if (kind === "say") Object.assign(entry, { chunks: [chunk(1, "hi")], closed: true });
  if (kind === "late") {
    setTimeout(() => {
      Object.assign(entry, { chunks: [chunk(1, "x".repeat(Number(size) - tag.length) + tag)], closed: true });
    }, 700);
  }
  return entry;
}

function answer(request, entry, upTo, closed) {
  const chunks = entry.chunks.filter(({ seq }) => seq > request.after_seq && seq <= upTo);
  respond(request, { chunks, nextSeq: upTo + 1, exited: closed, exitCode: closed ? 0 : null, closed, failure: null });
}

async function read(request) {
  const entry = processes.get(request.process_id);
  if (entry.kind === "overlap" && !entry.held) {
    entry.held = request;
    entry.chunks = [chunk(1, "one\\n"), chunk(2, "two\\n"), chunk(3, "three\\n")];
    return;
  }
  if (entry.kind === "overlap" && !entry.closed) {
    entry.closed = true;
    answer(entry.held, entry, 2, false);
    answer(request, entry, 3, true);
    return;
  }
  const deadline = Date.now() + request.wait_ms;
  const ready = () => entry.closed || entry.chunks.some(({ seq }) => seq > request.after_seq);
  while (!ready() && Date.now() < deadline) await delay(2);
  answer(request, entry, entry.chunks.length, entry.closed);
}

async function handle(request) {
  if (request.op === "exec") processes.set(request.process_id, start(request.argv.at(-1)));
  if (request.op === "read") return read(request);
  respond(request, {});
  if (request.op === "shutdown") process.exit(0);
}

let buffered = "";
let queue = Promise.resolve();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  const lines = (buffered + data).split("\\n");
  buffered = lines.pop();
  for (const line of lines) queue = queue.then(() => handle(JSON.parse(line)));
});
`;

async function withFakeBridge(run: (binary: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-scheduled-bridge-"));
  const binary = join(dir, "exec_bridge.js");
  await writeFile(binary, FAKE_BRIDGE, { mode: 0o755 });
  try {
    await run(binary);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withFakeManager(run: (manager: ExecSessionManager) => Promise<void>): Promise<void> {
  await withFakeBridge(async (binary) => {
    const manager = createExecSessionManager({
      bridgeBinaryPath: () => binary,
      minNonInteractiveExecYieldTimeMs: 250,
    });
    try {
      await run(manager);
    } finally {
      await manager.shutdown();
    }
  });
}

function start(manager: ExecSessionManager, cmd: string, yieldTimeMs = 250) {
  return manager.exec(
    { cmd, shell: "/bin/sh", login: false, yield_time_ms: yieldTimeMs },
    tmpdir(),
  );
}

async function leaveUnreadOutput(manager: ExecSessionManager, count: number): Promise<number[]> {
  let exits = 0;
  const allExited = new Promise<void>((resolve) => {
    manager.onSessionExit(() => {
      exits += 1;
      if (exits === count) resolve();
    });
  });
  const started = await Promise.all(
    Array.from({ length: count }, (_, index) => start(manager, `late ${MIB} tail-${index}`)),
  );
  await allExited;
  return started.map(({ session_id }) => {
    assert.ok(session_id !== undefined, "the command yielded before it printed");
    return session_id;
  });
}

test("overlapping foreground and background reads emit each line once", async () => {
  await withFakeBridge(async (binary) => {
    const runtime = createBridgeSessionRuntime(() => binary);
    let output = "";
    let exits = 0;
    const hooks = {
      isOwned: () => true,
      onOutput: (_session: BridgeExecSession, text: string) => {
        output += text;
      },
      onExit: () => {
        exits += 1;
      },
    };
    const session = runtime.create({
      id: 1,
      input: { command: "overlap", executionCommand: "overlap", executionEnv: {}, login: false },
      workdir: tmpdir(),
      shell: "/bin/sh",
      hooks,
    });
    await runtime.waitForStartup(session);
    await runtime.poll(session, hooks);
    await runtime.shutdown();
    assert.equal(output, "one\ntwo\nthree\n");
    assert.equal(session.exitCode, 0);
    assert.equal(exits, 1);
  });
});

test("silent sessions do not delay a new command's output", async () => {
  await withFakeManager(async (manager) => {
    await Promise.all(Array.from({ length: 8 }, () => start(manager, "silent")));
    const latencies: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await delay(200);
      const startedAt = performance.now();
      const result = await start(manager, "say", 10_000);
      latencies.push(performance.now() - startedAt);
      assert.equal(result.output, "hi");
      assert.equal(result.exit_code, 0);
    }
    assert.ok(Math.min(...latencies) < 100, `latencies were ${latencies.join(", ")} ms`);
  });
});

test("unread output of exited sessions stays complete within the memory budget", async () => {
  await withFakeManager(async (manager) => {
    const ids = await leaveUnreadOutput(manager, 16);
    for (const [index, session_id] of ids.entries()) {
      const result = await manager.write({ session_id, max_output_tokens: MIB });
      assert.equal(result.exit_code, 0);
      assert.equal(result.output.length, MIB);
      assert.ok(result.output.endsWith(`tail-${index}`));
    }
  });
});

test("unread output beyond the budget is compacted oldest first with a notice", async () => {
  v8.setFlagsFromString("--expose-gc");
  const collector = new vm.Script("gc()");
  const gcContext = vm.createContext();
  const memoryHeld = () => {
    collector.runInContext(gcContext);
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
  };
  await withFakeManager(async (manager) => {
    const before = memoryHeld();
    const ids = await leaveUnreadOutput(manager, 40);
    await delay(50);
    const retained = (memoryHeld() - before) / MIB;
    assert.ok(retained < 24, `${retained.toFixed(1)} MiB stayed reachable`);
    const uncompacted = ids.filter((id) => manager.hasSession(id));
    assert.equal(uncompacted.length, 16);

    const compactedIds = ids.filter((id) => !uncompacted.includes(id));
    for (const session_id of [...uncompacted, ...compactedIds]) {
      const index = ids.indexOf(session_id);
      const result = await manager.write({ session_id, max_output_tokens: 1_000 });
      assert.equal(result.exit_code, 0);
      assert.equal(result.original_token_count, MIB / 4);
      assert.ok(result.output.endsWith(`tail-${index}`));
      assert.equal(
        result.output.startsWith("[Earlier completed output omitted]\n"),
        compactedIds.includes(session_id),
      );
    }
  });
});
