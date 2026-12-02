import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  agentPreferencesCompletions,
  buildAgentPreferencesSection,
  resolveAgentPreferencesArgs,
} from "../profile/extensions/lib/agent-preferences-dialog.ts";
import {
  flushAgentPreferenceWrites,
  getPreferencesProvider,
  onAgentPreferenceChange,
  ON_USAGE_LIMIT_VALUES,
  PERSONA_VALUES,
} from "../profile/extensions/lib/agent-preferences.ts";
import {
  isJsonRecord,
  reinterpretHostValue,
  type RuntimeValue,
} from "../profile/extensions/lib/runtime-values.ts";
import { realZentuiLoader, SKIP_WITHOUT_ZENTUI, ZENTUI_BUILD } from "./zentui-build.ts";

type Notice = [string, string];

const STALE_CONTEXT_ERROR =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";

async function settleWrites(): Promise<void> {
  await flushAgentPreferenceWrites();
  await new Promise((resolve) => setImmediate(resolve));
}

function createCtx(
  notices: Notice[],
  getUi: () => RuntimeValue = () => ({
    notify: (message: string, level: string) => notices.push([message, level]),
    theme: { fg: (_color: string, value: string) => value, bold: (value: string) => value },
  }),
): ExtensionCommandContext {
  const models = [
    { provider: "synthetic", id: "hf:Qwen/Qwen3.8-27B" },
    { provider: "openai", id: "gpt-6-luna" },
    { provider: "openai", id: "gpt-5.6-luna" },
    { provider: "openai-codex", id: "gpt-6-luna" },
    { provider: "openai-codex", id: "gpt-5.6-luna" },
  ];
  return reinterpretHostValue<ExtensionCommandContext>({
    hasUI: true,
    mode: "tui",
    get ui() {
      return getUi();
    },
    modelRegistry: { getAvailable: () => models },
    scopedModels: [],
  });
}

function withAgentDir(run: (agentDir: string, notices: Notice[]) => void | Promise<void>) {
  return async () => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-preferences-provider-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    await mkdir(root, { recursive: true });
    await writeFile(
      path.join(root, "settings.json"),
      JSON.stringify({ theme: "nord-dark" }, null, 2),
    );
    try {
      await run(root, []);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  };
}

