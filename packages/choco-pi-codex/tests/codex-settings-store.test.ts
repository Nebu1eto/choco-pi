import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { compile, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  DEFAULT_CODEX_CONVERSION_CONFIG,
  normalizeCodexConversionConfig,
} from "../src/adapter/activation/config.ts";
import {
  convertLegacyCodexConversionDocument,
  getCodexConversionConfigPath,
  primeCodexConversionConfig,
  readCodexConversionConfig,
  refreshCodexConversionConfig,
  replaceGlobalCodexConversionSection,
  updateGlobalCodexConversionConfig,
} from "../src/adapter/activation/config-store.ts";

const isSettingsDocument = compile(
  obj(
    { theme: opt(unknown()), chocoPi: opt(obj({ codex: opt(unknown()) }, { open: true })) },
    { open: true },
  ),
).check;

const isNotedSection = compile(obj({ note: str() }, { open: true })).check;

const isolatedAgentDir = await mkdtemp(join(tmpdir(), "codex-settings-store-env-"));
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
test.after(() => rm(isolatedAgentDir, { recursive: true, force: true }));

const LEGACY_DOCUMENT = {
  executionMode: "code",
  ui: { statusLine: false },
  openai: { fast: true, cacheKeepalive: true },
  beta: { codeMode: true },
  voice: { v3Voice: "cove" },
};

async function temporaryAgentDir(t: TestContext): Promise<string> {
  const agentDir = await mkdtemp(join(tmpdir(), "codex-settings-store-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  return agentDir;
}

async function readSettings(
  agentDir: string,
): Promise<{ text: string; theme: unknown; codex: unknown }> {
  const text = await readFile(join(agentDir, "settings.json"), "utf8");
  const document: unknown = JSON.parse(text);
  assert.ok(isSettingsDocument(document));
  return { text, theme: document.theme, codex: document.chocoPi?.codex };
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

test("the legacy global document moves to chocoPi.codex once and never overwrites the section", async (t) => {
  const agentDir = await temporaryAgentDir(t);
  const legacyPath = getCodexConversionConfigPath(agentDir);
  await writeFile(join(agentDir, "settings.json"), `${JSON.stringify({ theme: "dark" })}\n`);
  await writeFile(legacyPath, JSON.stringify(LEGACY_DOCUMENT));

  await primeCodexConversionConfig(agentDir);

  const normalized = normalizeCodexConversionConfig(LEGACY_DOCUMENT);
  const expected: unknown = JSON.parse(JSON.stringify(normalized));
  const migrated = await readSettings(agentDir);
  assert.deepEqual(migrated.codex, expected);
  assert.equal(migrated.theme, "dark");
  assert.equal(await exists(legacyPath), false);
  assert.equal(await exists(`${legacyPath}.migrated`), true);
  assert.equal(readCodexConversionConfig(agentDir).executionMode, "code");
  assert.equal(readCodexConversionConfig(agentDir).ui.statusLine, false);
  assert.equal(readCodexConversionConfig(agentDir).openai.cacheKeepalive, true);

  await primeCodexConversionConfig(agentDir);
  assert.equal((await readSettings(agentDir)).text, migrated.text);

  await writeFile(
    legacyPath,
    JSON.stringify({ executionMode: "normal", ui: { statusLine: true } }),
  );
  await primeCodexConversionConfig(agentDir);
  assert.equal((await readSettings(agentDir)).text, migrated.text);
  assert.equal(await exists(legacyPath), true);
  assert.equal(readCodexConversionConfig(agentDir).executionMode, "code");
});

test("legacy conversion keeps the flat-key migration and rejects non-objects", () => {
  const converted = convertLegacyCodexConversionDocument({ useOnAllModels: true, fast: true });
  assert.equal(converted.kind, "converted");
  const config = normalizeCodexConversionConfig(converted.value);
  assert.equal(config.scope.allProviders, "on");
  assert.equal(config.openai.fast, true);
  assert.equal(convertLegacyCodexConversionDocument(["not", "an", "object"]).kind, "rejected");
});

test("the synchronous getter sees a committed write and a later refresh", async (t) => {
  const agentDir = await temporaryAgentDir(t);
  await primeCodexConversionConfig(agentDir);
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, false);
  assert.equal(readCodexConversionConfig(agentDir).openai.cacheKeepalive, true);

  const commit = await updateGlobalCodexConversionConfig(
    (config) => ({ ...config, openai: { ...config.openai, fast: true, cacheKeepalive: false } }),
    agentDir,
  );
  assert.ok(commit.ok);
  assert.equal(commit.config.openai.fast, true);
  assert.equal(commit.config.openai.cacheKeepalive, false);
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, true);
  assert.equal(readCodexConversionConfig(agentDir).openai.cacheKeepalive, false);

  const stored = await readSettings(agentDir);
  const storedConfig = normalizeCodexConversionConfig(stored.codex);
  assert.equal(storedConfig.openai.fast, true);
  assert.equal(storedConfig.openai.cacheKeepalive, false);

  await writeFile(
    join(agentDir, "settings.json"),
    stored.text.replace(/"fast": true/, '"fast": false'),
  );
  assert.deepEqual(await refreshCodexConversionConfig(agentDir), { ok: true });
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, false);
});

