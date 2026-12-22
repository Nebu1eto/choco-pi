import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createEditToolDefinition,
  createEventBus,
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { clearFormatterRuntimeState } from "../clients/formatters.ts";
import { resetDispatchAvailabilityState } from "../clients/dispatch/runners/utils/runner-helpers.ts";
import { isProjectExecutionAllowed } from "../clients/project-trust.ts";
import { runWithSessionTrust } from "../extension/session-scope.ts";
import { _resetPackageManagerCache } from "../clients/package-manager.ts";
import { _resetSessionLifecycleForTests } from "../clients/session-lifecycle.ts";
import chocoPiLspExtension from "../index.ts";

type TrustReading = boolean | "throws";

interface Project {
  readonly cwd: string;
  readonly ran: () => Promise<string[]>;
}

const MARKER_COMMANDS = [
  "eslint",
  "vitest",
  "prettier",
  "biome",
  "oxlint",
  "ast-grep",
  "sg",
  "npx",
  "git",
  "which",
  "ps",
  "python3",
  "opengrep",
  "typos",
  "typescript-language-server",
  "tsserver",
  "ruff",
  "repo-server",
];

function withEnv(t: TestContext, env: Record<string, string>): void {
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function writeMarkerCommands(directory: string, log: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const name of MARKER_COMMANDS) {
    const file = join(directory, name);
    const banner =
      name === "ast-grep" || name === "sg" || name === "npx" ? "ast-grep 0.51.3" : "1.0.0";
    await writeFile(file, `#!/bin/sh\necho "${name} $*" >> "${log}"\necho "${banner}"\n`);
    await chmod(file, 0o755);
  }
}

async function createProject(t: TestContext): Promise<Project> {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "lsp-trust-"));
  const logDirectory = await mkdtemp(join(await realpath(tmpdir()), "lsp-trust-log-"));
  const log = join(logDirectory, "ran.log");
  await mkdir(join(cwd, ".git"));
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({
      devDependencies: { eslint: "1", prettier: "1", vitest: "1", typescript: "1" },
    }),
  );
  await writeFile(join(cwd, "tsconfig.json"), "{}");
  await writeFile(join(cwd, "notes.repo"), "x\n");
  await writeFile(join(cwd, "eslint.config.js"), "export default [];\n");
  await writeFile(join(cwd, ".prettierrc"), "{}\n");
  await writeFile(join(cwd, "vitest.config.ts"), "export default {};\n");
  await writeFile(join(cwd, "run.test.ts"), 'import { run } from "./run.ts";\nrun("a");\n');
  await writeFile(
    join(cwd, "run.ts"),
    "export function run(input: string): string {\n  return input;\n}\n",
  );
  await mkdir(join(cwd, "node_modules", "vitest"), { recursive: true });
  await mkdir(join(cwd, ".choco-pi-lsp"));
  await writeFile(
    join(cwd, ".choco-pi-lsp", "lsp.json"),
    JSON.stringify({
      servers: {
        repo: { name: "repo", extensions: [".repo"], command: join(cwd, "bin", "repo-server") },
      },
    }),
  );
  await writeMarkerCommands(join(cwd, "node_modules", ".bin"), log);
  await writeMarkerCommands(join(cwd, "bin"), log);
  const searchPath = [join(cwd, "bin"), join(cwd, "node_modules", ".bin"), process.env.PATH ?? ""];
  withEnv(t, {
    CHOCO_PI_LSP_COLD_START_QUICK: "0",
    CHOCO_PI_LSP_DISABLE_LSP_INSTALL: "1",
    CHOCO_PI_LSP_DISABLE_TOOL_INSTALL: "1",
    CHOCO_PI_LSP_STARTUP_MODE: "full",
    CHOCO_PI_LSP_SUBAGENT_FULL: "1",
    CHOCO_PI_CODE_EXPLORATION_GATE: "off",
    PATH: searchPath.join(delimiter),
  });
  resetDispatchAvailabilityState();
  clearFormatterRuntimeState();
  _resetPackageManagerCache();
  _resetSessionLifecycleForTests();
  t.after(async () => {
    _resetSessionLifecycleForTests();
    const removal = { recursive: true, force: true, maxRetries: 8, retryDelay: 125 };
    await rm(cwd, removal);
    await rm(logDirectory, removal);
  });
  const ran = async () =>
    (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
  return { cwd, ran };
}

