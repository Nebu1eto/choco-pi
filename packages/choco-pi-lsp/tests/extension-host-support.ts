import assert from "node:assert/strict";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type EventBus,
} from "@earendil-works/pi-coding-agent";
import chocoPiLspExtension from "../index.ts";

export function withEnv(t: TestContext, env: Record<string, string>): void {
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export async function createHost(cwd: string, eventBus: EventBus) {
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