test("a failed write leaves the running configuration unchanged", async (t) => {
  const agentDir = await temporaryAgentDir(t);
  await primeCodexConversionConfig(agentDir);
  await writeFile(join(agentDir, "settings.json"), "{ not json");

  const commit = await updateGlobalCodexConversionConfig(
    (config) => ({ ...config, openai: { ...config.openai, fast: true } }),
    agentDir,
  );

  assert.equal(commit.ok, false);
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, false);
  assert.equal(await readFile(join(agentDir, "settings.json"), "utf8"), "{ not json");
});

test("changing one setting keeps another session's change to a different setting", async (t) => {
  const agentDir = await temporaryAgentDir(t);
  await primeCodexConversionConfig(agentDir);
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, false);
  const external = normalizeCodexConversionConfig({ openai: { fast: true } });
  await writeFile(
    join(agentDir, "settings.json"),
    `${JSON.stringify({ theme: "dark", chocoPi: { codex: external } })}\n`,
  );

  const commit = await updateGlobalCodexConversionConfig(
    (config) => ({ ...config, openai: { ...config.openai, verbosity: "high" } }),
    agentDir,
  );

  assert.ok(commit.ok);
  const stored = normalizeCodexConversionConfig((await readSettings(agentDir)).codex);
  assert.equal(stored.openai.verbosity, "high");
  assert.equal(stored.openai.fast, true, "the other session's fast mode survives");
  assert.equal(readCodexConversionConfig(agentDir).openai.fast, true);
});

test("an edited section is normalized and stored in one write that keeps unowned keys", async (t) => {
  const agentDir = await temporaryAgentDir(t);
  await primeCodexConversionConfig(agentDir);

  const commit = await replaceGlobalCodexConversionSection(
    { executionMode: "normal", openai: { verbosity: "loud" }, note: "kept", beta: { x: 1 } },
    agentDir,
  );

  assert.ok(commit.ok);
  const stored = (await readSettings(agentDir)).codex;
  assert.ok(isNotedSection(stored));
  assert.equal(stored.note, "kept");
  assert.equal(Object.hasOwn(stored, "beta"), false);
  const section = normalizeCodexConversionConfig(stored);
  assert.equal(section.executionMode, "normal");
  assert.equal(section.openai.verbosity, DEFAULT_CODEX_CONVERSION_CONFIG.openai.verbosity);
  assert.equal(readCodexConversionConfig(agentDir).executionMode, "normal");

  const rejected = await replaceGlobalCodexConversionSection(["not", "an", "object"], agentDir);
  assert.equal(rejected.ok, false);
  assert.equal(readCodexConversionConfig(agentDir).executionMode, "normal");
});
