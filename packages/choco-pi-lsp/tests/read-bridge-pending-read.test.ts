import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { registerReadBridge } from "../clients/read-bridge.ts";
import { createReadGuard } from "../clients/read-guard.ts";

test("a bridge read is visible to an immediately following checkEdit", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-read-bridge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "target.ts");
  await writeFile(filePath, "export const a = 1;\nexport const b = 2;\n");
  const guard = createReadGuard("read-bridge-pending");
  const bridge = registerReadBridge({
    getReadGuard: () => guard,
    getTurnIndex: () => 1,
    peekWriteIndex: () => 0,
    isRecordable: () => true,
  });
  assert.ok(bridge);
  bridge.recordRead({ filePath, requestedOffset: 1, requestedLimit: 2, consumer: "test" });
  const verdict = await guard.checkEdit(filePath, [1, 1]);
  assert.equal(verdict.action, "allow");
  assert.equal(guard.getReadHistory(filePath).length, 1);
});

test("checkEdit waits for a pending recording of the same path before deciding", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-read-pending-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "target.ts");
  await writeFile(filePath, "export const a = 1;\n");
  const guard = createReadGuard("read-guard-pending");
  let openGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const recording = gate.then(() =>
    guard.recordReadAsync({
      filePath,
      requestedOffset: 1,
      requestedLimit: 1,
      effectiveOffset: 1,
      effectiveLimit: 1,
      expandedByLsp: false,
      turnIndex: 1,
      writeIndex: 0,
      timestamp: Date.now(),
    }),
  );
  guard.trackPendingRead(filePath, recording);
  const verdict = guard.checkEdit(filePath, [1, 1]);
  const beforeGate = await Promise.race([
    verdict.then(() => "settled"),
    delay(200).then(() => "pending"),
  ]);
  assert.equal(beforeGate, "pending");
  openGate();
  assert.equal((await verdict).action, "allow");
});
