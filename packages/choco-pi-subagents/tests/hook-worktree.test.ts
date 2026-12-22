import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import chocoPiHooks from "../../choco-pi-hooks/src/extension.ts";
import subagentsExtension from "../src/index.ts";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.ts";
import { toolContext } from "./fixtures/tool-context.ts";
import { createUsageLimitEnv } from "./usage-limit-fixture.ts";

const run = promisify(execFile);
const PROVIDER = "faux-hook-worktree";
const OLD_FIELD = "__choco_hook_worktree_path";
const HANDOVER_SLOT = Symbol.for("choco-pi-hooks:agent-worktrees");
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "CHOCO_PI_HOME", "CHOCO_PI_STANDALONE"] as const;

interface Folders {
  repo: string;
  agentDir: string;
  named: string;
  made: string;
}

async function folders(t: TestContext): Promise<Folders> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-hook-worktree-")));
  const previous = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const created = {
    repo: join(root, "repo"),
    agentDir: join(root, "agent"),
    named: join(root, "named"),
    made: join(root, "made"),
  };
  const home = join(root, "home");
  await Promise.all([home, ...Object.values(created)].map((directory) => mkdir(directory)));
  delete process.env.CHOCO_PI_HOME;
  delete process.env.CHOCO_PI_STANDALONE;
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = created.agentDir;
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  await run("git", ["init", "-q"], { cwd: created.repo });
  await run(
    "git",
    [...identity, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init"],
    { cwd: created.repo },
  );
  return created;
}

async function fauxModelRuntime(): Promise<ModelRuntime> {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(PROVIDER, () => Promise.resolve({ type: "api_key", key: "inert" }));
  return ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
}

async function childDirectory(
  t: TestContext,
  { repo, agentDir, named }: Folders,
  extensions: ExtensionFactory[],
): Promise<string | undefined> {
  const faux = createFauxCore({
    provider: PROVIDER,
    api: `${PROVIDER}-api`,
    models: [{ id: "m" }],
  });
  const modelRuntime = await fauxModelRuntime();
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({
    cwd: repo,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        pi.registerProvider(PROVIDER, {
          baseUrl: "http://127.0.0.1.invalid",
          apiKey: "inert",
          api: faux.api,
          authHeader: false,
          models: faux.models.map((model) => ({ ...model, name: model.id })),
          streamSimple: faux.streamSimple,
        });
      },
      ...extensions,
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: repo,
    agentDir,
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(repo),
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({});
  const model = modelRuntime.getModel(PROVIDER, "m");
  assert.ok(model);
  await session.setModel(model);
  let directory: string | undefined;
  const call = fauxToolCall("Agent", {
    prompt: "probe",
    description: "probe",
    subagent_type: "general-purpose",
    model: `${PROVIDER}/m`,
    thinking: "off",
    isolation: "worktree",
    run_in_background: false,
    [OLD_FIELD]: named,
  });
  faux.setResponses([
    fauxAssistantMessage([call], { stopReason: "toolUse" }),
    (context) => {
      directory = /working directory: (.+)/i.exec(
        JSON.stringify(context).replaceAll("\\n", "\n"),
      )?.[1];
      return fauxAssistantMessage([fauxText("done")]);
    },
    fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.prompt("start the agent");
  return directory;
}

test("without the hooks package a caller cannot choose the agent's directory", async (t) => {
  const places = await folders(t);
  const directory = await childDirectory(t, places, [subagentsExtension]);
  assert.match(directory ?? "", /pi-agent-/, "the agent runs in a Git worktree of its own");
});

for (const order of ["first", "last"])
  test(`an agent runs in the worktree its hook made, with the hooks package loaded ${order}`, async (t) => {
    const places = await folders(t);
    const command = `echo '${places.made}'`;
    const hooks = { WorktreeCreate: [{ hooks: [{ type: "command", command }] }] };
    await writeFile(join(places.agentDir, "settings.json"), JSON.stringify({ hooks }));
    const extensions = [chocoPiHooks, subagentsExtension];
    const directory = await childDirectory(
      t,
      places,
      order === "first" ? extensions : extensions.reverse(),
    );
    assert.equal(directory, places.made);
  });

test("a nested agent takes the handed-over worktree of its own call once", async (t) => {
  const env = await createUsageLimitEnv(["anthropic"]);
  t.after(() => {
    env.dispose();
  });
  const used: Array<string | undefined> = [];
  const manager: NestedAgentManager = {
    spawn: (_pi, _ctx, _type, _prompt, options) => {
      used.push(options.hookWorktreePath);
      return "child";
    },
    spawnAndWait: () => assert.fail("unexpected spawn and wait"),
    getRecord: () => undefined,
    listAgents: () => [],
    getActiveCount: () => 1,
    getScheduledActiveCount: () => 1,
    getMaxConcurrent: () => 4,
    abort: () => false,
    resume: () => Promise.resolve(undefined),
  };
  const cwd = "/tmp/choco-pi-nested-worktree-test";
  const [agentTool] = await createNestedSubagentTools({
    manager,
    pi: env.pi,
    parentAgentId: "parent",
    depth: 1,
    maxSubagentDepth: 3,
    allowedSubagents: "all",
    configCwd: cwd,
  });
  const ctx = toolContext(env.context({ cwd, model: undefined }));
  const params = {
    prompt: "do work",
    description: "child work",
    subagent_type: "general-purpose",
    model: "anthropic/claude-opus-4-5",
    thinking: "low" as const,
    isolation: "worktree" as const,
    run_in_background: true,
    [OLD_FIELD]: "/named",
  };
  const start = (id: string) => agentTool.execute(id, params, undefined, undefined, ctx);
  await start("call");
  const calls = new Map([["call", "/made"]]);
  Object.defineProperty(globalThis, HANDOVER_SLOT, {
    configurable: true,
    value: new Map([
      [ctx.sessionManager.getSessionId(), calls],
      ["another session", new Map([["other", "/foreign"]])],
    ]),
  });
  t.after(() => Reflect.deleteProperty(globalThis, HANDOVER_SLOT));
  await start("other");
  await start("call");
  await start("call");
  assert.deepEqual(used, [undefined, undefined, "/made", undefined]);
});
