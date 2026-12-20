import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentSettingsInvalidError } from "@choco-pi/shared/agent-settings";
import {
  AUTO_COMPACTION_POINT_KEY,
  CONTEXT_PRESET_VALUES,
  CONTEXT_SOFT_CAP_KEY,
  DEFAULT_AUTO_COMPACTION_POINT,
  DEFAULT_CONTEXT_SOFT_CAP,
  DEFAULT_DIFF_PANE_DEFAULT,
  DEFAULT_DIFF_PANE_WRAP,
  DEFAULT_ON_USAGE_LIMIT,
  DEFAULT_PERSONA,
  DEFAULT_STYLE,
  DIFF_PANE_DEFAULT_KEY,
  DIFF_PANE_DEFAULT_VALUES,
  DIFF_PANE_WRAP_KEY,
  DIFF_PANE_WRAP_VALUES,
  AGENT_PREFERENCES_MARKER,
  AGENT_PREFERENCES_MARKER_END,
  ON_USAGE_LIMIT_VALUES,
  PERSONA_DEFINITIONS_BLOCK,
  activeAgentName,
  appendPersonaDefinitions,
  buildAgentPreferencesBlock,
  discoverAgentStyles,
  effectiveStyleName,
  flushAgentPreferenceWrites,
  isKoreanLanguage,
  parseAgentStyleDocument,
  parseAutoCompactionPoint,
  parseContextSoftCap,
  parseDiffPaneDefault,
  parseDiffPaneWrap,
  parsePersona,
  personaDirectiveFromPrompt,
  readAgentPreferences,
  readAgentPreferencesAsync,
  renderLanguageReminder,
  renderPreferredLanguageLine,
  resolveAgentPersonaOverride,
  resolveAgentStyle,
  resolvePersona,
  onAgentPreferenceChange,
  writeAgentPreference,
  type AgentPreferenceChange,
  type AgentStyle,
} from "../profile/extensions/lib/agent-preferences.ts";
import { isRuntimeRecord } from "../profile/extensions/lib/runtime-values.ts";
import { readJsonRecord } from "./helpers/runtime-load.ts";

function isPreferenceModuleCopy<Candidate>(value: Candidate): value is Candidate & {
  onAgentPreferenceChange: typeof onAgentPreferenceChange;
} {
  return isRuntimeRecord(value) && value.onAgentPreferenceChange instanceof Function;
}

function withTempDirs(
  run: (dirs: { agent: string; presets: string }) => void | Promise<void>,
): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agent-preferences-"));
    try {
      await run({
        agent: path.join(root, "agent"),
        presets: path.join(root, "presets"),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function writeStyle(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, file), content, "utf8");
}

function withAgentDir(
  run: (dirs: { root: string; cwd: string; agentDir: string }) => void | Promise<void>,
): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agent-persona-"));
    const cwd = path.join(root, "project");
    const agentDir = path.join(root, "agent");
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await run({ root, cwd, agentDir });
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function writeAgent(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, file), content, "utf8");
}

const styleOf = (name: string, body: string): AgentStyle => ({
  name,
  body,
  filePath: `/virtual/${name}.md`,
  source: "preset",
});

test(
  "store round-trips both keys and preserves unrelated settings",
  withTempDirs(async ({ agent }) => {
    await mkdir(agent, { recursive: true });
    await writeFile(
      path.join(agent, "settings.json"),
      JSON.stringify({ theme: "nord-dark", compaction: { enabled: true } }, null, 2),
    );
    await writeAgentPreference("agentLanguage", "Korean", agent);
    await writeAgentPreference("agentStyle", "concise", agent);
    await writeAgentPreference("sessionAutoName", false, agent);
    await writeAgentPreference("sessionAutoNameModel", "openai/gpt-5.6-luna", agent);

    const preferences = await readAgentPreferencesAsync(agent);
    assert.equal(preferences.language, "Korean");
    assert.equal(preferences.style, "concise");
    assert.equal(preferences.persona, DEFAULT_PERSONA);
    assert.equal(preferences.sessionAutoName, false);
    assert.equal(preferences.sessionAutoNameModel, "openai/gpt-5.6-luna");

    const settings = await readJsonRecord(path.join(agent, "settings.json"));
    assert.equal(settings.theme, "nord-dark");
    assert.deepEqual(settings.compaction, { enabled: true });

    await writeAgentPreference("agentLanguage", undefined, agent);
    const after = await readAgentPreferencesAsync(agent);
    assert.equal(after.language, undefined);
    assert.equal(after.style, "concise");
  }),
);

