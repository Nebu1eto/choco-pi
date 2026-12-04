import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { agentSettingsPath } from "@choco-pi/shared/agent-settings";
import {
  type ExtensionCommandContext,
  type ExtensionContext,
  getAgentDir,
  type RegisteredCommand,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

import { personalAgentsDir } from "../src/agent-file-toggle.ts";
import subagentsExtension from "../src/index.ts";
import { loadExtension } from "./fixtures/load-extension.ts";
import { cleanupProviders, createUsageLimitEnv } from "./usage-limit-fixture.ts";

type Pick = (options: string[]) => string | undefined;

interface DialogStep {
  title: string;
  pick: Pick;
}

interface MenuHarness {
  run(steps: DialogStep[]): Promise<void>;
  shutdown(): Promise<void>;
  prompts: string[][];
  notices: string[];
}

function startingWith(prefix: string): Pick {
  return (options) => options.find((option) => option.startsWith(prefix));
}

function containing(fragment: string): Pick {
  return (options) => options.find((option) => option.includes(fragment));
}

function answer(value: string | undefined): Pick {
  return () => value;
}

function unused(): never {
  throw new Error("the agents menu does not use this command-context method");
}

function commandContext(base: ExtensionContext): ExtensionCommandContext {
  return {
    ...base,
    mode: "rpc",
    getSystemPromptOptions: unused,
    waitForIdle: unused,
    newSession: unused,
    fork: unused,
    navigateTree: unused,
    switchSession: unused,
    reload: unused,
  };
}

async function menuHarness(t: TestContext): Promise<MenuHarness> {
  const env = await createUsageLimitEnv();
  t.after(() => {
    env.dispose();
    cleanupProviders();
  });
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-agents-menu-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  const loaded = await loadExtension(subagentsExtension, {
    registerCommand: (name, options) => {
      commands.set(name, options);
    },
    registerMessageRenderer: () => undefined,
    appendEntry: () => undefined,
    sendMessage: () => undefined,
    getSettings: () => ({}),
  });
  const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
  const ctx = commandContext({ ...env.context({ sessionManager }), hasUI: false });
  const start = loaded.handlers.get("session_start");
  assert.ok(start);
  await start({ type: "session_start", reason: "startup" }, ctx);
  const shutdown = async (): Promise<void> => {
    await loaded.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
  };
  t.after(shutdown);

  const prompts: string[][] = [];
  const notices: string[] = [];
  let script: DialogStep[] = [];
  const next = (title: string, options: string[]): string | undefined => {
    prompts.push([title, ...options]);
    const step = script.shift();
    assert.ok(step, `unexpected dialog "${title}"`);
    assert.equal(title, step.title);
    return step.pick(options);
  };
  const ui = ctx.ui;
  t.mock.method(ui, "select", (title: string, options: string[]) =>
    Promise.resolve(next(title, options)),
  );
  t.mock.method(ui, "input", (title: string) => Promise.resolve(next(title, [])));
  t.mock.method(ui, "editor", (title: string) => Promise.resolve(next(title, [])));
  t.mock.method(ui, "confirm", (title: string) => Promise.resolve(next(title, []) === "yes"));
  t.mock.method(ui, "notify", (message: string) => {
    notices.push(message);
  });
  const agents = commands.get("agents");
  assert.ok(agents);
  return {
    prompts,
    notices,
    shutdown,
    async run(steps) {
      script = [...steps];
      await agents.handler("", ctx);
      assert.deepEqual(script, [], "every scripted dialog was shown");
    },
  };
}

test("the agents menu lists its sections and offers eject for a default agent", async (t) => {
  const menu = await menuHarness(t);
  await menu.run([
    { title: "Agents", pick: startingWith("Agent types (") },
    { title: "Agent types", pick: containing(" general-purpose · ") },
    { title: "general-purpose", pick: answer("Back") },
    { title: "Agent types", pick: answer(undefined) },
  ]);
  const [main, , detail] = menu.prompts;
  assert.ok(main);
  assert.equal(
    main.some((option) => option.startsWith("Running agents (")),
    false,
  );
  assert.deepEqual(main.slice(-2), ["Create new agent", "Settings"]);
  assert.deepEqual(detail, ["general-purpose", "Eject (export as .md)", "Disable", "Back"]);
});

test("the agents menu disables a default agent with a stub and enables it again", async (t) => {
  const menu = await menuHarness(t);
  const stub = join(personalAgentsDir(), "general-purpose.md");
  await menu.run([
    { title: "Agents", pick: startingWith("Agent types (") },
    { title: "Agent types", pick: containing(" general-purpose · ") },
    { title: "general-purpose", pick: answer("Disable") },
    { title: "Choose location", pick: startingWith("Personal (") },
    { title: "Agent types", pick: answer(undefined) },
  ]);
  assert.equal(await readFile(stub, "utf-8"), "---\nenabled: false\n---\n");
  assert.ok(menu.notices.includes(`Disabled general-purpose (${stub})`), menu.notices.join("\n"));

  await menu.run([
    { title: "Agents", pick: startingWith("Agent types (") },
    { title: "Agent types", pick: containing(" general-purpose · ") },
    { title: "general-purpose", pick: answer("Enable") },
    { title: "Agent types", pick: answer(undefined) },
  ]);
  assert.deepEqual(menu.prompts.at(-2), ["general-purpose", "Enable", "Edit", "Delete", "Back"]);
  assert.ok(
    menu.notices.includes(`Enabled general-purpose (removed ${stub})`),
    menu.notices.join("\n"),
  );
});

test("the manual create wizard writes the chosen tools, model, and prompt", async (t) => {
  const menu = await menuHarness(t);
  const target = join(personalAgentsDir(), "probe-agent.md");
  t.after(() => rm(target, { force: true }));
  await menu.run([
    { title: "Agents", pick: answer("Create new agent") },
    { title: "Choose location", pick: startingWith("Personal (") },
    { title: "Creation method", pick: answer("Manual configuration") },
    { title: "Agent name (filename, no spaces)", pick: answer("probe-agent") },
    { title: "Description (one line)", pick: answer("Probe agent") },
    { title: "Tools", pick: startingWith("read-only") },
    { title: "Model", pick: answer("custom...") },
    { title: "Model (provider/modelId)", pick: answer("openai/gpt-5.6-sol") },
    { title: "Thinking level", pick: answer("high") },
    { title: "System prompt", pick: answer("Be brief.") },
  ]);
  const written = await readFile(target, "utf-8");
  assert.match(written, /^description: "?Probe agent"?$/m);
  assert.match(written, /^tools: read, bash, find, ls$/m);
  assert.match(written, /^model: "openai\/gpt-5\.6-sol"$/m);
  assert.match(written, /^thinking: high$/m);
  assert.match(written, /Be brief\.\n?$/);
  assert.ok(menu.notices.includes(`Created ${target}`), menu.notices.join("\n"));
});

test("a settings dialog answered after the session ends changes nothing", async (t) => {
  const menu = await menuHarness(t);
  let ended: Promise<void> | undefined;
  await menu.run([
    { title: "Agents", pick: answer("Settings") },
    { title: "Subagent settings", pick: containing("Max concurrency:") },
    {
      title: "Max concurrency (0 = unlimited)",
      pick: () => {
        ended = menu.shutdown();
        return "3";
      },
    },
  ]);
  await ended;
  await delay(50);
  const settings = await readFile(agentSettingsPath(getAgentDir()), "utf-8").catch(() => "{}");
  assert.doesNotMatch(settings, /maxConcurrent/);
  assert.equal(
    menu.notices.some((notice) => notice.includes("Max concurrency set to 3")),
    false,
  );
});
