import assert from "node:assert/strict";
import test from "node:test";
import { killProcessTree } from "../clients/lsp/client/process.ts";
import { createLSPClient } from "../clients/lsp/client/create-client.ts";
import {
  createFakeLspPair,
  createTempRoot,
  delay,
  FakeChildProcess,
  latencyRecords,
  startFakeSession,
} from "./lsp-client-fake-server.ts";

const ESCALATION_WAIT_MS = 1650;

async function escalationsSince(previousCount: number) {
  const records = await latencyRecords("lsp_kill_escalation");
  return records.slice(previousCount);
}

function stubbornChild(): FakeChildProcess {
  const child = new FakeChildProcess();
  child.exitOnSignal = false;
  return child;
}

test("an already exited process is left alone unless the host is exiting", async () => {
  const exited = new FakeChildProcess();
  exited.simulateExit(0, null);
  await killProcessTree(exited, 0);
  assert.deepEqual(exited.receivedSignals, []);
  await killProcessTree(exited, 0, { processExiting: true });
  assert.deepEqual(exited.receivedSignals, ["SIGTERM"]);
});

test("a process that exits on SIGTERM is not escalated", async () => {
  const before = (await latencyRecords("lsp_kill_escalation")).length;
  const child = new FakeChildProcess();
  await killProcessTree(child, 0);
  assert.deepEqual(child.receivedSignals, ["SIGTERM"]);
  const fastChild = new FakeChildProcess();
  await killProcessTree(fastChild, 0, { fast: true });
  await delay(ESCALATION_WAIT_MS);
  assert.deepEqual(fastChild.receivedSignals, ["SIGTERM"]);
  assert.deepEqual(await escalationsSince(before), []);
});

test("a process that ignores SIGTERM is escalated to SIGKILL after the grace period", async () => {
  const before = (await latencyRecords("lsp_kill_escalation")).length;
  const child = stubbornChild();
  const startedAt = Date.now();
  await killProcessTree(child, 0);
  assert.ok(Date.now() - startedAt >= 1400);
  assert.deepEqual(child.receivedSignals, ["SIGTERM", "SIGKILL"]);
  const escalations = await escalationsSince(before);
  assert.deepEqual(
    escalations.map((record) => [record.filePath, record.durationMs, record.metadata]),
    [["", 1500, { pid: 0, platform: "posix", method: "SIGKILL", fast: false }]],
  );
});

test("fast termination returns at once and escalates in the background", async () => {
  const before = (await latencyRecords("lsp_kill_escalation")).length;
  const child = stubbornChild();
  await killProcessTree(child, 0, { fast: true });
  assert.deepEqual(child.receivedSignals, ["SIGTERM"]);
  await delay(ESCALATION_WAIT_MS);
  assert.deepEqual(child.receivedSignals, ["SIGTERM", "SIGKILL"]);
  const escalations = await escalationsSince(before);
  assert.deepEqual(
    escalations.map((record) => record.metadata),
    [{ pid: 0, platform: "posix", method: "SIGKILL", fast: true }],
  );
});

async function shutdownRecordFor(root: string) {
  const records = await latencyRecords("lsp_client_shutdown");
  const matching = records.filter((record) => record.filePath === root);
  assert.equal(matching.length, 1);
  return matching[0]?.metadata;
}

test("a graceful shutdown is logged with its outcome", async () => {
  const session = await startFakeSession({ serverId: "graceful" });
  await session.client.shutdown();
  assert.deepEqual(await shutdownRecordFor(session.root), {
    serverId: "graceful",
    pid: 0,
    fast: false,
    processExiting: false,
    shutdownRequestTimedOut: false,
    exitNotifyTimedOut: false,
    shutdownOutcome: "graceful",
  });
  session.close();
});

test("a fast shutdown skips the shutdown handshake", async () => {
  const session = await startFakeSession({ serverId: "quick" });
  await session.client.shutdown({ fast: true, processExiting: true });
  const metadata = await shutdownRecordFor(session.root);
  assert.equal(metadata?.shutdownOutcome, "fast");
  assert.equal(metadata?.processExiting, true);
  assert.deepEqual(session.server.requestsFor("shutdown"), []);
  assert.deepEqual(session.child.receivedSignals, ["SIGTERM"]);
  session.close();
});

test("an unanswered shutdown request is forced", async () => {
  const session = await startFakeSession({
    serverId: "stuck",
    responders: { shutdown: () => new Promise(() => {}) },
  });
  await session.client.shutdown();
  const metadata = await shutdownRecordFor(session.root);
  assert.equal(metadata?.shutdownOutcome, "forced");
  assert.equal(metadata?.shutdownRequestTimedOut, true);
  assert.equal(metadata?.exitNotifyTimedOut, false);
  assert.deepEqual(session.child.receivedSignals, ["SIGTERM"]);
  session.close();
});

test("an unexpected server exit is logged with the startup stderr tail", async () => {
  const pair = createFakeLspPair({
    initialize: async () => {
      pair.stderr.write("warming up\n");
      await delay(20);
      return { capabilities: {} };
    },
  });
  const root = await createTempRoot();
  const client = await createLSPClient({ serverId: "crashy", process: pair.lspProcess, root });
  assert.equal(client.recentStderr(), "warming up");
  pair.child.simulateExit(9, null);
  assert.equal(client.checkAlive(), "LSP server crashy exited with code 9. stderr: warming up");
  const records = await latencyRecords("lsp_server_unexpected_exit");
  assert.deepEqual(
    records.filter((record) => record.filePath === root).map((record) => record.metadata),
    [{ serverId: "crashy", pid: 0, exitCode: 9, exitSignal: null, stderrTail: "warming up" }],
  );
  pair.close();
});

test("a server still running two seconds after a failed initialize is SIGKILLed", async () => {
  const pair = createFakeLspPair({ initialize: () => new Promise(() => {}) });
  pair.child.exitOnSignal = false;
  const root = await createTempRoot();
  await assert.rejects(
    createLSPClient({ serverId: "hung", process: pair.lspProcess, root, initializeTimeoutMs: 20 }),
    /Timeout after 20ms/,
  );
  assert.deepEqual(pair.child.receivedSignals, ["SIGTERM"]);
  await delay(2100);
  assert.deepEqual(pair.child.receivedSignals, ["SIGTERM", "SIGKILL", "SIGKILL"]);
  pair.close();
});
