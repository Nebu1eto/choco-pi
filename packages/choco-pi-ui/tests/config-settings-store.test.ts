import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readChocoPiSectionResult,
  readTopLevelAgentSetting,
} from "@choco-pi/shared/agent-settings";
import { bool, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "../../../tests/zentui-build.ts";
import { exportsFunctions, type ZentuiModuleRecord } from "./zentui-exports.ts";

type SettingsUi = { components?: { footer?: { style?: string; enabled?: boolean } } };
type SettingsDocument = { theme?: string; chocoPi?: { ui?: SettingsUi } | number };
type LoadedConfig = { components: { footer: { style: string } } };

type ConfigModule = {
  loadConfig: () => LoadedConfig;
  refreshConfig: (agentDir: string) => Promise<string | undefined>;
  saveFooterComponentPatch: (patch: { style: string }, agentDir: string) => Promise<LoadedConfig>;
};

const SavedFooterUiSchema = obj(
  {
    components: obj(
      { footer: obj({ style: str(), enabled: opt(bool()) }, { open: true }) },
      { open: true },
    ),
  },
  { open: true },
);
const isSavedFooterUi = compile(SavedFooterUiSchema).check;

function isConfigModule(module: ZentuiModuleRecord): module is ZentuiModuleRecord & ConfigModule {
  return exportsFunctions(module, ["loadConfig", "refreshConfig", "saveFooterComponentPatch"]);
}

async function configModule(): Promise<ConfigModule> {
  const module = await loadZentuiModule("config.js");
  assert.ok(isConfigModule(module), "config.js exports the settings store");
  return module;
}

async function withAgentDir(run: (agentDir: string) => Promise<void>): Promise<void> {
  const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-ui-settings-"));
  try {
    await run(agentDir);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

async function writeJson(path: string, value: SettingsDocument | SettingsUi): Promise<void> {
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

const nativeFooter: SettingsUi = { components: { footer: { style: "native" } } };
const hiddenFooter: SettingsUi = { components: { footer: { style: "hidden" } } };

test(
  "the first legacy config in the chain moves into chocoPi.ui exactly once",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { loadConfig, refreshConfig } = await configModule();
    await withAgentDir(async (agentDir) => {
      await writeJson(join(agentDir, "pi-choco-ui.json"), nativeFooter);
      await writeJson(join(agentDir, "zentui.json"), hiddenFooter);

      assert.equal(await refreshConfig(agentDir), undefined);
      assert.deepEqual(await readChocoPiSectionResult(agentDir, "ui"), {
        kind: "ok",
        value: nativeFooter,
      });
      assert.equal(await exists(join(agentDir, "pi-choco-ui.json")), false);
      assert.equal(await exists(join(agentDir, "pi-choco-ui.json.migrated")), true);
      assert.equal(loadConfig().components.footer.style, "native");

      const settingsAfterMigration = await readFile(join(agentDir, "settings.json"), "utf8");
      assert.equal(await refreshConfig(agentDir), undefined);
      assert.equal(await readFile(join(agentDir, "settings.json"), "utf8"), settingsAfterMigration);
      assert.equal(
        await exists(join(agentDir, "zentui.json")),
        true,
        "a later legacy file is never migrated over the section",
      );
    });
  },
);

test(
  "an existing chocoPi.ui section wins over a legacy config file",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { loadConfig, refreshConfig } = await configModule();
    await withAgentDir(async (agentDir) => {
      await writeJson(join(agentDir, "settings.json"), { chocoPi: { ui: hiddenFooter } });
      await writeJson(join(agentDir, "choco-pi-ui.json"), nativeFooter);

      assert.equal(await refreshConfig(agentDir), undefined);
      assert.deepEqual(await readChocoPiSectionResult(agentDir, "ui"), {
        kind: "ok",
        value: hiddenFooter,
      });
      assert.equal(await exists(join(agentDir, "choco-pi-ui.json")), true);
      assert.equal(loadConfig().components.footer.style, "hidden");
    });
  },
);

test(
  "a value saved through a mutation is what loadConfig returns next",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { loadConfig, refreshConfig, saveFooterComponentPatch } = await configModule();
    await withAgentDir(async (agentDir) => {
      await writeJson(join(agentDir, "settings.json"), {
        theme: "nord-dark",
        chocoPi: { ui: { components: { footer: { style: "starship", enabled: false } } } },
      });
      await refreshConfig(agentDir);
      assert.equal(loadConfig().components.footer.style, "starship");

      const saved = await saveFooterComponentPatch({ style: "native" }, agentDir);

      assert.equal(saved.components.footer.style, "native");
      assert.equal(loadConfig().components.footer.style, "native");
      assert.equal(await readTopLevelAgentSetting(agentDir, "theme"), "nord-dark");
      const read = await readChocoPiSectionResult(agentDir, "ui");
      if (read.kind !== "ok") assert.fail(`the ui section is ${read.kind}`);
      const ui = read.value;
      assert.ok(isSavedFooterUi(ui), "the saved ui section has a footer component");
      const footer = ui.components.footer;
      assert.equal(footer.style, "native");
      assert.equal(footer.enabled, undefined, "the legacy footer.enabled key is dropped");
    });
  },
);
test(
  "a scalar chocoPi container is reported instead of read as a missing section",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { loadConfig, refreshConfig } = await configModule();
    await withAgentDir(async (agentDir) => {
      await writeJson(join(agentDir, "settings.json"), { chocoPi: 5 });

      const warning = await refreshConfig(agentDir);

      assert.match(warning ?? "", /chocoPi is not a JSON object/);
      assert.match(warning ?? "", /settings\.json/);
      assert.equal(loadConfig().components.footer.style, "starship");
    });
  },
);
