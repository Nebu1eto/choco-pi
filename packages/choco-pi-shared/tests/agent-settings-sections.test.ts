import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import {
  AgentSettingsInvalidError,
  announceLegacyProjectFile,
  chocoPiSectionLocation,
  formatLegacyMigrationDiagnostic,
  formatLegacyProjectNotice,
  migrateLegacySettings,
  patchChocoPiSection,
  readAgentSettings,
  readChocoPiSectionResult,
  updateAgentSettings,
  type LegacyConversion,
  type LegacyMigrationRequest,
  type LegacyProjectNoticeRequest,
  type SettingsObject,
  type SettingsValue,
} from "../src/agent-settings.ts";
import { jsonObjectOf } from "../src/json.ts";
import { isFiniteNumber, isString } from "../src/runtime-values.ts";
import { createAgentDir, readSection } from "./agent-dir-fixture.ts";

const NOTICES_SECTION = "legacyProjectNotices";

async function storedDocument(agentDir: string): Promise<SettingsObject> {
  const read = await readAgentSettings(agentDir);
  assert.equal(read.kind, "ok");
  return read.kind === "ok" ? read.document : {};
}

function withoutKey(settings: SettingsObject, name: string): SettingsObject {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => key !== name));
}

function stringList(value: SettingsValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((entry) => isString(entry)) : [];
}

function count(value: SettingsValue | undefined): number {
  return isFiniteNumber(value) ? value : 0;
}

function advisorConversion(legacy: SettingsValue): LegacyConversion {
  const settings = jsonObjectOf(legacy);
  if (settings === undefined) return { kind: "rejected", reason: "it is not a JSON object" };
  const entries = Object.entries(settings);
  return {
    kind: "converted",
    value: Object.fromEntries(entries.filter(([key]) => key === "enabled")),
    dropped: entries.map(([key]) => key).filter((key) => key !== "enabled"),
  };
}

function advisorMigration(
  agentDir: string,
  legacyPaths: readonly string[],
): LegacyMigrationRequest {
  return { agentDir, section: "advisor", legacyPaths, convert: advisorConversion };
}

describe("chocoPi section reads", () => {
  test("absent covers a missing file, a missing chocoPi key and a missing own section", async (context) => {
    const { agentDir, settingsPath } = await createAgentDir(context);
    assert.deepEqual(await readChocoPiSectionResult(agentDir, "advisor"), { kind: "absent" });
    await writeFile(settingsPath, JSON.stringify({ theme: "dark" }));
    assert.deepEqual(await readChocoPiSectionResult(agentDir, "advisor"), { kind: "absent" });
    await writeFile(settingsPath, JSON.stringify({ chocoPi: { ui: { compact: true } } }));
    assert.deepEqual(await readChocoPiSectionResult(agentDir, "advisor"), { kind: "absent" });
    assert.deepEqual(await readChocoPiSectionResult(agentDir, "toString"), { kind: "absent" });
    assert.deepEqual(await readChocoPiSectionResult(agentDir, "ui"), {
      kind: "ok",
      value: { compact: true },
    });
  });

  test("an unusable file or chocoPi value is invalid even when a valid legacy file exists", async (context) => {
    const { root, agentDir, settingsPath } = await createAgentDir(context);
    const legacyPath = path.join(root, "advisor.json");
    const legacyText = JSON.stringify({ enabled: true });
    await writeFile(legacyPath, legacyText);
    const cases: Array<[string, string]> = [
      ['{ "chocoPi": ', "invalid JSON"],
      ["[1]", "root is not a JSON object"],
      ['{"chocoPi": 5}', "chocoPi is not a JSON object"],
      ['{"chocoPi": null}', "chocoPi is not a JSON object"],
      ['{"chocoPi": ["advisor"]}', "chocoPi is not a JSON object"],
    ];
    for (const [document, reason] of cases) {
      await writeFile(settingsPath, document);
      const read = await readChocoPiSectionResult(agentDir, "advisor");
      assert.equal(read.kind, "invalid", document);
      assert.ok(
        read.kind === "invalid" && read.diagnostic.startsWith(`${settingsPath}: ${reason}`),
      );
      const migration = await migrateLegacySettings(advisorMigration(agentDir, [legacyPath]));
      assert.equal(migration.kind, "failed", document);
      assert.ok(formatLegacyMigrationDiagnostic(migration, "advisor")?.includes(legacyPath));
      assert.equal(await readFile(settingsPath, "utf8"), document);
      assert.equal(await readFile(legacyPath, "utf8"), legacyText);
    }
  });
});

