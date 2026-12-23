import assert from "node:assert/strict";
import { access, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createExecSessionManager } from "../src/tools/exec/session-manager.ts";

const FAKE_BRIDGE = join(import.meta.dirname, "final-read-bridge.ts");

async function fileAppears(file: string): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    const found = await access(file).then(
      () => true,
      () => false,
    );
    if (found) return;
    await delay(5);
  }
  assert.fail(`${file} never appeared`);
}

test("a write aborted during its final bridge read leaves the output for the next poll", async () => {
  const directory = await mkdtemp(join(tmpdir(), "choco-pi-final-read-"));
  const bridge = join(directory, "bridge");
  await symlink(FAKE_BRIDGE, bridge);
  const manager = createExecSessionManager({ bridgeBinaryPath: () => bridge });
  try {
    const started = await manager.exec(
      { cmd: "x", tty: true, login: false, yield_time_ms: 250 },
      tmpdir(),
    );
    assert.ok(started.session_id);
    const controller = new AbortController();
    const aborted = manager.write(
      { session_id: started.session_id, chars: "go", yield_time_ms: 250 },
      controller.signal,
    );
    const rejected = assert.rejects(aborted, { name: "AbortError" });
    await fileAppears(join(directory, "held"));
    controller.abort();
    await writeFile(join(directory, "release"), "");
    await rejected;
    const next = await manager.write({
      session_id: started.session_id,
      chars: "more",
      yield_time_ms: 250,
    });
    assert.equal(next.output, "IMPORTANT");
  } finally {
    await manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