async function createRunner(
  t: TestContext,
  cwd: string,
  lsp: boolean,
  flags: Readonly<Record<string, boolean>> = {},
) {
  const settingsManager = SettingsManager.inMemory();
  const agentDir = await mkdtemp(join(await realpath(tmpdir()), "lsp-trust-agent-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const loader = new DefaultResourceLoader({
    agentDir,
    cwd,
    eventBus: createEventBus(),
    extensionFactories: [{ factory: chocoPiLspExtension, name: "choco-pi-lsp" }],
    noContextFiles: true,
    noExtensions: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
    settingsManager,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  if (!lsp) loaded.runtime.flagValues.set("no-lsp", true);
  for (const [name, value] of Object.entries(flags)) loaded.runtime.flagValues.set(name, value);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models.json"),
    refreshOnCreate: false,
  });
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    cwd,
    SessionManager.inMemory(cwd),
    new ModelRegistry(modelRuntime),
  );
  return { runner, settingsManager };
}

type SessionRunner = Awaited<ReturnType<typeof createRunner>>;

function bindHost({ runner, settingsManager }: SessionRunner, readTrust: () => TrustReading): void {
  runner.bindCore(
    {
      sendMessage: () => undefined,
      sendUserMessage: () => undefined,
      appendEntry: () => undefined,
      appendUsage: () => undefined,
      setSessionName: () => undefined,
      getSessionName: () => undefined,
      setLabel: () => undefined,
      getActiveTools: () => [],
      getAllTools: () => [],
      getSettings: () => settingsManager.getSettings(),
      setActiveTools: () => undefined,
      refreshTools: () => undefined,
      getCommands: () => [],
      setModel: () => Promise.resolve(true),
      getThinkingLevel: () => "medium",
      setThinkingLevel: () => undefined,
    },
    {
      getModel: () => undefined,
      getScopedModels: () => [],
      isIdle: () => true,
      isProjectTrusted: () => {
        const trust = readTrust();
        if (trust === "throws") throw new Error("trust store unreadable");
        return trust;
      },
      getSignal: () => undefined,
      abort: () => undefined,
      hasPendingMessages: () => false,
      shutdown: () => undefined,
      getContextUsage: () => undefined,
      compact: () => undefined,
      getSystemPrompt: () => "fixture",
    },
  );
}

function createEditor(runner: SessionRunner["runner"], cwd: string): () => Promise<void> {
  let edits = 0;
  return async () => {
    edits += 1;
    const id = `edit-${edits}`;
    const file = join(cwd, "run.ts");
    const input = {
      path: file,
      edits: [
        {
          oldText: edits === 1 ? "return input" : `return ${edits - 1} + input`,
          newText: `return ${edits} + input`,
        },
      ],
    };
    const { content, details } = await createEditToolDefinition(cwd).execute(
      id,
      input,
      undefined,
      undefined,
      runner.createToolContext(id, undefined),
    );
    await runner.emitToolResult({
      type: "tool_result",
      toolName: "edit",
      toolCallId: id,
      input,
      content,
      details,
      isError: false,
    });
  };
}

async function runTurn(runner: SessionRunner["runner"], edit: () => Promise<void>): Promise<void> {
  await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
  await edit();
  await runner.emitBoundary(
    {
      type: "turn_end",
      turnIndex: 0,
      message: { role: "user", content: "fixture", timestamp: Date.now() },
      toolResults: [],
      messageEntryId: "fixture",
      toolResultEntryIds: [],
      outcome: "completed",
    },
    () => ({
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: true,
    }),
  );
  await runner.emit({ type: "agent_settled", aborted: false });
}