test(
  "the Agent section reads and writes the global preferences",
  withAgentDir(async (agentDir) => {
    const notices: Notice[] = [];
    // SAFETY: the fixture supplies every host member the section touches.
    const section = buildAgentPreferencesSection(createCtx(notices));
    assert.equal(section.id, "agent");

    const items = section.buildItems();
    assert.deepEqual(
      items.map((item) => item.id),
      [
        "agentLanguage",
        "agentStyle",
        "agentPersona",
        "agentOnUsageLimit",
        "daybreakDefault",
        "sessionAutoName",
        "sessionAutoNameModel",
        "promptSuggestion",
        "contextSoftCap",
        "autoCompactionPoint",
        "diffPaneDefault",
        "diffPaneWrap",
      ],
    );
    assert.equal(items[0].currentValue, "Match user");
    assert.equal(items[1].currentValue, "Default (balanced)");
    assert.equal(
      items[1].description,
      "Concise final answers; brief status updates during long work",
      "an unset style must describe the default style it resolves to",
    );
    assert.ok(items[1].values?.includes("balanced"), "the default style must stay choosable");
    assert.ok(items[1].values?.includes("concise"), "shipped presets must be offered");
    assert.equal(items[2].currentValue, "pessimistic");
    assert.deepEqual(items[2].values, PERSONA_VALUES);
    assert.equal(items[3].label, "On usage limit");
    assert.equal(items[3].currentValue, "none");
    assert.deepEqual(items[3].values, ON_USAGE_LIMIT_VALUES);
    assert.ok(items[3].description?.includes("auto-resume waits for the quota reset"));
    assert.equal(items[4].label, "Daybreak");
    assert.equal(items[4].currentValue, "off");
    assert.deepEqual(items[4].values, ["off", "on", "auto"]);
    assert.equal(items[5].currentValue, "Enabled");
    assert.equal(items[6].currentValue, "openai-codex/gpt-6-luna");
    assert.ok(items[6].submenu, "model picker remains available for both providers");
    assert.ok(items[7].description?.includes("Uses openai-codex/gpt-6-luna"));
    assert.equal(items[7].currentValue, "Enabled", "prompt suggestions default to on when unset");
    assert.equal(items[8].label, "Context soft cap");
    assert.equal(items[8].currentValue, "permissive");
    assert.deepEqual(items[8].values, [
      "strictest",
      "strict",
      "standard",
      "permissive",
      "unlimited",
    ]);
    for (const tokens of ["250,000", "400,000", "600,000", "800,000"]) {
      assert.ok(items[8].description?.includes(tokens), `soft-cap description states ${tokens}`);
    }
    assert.equal(items[9].label, "Auto-compaction point");
    assert.equal(items[9].currentValue, "standard");
    assert.deepEqual(items[9].values, items[8].values);
    for (const tokens of ["200,000", "300,000", "450,000", "600,000"]) {
      assert.ok(items[9].description?.includes(tokens), `point description states ${tokens}`);
    }
    assert.equal(items[10].label, "Diff panel");
    assert.equal(items[10].currentValue, "auto");
    assert.deepEqual(items[10].values, ["on", "off", "auto"]);
    assert.ok(items[10].description?.includes("/diff"));
    assert.equal(items[11].label, "Diff panel wrap");
    assert.equal(items[11].currentValue, "ellipsis");
    assert.deepEqual(items[11].values, ["ellipsis", "soft-wrap"]);
    assert.ok(items[11].description?.includes("/diff"));

    assert.deepEqual(section.handleChange("agentLanguage", "Korean"), { kind: "update" });
    assert.deepEqual(section.handleChange("agentStyle", "concise"), { kind: "update" });
    assert.deepEqual(section.handleChange("agentPersona", "critical"), { kind: "update" });
    assert.deepEqual(section.handleChange("agentOnUsageLimit", "fallback"), { kind: "update" });
    assert.deepEqual(section.handleChange("daybreakDefault", "on"), { kind: "update" });
    assert.deepEqual(section.handleChange("contextSoftCap", "strict"), { kind: "update" });
    assert.deepEqual(section.handleChange("autoCompactionPoint", "unlimited"), { kind: "update" });
    assert.deepEqual(section.handleChange("diffPaneDefault", "on"), { kind: "update" });
    assert.deepEqual(section.handleChange("diffPaneDefault", "bogus"), { kind: "update" });
    assert.deepEqual(section.handleChange("diffPaneWrap", "soft-wrap"), { kind: "update" });
    assert.deepEqual(section.handleChange("diffPaneWrap", "bogus"), { kind: "update" });
    assert.deepEqual(section.handleChange("contextSoftCap", "bogus"), { kind: "update" });
    assert.deepEqual(section.handleChange("sessionAutoNameModel", "openai/gpt-5.6-luna"), {
      kind: "update",
    });
    assert.deepEqual(section.handleChange("sessionAutoName", "Disabled"), { kind: "rebuild" });
    assert.ok(!section.buildItems().some((item) => item.id === "sessionAutoNameModel"));
    await settleWrites();
    const settings: unknown = JSON.parse(
      await readFile(path.join(agentDir, "settings.json"), "utf8"),
    );
    assert.ok(isJsonRecord(settings));
    assert.equal(settings.agentLanguage, "Korean");
    assert.equal(settings.agentStyle, "concise");
    assert.equal(settings.agentPersona, "critical");
    assert.equal(settings.agentOnUsageLimit, "fallback");
    assert.equal(settings.daybreakDefault, true);
    assert.equal(settings.contextSoftCap, "strict", "an invalid value is not persisted");
    assert.equal(settings.autoCompactionPoint, "unlimited");
    assert.equal(settings.diffPaneDefault, "on", "an invalid diff panel default is not persisted");
    assert.equal(settings.diffPaneWrap, "soft-wrap", "an invalid diff panel wrap is not persisted");
    assert.equal(settings.sessionAutoName, false);
    assert.equal(settings.sessionAutoNameModel, "openai/gpt-5.6-luna");
    assert.ok(
      !section.buildItems().some((item) => item.id === "sessionAutoNameModel"),
      "the naming model row stays hidden while automatic naming is off",
    );
    assert.deepEqual(section.handleChange("sessionAutoName", "Enabled"), { kind: "rebuild" });
    assert.equal(section.buildItems()[6].id, "sessionAutoNameModel");
    assert.deepEqual(section.handleChange("sessionAutoNameModel", "openai-codex/gpt-5.6-luna"), {
      kind: "update",
    });
    await settleWrites();
    assert.equal(section.buildItems()[6].currentValue, "openai-codex/gpt-5.6-luna");
    assert.equal(settings.theme, "nord-dark", "unrelated settings must survive");
    assert.equal(section.buildItems()[3].currentValue, "fallback");
    section.handleChange("daybreakDefault", "auto");
    await settleWrites();
    assert.equal(section.buildItems()[4].currentValue, "auto");

    section.handleChange("agentPersona", "unset");
    await settleWrites();
    const unset = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(unset.agentPersona, "unset");

    assert.deepEqual(section.handleChange("agentLanguage", "Custom…"), {
      kind: "outcome",
      outcome: "agent:language-custom",
    });

    section.handleChange("agentLanguage", "Match user");
    section.handleChange("agentStyle", "balanced");
    await settleWrites();
    const pinned = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(pinned.agentStyle, "balanced", "choosing the default by name pins it");

    section.handleChange("agentStyle", "Default (balanced)");
    await settleWrites();
    const cleared = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(cleared.agentLanguage, undefined);
    assert.equal(cleared.agentStyle, undefined);
  }),
);

