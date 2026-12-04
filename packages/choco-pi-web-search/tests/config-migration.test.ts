import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ConfigObject } from "../config-loader.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const root = await mkdtemp(join(tmpdir(), "choco-pi-web-search-migration-"));
const agentDir = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;

const { migrateLegacyWebSearchConfig } = await import("../config-loader.ts");
const { loadConfigForExtensionInitAsync } = await import("../extension-config.ts");

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(root, { recursive: true, force: true });
});

const legacyConfig = {
  searchProvider: "exa",
  exaApiKey: "exa-legacy-key",
  kagiApiKey: "kagi-legacy-key",
  authFetch: { work: { hosts: ["docs.company.com"], cache: "off" } },
  priority: ["exa", "kagi"],
};

function settingsText(document: ConfigObject): string {
  return JSON.stringify(document, null, 2) + "\n";
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

test("activation moves web-search.json verbatim into chocoPi.webSearch once", async () => {
  const legacyPath = join(agentDir, "web-search.json");
  const settingsPath = join(agentDir, "settings.json");
  await mkdir(agentDir, { recursive: true });
  await writeFile(settingsPath, JSON.stringify({ theme: "dark" }) + "\n", "utf8");
  const legacyText = JSON.stringify(legacyConfig, null, 2) + "\n";
  await writeFile(legacyPath, legacyText, "utf8");

  assert.deepEqual(await loadConfigForExtensionInitAsync(), legacyConfig);
  assert.equal(
    await readFile(settingsPath, "utf8"),
    settingsText({ theme: "dark", chocoPi: { webSearch: legacyConfig } }),
  );
  assert.equal(await exists(legacyPath), false);
  assert.equal(await readFile(`${legacyPath}.migrated`, "utf8"), legacyText);

  const migratedSettings = await readFile(settingsPath, "utf8");
  assert.equal((await migrateLegacyWebSearchConfig()).kind, "already-present");
  assert.equal(await readFile(settingsPath, "utf8"), migratedSettings);

  await writeFile(legacyPath, JSON.stringify({ searchProvider: "kagi" }), "utf8");
  assert.equal((await migrateLegacyWebSearchConfig()).kind, "already-present");
  assert.equal(await readFile(settingsPath, "utf8"), migratedSettings);
  assert.equal(await exists(legacyPath), true);
});

test("an existing chocoPi.webSearch section wins over a legacy file", async () => {
  const otherAgentDir = join(root, "other-agent");
  await mkdir(otherAgentDir, { recursive: true });
  const legacyPath = join(otherAgentDir, "web-search.json");
  const settingsPath = join(otherAgentDir, "settings.json");
  const section = { searchProvider: "kagi" };
  const settingsBefore = JSON.stringify({ chocoPi: { webSearch: section } });
  const legacyText = JSON.stringify(legacyConfig);
  await writeFile(settingsPath, settingsBefore, "utf8");
  await writeFile(legacyPath, legacyText, "utf8");

  const outcome = await migrateLegacyWebSearchConfig({
    agentDir: otherAgentDir,
    legacyPaths: [legacyPath],
  });
  assert.equal(outcome.kind, "already-present");
  assert.equal(await readFile(settingsPath, "utf8"), settingsBefore);
  assert.equal(await readFile(legacyPath, "utf8"), legacyText);
  assert.equal(await exists(`${legacyPath}.migrated`), false);
});