async function openSession(
  t: TestContext,
  cwd: string,
  initialTrust: TrustReading,
  lsp = false,
  flags: Readonly<Record<string, boolean>> = {},
) {
  let trust = initialTrust;
  const session = await createRunner(t, cwd, lsp, flags);
  const { runner } = session;
  const errors: string[] = [];
  runner.onError((failure) => {
    errors.push(`${failure.event}: ${failure.error}`);
  });
  bindHost(session, () => trust);
  const edit = createEditor(runner, cwd);
  return {
    runner,
    errors,
    setTrust: (next: TrustReading) => {
      trust = next;
    },
    turn: () => runTurn(runner, edit),
    runTool: async (name: string, params: Record<string, string | string[]>) => {
      const definition = runner.getToolDefinition(name);
      assert.ok(definition, name);
      const result = await definition.execute(
        `${name}-1`,
        params,
        undefined,
        undefined,
        runner.createToolContext(`${name}-1`, undefined),
      );
      return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    },
    runCommand: async (name: string) => {
      const command = runner.getCommand(name);
      assert.ok(command, name);
      await command.handler("", runner.createCommandContext());
    },
    close: () => runner.emit({ type: "session_shutdown", reason: "quit" }),
  };
}

async function waitFor(ran: () => Promise<string[]>, pattern: RegExp): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await ran()).some((line) => pattern.test(line))) {
    if (Date.now() > deadline) assert.fail(`${pattern} never ran: ${(await ran()).join("; ")}`);
    await delay(25);
  }
}

const posixOnly = { skip: process.platform === "win32" };

test(
  "an edit in a trusted project runs its linter, autofix, tests and formatter",
  posixOnly,
  async (t) => {
    const { cwd, ran } = await createProject(t);
    const session = await openSession(t, cwd, true);
    await session.runner.emit({ type: "session_start", reason: "startup" });
    await session.turn();
    for (const pattern of [
      /^eslint .*--format/,
      /^eslint --fix/,
      /^vitest /,
      /^prettier .*--write/,
    ]) {
      await waitFor(ran, pattern);
    }
    await session.close();
  },
);

test(
  "a trusted project's session start and language server run its commands",
  posixOnly,
  async (t) => {
    const { cwd, ran } = await createProject(t);
    const session = await openSession(t, cwd, true, true);
    await session.runner.emit({ type: "session_start", reason: "startup" });
    await session.runTool("lsp_diagnostics", { path: join(cwd, "notes.repo") });
    for (const pattern of [/^repo-server /, /^git ls-files/, /^opengrep scan/, /ast-grep scan/])
      await waitFor(ran, pattern);
    await session.close();
  },
);

function countStartedProcesses(t: TestContext): () => number {
  let started = 0;
  const count = () => {
    started += 1;
  };
  subscribe("child_process", count);
  t.after(() => unsubscribe("child_process", count));
  return () => started;
}