test(
  "store creates the settings file when missing and ignores invalid values",
  withTempDirs(async ({ agent }) => {
    const defaults = {
      persona: DEFAULT_PERSONA,
      onUsageLimit: DEFAULT_ON_USAGE_LIMIT,
      daybreak: false,
      diffPaneDefault: DEFAULT_DIFF_PANE_DEFAULT,
      diffPaneWrap: DEFAULT_DIFF_PANE_WRAP,
      contextSoftCap: "permissive",
      autoCompactionPoint: "standard",
    };
    assert.deepEqual(readAgentPreferences(agent), defaults);
    assert.deepEqual(await readAgentPreferencesAsync(agent), defaults);
    await writeAgentPreference("agentStyle", "concise", agent);
    assert.equal(readAgentPreferences(agent).style, "concise");

    writeFileSync(
      path.join(agent, "settings.json"),
      JSON.stringify({ agentLanguage: "", agentStyle: 42 }),
    );
    assert.deepEqual(readAgentPreferences(agent), defaults);
    assert.deepEqual(await readAgentPreferencesAsync(agent), defaults);
  }),
);

test(
  "context presets default to permissive and standard, round-trip every value, and reject invalid values",
  withTempDirs(async ({ agent }) => {
    assert.equal(DEFAULT_CONTEXT_SOFT_CAP, "permissive");
    assert.equal(DEFAULT_AUTO_COMPACTION_POINT, "standard");
    assert.deepEqual(CONTEXT_PRESET_VALUES, [
      "strictest",
      "strict",
      "standard",
      "permissive",
      "unlimited",
    ]);
    const initial = await readAgentPreferencesAsync(agent);
    assert.equal(initial.contextSoftCap, "permissive");
    assert.equal(initial.autoCompactionPoint, "standard");

    for (const value of CONTEXT_PRESET_VALUES) {
      await writeAgentPreference(CONTEXT_SOFT_CAP_KEY, value, agent);
      await writeAgentPreference(AUTO_COMPACTION_POINT_KEY, value, agent);
      assert.equal(readAgentPreferences(agent).contextSoftCap, value);
      assert.equal((await readAgentPreferencesAsync(agent)).autoCompactionPoint, value);
    }

    assert.equal(parseContextSoftCap(" Strict "), "strict");
    assert.equal(parseAutoCompactionPoint("UNLIMITED"), "unlimited");
    for (const invalid of ["", "loose", 600_000, null, undefined]) {
      assert.equal(parseContextSoftCap(invalid), undefined);
      assert.equal(parseAutoCompactionPoint(invalid), undefined);
    }
    writeFileSync(
      path.join(agent, "settings.json"),
      JSON.stringify({ contextSoftCap: 600_000, autoCompactionPoint: "loose" }),
    );
    const fallback = await readAgentPreferencesAsync(agent);
    assert.equal(fallback.contextSoftCap, "permissive");
    assert.equal(fallback.autoCompactionPoint, "standard");
  }),
);

test(
  "diffPaneDefault defaults to auto, round-trips every value, and rejects invalid values",
  withTempDirs(async ({ agent }) => {
    assert.equal(DEFAULT_DIFF_PANE_DEFAULT, "auto");
    assert.deepEqual(DIFF_PANE_DEFAULT_VALUES, ["on", "off", "auto"]);
    assert.equal((await readAgentPreferencesAsync(agent)).diffPaneDefault, "auto");

    for (const value of DIFF_PANE_DEFAULT_VALUES) {
      await writeAgentPreference(DIFF_PANE_DEFAULT_KEY, value, agent);
      assert.equal(readAgentPreferences(agent).diffPaneDefault, value);
      assert.equal((await readAgentPreferencesAsync(agent)).diffPaneDefault, value);
    }

    assert.equal(parseDiffPaneDefault(" On "), "on");
    assert.equal(parseDiffPaneDefault("OFF"), "off");
    assert.equal(parseDiffPaneDefault("Auto"), "auto");
    for (const invalid of ["", "always", true, false, 1, null, undefined]) {
      assert.equal(parseDiffPaneDefault(invalid), undefined);
    }
    writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ diffPaneDefault: "always" }));
    assert.equal((await readAgentPreferencesAsync(agent)).diffPaneDefault, "auto");
  }),
);

