import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPiCommand, resolvePiLaunch } from "../src/pi-rpc/command.ts";

test("defaultPiCommand: uses the shell-independent pi name", () => {
  const originalPlatform = process.platform;

  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    assert.equal(defaultPiCommand({}), "pi");

    Object.defineProperty(process, "platform", { value: "darwin" });
    assert.equal(defaultPiCommand({}), "pi");
  } finally {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  }
});

test("resolvePiLaunch: resolves an exact executable from PATH without a shell", async () => {
  const root = mkdtempSync(join(tmpdir(), "choco-pi-command-"));
  const bin = join(root, "bin with spaces");
  const executable = join(bin, "pi");
  mkdirSync(bin);
  writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  chmodSync(executable, 0o755);

  assert.deepEqual(await resolvePiLaunch(undefined, { PATH: bin }, "darwin"), {
    command: executable,
    argsPrefix: [],
  });
});
