import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import {
  readAgentSettings,
  readTopLevelAgentSetting,
  updateChocoPiSection,
  writeTopLevelAgentSetting,
} from "../src/agent-settings.ts";
import { createAgentDir, readSection } from "./agent-dir-fixture.ts";

const DEPTH = 100_000;

test("deeply nested settings stay readable and unchanged writes stay no-ops", async (context) => {
  const { agentDir, settingsPath } = await createAgentDir(context);
  const tree = `${"[".repeat(DEPTH)}${"]".repeat(DEPTH)}`;
  const original = `{"theme":"dark","chocoPi":{"ui":{"tree":${tree}}}}`;
  await writeFile(settingsPath, original);
  assert.equal((await readAgentSettings(agentDir)).kind, "ok");
  assert.equal(await readTopLevelAgentSetting(agentDir, "theme"), "dark");
  assert.notEqual(await readSection(agentDir, "ui"), undefined);
  await updateChocoPiSection(agentDir, "ui", (current) => current);
  assert.equal(await writeTopLevelAgentSetting(agentDir, "theme", "dark"), false);
  assert.equal(await readFile(settingsPath, "utf8"), original);
});
