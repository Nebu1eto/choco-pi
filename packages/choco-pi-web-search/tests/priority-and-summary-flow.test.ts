import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionActions,
  type ExtensionContextActions,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  getSearchScope,
  registerSearchAdapter,
  SearchError,
  type SearchAdapter,
} from "../index.ts";
import { settle } from "./test-support.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousOpenAIKey = process.env.OPENAI_API_KEY;
const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-priority-summary-flow-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.OPENAI_API_KEY;

await writeFile(
  join(agentDir, "settings.json"),
  JSON.stringify({
    chocoPi: {
      webSearch: {
        priority: ["google/gemini-3.5-pro", "xai/grok-4.3", "brave"],
        attemptTimeoutMs: 5_000,
      },
    },
  }),
  "utf8",
);

const { default: unifiedWebSearch } = await import("../extension.ts");
const { saveConfig } = await import("../extension-config.ts");
const { sessionScope } = await import("../session-scope.ts");
const { getResult } = await import("../storage.ts");

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = previousOpenAIKey;
  await rm(agentDir, { recursive: true, force: true });
});

function conversationModel(): Model<Api> {
  return {
    id: "fixture-model",
    name: "Fixture Model",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 8_192,
  };
}

interface FlowProbe {
  calls: string[];
  inFlight: number;
  maxInFlight: number;
}

function failingTargetAdapter(
  probe: FlowProbe,
  family: "google" | "xai",
  transport: string,
  failure: () => SearchError,
): SearchAdapter {
  const billing = family === "google" ? "subscription" : "api";
  return {
    id: `fixture.${family}`,
    family,
    transport,
    billing,
    explicitOnly: true,
    capabilities: { actions: ["search"] },
    availability: () => ({ status: "available", transport, billing }),
    execute: (_request, context) =>
      settle(() => {
        probe.calls.push(`${family}:${context.targetModel ?? "default"}`);
        throw failure();
      }),
  };
}