test(
  "diffPaneWrap defaults to ellipsis, round-trips every value, and rejects invalid values",
  withTempDirs(async ({ agent }) => {
    assert.equal(DEFAULT_DIFF_PANE_WRAP, "ellipsis");
    assert.deepEqual(DIFF_PANE_WRAP_VALUES, ["ellipsis", "soft-wrap"]);
    assert.equal((await readAgentPreferencesAsync(agent)).diffPaneWrap, "ellipsis");

    for (const value of DIFF_PANE_WRAP_VALUES) {
      await writeAgentPreference(DIFF_PANE_WRAP_KEY, value, agent);
      assert.equal(readAgentPreferences(agent).diffPaneWrap, value);
      assert.equal((await readAgentPreferencesAsync(agent)).diffPaneWrap, value);
    }

    assert.equal(parseDiffPaneWrap(" Ellipsis "), "ellipsis");
    assert.equal(parseDiffPaneWrap("SOFT-WRAP"), "soft-wrap");
    for (const invalid of ["", "wrap", true, false, 1, null, undefined]) {
      assert.equal(parseDiffPaneWrap(invalid), undefined);
    }
    await writeFile(
      path.join(agent, "settings.json"),
      JSON.stringify({ diffPaneWrap: "hard-wrap" }),
    );
    assert.equal((await readAgentPreferencesAsync(agent)).diffPaneWrap, "ellipsis");
  }),
);

test(
  "a preference write preserves unknown top-level keys written by other packages",
  withTempDirs(async ({ agent }) => {
    await mkdir(agent, { recursive: true });
    const foreign = {
      compactionAnthropic: {
        mode: "native",
        nested: { list: [1, 2, 3], flag: true },
      },
      someFutureKey: "kept",
    };
    await writeFile(path.join(agent, "settings.json"), JSON.stringify(foreign, null, 2));
    await writeAgentPreference(CONTEXT_SOFT_CAP_KEY, "strict", agent);
    await writeAgentPreference(AUTO_COMPACTION_POINT_KEY, "permissive", agent);
    await writeAgentPreference(CONTEXT_SOFT_CAP_KEY, undefined, agent);

    const settings = await readJsonRecord(path.join(agent, "settings.json"));
    assert.deepEqual(settings, {
      ...foreign,
      autoCompactionPoint: "permissive",
    });
  }),
);

test(
  "a preference write reaches subscribers in another module copy",
  withTempDirs(async ({ agent }) => {
    await mkdir(agent, { recursive: true });
    const specifier = new URL(
      "../profile/extensions/lib/agent-preferences.ts?copy=1",
      import.meta.url,
    ).href;
    const copy: unknown = await import(specifier);
    assert.ok(isPreferenceModuleCopy(copy), "the module copy exposes the subscription API");
    const seen: { key: string; value: unknown }[] = [];
    const unsubscribe = copy.onAgentPreferenceChange((change: AgentPreferenceChange) => {
      seen.push({ key: change.key, value: change.value });
    });
    try {
      await writeAgentPreference(CONTEXT_SOFT_CAP_KEY, "permissive", agent);
      assert.deepEqual(seen, [{ key: CONTEXT_SOFT_CAP_KEY, value: "permissive" }]);
    } finally {
      unsubscribe();
    }
    await writeAgentPreference(CONTEXT_SOFT_CAP_KEY, "strict", agent);
    assert.equal(seen.length, 1, "an unsubscribed copy no longer observes writes");
  }),
);

test(
  "on-usage-limit defaults to none, round-trips every value, and rejects invalid values",
  withTempDirs(async ({ agent }) => {
    assert.equal(DEFAULT_ON_USAGE_LIMIT, "none");
    assert.equal(readAgentPreferences(agent).onUsageLimit, "none");
    assert.equal((await readAgentPreferencesAsync(agent)).onUsageLimit, "none");

    for (const value of ON_USAGE_LIMIT_VALUES) {
      await writeAgentPreference("agentOnUsageLimit", value, agent);
      const settings = await readJsonRecord(path.join(agent, "settings.json"));
      assert.equal(settings.agentOnUsageLimit, value);
      assert.equal(readAgentPreferences(agent).onUsageLimit, value);
      assert.equal((await readAgentPreferencesAsync(agent)).onUsageLimit, value);
    }

    for (const invalid of ["bogus", "Fallback", 7, null]) {
      await writeFile(
        path.join(agent, "settings.json"),
        JSON.stringify({ agentOnUsageLimit: invalid }),
      );
      assert.equal(readAgentPreferences(agent).onUsageLimit, "none", String(invalid));
      assert.equal((await readAgentPreferencesAsync(agent)).onUsageLimit, "none", String(invalid));
    }
  }),
);

