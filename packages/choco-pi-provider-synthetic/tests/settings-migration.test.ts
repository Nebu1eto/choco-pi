import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readChocoPiSectionResult, type SettingsValue } from "@choco-pi/shared/agent-settings";
import { SYNTHETIC_CONFIG_VERSION } from "../src/config.ts";
import {
  announceLegacyProjectSyntheticFile,
  legacyGlobalSyntheticSettingsPath,
  loadSyntheticConfig,
  migrateLegacySyntheticSettings,
} from "../src/settings-store.ts";

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeJson(path: string, value: SettingsValue): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readSection(agentDir: string): Promise<SettingsValue | undefined> {
  const read = await readChocoPiSectionResult(agentDir, "synthetic");
  if (read.kind === "invalid") assert.fail(read.diagnostic);
  return read.kind === "ok" ? read.value : undefined;
}

test("migrates the legacy global synthetic.json into chocoPi.synthetic once", async (t) => {
  const agentDir = await tempDir(t, "synthetic-migration-");
  const legacyPath = legacyGlobalSyntheticSettingsPath(agentDir);
  await writeJson(legacyPath, {
    configVersion: "0.24.3",
    webSearch: false,
    usageStatus: true,
    proxyUrl: "https://proxy.example.test",
    proxyRequiresAuth: false,
    unrelated: 1,
  });

  assert.deepEqual(await migrateLegacySyntheticSettings(agentDir), []);
  assert.deepEqual(await readSection(agentDir), {
    webSearch: false,
    usageStatus: true,
    proxyUrl: "https://proxy.example.test",
    proxyRequiresAuth: false,
  });
  assert.equal(await exists(legacyPath), false);
  assert.equal(await exists(`${legacyPath}.migrated`), true);
  assert.deepEqual(await loadSyntheticConfig(agentDir), {
    config: {
      configVersion: SYNTHETIC_CONFIG_VERSION,
      webSearch: false,
      quotasCommand: true,
      usageStatus: true,
      quotaWarnings: false,
      subBarIntegration: true,
      proxyUrl: "https://proxy.example.test",
      proxyRequiresAuth: false,
    },
    warnings: [],
  });

  const settingsBefore = await readFile(join(agentDir, "settings.json"), "utf8");
  assert.deepEqual(await migrateLegacySyntheticSettings(agentDir), []);
  assert.equal(await readFile(join(agentDir, "settings.json"), "utf8"), settingsBefore);
});

test("an existing chocoPi.synthetic section wins over the legacy file", async (t) => {
  const agentDir = await tempDir(t, "synthetic-migration-");
  const legacyPath = legacyGlobalSyntheticSettingsPath(agentDir);
  await writeJson(join(agentDir, "settings.json"), {
    theme: "dark",
    chocoPi: { synthetic: { usageStatus: true } },
  });
  await writeJson(legacyPath, { usageStatus: false, webSearch: false });

  assert.deepEqual(await migrateLegacySyntheticSettings(agentDir), []);
  assert.deepEqual(await readSection(agentDir), { usageStatus: true });
  assert.equal(await exists(legacyPath), true);
  const { config } = await loadSyntheticConfig(agentDir);
  assert.equal(config.usageStatus, true);
  assert.equal(config.webSearch, true);
});

test("an invalid legacy file stays in place and is reported", async (t) => {
  const agentDir = await tempDir(t, "synthetic-migration-");
  const legacyPath = legacyGlobalSyntheticSettingsPath(agentDir);
  await writeJson(legacyPath, { webSearch: "yes" });

  const warnings = await migrateLegacySyntheticSettings(agentDir);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /left in place/);
  assert.equal(await exists(legacyPath), true);
  assert.equal(await exists(join(agentDir, "settings.json")), false);
});

test("a project synthetic.json is announced once and never read", async (t) => {
  const agentDir = await tempDir(t, "synthetic-agent-");
  const project = await tempDir(t, "synthetic-project-");
  const projectPath = join(project, ".pi", "extensions", "synthetic.json");
  await writeJson(projectPath, { webSearch: false });
  const cwd = join(project, "nested");
  await mkdir(cwd);

  const shown: string[] = [];
  const show = (notice: string): boolean => {
    shown.push(notice);
    return true;
  };
  const live = { hasUI: true, deliver: show };
  assert.equal(
    await announceLegacyProjectSyntheticFile(agentDir, cwd, { hasUI: true, deliver: () => false }),
    "not-delivered",
    "a notice no live session received is offered again",
  );
  assert.equal(
    await announceLegacyProjectSyntheticFile(agentDir, cwd, { hasUI: false, deliver: show }),
    "not-delivered",
    "a session without a UI leaves the notice for an interactive one",
  );
  assert.equal(shown.length, 0);
  assert.equal(await announceLegacyProjectSyntheticFile(agentDir, cwd, live), "announced");
  assert.equal(shown.length, 1);
  assert.match(shown[0] ?? "", /is no longer read; Synthetic settings are global only: /);
  assert.ok(shown[0]?.startsWith(projectPath));
  assert.equal(await announceLegacyProjectSyntheticFile(agentDir, cwd, live), "already-announced");
  assert.equal(shown.length, 1);
  assert.equal((await loadSyntheticConfig(agentDir)).config.webSearch, true);
});