describe("chocoPi section patches", () => {
  test("a patch applies over the section another writer changed while holding the lock", async (context) => {
    const { agentDir, settingsPath } = await createAgentDir(context);
    await writeFile(
      settingsPath,
      JSON.stringify({ chocoPi: { codex: { fast: false, model: "a" } } }),
    );
    const release = await lock(settingsPath, { realpath: false });
    const pending = patchChocoPiSection(agentDir, "codex", { fast: true, model: undefined });
    await delay(200);
    await writeFile(
      settingsPath,
      JSON.stringify({
        chocoPi: { codex: { fast: false, model: "a", effort: "high" } },
        packages: ["npm:x"],
      }),
    );
    await release();
    assert.deepEqual(await pending, { fast: true, effort: "high" });
    assert.deepEqual(await storedDocument(agentDir), {
      chocoPi: { codex: { fast: true, effort: "high" } },
      packages: ["npm:x"],
    });
  });

  test("a patch refuses a non-object section and skips writes that change nothing", async (context) => {
    const { agentDir, settingsPath } = await createAgentDir(context);
    const scalarSection = JSON.stringify({ chocoPi: { codex: "fast" } });
    await writeFile(settingsPath, scalarSection);
    await assert.rejects(
      patchChocoPiSection(agentDir, "codex", { fast: true }),
      AgentSettingsInvalidError,
    );
    assert.equal(await readFile(settingsPath, "utf8"), scalarSection);
    const noSections = JSON.stringify({ theme: "dark" });
    await writeFile(settingsPath, noSections);
    assert.deepEqual(await patchChocoPiSection(agentDir, "codex", { model: undefined }), {});
    assert.equal(await readFile(settingsPath, "utf8"), noSections);
  });
});

describe("multi-key agent settings updates", () => {
  test("an update waits for the lock holder and applies every key over the document it left", async (context) => {
    const { agentDir, settingsPath } = await createAgentDir(context);
    const original = JSON.stringify({
      theme: "dark",
      chocoPi: { ui: { compact: true } },
      packages: ["npm:bundled"],
    });
    await writeFile(settingsPath, original);
    const release = await lock(settingsPath, { realpath: false });
    let settled = false;
    const pending = updateAgentSettings(agentDir, (settings) => ({
      ...withoutKey(settings, "theme"),
      packages: [...stringList(settings.packages), "npm:added"],
      agentLanguage: "English",
    })).finally(() => {
      settled = true;
    });
    await delay(300);
    assert.equal(settled, false);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    await writeFile(
      settingsPath,
      JSON.stringify({
        theme: "dark",
        chocoPi: { ui: { compact: true }, advisor: { enabled: true } },
        packages: ["npm:bundled", "npm:external"],
      }),
    );
    await release();
    const result = await pending;
    const document = await storedDocument(agentDir);
    assert.deepEqual(document, {
      chocoPi: { ui: { compact: true }, advisor: { enabled: true } },
      packages: ["npm:bundled", "npm:external", "npm:added"],
      agentLanguage: "English",
    });
    assert.equal(result.changed, true);
    assert.deepEqual(result.settings, withoutKey(document, "chocoPi"));
  });

  test("concurrent multi-key updates lose no change and never land halfway", async (context) => {
    const { agentDir, settingsPath } = await createAgentDir(context);
    await writeFile(settingsPath, JSON.stringify({ chocoPi: { ui: { compact: true } } }));
    const rounds = 12;
    await Promise.all(
      Array.from({ length: rounds }, () =>
        updateAgentSettings(agentDir, (settings) => ({
          ...settings,
          left: count(settings.left) + 1,
          right: count(settings.right) + 1,
        })),
      ),
    );
    const document = await storedDocument(agentDir);
    assert.equal(document.left, rounds);
    assert.equal(document.right, rounds);
    assert.deepEqual(document.chocoPi, { ui: { compact: true } });
  });

  test("an update cannot write chocoPi or non-JSON data", async (context) => {
    const { agentDir, settingsPath } = await createAgentDir(context);
    const original = JSON.stringify({ theme: "dark", chocoPi: { ui: {} } });
    await writeFile(settingsPath, original);
    await assert.rejects(
      updateAgentSettings(agentDir, (settings) => ({ ...settings, chocoPi: {} })),
      TypeError,
    );
    await assert.rejects(
      updateAgentSettings(agentDir, (settings) => ({ ...settings, ratio: Number.NaN })),
      TypeError,
    );
    assert.equal((await updateAgentSettings(agentDir, (settings) => settings)).changed, false);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });
});