test(
  "rewriting the same usage-limit value emits no preference change",
  withAgentDir(async () => {
    const notices: Notice[] = [];
    const ctx = createCtx(notices);
    const section = buildAgentPreferencesSection(ctx);
    const changes: { key: string; value: unknown }[] = [];
    const unsubscribe = onAgentPreferenceChange((change) => changes.push(change));
    try {
      section.handleChange("agentOnUsageLimit", "auto-resume");
      await settleWrites();
      assert.deepEqual(changes, [{ key: "agentOnUsageLimit", value: "auto-resume" }]);

      section.handleChange("agentOnUsageLimit", "auto-resume");
      assert.deepEqual(resolveAgentPreferencesArgs("usage-limit auto-resume", ctx), {
        open: false,
      });
      await settleWrites();
      assert.equal(changes.length, 1, "an unchanged value must not notify observers");
      assert.deepEqual(notices.at(-1), ["On usage limit: auto-resume", "info"]);

      section.handleChange("agentOnUsageLimit", "none");
      await settleWrites();
      assert.deepEqual(changes.at(-1), { key: "agentOnUsageLimit", value: "none" });
    } finally {
      unsubscribe();
    }
  }),
);

test(
  "direct agent arguments write values and reject an unknown style",
  withAgentDir(async (agentDir) => {
    const notices: Notice[] = [];
    // SAFETY: the fixture supplies every host member the argument handler touches.
    const ctx = createCtx(notices);

    assert.deepEqual(resolveAgentPreferencesArgs("agent", ctx), { open: true, section: "agent" });
    assert.deepEqual(resolveAgentPreferencesArgs("language", ctx), {
      open: true,
      section: "agent",
      focusId: "agentLanguage",
    });
    assert.deepEqual(resolveAgentPreferencesArgs("persona", ctx), {
      open: true,
      section: "agent",
      focusId: "agentPersona",
    });
    assert.equal(resolveAgentPreferencesArgs("editor enable", ctx), undefined);
    assert.deepEqual(resolveAgentPreferencesArgs("usage-limit", ctx), {
      open: true,
      section: "agent",
      focusId: "agentOnUsageLimit",
    });
    assert.deepEqual(resolveAgentPreferencesArgs("diff", ctx), {
      open: true,
      section: "appearance",
      focusId: "diffPaneDefault",
    });
    assert.deepEqual(resolveAgentPreferencesArgs("diff-wrap", ctx), {
      open: true,
      section: "appearance",
      focusId: "diffPaneWrap",
    });

    assert.deepEqual(resolveAgentPreferencesArgs("language Japanese", ctx), { open: false });
    assert.deepEqual(resolveAgentPreferencesArgs("style concise", ctx), { open: false });
    assert.deepEqual(resolveAgentPreferencesArgs("persona pessimistic", ctx), { open: false });
    assert.deepEqual(resolveAgentPreferencesArgs("usage-limit fallback", ctx), { open: false });
    assert.deepEqual(resolveAgentPreferencesArgs("diff off", ctx), { open: false });
    assert.deepEqual(resolveAgentPreferencesArgs("diff-wrap soft-wrap", ctx), { open: false });
    await settleWrites();
    const settings = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(settings.agentLanguage, "Japanese");
    assert.equal(settings.agentStyle, "concise");
    assert.equal(settings.agentPersona, "pessimistic");
    assert.equal(settings.agentOnUsageLimit, "fallback");
    assert.equal(settings.diffPaneDefault, "off");
    assert.equal(settings.diffPaneWrap, "soft-wrap");
    assert.deepEqual(notices.at(-1), [
      "Diff panel wrap: soft-wrap (wrap overflowing lines to the next row)",
      "info",
    ]);

    assert.deepEqual(resolveAgentPreferencesArgs("diff bogus", ctx), { open: false });
    await settleWrites();
    const diffUnchanged = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(diffUnchanged.diffPaneDefault, "off");
    assert.deepEqual(notices.at(-1), [
      'Diff panel default "bogus" is not one of on, off, auto.',
      "warning",
    ]);

    assert.deepEqual(resolveAgentPreferencesArgs("diff-wrap bogus", ctx), { open: false });
    await settleWrites();
    const wrapUnchanged = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(wrapUnchanged.diffPaneWrap, "soft-wrap");
    assert.deepEqual(notices.at(-1), [
      'Diff panel wrap "bogus" is not one of ellipsis, soft-wrap.',
      "warning",
    ]);

    assert.deepEqual(resolveAgentPreferencesArgs("usage-limit bogus", ctx), { open: false });
    await settleWrites();
    const usageLimitUnchanged = JSON.parse(
      await readFile(path.join(agentDir, "settings.json"), "utf8"),
    );
    assert.equal(
      usageLimitUnchanged.agentOnUsageLimit,
      "fallback",
      "an unknown usage-limit value must not be written",
    );
    assert.deepEqual(notices.at(-1), [
      'On usage limit "bogus" is not one of auto-resume, fallback, none.',
      "warning",
    ]);

    assert.deepEqual(resolveAgentPreferencesArgs("persona nope", ctx), { open: false });
    await settleWrites();
    const personaUnchanged = JSON.parse(
      await readFile(path.join(agentDir, "settings.json"), "utf8"),
    );
    assert.equal(
      personaUnchanged.agentPersona,
      "pessimistic",
      "an unknown persona must not be written",
    );
    assert.deepEqual(notices.at(-1), [
      'Agent persona "nope" is not one of unset, critical, pessimistic.',
      "warning",
    ]);

    assert.deepEqual(resolveAgentPreferencesArgs("style nope", ctx), { open: false });
    await settleWrites();
    const unchanged = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(unchanged.agentStyle, "concise", "an unknown style must not be written");
    assert.equal(notices.at(-1)?.[1], "warning");
  }),
);

