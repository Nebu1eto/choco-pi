import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { scratchDirFor, scratchEnv, scratchRootFor } from "@choco-pi/shared/scratch-path";
import { registerAgents } from "../src/agent-types.ts";
import { SUBAGENT_SCRATCH_ENTRY, runAgent } from "../src/agent-runner.ts";
import { buildAgentPrompt, buildSubagentRuntimeContext } from "../src/prompts.ts";
import { unregisterChildSessionId } from "../src/child-context.ts";
import type { AgentConfig } from "../src/types.ts";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createSdkFixture } from "./sdk-fixture.ts";

const SCRATCH_ENV_KEYS = ["PI_ROOT_SESSION_ID", "PI_SCRATCH_DIR", "PI_PREVIOUS_SCRATCH_DIR"];
const ambientScratchEnv = new Map<string, string>();
before(() => {
  for (const key of SCRATCH_ENV_KEYS) {
    const value = process.env[key];
    if (value === undefined) continue;
    ambientScratchEnv.set(key, value);
    delete process.env[key];
  }
});
after(() => {
  for (const [key, value] of ambientScratchEnv) process.env[key] = value;
});

function config(sessionDir: string): AgentConfig {
  return {
    name: "scratch-probe",
    description: "scratch lineage probe",
    builtinToolNames: ["read"],
    extensions: false,
    skills: false,
    systemPrompt: "scratch probe",
    promptMode: "replace",
    persistSession: true,
    sessionDir,
  };
}

test("the runtime context builder places the scratch line outside the static system prompt", () => {
  const env = { isGitRepo: false, branch: "", platform: "darwin" };
  const base: AgentConfig = {
    name: "x",
    description: "",
    extensions: false,
    skills: false,
    systemPrompt: "body",
    promptMode: "replace",
  };
  const systemPrompt = buildAgentPrompt(base, "/w", env, undefined, {
    scratchLine: "Scratch directory: /tmp/choco-pi/r/",
  });
  assert.doesNotMatch(systemPrompt, /Scratch directory/);
  const runtimeWithLine = buildSubagentRuntimeContext({
    cwd: "/w",
    env,
    scratchLine: "Scratch directory: /tmp/choco-pi/r/",
  });
  assert.match(runtimeWithLine, /Scratch directory: \/tmp\/choco-pi\/r\//);
  assert.doesNotMatch(buildSubagentRuntimeContext({ cwd: "/w", env }), /Scratch directory/);
});

type SdkFixture = Awaited<ReturnType<typeof createSdkFixture>>;

async function verifyNestedChild(
  fixture: SdkFixture,
  probe: AgentConfig,
  child: AgentSession,
  childIds: string[],
): Promise<void> {
  const rootId = fixture.ctx.sessionManager.getSessionId();
  const nestedCtx = { ...fixture.ctx, sessionManager: child.sessionManager };
  const nested = (
    await runAgent(nestedCtx, probe.name, "probe", {
      pi: fixture.pi,
      agentId: "scratchchild2",
      signal: AbortSignal.abort(),
    })
  ).session;
  const nestedId = nested.sessionManager.getSessionId();
  childIds.push(nestedId);
  try {
    assert.equal(scratchRootFor(nestedId, {}), rootId);
    assert.equal(nested.systemPrompt.includes("Scratch directory:"), false);
  } finally {
    nested.dispose();
  }
}

async function verifyResumedLineage(
  second: SdkFixture,
  probe: AgentConfig,
  sessionFile: string,
  rootId: string,
): Promise<void> {
  const resumed = (
    await runAgent(second.ctx, probe.name, "probe", {
      pi: second.pi,
      signal: AbortSignal.abort(),
      resumeSessionFile: sessionFile,
    })
  ).session;
  try {
    const newRoot = second.ctx.sessionManager.getSessionId();
    assert.notEqual(newRoot, rootId);
    assert.equal(scratchRootFor(resumed.sessionManager.getSessionId(), {}), newRoot);
    assert.equal(
      scratchEnv(resumed.sessionManager.getSessionId(), {}).PI_PREVIOUS_SCRATCH_DIR,
      scratchDirFor(rootId),
    );
    const recorded = resumed.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === SUBAGENT_SCRATCH_ENTRY);
    assert.deepEqual(
      recorded.map((entry) => (entry.type === "custom" ? entry.data : undefined)),
      [{ scratchDir: scratchDirFor(rootId) }, { scratchDir: scratchDirFor(newRoot) }],
    );
  } finally {
    resumed.dispose();
  }
}

test("children and nested children share the root's scratch directory and learn of a change", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "choco-pi-scratch-lineage-"));
  const fixture = await createSdkFixture();
  const second = await createSdkFixture();
  const probe = config(sessionDir);
  registerAgents(new Map([[probe.name, probe]]));
  const rootId = fixture.ctx.sessionManager.getSessionId();
  const childIds: string[] = [];
  try {
    const child = (
      await runAgent(fixture.ctx, probe.name, "probe", {
        pi: fixture.pi,
        agentId: "scratchchild1",
        signal: AbortSignal.abort(),
      })
    ).session;
    const childId = child.sessionManager.getSessionId();
    childIds.push(childId);
    try {
      assert.notEqual(childId, rootId);
      assert.equal(scratchRootFor(childId, {}), rootId);
      assert.deepEqual(scratchEnv(childId, {}), {
        PI_ROOT_SESSION_ID: rootId,
        PI_SCRATCH_DIR: scratchDirFor(rootId),
      });
      assert.equal(child.systemPrompt.includes("Scratch directory:"), false);
      await verifyNestedChild(fixture, probe, child, childIds);

      child.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "first message" }],
        timestamp: Date.now(),
      });
      const sessionFile = child.sessionManager.getSessionFile();
      assert.ok(sessionFile);
      await verifyResumedLineage(second, probe, sessionFile, rootId);
    } finally {
      child.dispose();
    }
  } finally {
    for (const id of childIds) unregisterChildSessionId(id);
    fixture.session.dispose();
    second.session.dispose();
    await rm(sessionDir, { recursive: true, force: true });
  }
});
