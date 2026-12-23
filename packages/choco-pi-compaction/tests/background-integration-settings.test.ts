import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import { agentSettingsPath, readChocoPiSectionResult } from "@choco-pi/shared/agent-settings";

import { codexBackgroundAccountScope } from "../../choco-pi-codex/src/adapter/compaction/background-v2.ts";
import { ANTHROPIC_BACKEND_ID } from "../src/anthropic/backend.ts";
import { DEFAULT_BACKGROUND_COMPACTION_SETTINGS } from "../src/background/contract.ts";
import {
  ANTHROPIC_BACKEND_SETTING_ID,
  backgroundCompactionActive,
  BACKGROUND_COMPACTION_SETTINGS_SECTION,
  backgroundSettingsPaths,
  backgroundSettingsSectionLocation,
  CODEX_BACKEND_SETTING_ID,
  deriveBackgroundLanes,
  globalBackgroundSettingsPath,
  isBackendEnabled,
  loadAgentBackgroundSettings,
  loadBackgroundSettings,
  loadEffectiveBackgroundSettings,
  migrateGlobalBackgroundSettings,
  projectBackgroundSettingsPath,
  SidecarRefusedError,
  TEXT_BACKEND_SETTING_ID,
  writeGlobalBackgroundEnabled,
  writeGlobalBackgroundSettings,
  withDerivedDefaultLanes,
} from "../src/background/settings.ts";
import { TEXT_BACKEND_ID } from "../src/background/text-backend-factory.ts";
import { resolveProviderScope } from "../src/extension.ts";
import { readCodexCompactionSnapshot } from "../src/session-state.ts";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-background-settings-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the first existing sidecar wins", async () => {
  await withDir(async (dir) => {
    const first = join(dir, "first.json");
    const second = join(dir, "second.json");
    await writeFile(second, JSON.stringify({ enabled: true, text: true }));
    await writeFile(first, JSON.stringify({ enabled: false }));
    const loaded = await loadBackgroundSettings([join(dir, "missing.json"), first, second]);
    assert.equal(loaded.source, first);
    assert.equal(loaded.settings.enabled, false);
  });
});

for (const [name, text, fragment] of [
  ["an unknown key", JSON.stringify({ enabled: true, turbo: true }), "failed validation"],
  [
    "hysteresis not below prepareAt",
    JSON.stringify({ enabled: true, text: true, prepareAt: 0.2, hysteresis: 0.3 }),
    "hysteresis must be lower than prepareAt",
  ],
  [
    "output cap above input cap",
    JSON.stringify({ enabled: true, maxInputTokens: 10, maxOutputTokens: 20 }),
    "maxOutputTokens must not exceed maxInputTokens",
  ],
] as const) {
  test(`a sidecar with ${name} disables the feature with a visible diagnostic`, async () => {
    await withDir(async (dir) => {
      const path = join(dir, "background-compaction.json");
      await writeFile(path, text);
      const loaded = await loadBackgroundSettings([path]);
      assert.equal(loaded.settings.enabled, false);
      assert.equal(backgroundCompactionActive(loaded.settings), false);
      const diagnostic = loaded.diagnostic ?? "";
      assert.ok(diagnostic.startsWith(path), "the diagnostic names its source");
      assert.ok(diagnostic.includes(fragment), diagnostic);
      assert.ok(diagnostic.includes("disabled"));
      assert.equal(loaded.source, path);
    });
  });
}

async function readSection(agentDir: string) {
  const read = await readChocoPiSectionResult(agentDir, BACKGROUND_COMPACTION_SETTINGS_SECTION);
  if (read.kind === "invalid") assert.fail(read.diagnostic);
  return read.kind === "ok" ? read.value : undefined;
}

test("no project file is a settings source, trusted or not", () => {
  const trusted = backgroundSettingsPaths({ cwd: "/p", agentDir: "/a", projectTrusted: true });
  const untrusted = backgroundSettingsPaths({ cwd: "/p", agentDir: "/a", projectTrusted: false });
  assert.equal(trusted[0], join("/a", "extensions", "background-compaction.json"));
  assert.equal(trusted.length, 2);
  assert.ok(trusted[1]?.endsWith(join("profile", "extensions", "background-compaction.json")));
  assert.deepEqual(untrusted, trusted);
});

