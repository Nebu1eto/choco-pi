import "./isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type ExtensionContext,
  type ExtensionFactory,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";

import type { PreferencesExtraSection } from "../../../profile/extensions/lib/agent-preferences.ts";
import { readChocoPiSectionResult } from "@choco-pi/shared/agent-settings";
import { buildBackgroundCompactionPreferencesSections } from "../../../profile/extensions/lib/background-compaction-preferences.ts";
import { resolveChildCompactionProvider } from "../../choco-pi-subagents/src/child-compaction-bridge.ts";
import {
  type AnthropicCompactionMode,
  readAnthropicCompactionMode,
} from "../src/anthropic/mode.ts";
import { getCoordinator } from "../src/background/registry.ts";
import {
  BACKGROUND_COMPACTION_SETTINGS_SECTION,
  backgroundSettingsPaths,
  globalBackgroundSettingsPath,
  loadBackgroundSettings,
  projectBackgroundSettingsPath,
} from "../src/background/settings.ts";
import type { TextSummarizer } from "../src/background/text-backend-contract.ts";
import registerCompaction, {
  mainOwnerKey,
  waitForBackgroundCompactionPreferenceChanges,
} from "../src/index.ts";
import { compactionEntries, createHost, type Host, reply } from "./host-boundary-fixture.ts";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const ROW_ID = "backgroundCompaction.enabled";
const ANTHROPIC_ROW_ID = "compactionAnthropic";
const LOCAL_LANES = { text: true, codexNative: false, anthropicNative: false, xaiNative: false };
const SWITCHED_OFF = {
  enabled: false,
  text: true,
  prepareAt: 0.5,
  hysteresis: 0.1,
  reserveTokens: 0,
  retryBaseMs: 0,
  cooldownMs: 0,
  timeoutMs: 20_000,
  maxOutputTokens: 1_000,
};
const SUMMARY = [
  "## Goal",
  "Toggle check",
  "## Constraints & Preferences",
  "- None",
  "## Progress",
  "### Done",
  "- Seeded",
  "### In Progress",
  "- Working",
  "### Blocked",
  "",
  "## Key Decisions",
  "- None",
  "## Next Steps",
  "1. Continue",
  "## Critical Context",
  "- None",
].join("\n");

interface Dirs {
  readonly agentDir: string;
  readonly project: string;
  readonly sidecar: string;
}

async function withFreshDirs(run: (dirs: Dirs) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-background-preferences-"));
  const dirs = {
    agentDir: join(root, "agent"),
    project: join(root, "project"),
    sidecar: globalBackgroundSettingsPath(join(root, "agent")),
  };
  await mkdir(dirs.project, { recursive: true });
  const previous = process.env[AGENT_DIR_ENV];
  process.env[AGENT_DIR_ENV] = dirs.agentDir;
  try {
    assert.equal(getAgentDir(), dirs.agentDir);
    await run(dirs);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, AGENT_DIR_ENV);
    else process.env[AGENT_DIR_ENV] = previous;
    await rm(root, { recursive: true, force: true });
  }
}

async function writeSidecar(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function savedSection(agentDir: string) {
  const read = await readChocoPiSectionResult(agentDir, BACKGROUND_COMPACTION_SETTINGS_SECTION);
  if (read.kind === "invalid") assert.fail(read.diagnostic);
  return read.kind === "ok" ? read.value : undefined;
}

interface Gate {
  open(): void;
  readonly opened: Promise<void>;
}

function closedGate(): Gate {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    open: () => {
      resolve();
    },
    opened: promise,
  };
}

function localMode(): Promise<AnthropicCompactionMode> {
  return Promise.resolve("choco-pi");
}

interface Probe {
  ctx: ExtensionContext | undefined;
  readonly notices: string[];
  readonly summarizer: Gate;
  backgroundCalls: number;
}

interface Rig {
  readonly host: Host;
  readonly ownerKey: string;
  readonly probe: Probe;
}

function textSummarizer(model: Model<Api>, probe: Probe): TextSummarizer {
  return {
    scope: { provider: model.provider, model: model.id, baseUrl: model.baseUrl },
    summarize: async () => {
      probe.backgroundCalls += 1;
      await probe.summarizer.opened;
      return {
        text: SUMMARY,
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        toolCallCount: 0,
      };
    },
  };
}

function recordSession(probe: Probe): ExtensionFactory {
  return (pi) => {
    pi.on("session_start", (_event, ctx) => {
      probe.ctx = ctx;
      ctx.ui.notify = (message) => {
        probe.notices.push(message);
      };
    });
  };
}

type ModeReader = (agentDir: string) => Promise<AnthropicCompactionMode>;

