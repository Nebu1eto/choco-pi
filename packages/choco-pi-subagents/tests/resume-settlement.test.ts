import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { AgentSession } from "@earendil-works/pi-coding-agent";

import type { AgentRecord } from "../src/types.ts";
import {
  cleanupProviders,
  createUsageLimitEnv,
  flush,
  harness,
  type Harness,
  installPolicy,
  policyState,
  type UsageLimitEnv,
} from "./usage-limit-fixture.ts";

const LIMIT = "Codex usage limit reached (plus plan). Resets in ~60m.";
const background = { description: "resume settlement", isBackground: true, isolated: true };

interface SettledAgent {
  env: UsageLimitEnv;
  h: Harness;
  session: AgentSession;
  id: string;
  record: AgentRecord;
}

async function settledBackgroundAgent(t: TestContext): Promise<SettledAgent> {
  const env = await createUsageLimitEnv();
  t.after(() => {
    env.dispose();
  });
  const session: AgentSession = await env.childSession();
  const h = harness({ maxConcurrent: 1 });
  t.after(() => {
    h.manager.dispose();
    cleanupProviders();
  });
  const id = h.manager.spawn(env.pi, env.context(), "implementer", "first", background);
  await flush();
  h.runs[0].resolve({ responseText: "first done", session, aborted: false, steered: false });
  await flush();
  const record = h.manager.getRecord(id);
  assert.ok(record !== undefined);
  assert.equal(record.status, "completed");
  return { env, h, session, id, record };
}

async function resumeInBackgroundBehindQueue(
  agent: SettledAgent,
  queuedOptions: typeof background & { model?: UsageLimitEnv["models"]["sol"] } = background,
): Promise<string> {
  const resumed = await agent.h.manager.resume(agent.id, "again", undefined, background);
  assert.equal(resumed, agent.record);
  await flush();
  assert.equal(agent.h.resumes.length, 1);
  assert.equal(agent.record.status, "running");
  const queued = agent.h.manager.spawn(
    agent.env.pi,
    agent.env.context(),
    "implementer",
    "queued",
    queuedOptions,
  );
  await flush();
  assert.equal(agent.h.manager.getRecord(queued)?.status, "queued");
  return queued;
}

test("a background resume whose runner rejects settles as an error and frees its slot", async (t) => {
  const agent = await settledBackgroundAgent(t);
  const queued = await resumeInBackgroundBehindQueue(agent);

  agent.h.resumes[0].reject(new Error("resume crashed"));
  await flush();

  assert.equal(agent.record.status, "error");
  assert.equal(agent.record.error, "resume crashed");
  assert.deepEqual(agent.h.completions, ["completed", "error"]);
  assert.equal(agent.h.manager.getRecord(queued)?.status, "running", "the queued run starts");
});

test("a background resume that hits a usage limit parks and frees its slot", async (t) => {
  const agent = await settledBackgroundAgent(t);
  const installed = installPolicy(
    policyState({
      preference: "auto-resume",
      classification: { kind: "quota", confidence: "parsed", resetAt: Date.now() + 60_000 },
    }),
    agent.env.owner,
  );
  t.after(() => {
    installed.remove();
  });
  const queued = await resumeInBackgroundBehindQueue(agent, {
    ...background,
    model: agent.env.models.sol,
  });

  agent.h.resumes[0].resolve({ text: "partial", failure: LIMIT, aborted: false, steered: false });
  await flush();

  assert.equal(agent.record.status, "waiting_for_reset");
  assert.equal(agent.record.result, "partial");
  assert.equal(agent.record.error, LIMIT);
  assert.deepEqual(agent.h.completions, ["completed"], "a parked resume does not complete");
  assert.equal(agent.h.manager.getRecord(queued)?.status, "running", "the queued run starts");
});

test("a background resume cancelled by its parent signal settles as stopped", async (t) => {
  const agent = await settledBackgroundAgent(t);
  const parent = new AbortController();
  await agent.h.manager.resume(agent.id, "again", parent.signal, background);
  await flush();
  assert.equal(agent.record.status, "running");

  parent.abort();
  assert.equal(agent.record.status, "stopped");
  agent.h.resumes[0].resolve({ text: "late", aborted: true, steered: false });
  await flush();

  assert.equal(agent.record.status, "stopped");
  assert.equal(agent.record.error, "Parent run was cancelled.");
  assert.equal(agent.record.result, "late");
  assert.deepEqual(agent.h.completions, ["completed", "stopped"]);
});