test(
  "the async reader surfaces the same parse errors as the sync reader",
  withTempDirs(async ({ agent }) => {
    await mkdir(agent, { recursive: true });
    await writeFile(path.join(agent, "settings.json"), "{ not json");
    assert.throws(() => readAgentPreferences(agent), /Could not parse/);
    await assert.rejects(readAgentPreferencesAsync(agent), /Could not parse/);

    await writeFile(path.join(agent, "settings.json"), "[]");
    assert.throws(() => readAgentPreferences(agent), /Expected a JSON object/);
    await assert.rejects(readAgentPreferencesAsync(agent), /Expected a JSON object/);
  }),
);

test(
  "the async writer keeps the file format, leaves no temporary file, and serializes writes",
  withTempDirs(async ({ agent }) => {
    await mkdir(agent, { recursive: true });
    await writeFile(path.join(agent, "settings.json"), JSON.stringify({ theme: "nord-dark" }));
    await writeAgentPreference("agentOnUsageLimit", "fallback", agent);
    assert.equal(
      await readFile(path.join(agent, "settings.json"), "utf8"),
      `${JSON.stringify({ theme: "nord-dark", agentOnUsageLimit: "fallback" }, null, 2)}\n`,
    );
    assert.deepEqual(await readdir(agent), ["settings.json"]);

    const concurrent = [
      writeAgentPreference("agentLanguage", "Korean", agent),
      writeAgentPreference("agentStyle", "concise", agent),
      writeAgentPreference("agentOnUsageLimit", "auto-resume", agent),
      writeAgentPreference("sessionAutoName", false, agent),
    ];
    await Promise.all(concurrent);
    await flushAgentPreferenceWrites();
    const settings = await readJsonRecord(path.join(agent, "settings.json"));
    assert.deepEqual(settings, {
      theme: "nord-dark",
      agentOnUsageLimit: "auto-resume",
      agentLanguage: "Korean",
      agentStyle: "concise",
      sessionAutoName: false,
    });
    assert.deepEqual(await readdir(agent), ["settings.json"]);
  }),
);

test(
  "a failed write rejects its caller without blocking later writes",
  withTempDirs(async ({ agent }) => {
    await mkdir(agent, { recursive: true });
    await writeFile(path.join(agent, "settings.json"), "{ not json");
    await assert.rejects(
      writeAgentPreference("agentOnUsageLimit", "fallback", agent),
      AgentSettingsInvalidError,
    );
    assert.equal(await readFile(path.join(agent, "settings.json"), "utf8"), "{ not json");
    await writeFile(path.join(agent, "settings.json"), "{}");
    await writeAgentPreference("agentOnUsageLimit", "fallback", agent);
    assert.equal(readAgentPreferences(agent).onUsageLimit, "fallback");
  }),
);

test(
  "preference-change listeners observe persisted writes, can unsubscribe, and cannot break writes",
  withTempDirs(async ({ agent }) => {
    const changes: { key: string; value: unknown }[] = [];
    const unsubscribe = onAgentPreferenceChange((change) => changes.push(change));
    const unsubscribeThrowing = onAgentPreferenceChange(() => {
      throw new Error("listener failure");
    });

    await writeAgentPreference("agentLanguage", "Korean", agent);
    assert.deepEqual(changes, [{ key: "agentLanguage", value: "Korean" }]);

    unsubscribe();
    unsubscribeThrowing();
    await writeAgentPreference("agentStyle", "concise", agent);
    assert.deepEqual(changes, [{ key: "agentLanguage", value: "Korean" }]);
  }),
);