function compactionExtension(probe: Probe, readMode: ModeReader): ExtensionFactory {
  return (pi) => {
    registerCompaction(pi, {
      retryPolicy: { enabled: false, maxRetries: 0, baseDelayMs: 0, maxAgentDelayMs: 0 },
      compactionPolicy: () => ({ keepRecentTokens: 1, reserveTokens: 0 }),
      background: {
        createTextSummarizer: (model) => textSummarizer(model, probe),
        anthropic: { readMode },
      },
    });
  };
}

async function withSession(
  project: string,
  run: (rig: Rig) => Promise<void>,
  options: {
    readonly realMode?: boolean;
    readonly readMode?: ModeReader;
    readonly projectTrusted?: boolean;
    readonly interactive?: boolean;
  } = {},
): Promise<void> {
  const probe: Probe = {
    ctx: undefined,
    notices: [],
    summarizer: closedGate(),
    backgroundCalls: 0,
  };
  const host = await createHost({
    dir: project,
    contextWindow: 100_000,
    respond: (index) =>
      Promise.resolve(reply(`R${index}`, { usageInput: index === 0 ? 60_000 : 20_000 })),
    extensions: [
      recordSession(probe),
      compactionExtension(
        probe,
        options.readMode ?? (options.realMode === true ? readAnthropicCompactionMode : localMode),
      ),
    ],
    projectTrusted: options.projectTrusted,
    interactive: options.interactive,
  });
  try {
    await run({ host, ownerKey: mainOwnerKey(host.manager.getSessionId()), probe });
  } finally {
    await host.dispose();
  }
}

function sectionOf(rig: Rig): PreferencesExtraSection {
  const ctx = rig.probe.ctx;
  assert.ok(ctx, "the session recorded its context");
  const sections = buildBackgroundCompactionPreferencesSections(ctx);
  assert.equal(sections.length, 1, "the running session offers one section");
  const section = sections[0];
  assert.ok(section);
  assert.equal(section.mergeInto, "agent");
  return section;
}

function rowValue(section: PreferencesExtraSection): string | undefined {
  return section.buildItems().find((item) => item.id === ROW_ID)?.currentValue;
}

function modeValue(section: PreferencesExtraSection): string | undefined {
  return section.buildItems().find((item) => item.id === ANTHROPIC_ROW_ID)?.currentValue;
}

async function chooseMode(
  rig: Rig,
  mode: AnthropicCompactionMode,
): Promise<PreferencesExtraSection> {
  const section = sectionOf(rig);
  assert.deepEqual(section.handleChange(ANTHROPIC_ROW_ID, mode), { kind: "rebuild" });
  assert.equal(modeValue(section), mode, "the row shows the choice at once");
  await waitForBackgroundCompactionPreferenceChanges();
  return section;
}

