import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bool, compile, obj, opt, str, type Static } from "@earendil-works/pi-schema";

import {
  appendPersonaDefinitions,
  DEFAULT_PERSONA,
  LANGUAGE_MESSAGE_TYPE,
  readAgentPreferences,
  renderLanguageReminder,
  renderPersonaAnnouncement,
} from "../profile/extensions/lib/agent-preferences.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import runtimeAgentPreferences from "../profile/extensions/runtime-agent-preferences.ts";
import {
  loadFixtureExtension,
  makeExtensionContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  type LoadedFixtureExtension,
  type LoadedHandler,
} from "./helpers/host-fixtures.ts";
import { assertValid } from "./helpers/schema-assert.ts";

const beforeAgentStartResultSchema = obj(
  {
    systemPrompt: opt(str()),
    message: opt(obj({ customType: str(), content: str(), display: bool() })),
  },
  { open: true },
);

const beforeAgentStartResultValidator = compile(beforeAgentStartResultSchema);

type BeforeAgentStartResult = Static<typeof beforeAgentStartResultSchema>;

const SYSTEM_PROMPT_WITH_PERSONAS = "BASE PROMPT\n\n## Agent persona\n\nExisting definitions.";

function asBeforeAgentStartResult(value: RuntimeValue): BeforeAgentStartResult | undefined {
  if (value === undefined) return undefined;
  return assertValid(beforeAgentStartResultValidator, value, "before_agent_start result");
}

function loadPreferences(): Promise<LoadedFixtureExtension> {
  return loadFixtureExtension(runtimeAgentPreferences);
}

function firstHandler(fixture: LoadedFixtureExtension, event: string): LoadedHandler {
  const [handler] = fixture.handlers(event);
  assert.ok(handler, `the extension registers a ${event} handler`);
  return handler;
}

function promptContext(cwd: string): ExtensionContext {
  return makeExtensionContext({ cwd });
}

function withAgentDir(run: (agentDir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-preferences-ext-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    try {
      await run(root);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  };
}

function writeSettings(agentDir: string, settings: Record<string, string>): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings, null, 2));
}