test(
  "a stale dialog context after a preference write is contained without losing the write",
  withAgentDir(async (agentDir) => {
    const ctx = createCtx([], () => {
      throw new Error(STALE_CONTEXT_ERROR);
    });
    const section = buildAgentPreferencesSection(ctx);

    section.handleChange("agentLanguage", "Korean");
    await settleWrites();

    const settings = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(settings.agentLanguage, "Korean");
  }),
);

test("agent persona completions filter persona values", () => {
  assert.deepEqual(agentPreferencesCompletions("persona p"), [
    { value: "persona pessimistic", label: "persona pessimistic" },
  ]);
});

test("usage-limit completions offer the command and filter its values", () => {
  assert.deepEqual(agentPreferencesCompletions("usage"), [
    { value: "usage-limit ", label: "usage-limit" },
  ]);
  assert.deepEqual(agentPreferencesCompletions("usage-limit "), [
    { value: "usage-limit auto-resume", label: "usage-limit auto-resume" },
    { value: "usage-limit fallback", label: "usage-limit fallback" },
    { value: "usage-limit none", label: "usage-limit none" },
  ]);
  assert.deepEqual(agentPreferencesCompletions("usage-limit f"), [
    { value: "usage-limit fallback", label: "usage-limit fallback" },
  ]);
});

