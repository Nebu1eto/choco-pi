import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { identifyProcess, isProcessAlive } from "../src/process-identity.ts";

test("a killed process its parent never collected counts as ended", async (t) => {
  const parent = spawn("sh", ["-c", "sleep 60 & echo $!; exec sleep 60"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => parent.kill("SIGKILL"));
  const printed = Promise.withResolvers<string>();
  parent.stdout.once("data", (chunk: Buffer) => {
    printed.resolve(chunk.toString("utf8"));
  });
  const pid = Number((await printed.promise).trim());
  const identity = await identifyProcess(pid);
  assert.ok(identity.started !== null);
  assert.equal(await isProcessAlive(identity), true);
  await delay(200);
  process.kill(pid, "SIGKILL");
  await delay(200);
  assert.equal(process.kill(pid, 0), true);
  assert.equal(await isProcessAlive(identity), false);
});

test("a reused process id is not the process that was recorded", async () => {
  const identity = await identifyProcess(process.pid);
  assert.equal(await isProcessAlive(identity), true);
  assert.equal(await isProcessAlive({ ...identity, started: "another start" }), false);
});
