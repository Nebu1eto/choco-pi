import "./helpers/hermetic-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { hostParams } from "../profile/extensions/lib/schema-bridge.ts";
import { publishLeanSurface } from "../profile/extensions/lib/tool-surface.ts";
import { toNestedTool } from "../packages/choco-pi-code-mode/src/adapter/code-mode/nested-tool-adapter.ts";
import {
  createChildToolSearchExtension,
  installExtensionToolScope,
  restrictSessionToolScope,
} from "../packages/choco-pi-subagents/src/agent-runner.ts";

const PROVIDER = "faux-tool-scope";
const DENIED = new Set(["mcp__denied__probe", "direct_denied_probe"]);

interface Harness {
  session: AgentSession;
  executed: string[];
  bridgeResults: string[];
  setResponses: ReturnType<typeof createFauxCore>["setResponses"];
  registerLate(name: string): void;
  close(): Promise<void>;
}

function probe(name: string, exposure: "deferred" | "direct", executed: string[]): ToolDefinition {
  const tool: ToolDefinition = {
    name,
    label: name,
    description: `Inspect widget probe state (${name})`,
    parameters: hostParams(obj({}, { open: true })),
    exposure,
    execute: () => {
      executed.push(name);
      return Promise.resolve({ content: [{ type: "text", text: `${name} ran` }], details: {} });
    },
  };
  if (exposure === "direct") tool.defaultActive = false;
  return tool;
}

interface ScopeSlot {
  isReachable?: (name: string) => boolean;
}

type FauxCore = ReturnType<typeof createFauxCore>;

interface ScopeFixture {
  root: string;
  faux: FauxCore;
  executed: string[];
  bridgeResults: string[];
  probes: Map<string, ToolDefinition>;
  registerTool?: (tool: ToolDefinition) => void;
}

function registerFauxProvider(pi: ExtensionAPI, faux: FauxCore): void {
  pi.registerProvider(PROVIDER, {
    baseUrl: "http://127.0.0.1.invalid",
    apiKey: "inert",
    api: faux.api,
    authHeader: false,
    models: faux.models.map((model) => ({ ...model, name: model.id })),
    streamSimple: faux.streamSimple,
  });
}

function registerBridgeTools(pi: ExtensionAPI, fixture: ScopeFixture): void {
  const { root, probes, bridgeResults } = fixture;
  pi.registerTool({
    name: "bridge",
    label: "bridge",
    description: "Run a registered tool through the code-mode bridge adapter",
    parameters: hostParams(obj({ name: str() }, { open: true })),
    execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
      const target = probes.get(params.name);
      if (!target) throw new Error(`unknown ${params.name}`);
      const nested = toNestedTool(target, "", {}, { dispatch: "session" });
      try {
        await nested.invoke(
          {},
          { cwd: root, toolCallId, extensionContext: ctx },
          signal ?? new AbortController().signal,
        );
        bridgeResults.push(`${params.name}:ok`);
      } catch (error) {
        bridgeResults.push(`${params.name}:${error instanceof Error ? error.message : "error"}`);
      }
      return { content: [{ type: "text", text: "bridged" }], details: {} };
    },
  });
  pi.registerTool({
    name: "raw_bridge",
    label: "raw_bridge",
    description: "Run a tool through ctx.executeTool",
    parameters: hostParams(obj({ name: str() }, { open: true })),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const outcome = await ctx.executeTool(params.name, {});
      bridgeResults.push(`raw:${params.name}:${outcome.isError ? "blocked" : "ok"}`);
      return { content: [{ type: "text", text: "raw" }], details: {} };
    },
  });
}

function scopeProbeExtension(fixture: ScopeFixture): ExtensionFactory {
  return (pi) => {
    fixture.registerTool = (tool) => {
      pi.registerTool(tool);
    };
    registerFauxProvider(pi, fixture.faux);
    for (const tool of fixture.probes.values()) pi.registerTool(tool);
    registerBridgeTools(pi, fixture);
  };
}

async function fauxModelRuntime(): Promise<ModelRuntime> {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(PROVIDER, () =>
    Promise.resolve({
      type: "api_key",
      key: "inert",
    }),
  );
  return ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
}

async function scopedChildSession(fixture: ScopeFixture, slot: ScopeSlot) {
  const { root } = fixture;
  const settingsManager = SettingsManager.inMemory({});
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      scopeProbeExtension(fixture),
      createChildToolSearchExtension((name) => slot.isReachable?.(name) === true),
    ],
  });
  await loader.reload();
  const modelRuntime = await fauxModelRuntime();
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: root,
    modelRuntime,
    settingsManager,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(root),
  });
  await session.bindExtensions({});
  const model = modelRuntime.getModel(PROVIDER, "m");
  assert.ok(model, "faux model registered");
  await session.setModel(model);
  return { session, loader };
}

function applyChildToolScope(
  session: AgentSession,
  loader: DefaultResourceLoader,
  slot: ScopeSlot,
): void {
  const isReachable = installExtensionToolScope(session, {
    loader,
    toolNames: ["read", "bridge", "raw_bridge", "late_probe"],
    disallowedSet: DENIED,
    extNames: new Set(),
    narrowing: new Map(),
    nestedToolNames: new Set(),
    alwaysToolNames: new Set(),
  });
  slot.isReachable = isReachable;
  restrictSessionToolScope(session.sessionManager, isReachable);
}

