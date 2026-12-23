import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { lockSync } from "proper-lockfile";
import {
  AgentSettingsInvalidError,
  agentSettingsPath,
  CHOCO_PI_SETTINGS_KEY,
  patchChocoPiSection,
  readAgentSettings,
  readTopLevelAgentSetting,
  updateChocoPiSection,
  writeTopLevelAgentSetting,
  type SettingsObject,
  type SettingsValue,
} from "../src/agent-settings.ts";
import { jsonObjectOf } from "../src/json.ts";
import { errorCode } from "../src/value-guards.ts";
import { readSection } from "./agent-dir-fixture.ts";

let root = "";
let agentDir = "";
let settingsPath = "";

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "choco-pi-agent-settings-"));
  agentDir = path.join(root, "agent");
  settingsPath = agentSettingsPath(agentDir);
  await mkdir(agentDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function readDocument(): Promise<SettingsObject> {
  const read = await readAgentSettings(agentDir);
  assert.equal(read.kind, "ok");
  return read.kind === "ok" ? read.document : {};
}

async function fileMode(filePath: string): Promise<number> {
  return (await stat(filePath)).mode & 0o777;
}

function counterValue(value: SettingsValue | undefined): number {
  return Number.isInteger(value) ? Number(value) : 0;
}

async function lockLikePi(filePath: string): Promise<() => void> {
  for (;;) {
    try {
      return lockSync(filePath, { realpath: false });
    } catch (error) {
      if (errorCode(error) !== "ELOCKED") throw error;
      await delay(5);
    }
  }
}

async function piStyleIncrement(key: string): Promise<void> {
  const release = await lockLikePi(settingsPath);
  try {
    const read = await readAgentSettings(agentDir);
    const document = read.kind === "ok" ? read.document : {};
    const next = { ...document, [key]: counterValue(document[key]) + 1 };
    await writeFile(settingsPath, JSON.stringify(next, null, 2), "utf8");
  } finally {
    release();
  }
}

describe("agent settings section writes", () => {
  test("creates an absent file with only the owned key and mode 0600", async () => {
    const nestedAgentDir = path.join(root, "missing", "agent");
    const stored = await updateChocoPiSection(nestedAgentDir, "advisor", () => ({ enabled: true }));
    assert.deepEqual(stored, { enabled: true });
    const filePath = agentSettingsPath(nestedAgentDir);
    assert.equal(
      await readFile(filePath, "utf8"),
      `${JSON.stringify({ chocoPi: { advisor: { enabled: true } } }, null, 2)}\n`,
    );
    assert.equal(await fileMode(filePath), 0o600);
    assert.deepEqual((await readdir(path.dirname(filePath))).sort(), [
      "settings.json",
      "settings.json.choco-lock",
    ]);
    assert.equal(await fileMode(`${filePath}.choco-lock`), 0o700);
  });

  test("keeps unknown top-level keys, sibling sections and key order", async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({
        theme: "dark",
        chocoPi: { webSearch: { provider: "exa" }, ui: { compact: true } },
        packages: ["npm:example"],
        futurePiKey: { nested: [1, null, "x"] },
      }),
    );
    await updateChocoPiSection(agentDir, "advisor", () => ({ maxUses: 3 }));
    await updateChocoPiSection(agentDir, "webSearch", (current) => ({
      ...jsonObjectOf(current),
      limit: 5,
    }));
    const document = await readDocument();
    assert.deepEqual(Object.keys(document), ["theme", "chocoPi", "packages", "futurePiKey"]);
    assert.deepEqual(document, {
      theme: "dark",
      chocoPi: {
        webSearch: { provider: "exa", limit: 5 },
        ui: { compact: true },
        advisor: { maxUses: 3 },
      },
      packages: ["npm:example"],
      futurePiKey: { nested: [1, null, "x"] },
    });
  });

  test("deleting the last section removes the chocoPi key", async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({ theme: "dark", chocoPi: { advisor: { enabled: true } } }),
    );
    assert.equal(await updateChocoPiSection(agentDir, "advisor", () => undefined), undefined);
    assert.deepEqual(await readDocument(), { theme: "dark" });
  });

  test("skips the write when the owned value is unchanged", async () => {
    const original = JSON.stringify({ chocoPi: { advisor: { enabled: true } }, theme: "dark" });
    await writeFile(settingsPath, original);
    await updateChocoPiSection(agentDir, "advisor", (current) => current);
    await updateChocoPiSection(agentDir, "advisor", () => ({ enabled: true }));
    assert.equal(await writeTopLevelAgentSetting(agentDir, "theme", "dark"), false);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });
});

