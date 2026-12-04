import assert from "node:assert/strict";
import test from "node:test";
import {
  getSgCommand,
  isSgAvailableAsync,
  sgCommandFor,
} from "../clients/dispatch/runners/utils/runner-helpers.ts";
import { safeSpawnAsync } from "../clients/safe-spawn.ts";

test("only the npx fallback carries the npx ast-grep prefix", () => {
  assert.deepEqual(sgCommandFor({ kind: "binary", command: "/opt/bin/sg" }), {
    cmd: "/opt/bin/sg",
    args: [],
  });
  assert.deepEqual(sgCommandFor({ kind: "npx" }), {
    cmd: "npx",
    args: ["--no", "--", "ast-grep"],
  });
  assert.deepEqual(sgCommandFor(undefined), { cmd: "npx", args: ["--no", "--", "ast-grep"] });
});

test("a resolved ast-grep binary runs without the npx prefix", async (t) => {
  if (!(await isSgAvailableAsync())) {
    t.skip("ast-grep is not resolvable in this environment");
    return;
  }
  const { cmd, args } = getSgCommand();
  if (cmd === "npx") {
    assert.deepEqual(args, ["--no", "--", "ast-grep"]);
  } else {
    assert.deepEqual(args, []);
  }
  const probe = await safeSpawnAsync(cmd, [...args, "--version"], { timeout: 10_000 });
  assert.equal(probe.status, 0, probe.stderr);
});
