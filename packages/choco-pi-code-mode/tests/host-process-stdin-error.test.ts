import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodeModeHostProcess } from "../src/tools/code-mode/host-process.ts";

test(
  "a host that closes stdin reports EPIPE through onFailure instead of crashing the process",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "code-mode-host-epipe-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const binary = join(dir, "closes-stdin.sh");
    await writeFile(binary, "#!/bin/sh\nexec 0<&-\nsleep 5\n");
    await chmod(binary, 0o755);
    let reportFailure: (error: Error) => void = () => undefined;
    const failure = new Promise<Error>((resolve) => {
      reportFailure = resolve;
    });
    const host = new CodeModeHostProcess({
      binary,
      onMessage: () => undefined,
      onFailure: (error) => {
        host.kill();
        reportFailure(error);
      },
    });
    t.after(() => {
      host.kill();
    });
    host.start();
    const probe = setInterval(() => {
      if (host.running) host.send({ type: "probe", padding: "x".repeat(1024) });
    }, 10);
    t.after(() => {
      clearInterval(probe);
    });
    const error = await failure;
    assert.match(error.message, /EPIPE/);
  },
);
