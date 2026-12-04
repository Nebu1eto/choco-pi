import assert from "node:assert/strict";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import { announceLegacyProjectSettings, loadSettings, saveSettings } from "../src/settings.ts";

const BUNDLED_DEFAULTS = fileURLToPath(new URL("../../../profile/subagents.json", import.meta.url));

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "subagents-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function readText(path: string): Promise<string> {
  return readFile(path, "utf-8");
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function captureWarnings(t: TestContext): string[] {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => {
    warnings.push(message);
  });
  return warnings;
}

test("a regular legacy subagents.json migrates once into chocoPi.subagents", async (t) => {
  const agentDir = await tempDir(t);
  const legacy = join(agentDir, "subagents.json");
  const settingsPath = join(agentDir, "settings.json");
  const warnings = captureWarnings(t);
  await writeFile(legacy, JSON.stringify({ maxConcurrent: 3, fleetView: false }));
  await writeFile(settingsPath, JSON.stringify({ theme: "dark" }));

  assert.deepEqual(await loadSettings(agentDir), { maxConcurrent: 3, fleetView: false });
  assert.deepEqual(JSON.parse(await readText(settingsPath)), {
    theme: "dark",
    chocoPi: { subagents: { maxConcurrent: 3, fleetView: false } },
  });
  assert.equal(await exists(legacy), false);
  assert.equal(await exists(`${legacy}.migrated`), true);

  const afterFirst = await readFile(settingsPath, "utf-8");
  assert.deepEqual(await loadSettings(agentDir), { maxConcurrent: 3, fleetView: false });
  assert.equal(await readFile(settingsPath, "utf-8"), afterFirst);
  assert.deepEqual(warnings, []);
});

test("a migration keeps each valid legacy setting and names the ones it drops", async (t) => {
  const agentDir = await tempDir(t);
  const legacy = join(agentDir, "subagents.json");
  const warnings = captureWarnings(t);
  await writeFile(
    legacy,
    JSON.stringify({
      maxConcurrent: "3",
      graceTurns: 0,
      agentMentions: true,
      fleetView: false,
      bogus: 1,
    }),
  );

  assert.deepEqual(await loadSettings(agentDir), { agentMentions: "model", fleetView: false });
  assert.deepEqual(JSON.parse(await readText(join(agentDir, "settings.json"))), {
    chocoPi: { subagents: { agentMentions: "model", fleetView: false } },
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /not carried over: maxConcurrent, graceTurns, bogus\.$/);
});

test("an invalid value in chocoPi.subagents is ignored without discarding its siblings", async (t) => {
  const agentDir = await tempDir(t);
  const warnings = captureWarnings(t);
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ chocoPi: { subagents: { maxConcurrent: -1, widgetMode: "all" } } }),
  );

  assert.deepEqual(await loadSettings(agentDir), { widgetMode: "all" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /chocoPi\.subagents: maxConcurrent$/);
});

test("an existing chocoPi.subagents section wins over a regular legacy file", async (t) => {
  const agentDir = await tempDir(t);
  const legacy = join(agentDir, "subagents.json");
  const settingsPath = join(agentDir, "settings.json");
  await writeFile(legacy, JSON.stringify({ maxConcurrent: 3 }));
  await writeFile(settingsPath, JSON.stringify({ chocoPi: { subagents: { maxConcurrent: 7 } } }));

  assert.deepEqual(await loadSettings(agentDir), { maxConcurrent: 7 });
  assert.deepEqual(JSON.parse(await readText(settingsPath)), {
    chocoPi: { subagents: { maxConcurrent: 7 } },
  });
});

test("a symlinked subagents.json is read-only defaults that chocoPi.subagents overrides", async (t) => {
  const agentDir = await tempDir(t);
  const profileDir = await tempDir(t);
  const defaultsFile = join(profileDir, "subagents.json");
  const link = join(agentDir, "subagents.json");
  const settingsPath = join(agentDir, "settings.json");
  const defaults = { maxConcurrent: 10, fleetView: true, fallbackSubagent: "general" };
  await writeFile(defaultsFile, JSON.stringify(defaults));
  await symlink(defaultsFile, link);
  await writeFile(settingsPath, JSON.stringify({ chocoPi: { subagents: { maxConcurrent: 4 } } }));

  assert.deepEqual(await loadSettings(agentDir), { ...defaults, maxConcurrent: 4 });
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal(await exists(`${link}.migrated`), false);
  assert.deepEqual(JSON.parse(await readText(defaultsFile)), defaults);

  assert.equal(
    await saveSettings(
      ["maxConcurrent", "fleetView", "fallbackSubagent"],
      { maxConcurrent: 4, fleetView: false, fallbackSubagent: "general" },
      agentDir,
    ),
    true,
  );
  assert.deepEqual(JSON.parse(await readText(settingsPath)), {
    chocoPi: { subagents: { maxConcurrent: 4, fleetView: false } },
  });
  assert.deepEqual(JSON.parse(await readText(defaultsFile)), defaults);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
});