function writeUserStyle(agentDir: string, name: string, body: string): void {
  const dir = path.join(agentDir, "agent-styles");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\n---\n\n${body}\n`);
}

test(
  "the extension appends language and user style to the live system prompt",
  withAgentDir(async (agentDir) => {
    writeSettings(agentDir, { agentLanguage: "Korean", agentStyle: "house-style" });
    writeUserStyle(agentDir, "house-style", "Always answer with a numbered checklist.");

    const fixture = await loadPreferences();

    const handler = firstHandler(fixture, "before_agent_start");
    const result = await handler(
      { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
      promptContext(agentDir),
    );
    const patched = asBeforeAgentStartResult(result)?.systemPrompt;
    assert.ok(patched);
    assert.ok(patched.startsWith(SYSTEM_PROMPT_WITH_PERSONAS));
    assert.ok(patched.includes("<choco_pi_agent_preferences>"));
    assert.ok(patched.includes("Preferred response language: Korean"));
    assert.ok(patched.includes("Agent style: house-style"));
    assert.ok(patched.includes("Always answer with a numbered checklist."));

    const repeated = await handler(
      { messageType: "user", prompt: "Next request", systemPrompt: patched },
      promptContext(agentDir),
    );
    assert.equal(
      asBeforeAgentStartResult(repeated)?.systemPrompt,
      undefined,
      "an already-injected prompt must not be appended to twice",
    );
  }),
);

test(
  "the extension injects a shipped preset style by name",
  withAgentDir(async (agentDir) => {
    writeSettings(agentDir, { agentStyle: "concise" });
    const fixture = await loadPreferences();

    const handler = firstHandler(fixture, "before_agent_start");
    const patched = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
    )?.systemPrompt;
    assert.ok(patched);
    assert.ok(patched.includes("Agent style: concise"));
    assert.ok(!patched.includes("Preferred response language"));
  }),
);

test(
  "an unset persona injects only the default style and a missing style warns once at session start",
  withAgentDir(async (agentDir) => {
    writeSettings(agentDir, { agentPersona: "unset" });
    const fixture = await loadPreferences();

    const before = firstHandler(fixture, "before_agent_start");
    const defaulted = asBeforeAgentStartResult(
      await before(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
    );
    assert.equal(defaulted?.message, undefined);
    const defaultedPrompt = defaulted?.systemPrompt;
    assert.ok(defaultedPrompt);
    assert.ok(defaultedPrompt.includes("Agent style: balanced"));
    assert.ok(!defaultedPrompt.includes("Preferred response language"));

    writeSettings(agentDir, { agentPersona: "unset", agentStyle: "does-not-exist" });
    assert.equal(
      await before(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
      undefined,
    );

    const notices: string[] = [];
    const sessionStart = firstHandler(fixture, "session_start");
    await sessionStart(
      {},
      makeExtensionContext({
        hasUI: true,
        sessionManager: makeReadonlySessionManager({ getSessionId: () => "preferences-fixture" }),
        ui: makeExtensionUIContext({
          notify: (message) => {
            notices.push(message);
          },
        }),
      }),
    );
    assert.equal(notices.length, 1);
    assert.match(notices[0], /does-not-exist/);
  }),
);

test(
  "an unreadable settings file degrades to the default persona",
  withAgentDir(async (agentDir) => {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(path.join(agentDir, "settings.json"), "{ not json");
    const fixture = await loadPreferences();

    const handler = firstHandler(fixture, "before_agent_start");
    const result = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
    );
    assert.ok(result?.message);
    assert.deepEqual(result.message, {
      customType: "choco-pi-agent-persona",
      content: renderPersonaAnnouncement(DEFAULT_PERSONA),
      display: false,
    });
  }),
);

test(
  "the on-usage-limit preference is persisted only and never enters the prompt",
  withAgentDir(async (agentDir) => {
    writeSettings(agentDir, { agentOnUsageLimit: "auto-resume", agentLanguage: "Korean" });
    assert.equal(readAgentPreferences(agentDir).onUsageLimit, "auto-resume");
    const fixture = await loadPreferences();

    const handler = firstHandler(fixture, "before_agent_start");
    const result = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
    );
    assert.ok(result);
    const systemPrompt = result.systemPrompt;
    assert.ok(systemPrompt);
    assert.ok(systemPrompt.includes("Preferred response language: Korean"));
    assert.ok(!systemPrompt.includes("auto-resume"));
    assert.deepEqual(result.message, {
      customType: "choco-pi-agent-persona",
      content: renderPersonaAnnouncement(DEFAULT_PERSONA),
      display: false,
    });
  }),
);

test(
  "the root announces the configured or default persona as a hidden message",
  withAgentDir(async (agentDir) => {
    const fixture = await loadPreferences();
    const handler = firstHandler(fixture, "before_agent_start");

    const defaultResult = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
    );
    assert.ok(defaultResult?.message);
    assert.deepEqual(defaultResult.message, {
      customType: "choco-pi-agent-persona",
      content: renderPersonaAnnouncement(DEFAULT_PERSONA),
      display: false,
    });

    const configured = DEFAULT_PERSONA === "critical" ? "pessimistic" : "critical";
    writeSettings(agentDir, { agentPersona: configured });
    const configuredResult = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
    );
    assert.equal(configuredResult?.message?.content, renderPersonaAnnouncement(configured));

    writeSettings(agentDir, { agentPersona: "unset" });
    const unsetResult = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Root request", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
        promptContext(agentDir),
      ),
    );
    assert.equal(unsetResult?.message, undefined);
  }),
);

test(
  "an inherited preferences block does not suppress the persona message",
  withAgentDir(async (agentDir) => {
    const fixture = await loadPreferences();
    const handler = firstHandler(fixture, "before_agent_start");
    const systemPrompt = `${SYSTEM_PROMPT_WITH_PERSONAS}\n\n<choco_pi_agent_preferences>\nInherited\n</choco_pi_agent_preferences>`;

    const result = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Root request", systemPrompt },
        promptContext(agentDir),
      ),
    );
    assert.ok(result?.message);
    assert.equal(result.systemPrompt, undefined);
    assert.equal(result.message.content, renderPersonaAnnouncement(DEFAULT_PERSONA));
  }),
);

test(
  "leaf persona directives override agent frontmatter",
  withAgentDir(async (agentDir) => {
    const projectDir = path.join(agentDir, "project");
    const agentFile = path.join(projectDir, ".pi", "agents", "reviewer.md");
    mkdirSync(path.dirname(agentFile), { recursive: true });
    writeFileSync(agentFile, "---\npersona: critical\n---\n\nReview the change.\n");

    const fixture = await loadPreferences();
    const handler = firstHandler(fixture, "before_agent_start");
    const invoke = async (directive = "") =>
      asBeforeAgentStartResult(
        await handler(
          {
            messageType: "user",
            prompt: directive || "Review the change.",
            systemPrompt: `${SYSTEM_PROMPT_WITH_PERSONAS}\n\n<active_agent name="reviewer"/>`,
          },
          promptContext(projectDir),
        ),
      );

    assert.equal((await invoke())?.message?.content, renderPersonaAnnouncement("critical"));
    assert.equal((await invoke("Persona: unset"))?.message, undefined);
    assert.equal(
      (await invoke("Persona: pessimistic"))?.message?.content,
      renderPersonaAnnouncement("pessimistic"),
    );
  }),
);

test(
  "replace-mode prompts receive persona definitions exactly once",
  withAgentDir(async (agentDir) => {
    writeSettings(agentDir, { agentPersona: "unset" });
    const fixture = await loadPreferences();
    const handler = firstHandler(fixture, "before_agent_start");
    const replaceSystemPrompt = 'REPLACE BASE\n\n<active_agent name="reviewer"/>';

    const first = asBeforeAgentStartResult(
      await handler(
        { messageType: "user", prompt: "Review the change.", systemPrompt: replaceSystemPrompt },
        promptContext(agentDir),
      ),
    );
    assert.ok(first?.systemPrompt);
    assert.ok(
      first.systemPrompt.startsWith(`${replaceSystemPrompt}\n\n<choco_pi_agent_preferences>`),
    );
    assert.ok(first.systemPrompt.endsWith(appendPersonaDefinitions("")?.trimStart() ?? ""));
    assert.ok(first.systemPrompt.includes("## Agent persona"));
    assert.equal(first.systemPrompt.split("## Agent persona").length - 1, 1);

    assert.equal(
      await handler(
        { messageType: "user", prompt: "Review the change.", systemPrompt: first.systemPrompt },
        promptContext(agentDir),
      ),
      undefined,
    );
  }),
);

function languageHandler(fixture: LoadedFixtureExtension): LoadedHandler {
  const handlers = fixture.handlers("before_agent_start");
  assert.equal(handlers.length, 2, "persona and language reminders need separate handlers");
  const handler = handlers[1];
  return handler;
}

test(
  "a configured language adds one stable hidden reminder per run, user or extension-triggered",
  withAgentDir(async (agentDir) => {
    writeSettings(agentDir, { agentLanguage: "English" });
    const fixture = await loadPreferences();
    const reminder = languageHandler(fixture);
    const expected = {
      message: {
        customType: LANGUAGE_MESSAGE_TYPE,
        content: renderLanguageReminder("English"),
        display: false,
      },
    };
    assert.equal(LANGUAGE_MESSAGE_TYPE, "choco-pi-agent-language");

    const first = await reminder(
      { messageType: "user", prompt: "첫 번째 요청", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
      promptContext(agentDir),
    );
    const second = await reminder(
      { messageType: "user", prompt: "Another request", systemPrompt: "changed prompt" },
      promptContext(agentDir),
    );
    const custom = await reminder(
      { messageType: "custom", systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS },
      promptContext(agentDir),
    );
    assert.deepEqual(first, expected);
    assert.deepEqual(second, expected, "the reminder must be byte-identical across turns");
    assert.deepEqual(custom, expected, "extension-triggered runs also reply to the user");

    const persona = firstHandler(fixture, "before_agent_start");
    assert.deepEqual(
      asBeforeAgentStartResult(
        await persona(
          {
            messageType: "user",
            prompt: "Root request",
            systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS,
          },
          promptContext(agentDir),
        ),
      )?.message,
      {
        customType: "choco-pi-agent-persona",
        content: renderPersonaAnnouncement(DEFAULT_PERSONA),
        display: false,
      },
      "the persona message is unchanged",
    );
  }),
);

test(
  "no configured language or an unreadable settings file adds no language reminder",
  withAgentDir(async (agentDir) => {
    const fixture = await loadPreferences();
    const reminder = languageHandler(fixture);
    const event = {
      messageType: "user",
      prompt: "Root request",
      systemPrompt: SYSTEM_PROMPT_WITH_PERSONAS,
    };

    assert.equal(await reminder(event, promptContext(agentDir)), undefined);
    writeSettings(agentDir, { agentLanguage: "" });
    assert.equal(await reminder(event, promptContext(agentDir)), undefined);
    writeFileSync(path.join(agentDir, "settings.json"), "{ not json");
    assert.equal(await reminder(event, promptContext(agentDir)), undefined);
  }),
);