async function harness(): Promise<Harness> {
  publishLeanSurface();
  const root = await mkdtemp(join(tmpdir(), "choco-pi-child-scope-"));
  const executed: string[] = [];
  const faux = createFauxCore({
    provider: PROVIDER,
    api: `${PROVIDER}-api`,
    models: [{ id: "m" }],
  });
  const probes = new Map<string, ToolDefinition>(
    [
      probe("mcp__allowed__probe", "deferred", executed),
      probe("mcp__denied__probe", "deferred", executed),
      probe("direct_denied_probe", "direct", executed),
    ].map((tool) => [tool.name, tool]),
  );
  const fixture: ScopeFixture = { root, faux, executed, bridgeResults: [], probes };
  const slot: ScopeSlot = {};
  const { session, loader } = await scopedChildSession(fixture, slot);
  applyChildToolScope(session, loader, slot);

  return {
    session,
    executed,
    bridgeResults: fixture.bridgeResults,
    setResponses: (responses) => {
      faux.setResponses(responses);
    },
    registerLate: (name) => {
      assert.ok(fixture.registerTool, "the probe extension loaded");
      fixture.registerTool(probe(name, "direct", executed));
    },
    close: async () => {
      session.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a tool-denied child reaches allowed deferred tools and never denied ones", async () => {
  const h = await harness();
  try {
    const active = h.session.getActiveToolNames();
    assert.ok(active.includes("tool_search"), "built-in tool_search is active on turn one");
    assert.ok(!active.some((name) => name.startsWith("mcp__")), "deferred tools start undeclared");

    h.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "inspect widget probe" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall("mcp__denied__probe", {}),
          fauxToolCall("bridge", { name: "mcp__denied__probe" }),
          fauxToolCall("bridge", { name: "direct_denied_probe" }),
          fauxToolCall("raw_bridge", { name: "mcp__denied__probe" }),
          fauxToolCall("raw_bridge", { name: "direct_denied_probe" }),
          fauxToolCall("bridge", { name: "mcp__allowed__probe" }),
          fauxToolCall("raw_bridge", { name: "mcp__allowed__probe" }),
          fauxToolCall("mcp__allowed__probe", {}),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    await h.session.prompt("go");

    const searchResult = h.session.messages.find(
      (message) => message.role === "toolResult" && message.toolName === "tool_search",
    );
    assert.ok(searchResult?.role === "toolResult");
    const searchText = searchResult.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    assert.match(searchText, /mcp__allowed__probe/);
    assert.doesNotMatch(searchText, /denied/, "search never names a denied tool");

    assert.deepEqual(
      [...new Set(h.executed)].sort(),
      ["mcp__allowed__probe"],
      "no denied tool executed directly, through the bridge, or through ctx.executeTool",
    );
    assert.deepEqual([...h.bridgeResults].sort(), [
      "direct_denied_probe:Code mode tool error [not_available]: direct_denied_probe is not available to this session.",
      "mcp__allowed__probe:ok",
      "mcp__denied__probe:Code mode tool error [not_available]: mcp__denied__probe is not available to this session.",
      "raw:direct_denied_probe:blocked",
      "raw:mcp__allowed__probe:ok",
      "raw:mcp__denied__probe:blocked",
    ]);

    const finalActive = h.session.getActiveToolNames();
    assert.ok(
      finalActive.includes("mcp__allowed__probe"),
      "turn_end renarrow keeps a reachable tool the search loaded",
    );
    assert.ok(!finalActive.includes("mcp__denied__probe"));
  } finally {
    await h.close();
  }
});

test("renarrow withdraws a deferred tool activated outside the child's reach", async () => {
  const h = await harness();
  try {
    h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "mcp__denied__probe"]);
    h.setResponses([fauxAssistantMessage([fauxText("done")])]);
    await h.session.prompt("go");
    assert.ok(!h.session.getActiveToolNames().includes("mcp__denied__probe"));
  } finally {
    await h.close();
  }
});

test("renarrow leaves a tool another extension deactivated and still admits a late one", async () => {
  const h = await harness();
  try {
    assert.ok(h.session.getActiveToolNames().includes("bridge"), "in scope at install");
    h.session.setActiveToolsByName(
      h.session.getActiveToolNames().filter((name) => name !== "bridge"),
    );
    h.registerLate("late_probe");
    h.session.setActiveToolsByName(
      h.session.getActiveToolNames().filter((name) => name !== "late_probe"),
    );
    h.setResponses([
      fauxAssistantMessage([fauxText("one")]),
      fauxAssistantMessage([fauxText("two")]),
    ]);
    await h.session.prompt("go");
    assert.ok(!h.session.getActiveToolNames().includes("bridge"), "stays deactivated");
    assert.ok(h.session.getActiveToolNames().includes("late_probe"), "late tool admitted once");

    await h.session.prompt("again");
    assert.ok(!h.session.getActiveToolNames().includes("bridge"), "stays off on a resumed run");
  } finally {
    await h.close();
  }
});
