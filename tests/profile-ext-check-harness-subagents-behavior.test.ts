import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkHarness } from "../profile/skills/check/scripts/check-harness.ts";

const configRoot = "/fixture/profile";
const roles = ["general", "planner", "implementer", "reviewer", "verifier", "handoff"];

const bundled = new Map<string, string>([
  [
    path.join(configRoot, "subagents.json"),
    JSON.stringify({ disableDefaultAgents: true, fallbackSubagent: "general" }),
  ],
  ...roles.map((role): [string, string] => [
    path.join(configRoot, "agents", `${role}.md`),
    "---\nmodel: test/model\nthinking: low\n---\nbody\n",
  ]),
]);

async function subagentsCheck(settings: string): Promise<{ status: string; detail: string }> {
  const agentDir = await mkdtemp(path.join(tmpdir(), "check-harness-subagents-"));
  try {
    await writeFile(path.join(agentDir, "settings.json"), settings);
    const report = await checkHarness({
      configRoot,
      agentDir,
      mode: "automatic",
      readText: (target) => {
        const text = bundled.get(target);
        return text === undefined
          ? Promise.reject(new Error(`missing ${target}`))
          : Promise.resolve(text);
      },
      pathExists: () => Promise.resolve(true),
      env: {},
    });
    const check = report.checks.find((entry) => entry.id === "subagents");
    assert.ok(check, "the report has a subagents check");
    return { status: check.status, detail: check.detail };
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

test("configured subagent settings override the bundled defaults", async () => {
  const check = await subagentsCheck(
    JSON.stringify({ chocoPi: { subagents: { disableDefaultAgents: false } } }),
  );
  assert.notEqual(check.status, "pass");
  assert.match(check.detail, /disableDefaultAgents/);
});

test("a malformed subagents section fails the check instead of reading as absent", async () => {
  const check = await subagentsCheck(JSON.stringify({ chocoPi: { subagents: 5 } }));
  assert.notEqual(check.status, "pass");
  assert.match(check.detail, /chocoPi\.subagents/);
});

test("an unreadable settings file fails the check instead of falling back to the defaults", async () => {
  const check = await subagentsCheck("{ not json");
  assert.notEqual(check.status, "pass");
  assert.match(check.detail, /settings\.json/);
});