async function toggle(rig: Rig, value: "on" | "off"): Promise<PreferencesExtraSection> {
  const section = sectionOf(rig);
  assert.deepEqual(section.handleChange(ROW_ID, value), { kind: "rebuild" });
  assert.equal(rowValue(section), value, "the row shows the choice at once");
  await waitForBackgroundCompactionPreferenceChanges();
  return section;
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test(
  "background compaction is on in a fresh agent directory and project",
  { timeout: 20_000 },
  async () => {
    await withFreshDirs(async ({ agentDir, project, sidecar }) => {
      const location = { cwd: project, agentDir, projectTrusted: true };
      const loaded = await loadBackgroundSettings(backgroundSettingsPaths(location));
      assert.equal(loaded.settings.enabled, true);
      assert.equal(loaded.settings.text, true);
      assert.equal(loaded.source, undefined, "no sidecar anywhere: the shipped defaults");
      assert.equal(loaded.diagnostic, undefined);
      await withSession(project, async (rig) => {
        assert.equal(rowValue(sectionOf(rig)), "on");
        await rig.host.session.prompt("GO");
        assert.ok(getCoordinator(rig.ownerKey), "a coordinator runs without a sidecar");
        assert.equal(resolveChildCompactionProvider()?.isEnabled(), true, "children follow");
        assert.deepEqual(rig.probe.notices, []);
      });
      await assert.rejects(readFile(sidecar, "utf8"), { code: "ENOENT" }, "no sidecar written");
      assert.equal(await savedSection(agentDir), undefined, "no section written");
    });
  },
);

test(
  "the row switches the running session on and off without a restart",
  { timeout: 20_000 },
  async () => {
    await withFreshDirs(async ({ agentDir, project, sidecar }) => {
      await writeSidecar(sidecar, JSON.stringify(SWITCHED_OFF));
      await withSession(project, async (rig) => {
        assert.deepEqual(
          await savedSection(agentDir),
          { ...SWITCHED_OFF, ...LOCAL_LANES },
          "moved at session start with the derived switches",
        );
        await assert.rejects(readFile(sidecar, "utf8"), { code: "ENOENT" });
        assert.deepEqual(JSON.parse(await readFile(`${sidecar}.migrated`, "utf8")), SWITCHED_OFF);
        assert.equal(getCoordinator(rig.ownerKey), undefined, "off at start");
        assert.equal(rowValue(await toggle(rig, "on")), "on");
        assert.deepEqual(
          await savedSection(agentDir),
          { ...SWITCHED_OFF, ...LOCAL_LANES, enabled: true },
          "only the switch and the derived backend switches changed",
        );
        const coordinator = getCoordinator(rig.ownerKey);
        assert.ok(coordinator, "the running session got a coordinator");
        await rig.host.session.prompt("GO");
        rig.probe.summarizer.open();
        await waitFor(() => coordinator.status().state === "ready", "ready candidate");

        assert.equal(rowValue(await toggle(rig, "off")), "off");
        assert.equal(getCoordinator(rig.ownerKey), undefined, "coordinator released");
        assert.equal(coordinator.status().state, "discarded-stale", "the ready candidate is gone");
        await rig.host.session.prompt("NEXT");
        assert.deepEqual(compactionEntries(rig.host.manager.getBranch()), [], "no adoption");
        assert.equal(getCoordinator(rig.ownerKey), undefined);
        assert.equal(rig.probe.backgroundCalls, 1);
        assert.deepEqual(rig.probe.notices, []);
      });
    });
  },
);

test(
  "a model change during the reload keeps the switched-off setting",
  { timeout: 20_000 },
  async () => {
    await withFreshDirs(async ({ project }) => {
      const held = closedGate();
      const reads = { count: 0, hold: false };
      const readMode: ModeReader = async () => {
        const hold = reads.hold;
        reads.hold = false;
        reads.count += 1;
        if (hold) await held.opened;
        return "choco-pi";
      };
      await withSession(
        project,
        async (rig) => {
          assert.ok(getCoordinator(rig.ownerKey), "on at start");
          const section = sectionOf(rig);
          const before = reads.count;
          reads.hold = true;
          assert.deepEqual(section.handleChange(ROW_ID, "off"), { kind: "rebuild" });
          await waitFor(() => reads.count > before, "the settings reload");
          const { session } = rig.host;
          assert.ok(session.model);
          await session.setModel({ ...session.model, id: "fake-model-2" });
          held.open();
          await waitForBackgroundCompactionPreferenceChanges();
          assert.equal(getCoordinator(rig.ownerKey), undefined, "no coordinator after the switch");
          assert.equal(rowValue(sectionOf(rig)), "off");
        },
        { readMode },
      );
    });
  },
);

test("switching on with no backend on also turns on text", { timeout: 20_000 }, async () => {
  await withFreshDirs(async ({ agentDir, project }) => {
    await withSession(project, async (rig) => {
      assert.equal(rowValue(await toggle(rig, "on")), "on");
      assert.deepEqual(await savedSection(agentDir), { ...LOCAL_LANES, enabled: true });
      assert.ok(getCoordinator(rig.ownerKey), "the text backend got a coordinator");
    });
  });
});

test(
  "the backend switches follow the vendor rows, not a stale global sidecar",
  { timeout: 20_000 },
  async () => {
    await withFreshDirs(async ({ agentDir, project, sidecar }) => {
      await writeSidecar(sidecar, JSON.stringify({ anthropicNative: true, text: false }));
      await writeFile(
        join(agentDir, "choco-pi-codex.json"),
        JSON.stringify({ compaction: { responsesCompaction: true } }),
      );
      await withSession(
        project,
        async (rig) => {
          assert.deepEqual(
            await savedSection(agentDir),
            { anthropicNative: true, text: true, codexNative: true, xaiNative: false },
            "session start moved the sidecar and re-derived its switches",
          );
          await toggle(rig, "on");
          assert.deepEqual(await savedSection(agentDir), {
            anthropicNative: true,
            text: true,
            codexNative: true,
            xaiNative: false,
            enabled: true,
          });
        },
        { realMode: true },
      );
    });
  },
);

test("session start leaves a missing global section missing", { timeout: 20_000 }, async () => {
  await withFreshDirs(async ({ agentDir, project, sidecar }) => {
    await withSession(project, async () => {
      await assert.rejects(readFile(sidecar, "utf8"), { code: "ENOENT" });
      assert.equal(await savedSection(agentDir), undefined);
    });
  });
});

test(
  "the Anthropic row saves the mode, keeps other settings and re-derives the running session",
  { timeout: 20_000 },
  async () => {
    await withFreshDirs(async ({ agentDir, project, sidecar }) => {
      const settingsPath = join(agentDir, "settings.json");
      await writeSidecar(
        settingsPath,
        JSON.stringify({ agentPersona: "pessimistic", contextSoftCap: "400k" }),
      );
      await writeSidecar(sidecar, JSON.stringify({ ...SWITCHED_OFF, enabled: true }));
      await withSession(
        project,
        async (rig) => {
          assert.equal(modeValue(sectionOf(rig)), "server-side", "the default mode");
          assert.deepEqual(
            await savedSection(agentDir),
            { ...SWITCHED_OFF, ...LOCAL_LANES, anthropicNative: true, enabled: true },
            "server-side turns the Anthropic lane on",
          );

          assert.equal(modeValue(await chooseMode(rig, "choco-pi")), "choco-pi");
          const settings: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.deepEqual(settings, {
            agentPersona: "pessimistic",
            contextSoftCap: "400k",
            chocoPi: {
              backgroundCompaction: { ...SWITCHED_OFF, ...LOCAL_LANES, enabled: true },
            },
            compactionAnthropic: "choco-pi",
          });
          assert.ok(getCoordinator(rig.ownerKey), "the running session kept a coordinator");
          assert.equal(modeValue(sectionOf(rig)), "choco-pi", "a fresh panel shows the new mode");

          await chooseMode(rig, "server-side");
          assert.deepEqual(await savedSection(agentDir), {
            ...SWITCHED_OFF,
            ...LOCAL_LANES,
            anthropicNative: true,
            enabled: true,
          });
          assert.deepEqual(rig.probe.notices, []);
        },
        { realMode: true },
      );
    });
  },
);

test("a trusted project sidecar is no longer read", { timeout: 20_000 }, async () => {
  await withFreshDirs(async ({ agentDir, project }) => {
    const projectSidecar = projectBackgroundSettingsPath(project);
    await writeSidecar(projectSidecar, JSON.stringify(SWITCHED_OFF));
    await withSession(project, async (rig) => {
      assert.ok(rig.probe.ctx?.isProjectTrusted(), "the fixture project is trusted");
      assert.equal(rowValue(sectionOf(rig)), "on", "the project file does not switch it off");
      assert.ok(getCoordinator(rig.ownerKey), "the global defaults apply");
      assert.deepEqual(rig.probe.notices, []);
      assert.equal(await savedSection(agentDir), undefined, "the project file is not promoted");
    });
    assert.deepEqual(JSON.parse(await readFile(projectSidecar, "utf8")), SWITCHED_OFF);
  });
});

test(
  "an untrusted project sidecar is announced once to an interactive session",
  { timeout: 20_000 },
  async () => {
    await withFreshDirs(async ({ project }) => {
      const projectSidecar = projectBackgroundSettingsPath(project);
      await writeSidecar(projectSidecar, JSON.stringify(SWITCHED_OFF));
      const untrustedUI = { projectTrusted: false, interactive: true };
      await withSession(
        project,
        (rig) => {
          assert.equal(rig.probe.ctx?.isProjectTrusted(), false, "the project is untrusted");
          assert.equal(rig.probe.notices.length, 1, rig.probe.notices.join("\n"));
          assert.ok(rig.probe.notices[0]?.includes(`${projectSidecar} is no longer read`));
          return Promise.resolve();
        },
        untrustedUI,
      );
      await withSession(
        project,
        (rig) => {
          assert.deepEqual(rig.probe.notices, [], "the notice is acknowledged");
          return Promise.resolve();
        },
        untrustedUI,
      );
      assert.deepEqual(JSON.parse(await readFile(projectSidecar, "utf8")), SWITCHED_OFF);
    });
  },
);

test(
  "a malformed global sidecar keeps the row off, warns once and is never overwritten",
  { timeout: 20_000 },
  async () => {
    await withFreshDirs(async ({ project, sidecar }) => {
      await writeSidecar(sidecar, "{ enabled: true");
      await withSession(project, async (rig) => {
        assert.equal(rig.probe.notices.length, 1, rig.probe.notices.join("\n"));
        assert.ok(rig.probe.notices[0]?.includes("not valid JSON"));
        assert.equal(rowValue(sectionOf(rig)), "off");
        assert.equal(getCoordinator(rig.ownerKey), undefined, "disabled");

        assert.equal(rowValue(await toggle(rig, "on")), "off", "the refused change reverts");
        assert.equal(await readFile(sidecar, "utf8"), "{ enabled: true", "file untouched");
        assert.equal(getCoordinator(rig.ownerKey), undefined, "still disabled");
        assert.equal(rig.probe.notices.length, 2, rig.probe.notices.join("\n"));
        assert.ok(rig.probe.notices[1]?.includes("it was not changed"));
      });
    });
  },
);
