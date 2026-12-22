import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  createBridgeSessionRuntime,
  type BridgeExecSession,
} from "../src/tools/exec/bridge-session.ts";
import { createExecSessionManager } from "../src/tools/exec/session-manager.ts";

const FAKE_BRIDGE = `#!/usr/bin/env node
const b64 = (s) => Buffer.from(s).toString("base64");
let reads = 0;
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    let result;
    if (req.op === "exec") result = { processId: req.process_id };
    else if (req.op === "read") {
      reads++;
      if (reads === 1) result = { chunks: [{ seq: 1, stream: "stdout", chunk: b64("head\\n") }], nextSeq: 2, exited: false, closed: false };
      else if (reads === 2) result = { chunks: [{ seq: 4, stream: "stdout", chunk: b64("tail\\n") }], nextSeq: 5, exited: true, exitCode: 0, closed: true };
      else result = { chunks: [], nextSeq: 5, exited: true, exitCode: 0, closed: true };
    } else if (req.op === "shutdown") { process.stdout.write(JSON.stringify({ request_id: req.request_id, ok: true, result: {}, error: null }) + "\\n"); process.exit(0); } else result = {};
    process.stdout.write(JSON.stringify({ request_id: req.request_id, ok: true, result, error: null }) + "\\n");
  }
});
`;

async function withFakeBridge<T>(run: (binary: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-fake-bridge-"));
  const binary = join(dir, "exec_bridge.js");
  await writeFile(binary, FAKE_BRIDGE, { mode: 0o755 });
  await chmod(binary, 0o755);
  try {
    return await run(binary);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const STALL_LIMIT_MS = 45_000;

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + STALL_LIMIT_MS;
  while (
    await access(file).then(
      () => false,
      () => true,
    )
  ) {
    if (Date.now() > deadline) assert.fail("the command never started");
    await delay(10);
  }
}

test("a seq gap from the bridge is surfaced in the output instead of hidden", async () => {
  await withFakeBridge(async (binary) => {
    const runtime = createBridgeSessionRuntime(() => binary);
    let output = "";
    let markExited = () => {};
    const exited = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    const hooks = {
      isOwned: () => true,
      onOutput: (_session: BridgeExecSession, text: string) => {
        output += text;
      },
      onExit: () => {
        markExited();
      },
    };
    const session = runtime.create({
      id: 1,
      input: { command: "x", executionCommand: "x", executionEnv: {}, tty: false, login: false },
      workdir: tmpdir(),
      shell: "/bin/sh",
      hooks,
    });
    await runtime.waitForStartup(session);
    await exited;
    await runtime.shutdown();
    assert.equal(session.droppedChunks, 2);
    assert.match(output, /^head\n/);
    assert.match(output, /discarded 2 unread output chunks \(up to 16 KiB\)/);
    assert.match(output, /tail\n$/);
    assert.equal(session.lastSeq, 4);
  });
});

test("a contiguous stream reports no drop", async () => {
  const manager = createExecSessionManager({});
  try {
    const result = await manager.exec(
      { cmd: "seq 1 200000", yield_time_ms: 60_000, max_output_tokens: 100 },
      process.cwd(),
      undefined,
      undefined,
    );
    assert.equal(result.exit_code, 0);
    assert.doesNotMatch(result.output, /exec_bridge discarded/);
  } finally {
    await manager.shutdown();
  }
});

test("a stalled host sees the drop at the head of the result even when the tail is truncated", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "choco-pi-stalled-host-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const releaser = new Worker(new URL("./exec-stall-releaser.ts", import.meta.url), {
    argv: [directory],
    workerData: gate.buffer,
  });
  t.after(() => releaser.terminate());
  await once(releaser, "online");
  const manager = createExecSessionManager({});
  t.after(() => manager.shutdown());
  const running = manager.exec(
    {
      cmd: [
        "touch started",
        "until [ -e stalled ]; do sleep 0.01; done",
        "head -c 16777216 /dev/zero | tr '\\0' 'x' | fold -w 200",
        "touch finished",
      ].join("; "),
      yield_time_ms: 120_000,
      max_output_tokens: 400,
    },
    directory,
    undefined,
    undefined,
  );
  await waitForFile(join(directory, "started"));
  releaser.postMessage("stall");
  const wake = Atomics.wait(gate, 0, 0, STALL_LIMIT_MS);
  assert.notEqual(wake, "timed-out", "the command finished while the host was stalled");
  const result = await running;
  assert.equal(result.exit_code, 0);
  assert.match(
    result.output,
    /^\[exec_bridge discarded \d+ unread output chunks \(up to \d+ KiB\) while the host was busy; this output is incomplete\]\n/,
  );
});
