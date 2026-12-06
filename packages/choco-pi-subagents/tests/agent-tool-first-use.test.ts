import assert from "node:assert/strict";
import test from "node:test";

import { AgentManager } from "../src/agent-manager.ts";
import subagentsExtension from "../src/index.ts";
import { createSdkFixture } from "./sdk-fixture.ts";

test("a session shutdown while the Agent tool loads its implementation starts nothing", async (t) => {
  const parent = await createSdkFixture(undefined, [subagentsExtension]);
  t.after(() => {
    parent.session.dispose();
  });
  let spawns = 0;
  t.mock.method(AgentManager.prototype, "spawn", () => {
    spawns += 1;
    return "never";
  });
  const runner = parent.session.extensionRunner;
  const agentTool = runner.getToolDefinition("Agent");
  assert.ok(agentTool);
  const signal = new AbortController().signal;
  const pending = agentTool.execute(
    "call",
    {
      prompt: "task",
      description: "task",
      subagent_type: "general-purpose",
      run_in_background: true,
    },
    signal,
    () => undefined,
    runner.createToolContext("call", signal),
  );
  const shutdown = runner.emit({ type: "session_shutdown", reason: "quit" });

  const result = await pending;
  await shutdown;
  const first = result.content[0];
  assert.equal(
    first?.type === "text" ? first.text : "",
    "Session changed while agent definitions were loading; nothing was started.",
  );
  assert.equal(spawns, 0);
});