test("the Preferences switch writes chocoPi.backgroundCompaction and a project file is ignored", async () => {
  await withDir(async (dir) => {
    const location = {
      cwd: join(dir, "project"),
      agentDir: join(dir, "agent"),
      projectTrusted: true,
    };
    const settingsPath = agentSettingsPath(location.agentDir);
    await writeGlobalBackgroundEnabled(location.agentDir, true);
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
      chocoPi: { backgroundCompaction: { enabled: true, text: true } },
    });
    assert.equal((await stat(settingsPath)).mode & 0o777, 0o600);
    assert.deepEqual(
      (await readdir(location.agentDir)).sort(),
      ["settings.json", "settings.json.choco-lock"],
      "no temp file",
    );
    const sectionLocation = backgroundSettingsSectionLocation(location.agentDir);
    assert.equal((await loadAgentBackgroundSettings(location.agentDir)).source, sectionLocation);
    const project = projectBackgroundSettingsPath(location.cwd);
    await mkdir(dirname(project), { recursive: true });
    await writeFile(project, JSON.stringify({ enabled: false }));
    const loaded = await loadEffectiveBackgroundSettings(location, {
      openaiServerSide: false,
      anthropicServerSide: false,
      xaiServerSide: false,
    });
    assert.equal(loaded.source, sectionLocation);
    assert.equal(loaded.settings.enabled, true);
  });
});

test("the legacy global sidecar moves into chocoPi.backgroundCompaction once", async () => {
  await withDir(async (dir) => {
    const agentDir = join(dir, "agent");
    const legacy = globalBackgroundSettingsPath(agentDir);
    const settingsPath = agentSettingsPath(agentDir);
    const document = { enabled: false, prepareAt: 0.6, codexNative: true };
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify(document));
    await writeFile(settingsPath, JSON.stringify({ theme: "dark" }));
    const before = await loadAgentBackgroundSettings(agentDir);
    assert.equal(before.source, legacy, "read-only fallback before the move");
    assert.equal(before.settings.enabled, false);

    assert.equal((await migrateGlobalBackgroundSettings(agentDir)).kind, "migrated");
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
      theme: "dark",
      chocoPi: { backgroundCompaction: document },
    });
    await assert.rejects(stat(legacy), { code: "ENOENT" });
    assert.deepEqual(JSON.parse(await readFile(`${legacy}.migrated`, "utf8")), document);
    const after = await loadAgentBackgroundSettings(agentDir);
    assert.equal(after.source, backgroundSettingsSectionLocation(agentDir));
    assert.equal(after.settings.prepareAt, 0.6);

    const migratedText = await readFile(settingsPath, "utf8");
    assert.equal(
      (await migrateGlobalBackgroundSettings(agentDir)).kind,
      "already-present",
      "second run",
    );
    assert.equal(await readFile(settingsPath, "utf8"), migratedText, "second run is a no-op");

    await writeFile(legacy, JSON.stringify({ enabled: true, text: false }));
    assert.equal((await migrateGlobalBackgroundSettings(agentDir)).kind, "already-present");
    assert.deepEqual(await readSection(agentDir), document, "the existing section wins");
    assert.equal(await readFile(settingsPath, "utf8"), migratedText);
  });
});

test("a structurally invalid legacy sidecar stays in place and still disables the feature", async () => {
  await withDir(async (dir) => {
    const agentDir = join(dir, "agent");
    const legacy = globalBackgroundSettingsPath(agentDir);
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify({ enabled: true, prepareAt: "soon" }));
    assert.equal((await migrateGlobalBackgroundSettings(agentDir)).kind, "legacy-invalid");
    assert.equal(await readSection(agentDir), undefined);
    assert.ok((await stat(legacy)).isFile(), "left in place");
    const loaded = await loadAgentBackgroundSettings(agentDir);
    assert.equal(loaded.settings.enabled, false);
    assert.ok(loaded.diagnostic?.startsWith(legacy), loaded.diagnostic);
    const lanes = deriveBackgroundLanes({
      openaiServerSide: false,
      anthropicServerSide: false,
      xaiServerSide: false,
    });
    await assert.rejects(
      writeGlobalBackgroundSettings(agentDir, { enabled: true, lanes }),
      (error) => error instanceof SidecarRefusedError,
    );
    assert.equal(await readSection(agentDir), undefined, "the refused write adds no section");
  });
});

