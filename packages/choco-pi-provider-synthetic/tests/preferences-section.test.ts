import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readChocoPiSectionResult, type SettingsValue } from "@choco-pi/shared/agent-settings";
import { type ResolvedSyntheticConfig, resolveSyntheticConfig } from "../src/config.ts";
import {
  buildSyntheticPreferencesSection,
  registerSyntheticPreferencesProvider,
  waitForSyntheticSettingsWrites,
} from "../src/preferences-section.ts";

async function storedSection(agentDir: string): Promise<SettingsValue | undefined> {
  const read = await readChocoPiSectionResult(agentDir, "synthetic");
  if (read.kind === "invalid") assert.fail(read.diagnostic);
  return read.kind === "ok" ? read.value : undefined;
}

test("the Synthetic preferences section gates, validates, saves, and announces changes", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "synthetic-preferences-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const saved: ResolvedSyntheticConfig[] = [];
  const warnings: string[] = [];
  const section = buildSyntheticPreferencesSection({
    agentDir,
    getConfig: () => resolveSyntheticConfig({}),
    getLoadedFeatures: () => new Set(["webSearch"] as const),
    onSaved: (config) => saved.push(config),
    isActive: () => true,
    ctx: { hasUI: true, ui: { notify: (message) => warnings.push(message) } },
  });
  const item = (id: string) => section.buildItems().find((candidate) => candidate.id === id);

  assert.deepEqual(
    section.buildItems().map((candidate) => candidate.id),
    [
      "synthetic.webSearch",
      "synthetic.quotasCommand",
      "synthetic.usageStatus",
      "synthetic.quotaWarnings",
      "synthetic.subBarIntegration",
      "synthetic.proxyUrl",
      "synthetic.proxyRequiresAuth",
    ],
  );
  assert.equal(item("synthetic.quotasCommand")?.currentValue, "unavailable");
  assert.deepEqual(item("synthetic.quotasCommand")?.values, []);
  assert.deepEqual(item("synthetic.proxyRequiresAuth")?.values, []);

  section.handleChange("synthetic.quotasCommand", "disabled");
  section.handleChange("synthetic.proxyRequiresAuth", "disabled");
  section.handleChange("synthetic.proxyUrl", "ftp://proxy.example.test");
  await waitForSyntheticSettingsWrites();
  assert.equal(saved.length, 0);
  assert.deepEqual(warnings, ["Proxy URL must use http or https"]);

  assert.deepEqual(section.handleChange("synthetic.webSearch", "disabled"), { kind: "rebuild" });
  assert.equal(item("synthetic.webSearch")?.currentValue, "disabled");
  section.handleChange("synthetic.proxyUrl", " https://proxy.example.test ");
  section.handleChange("synthetic.proxyRequiresAuth", "disabled");
  await waitForSyntheticSettingsWrites();
  assert.deepEqual(await storedSection(agentDir), {
    webSearch: false,
    proxyUrl: "https://proxy.example.test",
    proxyRequiresAuth: false,
  });
  assert.equal(saved.length, 3);
  assert.equal(saved.at(-1)?.proxyRequiresAuth, false);

  section.handleChange("synthetic.proxyUrl", "");
  await waitForSyntheticSettingsWrites();
  assert.deepEqual(await storedSection(agentDir), { webSearch: false, proxyRequiresAuth: true });
  assert.equal(item("synthetic.proxyUrl")?.currentValue, "direct");
  assert.equal(item("synthetic.proxyRequiresAuth")?.currentValue, "enabled");
});

test("the preferences provider registers once and unregisters only itself", () => {
  const options = {
    agentDir: tmpdir(),
    getConfig: () => resolveSyntheticConfig({}),
    getLoadedFeatures: () => new Set<never>(),
    onSaved: () => {},
    isActive: () => true,
  };
  const unregister = registerSyntheticPreferencesProvider(options);
  assert.ok(unregister);
  assert.equal(registerSyntheticPreferencesProvider(options), undefined);
  unregister();
  const reregistered = registerSyntheticPreferencesProvider(options);
  assert.ok(reregistered);
  reregistered();
});
