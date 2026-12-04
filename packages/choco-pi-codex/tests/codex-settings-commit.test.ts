import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CODEX_CONVERSION_CONFIG } from "../src/adapter/activation/config.ts";
import {
  primeCodexConversionConfig,
  readCodexConversionConfig,
  refreshCodexConversionConfig,
} from "../src/adapter/activation/config-store.ts";
import type { AdapterState } from "../src/adapter/activation/state.ts";
import { createCodexTurnState } from "../src/providers/openai-codex/turn-state.ts";
import { codexPreferencesDeps } from "../src/ui/settings/command.ts";
import {
  buildCodexPreferencesSections,
  type CodexPreferencesSection,
} from "../src/ui/settings/preferences-sections.ts";
import { createSdkFixture } from "./sdk-fixture.ts";
import {
  makeExtensionCommandContext,
  makeExtensionUIContext,
  plainTheme,
} from "../../../tests/helpers/host-fixtures.ts";

interface SettingsHarness {
  agentDir: string;
  state: AdapterState;
  section: CodexPreferencesSection;
  notices: string[];
}

async function settingsHarness(t: TestContext): Promise<SettingsHarness> {
  const agentDir = await mkdtemp(join(tmpdir(), "codex-settings-commit-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });
  await primeCodexConversionConfig(agentDir);
  const fixture = await createSdkFixture();
  t.after(() => {
    fixture.session.dispose();
  });
  const state: AdapterState = {
    enabled: false,
    cwd: agentDir,
    promptSkills: [],
    config: structuredClone(DEFAULT_CODEX_CONVERSION_CONFIG),
    executionMode: DEFAULT_CODEX_CONVERSION_CONFIG.executionMode,
    codexTurnState: createCodexTurnState(),
  };
  const notices: string[] = [];
  const ctx: ExtensionCommandContext = makeExtensionCommandContext({
    ...fixture.ctx,
    cwd: agentDir,
    mode: "tui",
    hasUI: true,
    ui: makeExtensionUIContext({
      theme: plainTheme(),
      notify: (message) => {
        notices.push(message);
      },
    }),
  });
  const [section] = buildCodexPreferencesSections(ctx, codexPreferencesDeps(fixture.pi, state));
  assert.ok(section);
  await refreshCodexConversionConfig(agentDir);
  return { agentDir, state, section, notices };
}

function rowValue(section: CodexPreferencesSection, id: string): string | undefined {
  return section.buildItems().find((item) => item.id === id)?.currentValue;
}

async function settled(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !done(); attempt += 1) await delay(5);
  assert.ok(done(), "the settings change settles");
}

test("a failed settings write leaves the running mode and the displayed value unchanged", async (t) => {
  const { agentDir, state, section, notices } = await settingsHarness(t);
  await writeFile(join(agentDir, "settings.json"), "{ not json");

  assert.deepEqual(section.handleChange("fast", "on"), { kind: "rebuild" });
  assert.equal(state.config.openai.fast, false, "nothing applies before the write commits");
  await settled(() => notices.length > 0);

  assert.match(notices[0] ?? "", /^Failed to save Codex settings: /);
  assert.equal(state.config.openai.fast, false);
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, false);
  assert.equal(rowValue(section, "fast"), "off");
});

test("a committed settings write applies to the running mode", async (t) => {
  const { agentDir, state, section, notices } = await settingsHarness(t);

  section.handleChange("fast", "on");
  assert.equal(rowValue(section, "fast"), "on", "the pending choice is shown while it saves");
  await settled(() => state.config.openai.fast);

  assert.deepEqual(notices, []);
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, true);
  assert.equal(rowValue(section, "fast"), "on");
});