test("a legacy sidecar with inconsistent thresholds migrates and accepts edits but stays disabled", async () => {
  await withDir(async (dir) => {
    const agentDir = join(dir, "agent");
    const legacy = globalBackgroundSettingsPath(agentDir);
    const document = { enabled: true, prepareAt: 0.5, hysteresis: 0.5 };
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify(document));
    assert.equal((await migrateGlobalBackgroundSettings(agentDir)).kind, "migrated");
    assert.deepEqual(await readSection(agentDir), document);
    const sectionLocation = backgroundSettingsSectionLocation(agentDir);
    const loaded = await loadAgentBackgroundSettings(agentDir);
    assert.equal(loaded.settings.enabled, false);
    assert.ok(loaded.diagnostic?.startsWith(sectionLocation), loaded.diagnostic);

    await writeGlobalBackgroundEnabled(agentDir, false);
    assert.deepEqual(await readSection(agentDir), { ...document, enabled: false });
  });
});

test("a global edit migrates a legacy sidecar with inconsistent thresholds first", async () => {
  await withDir(async (dir) => {
    const agentDir = join(dir, "agent");
    const legacy = globalBackgroundSettingsPath(agentDir);
    const document = { enabled: false, prepareAt: 0.5, hysteresis: 0.5 };
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify(document));
    await writeGlobalBackgroundEnabled(agentDir, true);
    assert.deepEqual(await readSection(agentDir), { ...document, enabled: true, text: true });
    await assert.rejects(stat(legacy), { code: "ENOENT" });
    assert.equal((await loadAgentBackgroundSettings(agentDir)).settings.enabled, false);
  });
});

for (const [name, settingsText] of [
  ["malformed JSON", "{ not json"],
  ["a scalar chocoPi", JSON.stringify({ chocoPi: 3 })],
  ["an array chocoPi", JSON.stringify({ chocoPi: [] })],
] as const) {
  test(`settings.json with ${name} disables the feature instead of falling back`, async () => {
    await withDir(async (dir) => {
      const agentDir = join(dir, "agent");
      const legacy = globalBackgroundSettingsPath(agentDir);
      await mkdir(dirname(legacy), { recursive: true });
      await writeFile(legacy, JSON.stringify({ enabled: true, text: true }));
      await writeFile(agentSettingsPath(agentDir), settingsText);
      const loaded = await loadEffectiveBackgroundSettings(
        { cwd: dir, agentDir, projectTrusted: false },
        { openaiServerSide: false, anthropicServerSide: false, xaiServerSide: false },
      );
      assert.equal(loaded.settings.enabled, false);
      assert.equal(backgroundCompactionActive(loaded.settings), false);
      const diagnostic = loaded.diagnostic ?? "";
      assert.ok(diagnostic.includes(agentSettingsPath(agentDir)), diagnostic);
      assert.ok(diagnostic.includes("disabled"), diagnostic);
      await unlink(legacy);
      const withoutSidecar = await loadAgentBackgroundSettings(agentDir);
      assert.equal(withoutSidecar.settings.enabled, false, "no sidecar still fails closed");
    });
  });
}

test("the vendor compaction rows derive the backend switches", () => {
  const table: readonly [boolean, boolean, boolean, boolean][] = [
    [true, true, true, true],
    [true, false, true, false],
    [false, true, false, true],
    [false, false, false, false],
  ];
  for (const [openaiServerSide, anthropicServerSide, codexNative, anthropicNative] of table) {
    assert.deepEqual(
      deriveBackgroundLanes({ openaiServerSide, anthropicServerSide, xaiServerSide: true }),
      { text: true, codexNative, anthropicNative, xaiNative: true },
      `openai=${openaiServerSide} anthropic=${anthropicServerSide}`,
    );
  }
  assert.deepEqual(
    deriveBackgroundLanes({
      openaiServerSide: true,
      anthropicServerSide: true,
      xaiServerSide: false,
    }),
    { text: true, codexNative: true, anthropicNative: true, xaiNative: false },
  );
});