test("diff completions offer the command and filter its values", () => {
  assert.deepEqual(agentPreferencesCompletions("di"), [
    { value: "diff ", label: "diff" },
    { value: "diff-wrap ", label: "diff-wrap" },
  ]);
  assert.deepEqual(agentPreferencesCompletions("diff "), [
    { value: "diff on", label: "diff on" },
    { value: "diff off", label: "diff off" },
    { value: "diff auto", label: "diff auto" },
  ]);
  assert.deepEqual(agentPreferencesCompletions("diff o"), [
    { value: "diff on", label: "diff on" },
    { value: "diff off", label: "diff off" },
  ]);
  assert.deepEqual(agentPreferencesCompletions("diff-wrap "), [
    { value: "diff-wrap ellipsis", label: "diff-wrap ellipsis" },
    { value: "diff-wrap soft-wrap", label: "diff-wrap soft-wrap" },
  ]);
  assert.deepEqual(agentPreferencesCompletions("diff-wrap s"), [
    { value: "diff-wrap soft-wrap", label: "diff-wrap soft-wrap" },
  ]);
});

test(
  "choco-pi-ui publishes a provider the profile can consume",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    await realZentuiLoader();
    assert.ok(ZENTUI_BUILD);
    const module: Record<string, RuntimeValue> = await import(
      pathToFileURL(path.resolve(ZENTUI_BUILD, "settings-command.js")).href
    );
    // SAFETY: the compiled package exports this registration function.
    const register = module.registerZentuiPreferencesProvider as (deps: RuntimeValue) => void;
    assert.ok(register instanceof Function);

    register({
      sessionLifecycle: { defer: () => () => {} },
      getConfig: () => ({ components: { editor: {}, userMessages: {}, footer: {} } }),
      getActiveExtensionStatuses: () => new Map(),
      requestRender: () => {},
    });

    const provider = getPreferencesProvider();
    assert.ok(provider, "the profile must find the provider through the shared symbol");

    const notices: Notice[] = [];
    // SAFETY: the fixture supplies every host member the argument resolver touches.
    const ctx = createCtx(notices);
    assert.deepEqual(await provider.resolveArgs("working-line", ctx), {
      open: true,
      section: "workingLine",
    });
    assert.deepEqual(await provider.resolveArgs("", ctx), { open: true });
    assert.equal(await provider.resolveArgs("not-a-known-argument", ctx), undefined);
    assert.equal(await provider.runOutcome("agent:language-custom", ctx), undefined);
  },
);

