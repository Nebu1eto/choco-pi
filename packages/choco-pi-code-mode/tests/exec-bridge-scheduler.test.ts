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
  const [kind, size, tag, unit = "x", exitCode = "0"] = command.split(" ");
  const entry = { chunks: [], closed: false, kind, held: undefined, exitCode: Number(exitCode) };
  if (kind === "say") Object.assign(entry, { chunks: [chunk(1, "hi")], closed: true });
  if (kind === "late") {
    setTimeout(() => {
      Object.assign(entry, { chunks: [chunk(1, unit.repeat(Number(size) - tag.length) + tag)], closed: true });
    }, 700);
  }
  return entry;
}

function answer(request, entry, upTo, closed) {
  const chunks = entry.chunks.filter(({ seq }) => seq > request.after_seq && seq <= upTo);
  respond(request, { chunks, nextSeq: upTo + 1, exited: closed, exitCode: closed ? entry.exitCode : null, closed, failure: null });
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

async function finishUnattended(
  manager: ExecSessionManager,
  count: number,
  command: (index: number) => string,
): Promise<number[]> {
  let exits = 0;
  const allExited = new Promise<void>((resolve) => {
    manager.onSessionExit(() => {
      exits += 1;
      if (exits === count) resolve();
    });
  });
  const started = await Promise.all(
    Array.from({ length: count }, (_, index) => start(manager, command(index))),
  );
  await allExited;
  return started.map(({ session_id }) => {
    assert.ok(session_id !== undefined, "the command yielded before it printed");
    return session_id;
  });
}

function leaveUnreadOutput(manager: ExecSessionManager, count: number): Promise<number[]> {
  return finishUnattended(manager, count, (index) => `late ${MIB} tail-${index}`);
}

function createMemoryProbe(): () => number {
  v8.setFlagsFromString("--expose-gc");
  const collector = new vm.Script("gc()");
  const gcContext = vm.createContext();
  return () => {
    collector.runInContext(gcContext);
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
  };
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
  const memoryHeld = createMemoryProbe();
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

test("a finished command whose output was dropped still reports its exit code", async () => {
  await withFakeManager(async (manager) => {
    const ids = await finishUnattended(manager, 50, (index) => `late ${MIB} tail-${index} x 7`);
    const dropped: number[] = [];
    for (const [index, session_id] of ids.entries()) {
      const result = await manager.write({ session_id, max_output_tokens: 1_000 });
      assert.equal(result.exit_code, 7);
      assert.equal(result.session_id, undefined);
      assert.equal(result.original_token_count, MIB / 4);
      if (result.output.endsWith(`tail-${index}`)) continue;
      assert.match(result.output, /unread output .* was dropped/);
      dropped.push(session_id);
    }
    assert.equal(dropped.length, 2);
    await assert.rejects(manager.write({ session_id: dropped[0]!, chars: "x" }), {
      message: `Process id ${dropped[0]} already exited with code 7; cannot write stdin`,
    });
    await assert.rejects(manager.write({ session_id: 51 }), { message: "Unknown process id 51" });
  });
});

test("unread non-Latin-1 output is charged for the two bytes each character takes", async () => {
  const memoryHeld = createMemoryProbe();
  await withFakeManager(async (manager) => {
    const before = memoryHeld();
    const ids = await finishUnattended(manager, 40, (index) => `late ${MIB / 2} tail-${index} 한`);
    await delay(50);
    const retained = (memoryHeld() - before) / MIB;
    assert.ok(retained < 24, `${retained.toFixed(1)} MiB stayed reachable`);
    assert.equal(ids.filter((id) => manager.hasSession(id)).length, 16);
  });
});

test("a finished command without unread output is retired and keeps its exit status", async () => {
  await withFakeManager(async (manager) => {
    const ids = await finishUnattended(manager, 40, () => "late 0  x 5");
    assert.deepEqual(
      ids.filter((id) => manager.hasSession(id)),
      [],
    );
    for (const session_id of ids) {
      const result = await manager.write({ session_id });
      assert.equal(result.exit_code, 5);
      assert.equal(result.output, "");
    }
  });
});

test("results that left the bounded history are never reported as unknown ids", async () => {
  await withFakeManager(async (manager) => {
    const runs = await Promise.all(
      Array.from({ length: 1_100 }, () => start(manager, "say", 10_000)),
    );
    assert.ok(runs.every(({ exit_code }) => exit_code === 0));
    const alreadyRead = await manager.write({ session_id: 1_000 });
    assert.equal(alreadyRead.exit_code, 0);
    assert.match(alreadyRead.output, /already returned/);
    await assert.rejects(manager.write({ session_id: 1 }), {
      message: "Process id 1 is no longer tracked; its exit code and output were discarded",
    });
    await assert.rejects(manager.write({ session_id: 1_101 }), {
      message: "Unknown process id 1101",
    });
  });
});

test("a second concurrent reader does not erase the replayable result", async () => {
  await withFakeManager(async (manager) => {
    const { session_id } = await start(manager, "late 10 tail");
    assert.ok(session_id !== undefined);
    const poll = () => manager.write({ session_id, yield_time_ms: 5_000 });
    const results = await Promise.all([poll(), poll()]);
    assert.deepEqual(results.map(({ output }) => output).sort(), ["", "xxxxxxtail"]);
    assert.equal((await poll()).output, "xxxxxxtail");
  });
});
