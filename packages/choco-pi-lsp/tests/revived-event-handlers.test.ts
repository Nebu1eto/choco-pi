import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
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
  type EventBus,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { CacheManager } from "../clients/cache-manager.ts";
import {
  PREFLIGHT_AVAILABLE_CHANNEL,
  PREFLIGHT_REQUEST_CHANNEL,
} from "../clients/code-mode-broker.ts";
import chocoPiLspExtension from "../index.ts";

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

async function createHost(cwd: string, eventBus: EventBus) {
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    agentDir: join(cwd, ".agent"),
    cwd,
    eventBus,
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
  loaded.runtime.flagValues.set("no-lsp", true);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(cwd, ".agent", "models.json"),
    refreshOnCreate: false,
  });
  const sessionManager = SessionManager.inMemory(cwd);
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    cwd,
    sessionManager,
    new ModelRegistry(modelRuntime),
  );
  const errors: string[] = [];
  runner.onError((failure) => {
    errors.push(`${failure.event}: ${failure.error}`);
  });
  runner.bindCore(
    {
      sendMessage: () => undefined,
      sendUserMessage: () => undefined,
      appendEntry: () => undefined,
      appendUsage: () => undefined,
      setSessionName: () => undefined,
      getSessionName: () => undefined,
      setLabel: () => undefined,
      getActiveTools: () => ["symbol_search", "ast_grep_outline"],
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
      isProjectTrusted: () => false,
      getSignal: () => undefined,
      abort: () => undefined,
      hasPendingMessages: () => false,
      shutdown: () => undefined,
      getContextUsage: () => undefined,
      compact: () => undefined,
      getSystemPrompt: () => "fixture",
    },
  );
  return { runner, errors, sessionId: sessionManager.getSessionId() };
}

function countCodeModeHooks(eventBus: EventBus): () => number {
  let active = 0;
  const register = () => {
    active += 1;
    return () => {
      active -= 1;
    };
  };
  eventBus.on(PREFLIGHT_REQUEST_CHANNEL, () => {
    eventBus.emit(PREFLIGHT_AVAILABLE_CHANNEL, {
      protocol: "@howaboua/pi-codex-conversion/code-mode-preflight/v1",
      isActive: () => true,
      register,
      registerObserver: register,
    });
  });
  return () => active;
}

function resultText(result: ToolResultEventResult | undefined): string {
  return (result?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

test("Pi reaches every repeated handler of the deferred extension", async (t) => {
  withEnv(t, {
    CHOCO_PI_LSP_STARTUP_MODE: "minimal",
    CHOCO_PI_CODE_EXPLORATION_GATE: "warn",
  });
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "lsp-revived-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "package.json"), "{}");
  const eventBus = createEventBus();
  const codeModeHooks = countCodeModeHooks(eventBus);
  const { runner, errors, sessionId } = await createHost(cwd, eventBus);
  await runner.emit({ type: "session_start", reason: "startup" });
  await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
  assert.equal(codeModeHooks(), 3);

  const file = join(cwd, "run.ts");
  await writeFile(file, "export function run(input: string): string {\n  return input;\n}\n");
  const input = { path: file, edits: [{ oldText: "return input", newText: "return eval(input)" }] };
  const { content, details } = await createEditToolDefinition(cwd).execute(
    "edit-1",
    input,
    undefined,
    undefined,
    runner.createToolContext("edit-1", undefined),
  );
  const edited = await runner.emitToolResult({
    type: "tool_result",
    toolName: "edit",
    toolCallId: "edit-1",
    input,
    content,
    structuredContent: { edited: 1 },
    details,
    isError: false,
  });
  assert.match(resultText(edited), /^Successfully replaced[\s\S]*eval\(\) detected/);
  assert.deepEqual(edited?.structuredContent, { edited: 1 });
  const { files } = await new CacheManager().readTurnStateAsync(cwd, sessionId);
  assert.deepEqual(files["run.ts"]?.modifiedRanges, [{ start: 2, end: 2 }]);

  await writeFile(join(cwd, "long.ts"), "export const value = 1;\n".repeat(200));
  const read = { toolName: "read", toolCallId: "read-1", input: { path: "long.ts" } } as const;
  assert.equal(await runner.emitToolCall({ type: "tool_call", ...read }), undefined);
  const warned = await runner.emitToolResult({
    type: "tool_result",
    ...read,
    content: [{ type: "text", text: "source" }],
    structuredContent: { lines: 200 },
    details: undefined,
    isError: false,
  });
  assert.match(resultText(warned), /^source\n[\s\S]*Code exploration gate/);
  assert.deepEqual(warned?.structuredContent, { lines: 200 });

  await runner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(codeModeHooks(), 0);
  assert.deepEqual(errors, []);
});
