import assert from "node:assert/strict";
import test from "node:test";
import { HookEngine } from "../src/index.ts";
import type { HookInput, HookSource, RawExecution } from "../src/index.ts";

const input = (toolUseId: string): HookInput => ({
  session_id: "s",
  transcript_path: "/tmp/t",
  cwd: process.cwd(),
  hook_event_name: "PostToolUse",
  tool_name: "Read",
  tool_use_id: toolUseId,
});

const skillSource: HookSource = {
  id: "skill",
  kind: "skill",
  hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "x", once: true }] }] },
};

test("overlapping runs execute a once skill hook at most once", async () => {
  let calls = 0;
  const engine = new HookEngine([skillSource], {
    command: (): Promise<RawExecution> => {
      calls++;
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  await Promise.all([engine.run(input("a")), engine.run(input("b"))]);
  await engine.run(input("c"));
  assert.equal(calls, 1);
});

test("a once skill hook whose overlapped run failed runs again later", async () => {
  let calls = 0;
  const engine = new HookEngine([skillSource], {
    command: (): Promise<RawExecution> => {
      calls++;
      return Promise.resolve(
        calls === 1
          ? { exitCode: 1, stdout: "", stderr: "failed" }
          : { exitCode: 0, stdout: "", stderr: "" },
      );
    },
  });
  await Promise.all([engine.run(input("a")), engine.run(input("b"))]);
  assert.equal(calls, 1);
  await engine.run(input("c"));
  await engine.run(input("d"));
  assert.equal(calls, 2);
});

for (const mode of ["async", "asyncRewake"] as const) {
  const backgroundSource: HookSource = {
    id: "skill",
    kind: "skill",
    hooks: {
      PostToolUse: [{ hooks: [{ type: "command", command: "x", once: true, [mode]: true }] }],
    },
  };

  test(`a once ${mode} skill hook never overlaps itself and succeeds once`, async () => {
    const held = Promise.withResolvers<RawExecution>();
    let calls = 0;
    const engine = new HookEngine([backgroundSource], {
      command: () => {
        calls++;
        return held.promise;
      },
    });
    await engine.run(input("a"));
    await engine.run(input("b"));
    assert.equal(calls, 1);
    held.resolve({ exitCode: 0, stdout: "", stderr: "" });
    await engine.waitForBackground();
    await engine.run(input("c"));
    await engine.waitForBackground();
    assert.equal(calls, 1);
  });

  test(`a once ${mode} skill hook that failed or was cancelled runs again later`, async () => {
    const runs: PromiseWithResolvers<RawExecution>[] = [];
    const engine = new HookEngine([backgroundSource], {
      command: () => {
        const run = Promise.withResolvers<RawExecution>();
        runs.push(run);
        return run.promise;
      },
    });
    await engine.run(input("a"));
    runs[0]?.resolve({ exitCode: 1, stdout: "", stderr: "failed" });
    await engine.waitForBackground();
    await engine.run(input("b"));
    assert.equal(runs.length, 2);
    engine.cancelBackground();
    await engine.run(input("c"));
    assert.equal(runs.length, 2);
    runs[1]?.resolve({ exitCode: 0, stdout: "", stderr: "" });
    await engine.waitForBackground();
    await engine.run(input("d"));
    assert.equal(runs.length, 3);
    runs[2]?.resolve({ exitCode: 0, stdout: "", stderr: "" });
    await engine.waitForBackground();
    await engine.run(input("e"));
    assert.equal(runs.length, 3);
  });
}