test("a regular copy of the bundled defaults stays in place as defaults", async (t) => {
  const agentDir = await tempDir(t);
  const copy = join(agentDir, "subagents.json");
  await copyFile(BUNDLED_DEFAULTS, copy);

  const loaded = await loadSettings(agentDir);
  assert.deepEqual(loaded, await loadSettings(agentDir));
  assert.equal(loaded.fallbackSubagent, "general");
  assert.equal(await exists(copy), true);
  assert.equal(await exists(`${copy}.migrated`), false);
  assert.equal(await exists(join(agentDir, "settings.json")), false);
});

test("a BOM-prefixed copy of the bundled defaults stays in place as defaults", async (t) => {
  const agentDir = await tempDir(t);
  const copy = join(agentDir, "subagents.json");
  await writeFile(copy, `\uFEFF${await readText(BUNDLED_DEFAULTS)}`);

  assert.equal((await loadSettings(agentDir)).fallbackSubagent, "general");
  assert.equal(await exists(copy), true);
  assert.equal(await exists(join(agentDir, "settings.json")), false);
});

test("saving one setting patches it into the fresh section and keeps concurrent changes", async (t) => {
  const agentDir = await tempDir(t);
  const settingsPath = join(agentDir, "settings.json");
  await writeFile(
    settingsPath,
    JSON.stringify({ chocoPi: { subagents: { maxConcurrent: 4, graceTurns: 7 } } }),
  );

  assert.equal(
    await saveSettings(["fleetView"], { maxConcurrent: 2, fleetView: false }, agentDir),
    true,
  );
  assert.deepEqual(JSON.parse(await readText(settingsPath)), {
    chocoPi: { subagents: { maxConcurrent: 4, graceTurns: 7, fleetView: false } },
  });
});

test("a project .pi/subagents.json is announced once to a live session and never read", async (t) => {
  const agentDir = await tempDir(t);
  const cwd = await tempDir(t);
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "subagents.json"), JSON.stringify({ maxConcurrent: 1 }));

  const delivered: string[] = [];
  const deliver = (notice: string): boolean => {
    delivered.push(notice);
    return true;
  };
  assert.equal(
    await announceLegacyProjectSettings(agentDir, cwd, { hasUI: false, deliver }),
    "not-delivered",
  );
  assert.equal(delivered.length, 0);
  const live = { hasUI: true, deliver };
  assert.equal(await announceLegacyProjectSettings(agentDir, cwd, live), "announced");
  assert.equal(await announceLegacyProjectSettings(agentDir, cwd, live), "already-announced");
  assert.equal(delivered.length, 1);
  assert.match(
    delivered[0] ?? "",
    /subagents\.json is no longer read; subagents settings are global only: .*settings\.json -> chocoPi\.subagents\.$/,
  );
  assert.deepEqual(await loadSettings(agentDir), {});
});

test("a session that ends while the notice is pending leaves it for the next session", async (t) => {
  const agentDir = await tempDir(t);
  const cwd = await tempDir(t);
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "subagents.json"), "{}");
  let generation = 1;
  const delivered: string[] = [];
  const deliveryFor = (owner: number) => ({
    hasUI: true,
    deliver: (notice: string) => {
      if (owner !== generation) return false;
      delivered.push(notice);
      return true;
    },
  });

  const pending = announceLegacyProjectSettings(agentDir, cwd, deliveryFor(1));
  generation = 2;
  assert.equal(await pending, "not-delivered");
  assert.deepEqual(delivered, []);

  const [first, second] = await Promise.all([
    announceLegacyProjectSettings(agentDir, cwd, deliveryFor(2)),
    announceLegacyProjectSettings(agentDir, cwd, deliveryFor(2)),
  ]);
  assert.deepEqual(new Set([first, second]), new Set(["already-announced", "announced"]));
  assert.equal(delivered.length, 1);
});