describe("legacy settings migration results", () => {
  test("a migration reports its source, archive and dropped settings", async (context) => {
    const { root, agentDir, settingsPath } = await createAgentDir(context);
    const legacyPath = path.join(root, "advisor.json");
    await writeFile(legacyPath, JSON.stringify({ enabled: false, obsolete: 1 }));
    const request = advisorMigration(agentDir, [path.join(root, "missing.json"), legacyPath]);
    const result = await migrateLegacySettings(request);
    assert.deepEqual(result, {
      kind: "migrated",
      settingsPath,
      section: "advisor",
      legacyPath,
      archivePath: `${legacyPath}.migrated`,
      dropped: ["obsolete"],
    });
    assert.deepEqual(await readSection(agentDir, "advisor"), { enabled: false });
    assert.ok(formatLegacyMigrationDiagnostic(result, "advisor")?.includes("obsolete"));
    assert.equal((await migrateLegacySettings(request)).kind, "already-present");
  });

  test("a blocked archive rename keeps the committed section and names the legacy file", async (context) => {
    const { root, agentDir } = await createAgentDir(context);
    const legacyPath = path.join(root, "advisor.json");
    const legacyText = JSON.stringify({ enabled: false });
    await writeFile(legacyPath, legacyText);
    await mkdir(path.join(`${legacyPath}.migrated`, "occupied"), { recursive: true });
    const request = advisorMigration(agentDir, [legacyPath]);
    const result = await migrateLegacySettings(request);
    if (result.kind !== "archive-failed") assert.fail(`unexpected ${result.kind}`);
    assert.equal(result.legacyPath, legacyPath);
    assert.deepEqual(await readSection(agentDir, "advisor"), { enabled: false });
    assert.equal(await readFile(legacyPath, "utf8"), legacyText);
    const diagnostic = formatLegacyMigrationDiagnostic(result, "advisor") ?? "";
    assert.ok(diagnostic.includes(legacyPath));
    assert.ok(diagnostic.includes("no longer read"));
    assert.equal((await migrateLegacySettings(request)).kind, "already-present");
  });

  test("an unusable legacy file is left in place with the reason", async (context) => {
    const { root, agentDir } = await createAgentDir(context);
    const legacyPath = path.join(root, "advisor.json");
    for (const [text, reason] of [
      ["{ broken", "invalid JSON"],
      ["[true]", "it is not a JSON object"],
    ]) {
      await writeFile(legacyPath, text);
      const result = await migrateLegacySettings(advisorMigration(agentDir, [legacyPath]));
      if (result.kind !== "legacy-invalid") assert.fail(`unexpected ${result.kind}`);
      assert.ok(result.reason.startsWith(reason));
      assert.ok(formatLegacyMigrationDiagnostic(result, "advisor")?.includes(legacyPath));
      assert.equal(await readFile(legacyPath, "utf8"), text);
      assert.equal(await readSection(agentDir, "advisor"), undefined);
    }
  });

  test("nothing to migrate stays silent even when the settings file is unusable", async (context) => {
    const { root, agentDir, settingsPath } = await createAgentDir(context);
    await writeFile(settingsPath, "{");
    const result = await migrateLegacySettings(
      advisorMigration(agentDir, [path.join(root, "absent.json")]),
    );
    assert.equal(result.kind, "no-legacy");
    assert.equal(formatLegacyMigrationDiagnostic(result, "advisor"), undefined);
  });
});

