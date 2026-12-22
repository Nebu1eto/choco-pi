import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-version-probe-")));
process.env.CHOCO_PI_LSP_HOME = path.join(scratch, "lsp-home");
const { verifyToolBinary } = await import("../clients/installer/command-probe.ts");
const { checkProbeCache, resetProbeCacheStateForTesting, updateProbeCache } =
  await import("../clients/installer/probe-cache.ts");
const { readCommandVersion } = await import("../clients/installer/tool-status.ts");
const { analyzeFileFresh } = await import("../clients/mcp/review.ts");
const { setProjectTrustState } = await import("../clients/project-trust.ts");
setProjectTrustState("trusted");

const posix = { skip: process.platform === "win32" };

test.after(async () => {
  resetProbeCacheStateForTesting();
  await rm(scratch, { recursive: true, force: true });
});

async function executable(name: string, body: string): Promise<string> {
  const file = path.join(scratch, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function assertChildGone(file: string): Promise<void> {
  const pid = Number(await readFile(`${file}.pid`, "utf-8"));
  assert.ok(pid > 0, "the probe reported its child");
  for (let attempt = 0; attempt < 40 && isAlive(pid); attempt += 1) await delay(25);
  const survived = isAlive(pid);
  if (survived) process.kill(pid, "SIGKILL");
  assert.equal(survived, false, `the child of ${path.basename(file)} survived`);
}

const HANGING_PROBE = 'sleep 60 >/dev/null 2>&1 &\necho $! > "$0.pid"\nwait';

test(
  "a tool verification that times out stops its children and stays temporary",
  posix,
  async () => {
    const tool = await executable("hanging-tool", HANGING_PROBE);
    let transient = 0;
    const verified = await verifyToolBinary(
      tool,
      undefined,
      () => {
        transient += 1;
      },
      500,
    );
    assert.deepEqual([verified, transient], [false, 1]);
    await assertChildGone(tool);
  },
);

test("a cached ast-grep probe that times out stops its children", posix, async () => {
  const tool = await executable("hanging-ast-grep", HANGING_PROBE);
  await updateProbeCache("ast-grep", tool);
  assert.equal(await checkProbeCache("ast-grep"), undefined);
  await assertChildGone(tool);
});

test("a tool status probe that times out stops its children", posix, async () => {
  const tool = await executable("hanging-status", HANGING_PROBE);
  assert.equal(await readCommandVersion(tool), "");
  await assertChildGone(tool);
});

test("a fresh analysis that times out stops the worker's children", posix, async () => {
  const worker = path.join(scratch, "worker.mjs");
  await writeFile(
    worker,
    [
      'import { spawn } from "node:child_process";',
      'import { writeFile } from "node:fs/promises";',
      'const child = spawn("sleep", ["60"], { stdio: "ignore" });',
      "await writeFile(process.argv[1] + '.pid', String(child.pid));",
    ].join("\n"),
  );
  const outcome = await analyzeFileFresh(worker, "a.ts", scratch, {}, 1000);
  assert.deepEqual(outcome, { error: "fresh analyze timed out after 1000ms" });
  await assertChildGone(worker);
});

test("a probe reads end-of-file from stdin and reports its version", posix, async () => {
  const tool = await executable("stdin-tool", "cat >/dev/null\necho 1.2.3");
  let version = "";
  let transient = 0;
  const verified = await verifyToolBinary(
    tool,
    (output) => {
      version = output;
    },
    () => {
      transient += 1;
    },
    5000,
  );
  assert.deepEqual([verified, version, transient], [true, "1.2.3\n", 0]);
  assert.equal(await readCommandVersion(tool), "1.2.3");
});

test("only temporary probe failures are reported as temporary", posix, async () => {
  const outcomes: Array<[string, string, boolean, boolean]> = [
    ["exits-one", "exit 1", false, false],
    ["killed", "kill -KILL $$", false, true],
    ["transport", "echo 'Connection input stream is not set' >&2; exit 1", true, false],
  ];
  for (const [name, body, expected, expectedTransient] of outcomes) {
    let transient = false;
    const verified = await verifyToolBinary(await executable(name, body), undefined, () => {
      transient = true;
    });
    assert.deepEqual([name, verified, transient], [name, expected, expectedTransient]);
  }
  let missingIsTransient = false;
  const missing = await verifyToolBinary(path.join(scratch, "absent"), undefined, () => {
    missingIsTransient = true;
  });
  assert.deepEqual([missing, missingIsTransient], [false, false]);
});
