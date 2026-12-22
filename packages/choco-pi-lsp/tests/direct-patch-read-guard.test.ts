import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createHost, withEnv } from "./extension-host-support.ts";

test("a direct patch needs a read of the file, and a shell read counts", async (t) => {
  withEnv(t, { CHOCO_PI_LSP_STARTUP_MODE: "minimal", CHOCO_PI_CODE_EXPLORATION_GATE: "off" });
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "lsp-direct-patch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "a.ts"), "export const value = 1;\n");
  const past = new Date("2000-01-01T00:00:00Z");
  await utimes(join(cwd, "a.ts"), past, past);
  const { runner, errors } = await createHost(cwd, createEventBus());
  await runner.emit({ type: "session_start", reason: "startup" });
  const patch = (target: string, toolCallId: string) =>
    runner.emitToolCall({
      type: "tool_call",
      toolName: "apply_patch",
      toolCallId,
      input: { input: `*** Begin Patch\n${target}\n*** End Patch` },
    });
  const update = "*** Update File: a.ts\n@@\n-export const value = 1;\n+export const value = 2;";

  const blocked = await patch(update, "patch-1");
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /Edit without read/);
  assert.equal(await patch("*** Add File: b.ts\n+export {};", "patch-2"), undefined);

  await runner.emitToolResult({
    type: "tool_result",
    toolName: "exec_command",
    toolCallId: "shell-1",
    input: { cmd: "cat a.ts" },
    content: [{ type: "text", text: "export const value = 1;" }],
    details: { exit_code: 0 },
    isError: false,
  });
  assert.equal(await patch(update, "patch-3"), undefined);
  await runner.emit({ type: "session_shutdown", reason: "quit" });
  assert.deepEqual(errors, []);
});
