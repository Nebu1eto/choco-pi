import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { ConfigObject } from "../config-loader.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-config-save-"));
const settingsPath = join(agentDir, "settings.json");
process.env.PI_CODING_AGENT_DIR = agentDir;

const { getCachedWebSearchConfig, loadWebSearchConfig, saveWebSearchConfig } =
  await import("../config-loader.ts");
const { saveConfig } = await import("../extension-config.ts");

function settingsText(document: ConfigObject): string {
  return JSON.stringify(document, null, 2) + "\n";
}

async function rejectionMessage(pending: Promise<ConfigObject>): Promise<string> {
  try {
    await pending;
  } catch (error) {
    assert.ok(error instanceof Error);
    return error.message;
  }
  return assert.fail("expected a rejection");
}

beforeEach(async () => {
  await rm(settingsPath, { recursive: true, force: true });
});

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

test("saving over malformed settings rejects and leaves the file bytes untouched", async () => {
  const original = '{ "theme": "dark", broken\n';
  await writeFile(settingsPath, original, "utf8");
  await assert.rejects(saveWebSearchConfig({ workflow: "none" }), /settings\.json: invalid JSON/);
  assert.equal(await readFile(settingsPath, "utf8"), original);
  await assert.rejects(saveConfig({ workflow: "none" }), /settings\.json: invalid JSON/);
  assert.equal(await readFile(settingsPath, "utf8"), original);
});

test("settings parse diagnostics never echo setting values", async () => {
  const secret = "sk-never-echo-this-credential";
  await writeFile(settingsPath, `{ "chocoPi": { "webSearch": { "openaiApiKey": ${secret} } } }\n`);
  const saveError = await rejectionMessage(saveWebSearchConfig({ workflow: "none" }));
  const loadError = await rejectionMessage(loadWebSearchConfig({ fresh: true }));
  for (const message of [saveError, loadError]) {
    assert.match(message, /settings\.json/);
    assert.ok(!message.includes("sk-never"), message);
  }
});

test("saving over a non-object section rejects without rewriting it", async () => {
  const original = JSON.stringify({ chocoPi: { webSearch: [1, 2, 3] } }) + "\n";
  await writeFile(settingsPath, original, "utf8");
  await assert.rejects(
    saveWebSearchConfig({ workflow: "none" }),
    /chocoPi\.webSearch is not a JSON object/,
  );
  assert.equal(await readFile(settingsPath, "utf8"), original);
});

test("non-ENOENT read errors reject without modifying the path", async () => {
  await mkdir(settingsPath);
  await assert.rejects(saveWebSearchConfig({ workflow: "none" }), /cannot read/);
  assert.deepEqual(await readdir(settingsPath), []);
});

test("a missing settings file is created with only the web search section", async () => {
  await saveWebSearchConfig({ workflow: "none" });
  assert.equal(
    await readFile(settingsPath, "utf8"),
    settingsText({ chocoPi: { webSearch: { workflow: "none" } } }),
  );
});

test("concurrent saves of different keys all persist next to other settings", async () => {
  await writeFile(
    settingsPath,
    JSON.stringify({ theme: "dark", chocoPi: { webSearch: { keep: true } } }) + "\n",
    "utf8",
  );
  await Promise.all([
    saveWebSearchConfig({ provider: "exa" }),
    saveWebSearchConfig({ workflow: "none" }),
    saveConfig({ autoOpenBrowser: false }),
  ]);
  const expected = { keep: true, provider: "exa", workflow: "none", autoOpenBrowser: false };
  assert.equal(
    await readFile(settingsPath, "utf8"),
    settingsText({ theme: "dark", chocoPi: { webSearch: expected } }),
  );
  assert.deepEqual(getCachedWebSearchConfig(), expected);
});

test("a failed save does not block later queued saves", async () => {
  await writeFile(settingsPath, "{ broken", "utf8");
  await assert.rejects(saveWebSearchConfig({ provider: "exa" }), /invalid JSON/);
  await writeFile(settingsPath, JSON.stringify({ chocoPi: { webSearch: { keep: 1 } } }) + "\n");
  await saveWebSearchConfig({ provider: "kagi" });
  assert.equal(
    await readFile(settingsPath, "utf8"),
    settingsText({ chocoPi: { webSearch: { keep: 1, provider: "kagi" } } }),
  );
});