test(
  "the panel renders a host section and routes its changes",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    await realZentuiLoader();
    assert.ok(ZENTUI_BUILD);
    const module: Record<string, RuntimeValue> = await import(
      pathToFileURL(path.resolve(ZENTUI_BUILD, "settings-command.js")).href
    );
    // SAFETY: the compiled package exports this factory.
    const createPanel = module.createZentuiPreferencesComponent as (
      deps: RuntimeValue,
      options: RuntimeValue,
    ) => {
      render: (width: number) => string[];
      handleInput: (data: string) => void;
      getActiveSection: () => string;
      dispose: () => void;
    };

    const changes: [string, string][] = [];
    const outcomes: string[] = [];
    const notices: Notice[] = [];
    const panel = createPanel(
      {
        sessionLifecycle: { defer: () => () => {} },
        getConfig: () => ({
          colors: {},
          icons: { mode: "auto" },
          components: {
            selectorBorders: { enabled: true, style: "zentui", colorSource: "theme" },
          },
        }),
        getActiveExtensionStatuses: () => new Map(),
        requestRender: () => {},
        settingsListTheme: {
          label: (value: string) => value,
          value: (value: string) => value,
          description: (value: string) => value,
          cursor: ">",
          hint: (value: string) => value,
        },
      },
      {
        ctx: createCtx(notices),
        tui: { requestRender: () => {} },
        theme: {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        initialSection: "agent",
        extraSections: [
          {
            id: "agent",
            label: "Agent",
            buildItems: () => [
              {
                id: "agentLanguage",
                label: "Agent language",
                currentValue: "Match user",
                values: ["Match user", "Korean"],
              },
            ],
            handleChange: (id: string, newValue: string) => {
              changes.push([id, newValue]);
              return { kind: "update" };
            },
          },
        ],
        onOutcome: (outcome: string) => outcomes.push(outcome),
      },
    );

    try {
      assert.equal(panel.getActiveSection(), "agent");
      const rendered = panel.render(120).join("\n");
      assert.match(rendered, /Agent/, "the host section must appear in the section tabs");
      assert.match(rendered, /Agent language/, "the host section's rows must render");

      panel.handleInput("\r");
      assert.deepEqual(changes, [["agentLanguage", "Korean"]]);

      panel.handleInput("\t");
      assert.equal(
        panel.getActiveSection(),
        "agent",
        "Tab belongs to the host's tab switching, so the panel must ignore it",
      );

      panel.handleInput("\x1b[C");
      assert.notEqual(
        panel.getActiveSection(),
        "agent",
        "the right arrow must cycle to the next section",
      );

      panel.handleInput("\x1b[D");
      assert.equal(panel.getActiveSection(), "agent", "the left arrow must cycle back");
    } finally {
      panel.dispose();
    }
  },
);

test(
  "a merged host section adds rows to an existing tab instead of its own",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    await realZentuiLoader();
    assert.ok(ZENTUI_BUILD);
    const module: Record<string, RuntimeValue> = await import(
      pathToFileURL(path.resolve(ZENTUI_BUILD, "settings-command.js")).href
    );
    // SAFETY: the compiled package exports this factory.
    const createPanel = module.createZentuiPreferencesComponent as (
      deps: RuntimeValue,
      options: RuntimeValue,
    ) => {
      render: (width: number) => string[];
      handleInput: (data: string) => void;
      getActiveSection: () => string;
      dispose: () => void;
    };

    const changes: [string, string][] = [];
    const notices: Notice[] = [];
    const panel = createPanel(
      {
        sessionLifecycle: { defer: () => () => {} },
        getConfig: () => ({
          colors: {},
          icons: { mode: "auto" },
          components: {
            selectorBorders: { enabled: true, style: "zentui", colorSource: "theme" },
            editor: { enabled: true, style: "polished", colorSource: "theme", modelLabel: "id" },
          },
        }),
        getActiveExtensionStatuses: () => new Map(),
        requestRender: () => {},
        settingsListTheme: {
          label: (value: string) => value,
          value: (value: string) => value,
          description: (value: string) => value,
          cursor: ">",
          hint: (value: string) => value,
        },
      },
      {
        ctx: createCtx(notices),
        tui: { requestRender: () => {} },
        theme: {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        initialSection: "appearance",
        extraSections: [
          {
            id: "host:appearance",
            label: "Host",
            mergeInto: "appearance",
            buildItems: () => [
              {
                id: "hostAppearanceRow",
                label: "Host appearance row",
                currentValue: "off",
                values: ["off", "on"],
              },
            ],
            handleChange: (id: string, newValue: string) => {
              changes.push([id, newValue]);
              return { kind: "update" };
            },
          },
        ],
        onOutcome: () => {},
      },
    );

    try {
      const rendered = panel.render(160).join("\n");
      assert.match(rendered, /Selector borders/, "the built-in rows must stay");
      assert.match(rendered, /Host appearance row/, "the merged rows must render with them");
      const tabs = panel.render(160)[1] ?? "";
      assert.doesNotMatch(tabs, /Host/, "a merged section must not claim a tab");

      for (let index = 0; index < 4; index += 1) panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      assert.deepEqual(changes, [["hostAppearanceRow", "on"]]);

      panel.handleInput("\x1b[C");
      assert.equal(
        panel.getActiveSection(),
        "editor",
        "the merged section must not appear in the section order",
      );
    } finally {
      panel.dispose();
    }
  },
);