describe("legacy project notices", () => {
  function noticeRequest(
    agentDir: string,
    projectFilePath: string,
    deliver: (notice: string) => boolean,
    hasUI = true,
  ): LegacyProjectNoticeRequest {
    return { agentDir, section: "advisor", label: "advisor", projectFilePath, hasUI, deliver };
  }

  test("a session without a UI neither shows nor claims the notice", async (context) => {
    const { root, agentDir } = await createAgentDir(context);
    const projectFilePath = path.join(root, "project", ".pi", "advisor.json");
    const delivered: string[] = [];
    const record = (notice: string): boolean => {
      delivered.push(notice);
      return true;
    };
    const headless = noticeRequest(agentDir, projectFilePath, record, false);
    assert.equal(await announceLegacyProjectFile(headless), "not-delivered");
    assert.deepEqual(delivered, []);
    assert.equal(await readSection(agentDir, NOTICES_SECTION), undefined);
    const interactive = noticeRequest(agentDir, projectFilePath, record);
    assert.equal(await announceLegacyProjectFile(interactive), "announced");
    assert.equal(await announceLegacyProjectFile(interactive), "already-announced");
    assert.deepEqual(delivered, [formatLegacyProjectNotice(interactive)]);
  });

  test("the acknowledgement is persisted only after a live delivery", async (context) => {
    const { root, agentDir } = await createAgentDir(context);
    const projectFilePath = path.join(root, "project", ".pi", "advisor.json");
    const delivered: string[] = [];
    const deliverTo = (live: boolean) => (notice: string) => {
      if (live) delivered.push(notice);
      return live;
    };
    const offline = noticeRequest(agentDir, projectFilePath, deliverTo(false));
    assert.equal(await announceLegacyProjectFile(offline), "not-delivered");
    assert.equal(await readSection(agentDir, NOTICES_SECTION), undefined);
    const live = noticeRequest(agentDir, projectFilePath, deliverTo(true));
    assert.equal(await announceLegacyProjectFile(live), "announced");
    assert.deepEqual(delivered, [formatLegacyProjectNotice(live)]);
    assert.deepEqual(await readSection(agentDir, NOTICES_SECTION), [projectFilePath]);
    assert.equal(await announceLegacyProjectFile(live), "already-announced");
    assert.equal(delivered.length, 1);
  });

  test("a session that ends while waiting for the lock leaves the notice unclaimed", async (context) => {
    const { root, agentDir, settingsPath } = await createAgentDir(context);
    await writeFile(settingsPath, "{}");
    const projectFilePath = path.join(root, "project", ".pi", "advisor.json");
    let sessionLive = true;
    const release = await lock(settingsPath, { realpath: false });
    const pending = announceLegacyProjectFile(
      noticeRequest(agentDir, projectFilePath, () => sessionLive),
    );
    await delay(200);
    sessionLive = false;
    await release();
    assert.equal(await pending, "not-delivered");
    assert.equal(await readSection(agentDir, NOTICES_SECTION), undefined);
  });

  test("a failing delivery records nothing", async (context) => {
    const { root, agentDir } = await createAgentDir(context);
    const projectFilePath = path.join(root, "project", ".pi", "advisor.json");
    const failing = noticeRequest(agentDir, projectFilePath, () => {
      throw new Error("ui disposed");
    });
    await assert.rejects(announceLegacyProjectFile(failing), /ui disposed/u);
    assert.equal(await readSection(agentDir, NOTICES_SECTION), undefined);
  });

  test("the notice names the ignored file and the replacing section", async (context) => {
    const { root, agentDir } = await createAgentDir(context);
    const projectFilePath = path.join(root, "project", ".pi", "advisor.json");
    const notice = formatLegacyProjectNotice(noticeRequest(agentDir, projectFilePath, () => true));
    assert.ok(notice.startsWith(`${projectFilePath} is no longer read;`));
    assert.ok(notice.includes(chocoPiSectionLocation(agentDir, "advisor")));
  });
});