test("frontmatter parsing reads name and description and falls back cleanly", () => {
  const parsed = parseAgentStyleDocument(
    '---\nname: terse\ndescription: "Short answers"\n---\n\nBe brief.\n',
    "fallback",
  );
  assert.equal(parsed.name, "terse");
  assert.equal(parsed.description, "Short answers");
  assert.equal(parsed.body, "Be brief.");

  const bare = parseAgentStyleDocument("No frontmatter here.", "bare-name");
  assert.equal(bare.name, "bare-name");
  assert.equal(bare.description, undefined);
  assert.equal(bare.body, "No frontmatter here.");

  const malformed = parseAgentStyleDocument("---\n: bad line\nother: x\n---\nBody", "malformed");
  assert.equal(malformed.name, "malformed");
  assert.equal(malformed.body, "Body");
});

test(
  "discovery merges presets with user styles, user winning on name collision",
  withTempDirs(({ agent, presets }) => {
    writeStyle(presets, "concise.md", "---\nname: concise\n---\nPreset body");
    writeStyle(presets, "verbose.md", "---\nname: verbose\ndescription: long\n---\nVerbose body");
    writeStyle(
      path.join(agent, "agent-styles"),
      "custom.md",
      "---\nname: concise\n---\nUser override",
    );

    const styles = discoverAgentStyles(agent, presets);
    assert.deepEqual(
      styles.map((style) => style.name),
      ["concise", "verbose"],
    );
    assert.equal(styles[0].body, "User override");
    assert.equal(styles[0].source, "user");
    assert.equal(styles[1].description, "long");

    assert.equal(resolveAgentStyle("missing", agent, presets), undefined);
    assert.equal(resolveAgentStyle("verbose", agent, presets)?.source, "preset");
  }),
);

test(
  "discovery tolerates missing directories",
  withTempDirs(({ agent, presets }) => {
    assert.deepEqual(discoverAgentStyles(agent, presets), []);
  }),
);

test("injection block covers each settings combination and wraps markers", () => {
  const resolver = (name: string) =>
    name === "concise" ? styleOf("concise", "Be brief.") : undefined;

  assert.equal(buildAgentPreferencesBlock({ persona: "critical" }, resolver), undefined);
  assert.equal(
    buildAgentPreferencesBlock({ persona: "critical", style: "missing" }, resolver),
    undefined,
    "a configured but unresolved style must not produce a block",
  );

  const languageOnly = buildAgentPreferencesBlock(
    { persona: "critical", language: "Korean" },
    resolver,
  );
  assert.ok(languageOnly !== undefined);
  assert.ok(languageOnly?.includes("Korean"));
  assert.ok(languageOnly?.includes(AGENT_PREFERENCES_MARKER));
  assert.ok(languageOnly?.endsWith(AGENT_PREFERENCES_MARKER_END));
  assert.ok(!languageOnly.includes("Be brief."));

  const both = buildAgentPreferencesBlock(
    { persona: "critical", language: "Japanese", style: "concise" },
    resolver,
  );
  assert.ok(both?.includes("Japanese"));
  assert.ok(both?.includes("Be brief."));

  const styleOnly = buildAgentPreferencesBlock({ persona: "critical", style: "concise" }, resolver);
  assert.ok(styleOnly?.includes(AGENT_PREFERENCES_MARKER));
  assert.ok(styleOnly?.includes("Be brief."));
  assert.ok(!styleOnly?.includes("Korean") && !styleOnly?.includes("Japanese"));
});

test("the language block forbids mirroring the message language with an example", () => {
  const block = buildAgentPreferencesBlock(
    { persona: "critical", language: "English" },
    () => undefined,
  );
  assert.ok(block);
  const lines = block.split("\n");
  assert.equal(lines[1], renderPreferredLanguageLine("English"));
  assert.ok(
    block.includes(
      "A message written in another language is not a request to switch; only an explicit instruction naming a language is.",
    ),
  );
  assert.ok(
    block.includes(
      "Example: a message in another language with no such instruction still gets a reply in English.",
    ),
  );
  assert.ok(block.includes("Code, identifiers, and paths are unaffected."));
  assert.ok(
    block.includes(
      "Commit messages follow the language established by the repository's own history and policy, not this setting.",
    ),
  );
});

test("the language reminder is one stable line per language", () => {
  const reminder = renderLanguageReminder("Korean");
  assert.equal(reminder, renderLanguageReminder("Korean"));
  assert.ok(!reminder.includes("\n"));
  assert.ok(
    reminder.startsWith("Reply in Korean unless the user explicitly names another language"),
  );
  assert.ok(!reminder.includes("-습니다"));
  assert.notEqual(reminder, renderLanguageReminder("English"));
});