test(
  "the host decides the tab order and which sections render inside another",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    await realZentuiLoader();
    assert.ok(ZENTUI_BUILD);
    const module: Record<string, RuntimeValue> = await import(
      pathToFileURL(path.resolve(ZENTUI_BUILD, "settings-command.js")).href
    );
    // SAFETY: the compiled package exports this factory.
    const createPanel = module.createZentuiPreferencesComponent as (
      deps: RuntimeValue,
      options: RuntimeValue,
    ) => {
      render: (width: number) => string[];
      handleInput: (data: string) => void;
      getActiveSection: () => string;
      dispose: () => void;
    };

    const notices: Notice[] = [];
    const panel = createPanel(
      {
        sessionLifecycle: { defer: () => () => {} },
        getConfig: () => ({
          colors: {},
          icons: { mode: "auto" },
          components: {
            selectorBorders: { enabled: true, style: "zentui", colorSource: "theme" },
            editor: { enabled: true, style: "polished", colorSource: "theme", modelLabel: "id" },
            userMessages: {
              enabled: true,
              style: "framed",
              colorSource: "theme",
              paddingRows: "both",
            },
          },
        }),
        getActiveExtensionStatuses: () => new Map(),
        requestRender: () => {},
        settingsListTheme: {
          label: (value: string) => value,
          value: (value: string) => value,
          description: (value: string) => value,
          cursor: ">",
          hint: (value: string) => value,
        },
      },
      {
        ctx: createCtx(notices),
        tui: { requestRender: () => {} },
        theme: {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        mergeSections: { userMessages: "appearance" },
        sectionOrder: ["editor", "appearance"],
        extraSections: [],
        onOutcome: () => {},
      },
    );

    try {
      assert.equal(panel.getActiveSection(), "editor", "the order decides where the panel opens");

      panel.handleInput("\x1b[C");
      assert.equal(panel.getActiveSection(), "appearance", "listed sections come first, in order");

      const rows = panel.render(160);
      const tabs = rows[1] ?? "";
      assert.match(
        tabs,
        /Editor \/ Appearance \/ Working line \/ Footer \/ Segments \/ Git \/ Extensions/,
        "listed sections lead the strip and the rest keep their natural order",
      );
      assert.doesNotMatch(tabs, /User messages/, "a merged section keeps no tab");

      const body = rows.join("\n");
      assert.match(body, /Selector borders/, "the host section's own rows stay first");
      assert.match(body, /User messages/, "the merged rows arrive under their section heading");
    } finally {
      panel.dispose();
    }
  },
);