function braveAdapter(probe: FlowProbe): SearchAdapter {
  return {
    id: "fixture.brave",
    family: "brave",
    transport: "brave-api",
    billing: "api",
    capabilities: { actions: ["search"] },
    availability: () => ({ status: "available", transport: "brave-api", billing: "api" }),
    execute: async (request) => {
      const q = request.query ?? "";
      probe.calls.push(`brave:${q}`);
      probe.inFlight += 1;
      probe.maxInFlight = Math.max(probe.maxInFlight, probe.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      probe.inFlight -= 1;
      return {
        answer: `Detailed answer for ${q}`,
        results: [
          {
            title: `Result for ${q}`,
            url: `https://example.test/${encodeURIComponent(q)}`,
            snippet: `Raw snippet token for ${q}: UNIQUE_${q.toUpperCase()}`,
          },
        ],
      };
    },
  };
}

function syntheticAdapter(probe: FlowProbe): SearchAdapter {
  return {
    id: "fixture.synthetic",
    family: "synthetic",
    transport: "synthetic-api",
    billing: "subscription",
    capabilities: { actions: ["search"] },
    availability: () => ({
      status: "available",
      transport: "synthetic-api",
      billing: "subscription",
    }),
    execute: (request) =>
      settle(() => {
        probe.calls.push(`synthetic:${request.query ?? ""}`);
        return {
          answer: `Synthetic answer for ${request.query ?? ""}`,
          results: [{ title: "Syn", url: "https://example.test/syn", snippet: "Syn snippet" }],
        };
      }),
  };
}

function fixtureAdapters(probe: FlowProbe): ExtensionFactory {
  return (pi) => {
    const scope = getSearchScope(pi.events);
    registerSearchAdapter(
      scope,
      failingTargetAdapter(
        probe,
        "google",
        "google-grounding",
        () => new SearchError("quota", "quota exhausted", { family: "google", retryable: false }),
      ),
    );
    registerSearchAdapter(
      scope,
      failingTargetAdapter(
        probe,
        "xai",
        "xai-responses",
        () => new SearchError("auth", "xai token expired", { family: "xai", retryable: false }),
      ),
    );
    registerSearchAdapter(scope, braveAdapter(probe));
    registerSearchAdapter(scope, syntheticAdapter(probe));
  };
}

function fixtureContextActions(model: Model<Api>): ExtensionContextActions {
  return {
    getModel: () => model,
    getScopedModels: () => [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    getSignal: () => undefined,
    abort: () => undefined,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    getContextUsage: () => undefined,
    compact: () => undefined,
    getSystemPrompt: () => "fixture",
  };
}

async function loadFlowExtensions(
  root: string,
  settingsManager: SettingsManager,
  probe: FlowProbe,
) {
  const loader = new DefaultResourceLoader({
    agentDir,
    cwd: root,
    extensionFactories: [
      { factory: unifiedWebSearch, name: "web-search" },
      { factory: fixtureAdapters(probe), name: "fixture-adapters" },
    ],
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
  return loaded;
}

async function startFlowHost(probe: FlowProbe): Promise<ExtensionRunner> {
  const root = join(agentDir, "host");
  await mkdir(root, { recursive: true });
  const settingsManager = SettingsManager.inMemory();
  const loaded = await loadFlowExtensions(root, settingsManager, probe);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(root, "models.json"),
    refreshOnCreate: false,
  });
  const manager = SessionManager.inMemory(root, { id: "priority-flow-session" });
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    root,
    manager,
    new ModelRegistry(runtime),
  );
  let activeTools: string[] = [];
  const actions = {
    sendMessage: () => undefined,
    sendUserMessage: () => undefined,
    appendEntry: (customType: string, data?: RuntimeValue) =>
      manager.appendCustomEntry(customType, data),
    appendUsage: ({ kind, provider, model, usage, note }) => {
      manager.appendUsage(kind, provider, model, usage, note);
    },
    setSessionName: () => undefined,
    getSessionName: () => undefined,
    setLabel: () => undefined,
    getActiveTools: () => [...activeTools],
    getAllTools: () => [],
    getSettings: () => settingsManager.getSettings(),
    setActiveTools: (names: string[]) => {
      activeTools = [...names];
    },
    refreshTools: () => undefined,
    getCommands: () => [],
    setModel: () => settle(() => true),
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => undefined,
  } satisfies ExtensionActions;
  runner.bindCore(actions, fixtureContextActions(conversationModel()));
  activeTools = runner.getAllRegisteredTools().map(({ definition }) => definition.name);
  await runner.emit({ type: "session_start", reason: "startup" });
  return runner;
}

test("configured priority falls back automatically, runs multi-query in parallel, and stores both summary and raw results", async () => {
  const probe: FlowProbe = { calls: [], inFlight: 0, maxInFlight: 0 };
  const runner = await startFlowHost(probe);
  const { calls } = probe;

  const webSearchTool = runner.getToolDefinition("web_search");
  const getContentTool = runner.getToolDefinition("get_search_content");
  assert.ok(webSearchTool);
  assert.ok(getContentTool);

  const toolCtx = runner.createToolContext("multi-1", undefined);
  const multiResult = await webSearchTool.execute(
    "multi-1",
    { queries: ["alpha", "beta", "gamma"] },
    undefined,
    undefined,
    { ...toolCtx, hasUI: true },
  );
  assert.ok(
    probe.maxInFlight >= 2,
    `expected parallel multi-query execution, got maxInFlight=${probe.maxInFlight}`,
  );
  assert.ok(calls.includes("google:gemini-3.5-pro"));
  assert.ok(calls.includes("xai:grok-4.3"));
  assert.ok(calls.includes("brave:alpha"));
  assert.ok(calls.includes("brave:beta"));
  assert.ok(calls.includes("brave:gamma"));

  const textOut = multiResult.content.find((part) => part.type === "text")?.text ?? "";
  const idMatch = /\[response_id: ([^\]]+)\]/.exec(textOut);
  assert.ok(idMatch?.[1], "default summarized output must include response_id footer");
  const stored = await getResult(sessionScope(toolCtx).results, idMatch[1]);
  assert.ok(stored?.summary && stored.summary.length > 0, "stored record must keep summary");
  assert.deepEqual(
    stored?.queries?.map((q) => q.query),
    ["alpha", "beta", "gamma"],
    "stored raw queries must preserve original order",
  );

  const allRaw = await getContentTool.execute(
    "get-all",
    { response_id: idMatch[1], find_text: "UNIQUE_BETA" },
    undefined,
    undefined,
    runner.createToolContext("get-all", undefined),
  );
  const foundText = allRaw.content.find((part) => part.type === "text")?.text ?? "";
  assert.match(foundText, /UNIQUE_BETA/);

  calls.length = 0;
  await saveConfig({ priority: ["synthetic"] });
  const updatedResult = await webSearchTool.execute(
    "live-reload",
    { query: "reloaded", summary: false },
    undefined,
    undefined,
    { ...runner.createToolContext("live-reload", undefined), hasUI: true },
  );
  assert.deepEqual(calls, ["synthetic:reloaded"]);
  const updatedText = updatedResult.content.find((part) => part.type === "text")?.text ?? "";
  assert.match(updatedText, /Synthetic answer for reloaded/);
});