test("Korean language preferences add formal polite guidance without affecting other languages", () => {
  for (const label of ["Korean", "korean", "한국어", "한글", "ko", "ko-KR"]) {
    assert.equal(isKoreanLanguage(label), true, label);
    const block = buildAgentPreferencesBlock(
      { persona: "critical", language: label },
      () => undefined,
    );
    assert.ok(block?.includes("-습니다/-ㅂ니다"), label);
    assert.ok(block?.includes("-아/어요"), label);
  }
  for (const label of ["English", "Japanese", "Chinese", "Korean-English"]) {
    assert.equal(isKoreanLanguage(label), false, label);
    const block = buildAgentPreferencesBlock(
      { persona: "critical", language: label },
      () => undefined,
    );
    assert.ok(!block?.includes("-습니다/-ㅂ니다"), label);
  }
});

test("an unset or empty style resolves to the balanced default; a missing configured style does not", () => {
  assert.equal(DEFAULT_STYLE, "balanced");
  assert.equal(effectiveStyleName(undefined), "balanced");
  assert.equal(effectiveStyleName(""), "balanced");
  assert.equal(effectiveStyleName("concise"), "concise");

  const resolver = (name: string) =>
    name === "balanced" ? styleOf("balanced", "Brief status updates.") : undefined;
  const unset = buildAgentPreferencesBlock({ persona: "critical" }, resolver);
  assert.ok(unset?.includes("Agent style: balanced\nBrief status updates."));
  assert.equal(
    buildAgentPreferencesBlock({ persona: "critical", style: "missing" }, resolver),
    undefined,
    "a configured but unresolved style must not fall back to the default",
  );
});

test(
  "the shipped presets include balanced and concise with their update cadence",
  withAgentDir(({ agentDir }) => {
    const styles = discoverAgentStyles(agentDir);
    const byName = new Map(styles.map((style) => [style.name, style]));
    const explanatory = byName.get("explanatory");
    assert.ok(explanatory);
    const balanced = byName.get("balanced");
    assert.equal(balanced?.source, "preset");
    assert.ok(balanced?.body.includes("Run routine intermediate tool turns silently."));
    assert.ok(balanced?.body.includes("every 4 to 6 tool turns or at a phase change"));
    assert.ok(balanced?.body.includes("2-3 sentence status update"));
    assert.ok(!balanced?.body.includes("Keep other interim notes to one line."));
    const concise = byName.get("concise");
    assert.ok(balanced);
    assert.ok(concise);
    assert.ok(concise?.body.includes("Run routine intermediate tool turns silently."));
    assert.ok(concise?.body.includes("every 6 to 8 tool turns"));
    assert.ok(explanatory.body.includes("every 4 to 6 tool turns"));
    for (const style of [balanced, concise, explanatory]) {
      assert.ok(style.body.includes("self-contained"), style.name);
    }
  }),
);

test("SYSTEM.md defers progress-update cadence to the style and keeps the language", () => {
  const system = readFileSync(new URL("../profile/SYSTEM.md", import.meta.url), "utf8");
  assert.ok(!system.includes("Every few tool calls, give the user a one-line update"));
  assert.ok(!system.includes("Use the configured language/style unless overridden"));
  assert.ok(!system.includes("Before non-trivial tool use, state the next action briefly."));
  assert.ok(
    system.includes(
      "the configured language unless the user explicitly names another language or a path-scoped project rule fixes an artifact's language",
    ),
  );
  assert.ok(
    system.includes(
      "Run routine tool turns silently; give interim status updates (done/found, next, blockers) only at the active agent style's cadence and length, or 1-2 sentences every 4-6 tool turns when none is set.",
    ),
  );
  assert.ok(system.includes("Note a slow, risky, external, or blocked step immediately."));
});

test("persona parsing trims and normalizes only known string values", () => {
  const cases = [
    { label: "unset", value: "unset", expected: "unset" },
    { label: "mixed case", value: "CrItIcAl", expected: "critical" },
    { label: "whitespace", value: "  pessimistic\n", expected: "pessimistic" },
    { label: "invalid string", value: "optimistic", expected: undefined },
    { label: "number", value: 42, expected: undefined },
    { label: "undefined", value: undefined, expected: undefined },
  ] as const;

  for (const { label, value, expected } of cases) {
    assert.equal(parsePersona(value), expected, label);
  }
});