test("with no sidecar the default switches are on and the native lanes follow the vendor rows", async () => {
  await withDir(async (dir) => {
    const defaults = await loadBackgroundSettings([join(dir, "absent.json")]);
    assert.equal(defaults.source, undefined);
    assert.equal(backgroundCompactionActive(defaults.settings), true, "on by default");
    const lanes = deriveBackgroundLanes({
      openaiServerSide: true,
      anthropicServerSide: true,
      xaiServerSide: true,
    });
    const derived = withDerivedDefaultLanes(defaults, lanes).settings;
    assert.deepEqual(
      {
        text: derived.text,
        codexNative: derived.codexNative,
        anthropicNative: derived.anthropicNative,
        xaiNative: derived.xaiNative,
      },
      lanes,
    );

    const file = join(dir, "background-compaction.json");
    await writeFile(file, JSON.stringify({ enabled: true }));
    const fromFile = await loadBackgroundSettings([file]);
    assert.equal(
      withDerivedDefaultLanes(fromFile, lanes),
      fromFile,
      "a file keeps its own switches",
    );
    await writeFile(file, "{ not json");
    const rejected = await loadBackgroundSettings([file]);
    assert.equal(
      withDerivedDefaultLanes(rejected, lanes).settings.enabled,
      false,
      "rejected stays off",
    );
  });
});

test("the derived writer keeps other keys, skips unchanged files and refuses malformed ones", async () => {
  await withDir(async (dir) => {
    const agentDir = join(dir, "agent");
    const settingsPath = agentSettingsPath(agentDir);
    const lanes = deriveBackgroundLanes({
      openaiServerSide: true,
      anthropicServerSide: false,
      xaiServerSide: false,
    });
    assert.equal(
      await writeGlobalBackgroundSettings(agentDir, { lanes, onlyIfExists: true }),
      false,
      "a missing section stays missing",
    );
    await assert.rejects(readFile(settingsPath, "utf8"), { code: "ENOENT" });

    assert.equal(await writeGlobalBackgroundSettings(agentDir, { enabled: true, lanes }), true);
    assert.deepEqual(await readSection(agentDir), {
      text: true,
      codexNative: true,
      anthropicNative: false,
      xaiNative: false,
      enabled: true,
    });
    assert.equal((await stat(settingsPath)).mode & 0o777, 0o600);

    await writeFile(
      settingsPath,
      JSON.stringify({
        theme: "dark",
        chocoPi: { backgroundCompaction: { enabled: true, prepareAt: 0.6, anthropicNative: true } },
      }),
    );
    assert.equal(await writeGlobalBackgroundSettings(agentDir, { lanes }), true);
    assert.deepEqual(
      JSON.parse(await readFile(settingsPath, "utf8")),
      {
        theme: "dark",
        chocoPi: {
          backgroundCompaction: {
            enabled: true,
            prepareAt: 0.6,
            anthropicNative: false,
            xaiNative: false,
            text: true,
            codexNative: true,
          },
        },
      },
      "the master switch, tunables and other settings are kept",
    );
    const unchanged = await readFile(settingsPath, "utf8");
    assert.equal(
      await writeGlobalBackgroundSettings(agentDir, { lanes, onlyIfExists: true }),
      false,
      "an unchanged section is not rewritten",
    );
    assert.equal(await readFile(settingsPath, "utf8"), unchanged);

    for (const text of [
      "{ enabled: true",
      JSON.stringify({ chocoPi: { backgroundCompaction: { enabled: true, turbo: true } } }),
    ]) {
      await writeFile(settingsPath, text);
      await assert.rejects(
        writeGlobalBackgroundSettings(agentDir, { lanes }),
        (error) => error instanceof SidecarRefusedError,
      );
      assert.equal(await readFile(settingsPath, "utf8"), text, "file untouched");
      assert.deepEqual(
        (await readdir(agentDir)).sort(),
        ["settings.json", "settings.json.choco-lock"],
        "no temp file",
      );
    }
  });
});