describe("agent settings file identity", () => {
  test("preserves the mode of an existing file", async () => {
    await writeFile(settingsPath, "{}\n");
    await chmod(settingsPath, 0o644);
    await updateChocoPiSection(agentDir, "ui", () => ({ compact: false }));
    assert.equal(await fileMode(settingsPath), 0o644);
  });

  test("writes through a symlinked settings.json and keeps the link", async () => {
    const dotfiles = path.join(root, "dotfiles");
    await mkdir(dotfiles);
    const target = path.join(dotfiles, "pi-settings.json");
    await writeFile(target, JSON.stringify({ theme: "light" }), { mode: 0o640 });
    await symlink(target, settingsPath);
    await updateChocoPiSection(agentDir, "codex", () => ({ fast: true }));
    assert.equal((await lstat(settingsPath)).isSymbolicLink(), true);
    assert.equal(await fileMode(target), 0o640);
    assert.deepEqual(await readDocument(), { theme: "light", chocoPi: { codex: { fast: true } } });
    assert.deepEqual((await readdir(dotfiles)).sort(), ["pi-settings.json"]);
    assert.deepEqual((await readdir(agentDir)).sort(), [
      "settings.json",
      "settings.json.choco-lock",
    ]);
  });

  test("keeps concurrent writes made through two aliases of one settings file", async () => {
    const dotfiles = path.join(root, "dotfiles");
    await mkdir(dotfiles);
    const target = path.join(dotfiles, "pi-settings.json");
    await writeFile(target, "{}\n");
    const otherAgentDir = path.join(root, "other-agent");
    await mkdir(otherAgentDir);
    await symlink(target, settingsPath);
    await symlink(target, agentSettingsPath(otherAgentDir));
    await Promise.all([
      patchChocoPiSection(agentDir, "advisor", { enabled: true }),
      patchChocoPiSection(otherAgentDir, "synthetic", { enabled: false }),
    ]);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), {
      chocoPi: { advisor: { enabled: true }, synthetic: { enabled: false } },
    });
  });
});

describe("agent settings invalid documents", () => {
  test("leaves invalid JSON untouched and throws on write", async () => {
    const broken = '{ "theme": "dark", ';
    await writeFile(settingsPath, broken);
    const legacy = path.join(root, "advisor.json");
    await writeFile(legacy, "{}");
    const read = await readAgentSettings(agentDir);
    assert.equal(read.kind, "invalid");
    await assert.rejects(
      updateChocoPiSection(agentDir, "advisor", () => ({ enabled: true })),
      AgentSettingsInvalidError,
    );
    await assert.rejects(
      writeTopLevelAgentSetting(agentDir, "theme", "light"),
      AgentSettingsInvalidError,
    );
    assert.equal(await readFile(settingsPath, "utf8"), broken);
    assert.equal(await readSection(agentDir, "advisor"), undefined);
    assert.deepEqual((await readdir(agentDir)).sort(), [
      "settings.json",
      "settings.json.choco-lock",
    ]);
  });

  test("reports invalid JSON without quoting file content", async () => {
    const quotedKey =
      '{ "chocoPi": { "webSearch": { "exaApiKey": "sk-never-expose-123", oops } } }';
    const cases: Array<[string, string]> = [
      [
        '{ "chocoPi": { "webSearch": { "exaApiKey": sk-never-expose-123 } } }',
        "invalid JSON: Unexpected token",
      ],
      [
        quotedKey,
        `invalid JSON: Expected double-quoted property name at line 1 column ${quotedKey.indexOf("oops") + 1}`,
      ],
      ["sk-never-expose-123", "invalid JSON: Unexpected token"],
    ];
    for (const [document, reason] of cases) {
      await writeFile(settingsPath, document);
      assert.deepEqual(await readAgentSettings(agentDir), { kind: "invalid", reason });
      await assert.rejects(
        updateChocoPiSection(agentDir, "webSearch", () => ({})),
        (error) =>
          error instanceof AgentSettingsInvalidError &&
          error.message === `${settingsPath}: ${reason}` &&
          !("cause" in error),
      );
      for (let start = 0; start + 4 <= document.length; start += 1) {
        assert.ok(!reason.includes(document.slice(start, start + 4)));
      }
      assert.ok(!reason.includes("sk-never"));
    }
  });

  test("treats a non-object root as invalid", async () => {
    await writeFile(settingsPath, "[1, 2]");
    assert.deepEqual(await readAgentSettings(agentDir), {
      kind: "invalid",
      reason: "root is not a JSON object",
    });
    await assert.rejects(
      writeTopLevelAgentSetting(agentDir, "theme", "dark"),
      AgentSettingsInvalidError,
    );
    assert.equal(await readFile(settingsPath, "utf8"), "[1, 2]");
  });
});