test(
  "persona settings default to pessimistic and preserve explicit values",
  withTempDirs(async ({ agent }) => {
    assert.equal(readAgentPreferences(agent).persona, "pessimistic");

    mkdirSync(agent, { recursive: true });
    writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ agentPersona: "wrong" }));
    assert.equal(readAgentPreferences(agent).persona, "pessimistic");

    await writeAgentPreference("agentPersona", "critical", agent);
    assert.equal(readAgentPreferences(agent).persona, "critical");

    await writeAgentPreference("agentPersona", "unset", agent);
    assert.equal(readAgentPreferences(agent).persona, "unset");
  }),
);

test(
  "leaf persona precedence is directive then frontmatter then configured",
  withAgentDir(async ({ cwd, agentDir }) => {
    writeAgent(
      path.join(agentDir, "agents"),
      "implementer.md",
      String.raw`---
persona: pessimistic
---
Agent body.`,
    );
    writeAgent(
      path.join(agentDir, "agents"),
      "fallback.md",
      String.raw`---
persona: invalid
---
Agent body.`,
    );

    const leafPrompt = '<active_agent name="implementer"/>';
    assert.equal(
      await resolvePersona({
        configured: "critical",
        systemPrompt: leafPrompt,
        prompt: "Persona: unset",
        cwd,
      }),
      "unset",
    );
    assert.equal(
      await resolvePersona({
        configured: "critical",
        systemPrompt: leafPrompt,
        prompt: "work",
        cwd,
      }),
      "pessimistic",
    );
    assert.equal(
      await resolvePersona({
        configured: "critical",
        systemPrompt: '<active_agent name="fallback"/>',
        prompt: "work",
        cwd,
      }),
      "critical",
    );
  }),
);

test("root persona ignores prompt directives", async () => {
  assert.equal(
    await resolvePersona({
      configured: "pessimistic",
      systemPrompt: "root prompt",
      prompt: "Persona: unset",
      cwd: "/unused",
    }),
    "pessimistic",
  );
});

test(
  "persona override resolves declared and filename agent names",
  withAgentDir(async ({ cwd, agentDir }) => {
    const globalAgents = path.join(agentDir, "agents");
    writeAgent(
      globalAgents,
      "different-file.md",
      String.raw`---
name: specialist
persona: pessimistic
---
Agent body.`,
    );
    writeAgent(
      globalAgents,
      "implementer.md",
      String.raw`---
persona: unset
---
Agent body.`,
    );

    assert.equal(await resolveAgentPersonaOverride("specialist", cwd), "pessimistic");
    assert.equal(await resolveAgentPersonaOverride("implementer", cwd), "unset");
  }),
);

test(
  "project persona override wins over the global agent directory",
  withAgentDir(async ({ cwd, agentDir }) => {
    writeAgent(
      path.join(agentDir, "agents"),
      "reviewer.md",
      String.raw`---
persona: pessimistic
---
Global body.`,
    );
    writeAgent(
      path.join(cwd, ".pi", "agents"),
      "reviewer.md",
      String.raw`---
persona: unset
---
Project body.`,
    );

    assert.equal(await resolveAgentPersonaOverride("reviewer", cwd), "unset");
  }),
);

test("persona prompt parsing finds the first active agent and an exact directive line", () => {
  assert.equal(
    activeAgentName('<active_agent name="reviewer"/>\n<active_agent name="planner"/>'),
    "reviewer",
  );
  assert.equal(personaDirectiveFromPrompt("Do this\nPeRsOnA: CrItIcAl  \nnow"), "critical");
  assert.equal(personaDirectiveFromPrompt("Persona: optimistic"), undefined);
});

test("persona definitions append once and remain synchronized with the system prompt", () => {
  const appended = appendPersonaDefinitions("Base prompt");
  assert.equal(appended, `Base prompt\n\n${PERSONA_DEFINITIONS_BLOCK}`);
  assert.equal(appendPersonaDefinitions(appended), undefined);

  const systemPrompt = readFileSync(new URL("../profile/SYSTEM.md", import.meta.url), "utf8");
  assert.ok(systemPrompt.includes(PERSONA_DEFINITIONS_BLOCK));
});