test("the Codex compaction layer comes from chocoPi.codex, else the legacy global file", async () => {
  await withDir(async (dir) => {
    const agentDir = join(dir, "agent");
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const legacy = join(agentDir, "choco-pi-codex.json");
      await mkdir(agentDir, { recursive: true });
      await writeFile(
        legacy,
        JSON.stringify({
          compaction: { responsesCompaction: true },
          scope: { additionalProviders: ["Acme"] },
        }),
      );
      assert.deepEqual(await readCodexCompactionSnapshot(dir, false), {
        responsesCompaction: true,
        additionalProviders: ["acme"],
      });
      await writeFile(
        agentSettingsPath(agentDir),
        JSON.stringify({ chocoPi: { codex: { compaction: { responsesCompaction: false } } } }),
      );
      assert.deepEqual(await readCodexCompactionSnapshot(dir, false), {
        responsesCompaction: false,
        additionalProviders: [],
      });
      assert.ok((await stat(legacy)).isFile(), "the legacy file is never moved here");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

test("a trusted project file that aliases the global codex file is not a project layer", async () => {
  await withDir(async (dir) => {
    const agentDir = join(dir, "agent");
    const project = join(dir, "project");
    const projectFile = join(project, ".pi", "choco-pi-codex.json");
    const legacy = join(agentDir, "choco-pi-codex.json");
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await mkdir(agentDir, { recursive: true });
      await mkdir(dirname(projectFile), { recursive: true });
      await writeFile(legacy, JSON.stringify({ compaction: { responsesCompaction: true } }));
      await writeFile(
        agentSettingsPath(agentDir),
        JSON.stringify({ chocoPi: { codex: { compaction: { responsesCompaction: false } } } }),
      );
      const off = { responsesCompaction: false, additionalProviders: [] };

      await writeFile(projectFile, JSON.stringify({ compaction: { responsesCompaction: true } }));
      assert.equal(
        (await readCodexCompactionSnapshot(project, true)).responsesCompaction,
        true,
        "a real project file is a layer",
      );

      await unlink(projectFile);
      await symlink(legacy, projectFile);
      assert.deepEqual(await readCodexCompactionSnapshot(project, true), off, "global alias");

      await unlink(projectFile);
      await rename(legacy, `${legacy}.migrated`);
      await symlink(`${legacy}.migrated`, projectFile);
      assert.deepEqual(await readCodexCompactionSnapshot(project, true), off, "migrated alias");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

test("backend switches map onto backend IDs and require the master switch", () => {
  assert.equal(TEXT_BACKEND_SETTING_ID, TEXT_BACKEND_ID);
  assert.equal(ANTHROPIC_BACKEND_SETTING_ID, ANTHROPIC_BACKEND_ID);
  assert.equal(CODEX_BACKEND_SETTING_ID, "codex-native-v2");
  const all = {
    ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS,
    enabled: false,
    text: true,
    codexNative: true,
    anthropicNative: true,
  };
  for (const id of [TEXT_BACKEND_ID, ANTHROPIC_BACKEND_ID, CODEX_BACKEND_SETTING_ID]) {
    assert.equal(isBackendEnabled(id, all), false, `${id} is off while enabled:false`);
    assert.equal(isBackendEnabled(id, { ...all, enabled: true }), true, `${id} on`);
  }
  assert.equal(isBackendEnabled("unknown-backend", { ...all, enabled: true }), false);
  const textOnly = { ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS, enabled: true, text: true };
  assert.equal(isBackendEnabled(ANTHROPIC_BACKEND_ID, textOnly), false);
  assert.equal(isBackendEnabled(CODEX_BACKEND_SETTING_ID, textOnly), false);
});

test("Codex sessions get an OAuth scope bound to the hashed account", async () => {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-example" } };
  const token = ["h", Buffer.from(JSON.stringify(claims)).toString("base64"), "s"].join(".");
  const model: Model<Api> = {
    id: "gpt-test",
    name: "codex",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 1_000,
  };
  const registry = (apiKey: string) => ({
    getApiKeyAndHeaders: () => Promise.resolve({ ok: true as const, apiKey, headers: {} }),
  });
  const on = { ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS, enabled: true, codexNative: true };
  const scope = await resolveProviderScope(model, registry(token), on);
  assert.deepEqual(scope, {
    provider: "openai-codex",
    model: "gpt-test",
    baseUrl: "https://chatgpt.com/backend-api",
    authMode: "oauth",
    accountScope: codexBackgroundAccountScope("acct-example"),
  });
  assert.equal(Object.values(scope).includes("acct-example"), false, "no raw account ID");
  const off = await resolveProviderScope(model, registry(token), {
    ...on,
    codexNative: false,
  });
  assert.equal(off.accountScope, undefined, "nothing read while the Codex switch is off");
  const opaque = await resolveProviderScope(model, registry("not-a-jwt"), on);
  assert.equal(opaque.accountScope, undefined, "an unparseable token fails closed");
  assert.equal(opaque.authMode, undefined);
});