describe("agent settings top-level keys", () => {
  test("reads a document with a UTF-8 BOM", async () => {
    await writeFile(
      settingsPath,
      `\uFEFF${JSON.stringify({ theme: "dark", chocoPi: { ui: { a: 1 } } })}`,
    );
    assert.equal(await readTopLevelAgentSetting(agentDir, "theme"), "dark");
    assert.deepEqual(await readSection(agentDir, "ui"), { a: 1 });
    assert.equal(await readSection(agentDir, "toString"), undefined);
  });

  test("writes and deletes one top-level key", async () => {
    await writeFile(settingsPath, JSON.stringify({ chocoPi: { ui: { a: 1 } } }));
    assert.equal(await writeTopLevelAgentSetting(agentDir, "agentLanguage", "English"), true);
    assert.equal(await writeTopLevelAgentSetting(agentDir, "agentLanguage", "English"), false);
    assert.deepEqual(await readDocument(), { chocoPi: { ui: { a: 1 } }, agentLanguage: "English" });
    assert.equal(await writeTopLevelAgentSetting(agentDir, "agentLanguage", undefined), true);
    assert.deepEqual(await readDocument(), { chocoPi: { ui: { a: 1 } } });
    await assert.rejects(writeTopLevelAgentSetting(agentDir, CHOCO_PI_SETTINGS_KEY, {}), TypeError);
  });
});

describe("agent settings concurrent writers", () => {
  test("concurrent updates of different sections all land", async () => {
    await writeFile(settingsPath, JSON.stringify({ theme: "dark" }));
    const sections = Array.from({ length: 8 }, (_, index) => `section${index}`);
    await Promise.all(
      sections.map((section, index) => updateChocoPiSection(agentDir, section, () => ({ index }))),
    );
    const document = await readDocument();
    assert.equal(document.theme, "dark");
    for (const [index, section] of sections.entries()) {
      assert.deepEqual(await readSection(agentDir, section), { index });
    }
  });

  test("a lock held the way Pi takes it delays the write until release", async () => {
    const original = JSON.stringify({ theme: "dark" });
    await writeFile(settingsPath, original);
    const release = lockSync(settingsPath, { realpath: false });
    let settled = false;
    const pending = updateChocoPiSection(agentDir, "advisor", () => ({ enabled: true })).then(
      (value) => {
        settled = true;
        return value;
      },
    );
    await delay(300);
    assert.equal(settled, false);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    release();
    assert.deepEqual(await pending, { enabled: true });
    assert.deepEqual(await readDocument(), {
      theme: "dark",
      chocoPi: { advisor: { enabled: true } },
    });
  });

  test("interleaved Pi-style locked read-modify-writes lose no change", async () => {
    await writeFile(settingsPath, JSON.stringify({ theme: "dark" }));
    const rounds = 15;
    const ours = Array.from({ length: rounds }, () =>
      updateChocoPiSection(agentDir, "counter", (current) => counterValue(current) + 1),
    );
    const theirs = Array.from({ length: rounds }, () => piStyleIncrement("piCounter"));
    await Promise.all([...ours, ...theirs]);
    const document = await readDocument();
    assert.equal(document.piCounter, rounds);
    assert.equal(document.theme, "dark");
    assert.equal(await readSection(agentDir, "counter"), rounds);
  });
});