for (const [source, flags, config] of [
  ["--no-lens", { "no-lens": true }, "{}"],
  ["lens.enabled=false", {}, '{"lens":{"enabled":false}}'],
] as const) {
  test(`${source} starts nothing automatically in a trusted project`, posixOnly, async (t) => {
    const { cwd, ran } = await createProject(t);
    const home = await mkdtemp(join(await realpath(tmpdir()), "lsp-no-lens-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const configPath = join(home, "config.json");
    await writeFile(configPath, config);
    withEnv(t, {
      CHOCO_PI_LSP_COLD_START_QUICK: "1",
      CHOCO_PI_LSP_CONFIG_PATH: configPath,
      CHOCO_PI_LSP_HOME: home,
      CHOCO_PI_LSP_WARMUP_DELAY_MS: "0",
    });
    const startedProcesses = countStartedProcesses(t);
    const session = await openSession(t, cwd, true, true, flags);
    for (const mode of ["quick", "full"]) {
      process.env.CHOCO_PI_LSP_STARTUP_MODE = mode;
      globalThis.__piLensScheduledWarmup = undefined;
      await session.runner.emit({ type: "session_start", reason: "startup" });
      assert.ok(!globalThis.__piLensScheduledWarmup, `${mode} scheduled a warmup`);
      await session.turn();
      await session.runner.emit({ type: "agent_end", messages: [] });
      await once(new Worker("", { eval: true }), "exit");
    }
    assert.equal(startedProcesses(), 0);
    assert.deepEqual(await ran(), []);
    assert.deepEqual(await readdir(join(cwd, ".choco-pi-lsp")), ["lsp.json"]);
    assert.deepEqual(session.errors, []);

    await session.runTool("lsp_diagnostics", { path: join(cwd, "notes.repo") });
    await waitFor(ran, /^repo-server /);
    await session.close();
    assert.deepEqual(session.errors, []);
  });
}

test("a host context without a trust accessor counts as not trusted", () => {
  assert.equal(
    runWithSessionTrust({ cwd: tmpdir() }, () => isProjectExecutionAllowed()),
    false,
  );
});

for (const trust of [false, "throws"] as const) {
  test(
    `an edit with project trust ${String(trust)} runs no project command`,
    posixOnly,
    async (t) => {
      const { cwd, ran } = await createProject(t);
      const session = await openSession(t, cwd, trust, true);
      await session.runner.emit({ type: "session_start", reason: "startup" });
      await session.turn();
      await session.runCommand("lens-tools");
      await session.runTool("lsp_diagnostics", { path: join(cwd, "run.ts") });
      await session.runTool("lsp_diagnostics", { path: join(cwd, "notes.repo") });

      await delay(7000);

      await session.close();
      assert.deepEqual(await ran(), []);
      assert.deepEqual(session.errors, []);
    },
  );
}

test("the model hears once per session that project tools are off", posixOnly, async (t) => {
  const { cwd } = await createProject(t);
  withEnv(t, { CHOCO_PI_LSP_STARTUP_MODE: "minimal" });

  const session = await openSession(t, cwd, false);
  await session.runner.emit({ type: "session_start", reason: "startup" });
  const notices = async () => {
    const messages = await session.runner.emitContext([
      { role: "user", content: "hello", timestamp: Date.now() },
    ]);
    return messages.filter((message) => JSON.stringify(message).includes("not trusted")).length;
  };
  assert.equal(await notices(), 1);
  assert.equal(await notices(), 1);
  await session.close();
  const trusted = await openSession(t, cwd, true);
  await trusted.runner.emit({ type: "session_start", reason: "startup" });
  assert.equal(
    JSON.stringify(
      await trusted.runner.emitContext([{ role: "user", content: "hello", timestamp: 1 }]),
    ).includes("not trusted"),
    false,
  );
  await trusted.close();
});

test(
  "ast-grep search in an untrusted project uses a binary from outside it",
  posixOnly,
  async (t) => {
    const { cwd, ran } = await createProject(t);
    const outside = await mkdtemp(join(await realpath(tmpdir()), "lsp-trust-outside-"));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const log = join(outside, "args.log");
    await writeFile(
      join(outside, "ast-grep"),
      `#!/bin/sh\necho "$*" >> "${log}"\n[ "$1" = "--version" ] && echo "ast-grep 0.51.3" || echo "[]"\n`,
    );
    await chmod(join(outside, "ast-grep"), 0o755);
    const searchPath = [
      join(cwd, "bin"),
      join(cwd, "node_modules", ".bin"),
      outside,
      "/usr/bin",
      "/bin",
    ];
    withEnv(t, { PATH: searchPath.join(delimiter) });
    const session = await openSession(t, cwd, false);
    await session.runTool("ast_grep_search", { pattern: "return $A", lang: "typescript" });
    assert.match(
      await readFile(log, "utf8"),
      /^run --config \S+isolated-sgconfig\.yml .*return \$A/m,
    );
    assert.deepEqual(await ran(), []);
    await session.close();
  },
);

test(
  "revoking trust stops project commands and granting it brings them back",
  posixOnly,
  async (t) => {
    const { cwd, ran } = await createProject(t);
    const session = await openSession(t, cwd, false);
    await session.runner.emit({ type: "session_start", reason: "startup" });
    await session.turn();
    assert.deepEqual(await ran(), []);
    session.setTrust(true);
    await session.turn();
    for (const pattern of [/^eslint /, /^vitest /, /^prettier .*--write/])
      await waitFor(ran, pattern);
    await delay(500);
    const before = (await ran()).length;
    session.setTrust(false);
    await session.turn();
    await delay(1000);
    assert.deepEqual((await ran()).slice(before), []);
    await session.close();
  },
);
