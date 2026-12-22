import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { launchLSP } from "../clients/lsp/launch.ts";
import { SpawnFailureError } from "../clients/safe-spawn.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

async function launchFailure(command: string, args: string[]): Promise<Error | undefined> {
  try {
    const launched = await launchLSP(command, args, { startupFailureWindowMs: 400 });
    launched.process.kill();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

test("launchLSP returns a live process once the startup window passes", async () => {
  const args = ["-e", "setInterval(() => {}, 1000)"];
  const launched = await launchLSP("node", args, { startupFailureWindowMs: 50 });
  try {
    assert.equal(path.basename(launched.command), "node");
    assert.deepEqual(launched.args, args);
    assert.ok(launched.pid > 0);
    assert.equal(launched.pid, launched.process.pid);
    assert.equal(launched.stdin, launched.process.stdin);
    assert.equal(launched.process.exitCode, null);
  } finally {
    launched.process.kill();
  }
});

test("launchLSP reports an immediate exit with its startup stderr", async () => {
  const failure = await launchFailure("node", [
    "-e",
    "process.stderr.write('bad start'); process.exit(3)",
  ]);
  assert.ok(failure && !(failure instanceof SpawnFailureError));
  assert.equal(
    failure.message,
    "LSP server node exited immediately with code 3. The binary may be missing or corrupted. stderr=bad start",
  );
});

test("launchLSP classifies a missing bare command", async () => {
  const failure = await launchFailure("lsp-sub-definitely-missing-binary", []);
  assert.ok(failure instanceof SpawnFailureError);
  assert.equal(failure.kind, "tool-not-found");
  assert.match(failure.message, /lsp-sub-definitely-missing-binary/);
});

test("launchLSP resolves a relative command against cwd", async () => {
  const failure = await launchFailure("./lsp-sub-missing/server", []);
  assert.ok(failure instanceof SpawnFailureError);
  assert.equal(failure.kind, "tool-not-found");
  assert.match(failure.message, /lsp-sub-missing/);
});