test(
  "an open submenu suspends the panel's own shortcuts",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    await realZentuiLoader();
    assert.ok(ZENTUI_BUILD);
    const module: Record<string, RuntimeValue> = await import(
      pathToFileURL(path.resolve(ZENTUI_BUILD, "settings-command.js")).href
    );
    // SAFETY: the compiled package exports this factory.
    const createPanel = module.createZentuiPreferencesComponent as (
      deps: RuntimeValue,
      options: RuntimeValue,
    ) => {
      render: (width: number) => string[];
      handleInput: (data: string) => void;
      getActiveSection: () => string;
      hasOpenSubmenu: () => boolean;
      dispose: () => void;
    };

    const notices: Notice[] = [];
    let close: ((selectedValue?: string) => void) | undefined;
    const panel = createPanel(
      {
        sessionLifecycle: { defer: () => () => {} },
        getConfig: () => ({
          colors: {},
          icons: { mode: "auto" },
          components: { selectorBorders: { enabled: true, style: "zentui", colorSource: "theme" } },
        }),
        getActiveExtensionStatuses: () => new Map(),
        requestRender: () => {},
        settingsListTheme: {
          label: (value: string) => value,
          value: (value: string) => value,
          description: (value: string) => value,
          cursor: ">",
          hint: (value: string) => value,
        },
      },
      {
        ctx: createCtx(notices),
        tui: { requestRender: () => {} },
        theme: {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        initialSection: "picker",
        sectionOrder: ["picker"],
        extraSections: [
          {
            id: "picker",
            label: "Picker",
            buildItems: () => [
              {
                id: "pickerRow",
                label: "Picker row",
                currentValue: "one",
                submenu: (_currentValue: string, done: (selectedValue?: string) => void) => {
                  close = done;
                  return { render: () => ["  picking"], invalidate: () => {} };
                },
              },
            ],
            handleChange: () => ({ kind: "update" }),
          },
        ],
        onOutcome: () => {},
      },
    );

    try {
      assert.equal(panel.hasOpenSubmenu(), false);

      panel.handleInput("\r");
      assert.equal(panel.hasOpenSubmenu(), true, "activating the row opens its submenu");
      assert.match(panel.render(80).join("\n"), /picking/);

      panel.handleInput("\x1b[C");
      assert.equal(
        panel.getActiveSection(),
        "picker",
        "the panel must not steal the arrow keys from an open submenu",
      );

      assert.ok(close);
      close("two");
      assert.equal(panel.hasOpenSubmenu(), false, "closing the submenu restores the shortcuts");
    } finally {
      panel.dispose();
    }
  },
);

test(
  "the host can open a row's submenu as the panel appears",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    await realZentuiLoader();
    assert.ok(ZENTUI_BUILD);
    const module: Record<string, RuntimeValue> = await import(
      pathToFileURL(path.resolve(ZENTUI_BUILD, "settings-command.js")).href
    );
    // SAFETY: the compiled package exports this factory.
    const createPanel = module.createZentuiPreferencesComponent as (
      deps: RuntimeValue,
      options: RuntimeValue,
    ) => {
      render: (width: number) => string[];
      handleInput: (data: string) => void;
      hasOpenSubmenu: () => boolean;
      dispose: () => void;
    };

    const notices: Notice[] = [];
    const panel = createPanel(
      {
        sessionLifecycle: { defer: () => () => {} },
        getConfig: () => ({
          colors: {},
          icons: { mode: "auto" },
          components: { selectorBorders: { enabled: true, style: "zentui", colorSource: "theme" } },
        }),
        getActiveExtensionStatuses: () => new Map(),
        requestRender: () => {},
        settingsListTheme: {
          label: (value: string) => value,
          value: (value: string) => value,
          description: (value: string) => value,
          cursor: ">",
          hint: (value: string) => value,
        },
      },
      {
        ctx: createCtx(notices),
        tui: { requestRender: () => {} },
        theme: {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        initialSection: "picker",
        sectionOrder: ["picker"],
        initialFocusId: "second",
        openInitialSubmenu: true,
        extraSections: [
          {
            id: "picker",
            label: "Picker",
            buildItems: () => [
              { id: "first", label: "First", currentValue: "one" },
              {
                id: "second",
                label: "Second",
                currentValue: "two",
                submenu: () => ({ render: () => ["  second picker"], invalidate: () => {} }),
              },
            ],
            handleChange: () => ({ kind: "update" }),
          },
        ],
        onOutcome: () => {},
      },
    );

    try {
      assert.equal(panel.hasOpenSubmenu(), true, "the requested row's submenu opens immediately");
      assert.match(
        panel.render(80).join("\n"),
        /second picker/,
        "and it is the focused row's own submenu",
      );
    } finally {
      panel.dispose();
    }
  },
);
