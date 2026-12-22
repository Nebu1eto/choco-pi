import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { chatToolGuard } from "../profile/extensions/review/core/chat-guard.ts";
import { hostParams } from "../profile/extensions/lib/schema-bridge.ts";
import { isRuntimeRecord, isString } from "../profile/extensions/lib/runtime-values.ts";
import { createToolSearchResourceLoader } from "../profile/extensions/lib/tool-surface.ts";
import rootToolSearch from "../profile/extensions/tool-search.ts";
import { createReviewChat } from "../profile/extensions/review/core/ask.ts";
import { bridgeState } from "../profile/extensions/lib/session-bridge/types.ts";
import { createToolSearchToolDefinition } from "../profile/extensions/lib/tool-search-tool.ts";
import { installAgentTools } from "../profile/extensions/session-bridge.ts";
import { makeExtensionAPI } from "./helpers/host-fixtures.ts";
import { createSessionSdkFixture } from "./helpers/session-sdk-fixture.ts";

async function withSession(
  settings: Parameters<typeof SettingsManager.inMemory>[0],
  check: (activeTools: string[], registered: string[]) => void,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-session-tool-search-"));
  try {
    const settingsManager = SettingsManager.inMemory(settings);
    const resourceLoader = await createToolSearchResourceLoader(root, {
      agentDir: root,
      settingsManager,
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      allowModelNetwork: false,
      refreshOnCreate: false,
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: root,
      agentDir: root,
      modelRuntime,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(root),
    });
    try {
      await session.bindExtensions({ mode: "print" });
      check(
        session.getActiveToolNames(),
        session.getAllTools().map((tool) => tool.name),
      );
    } finally {
      session.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("SDK sessions declare choco-pi's tool_search before their first request", async () => {
  await withSession({}, (activeTools) => {
    assert.ok(activeTools.includes("tool_search"));
    assert.ok(activeTools.includes("read"));
  });
});

test("SDK sessions keep choco-pi's tool_search under the profile's -builtin:tool-search", async () => {
  await withSession({ extensions: ["-builtin:tool-search"] }, (activeTools, registered) => {
    assert.equal(registered.filter((name) => name === "tool_search").length, 1);
    assert.ok(activeTools.includes("tool_search"));
  });
});

test("with the root tool-search extension loaded, an SDK session has one tool_search and no load warning", async () => {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-session-tool-search-"));
  try {
    const loader = await createToolSearchResourceLoader(root, {
      agentDir: root,
      settingsManager: SettingsManager.inMemory({}),
      extensionFactories: [{ name: "root-tool-search", factory: rootToolSearch }],
    });
    const result = loader.getExtensions();
    const owners = result.extensions.filter((extension) => extension.tools.has("tool_search"));
    assert.deepEqual(
      owners.map((extension) => extension.path),
      ["<inline:root-tool-search>"],
      "the root extension owns tool_search; the replaceable session copy is left out",
    );
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings ?? [], []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const SHARED_DESCRIPTION = createToolSearchToolDefinition({
  host: makeExtensionAPI({}),
}).description;

async function withAgentDir(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-session-tool-search-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    await run(root);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
}

test("session_create starts a conversation that declares choco-pi's tool_search", async () => {
  await withAgentDir(async (root) => {
    const sender = await createSessionSdkFixture(root, [installAgentTools]);
    const running = new Set(bridgeState().runtimes.keys());
    try {
      const definition = sender.session.extensionRunner.getToolDefinition("session_create");
      assert.ok(definition);
      const signal = new AbortController().signal;
      await definition.execute(
        "create",
        { initial_prompt: "hello" },
        signal,
        () => undefined,
        sender.session.extensionRunner.createToolContext("create", signal),
      );
      const created = [...bridgeState().runtimes].filter(([id]) => !running.has(id));
      assert.equal(created.length, 1);
      for (const [, { session }] of created) {
        assert.ok(session.getActiveToolNames().includes("tool_search"));
        assert.equal(session.getToolDefinition("tool_search")?.description, SHARED_DESCRIPTION);
      }
    } finally {
      for (const [id, managed] of bridgeState().runtimes) {
        if (running.has(id)) continue;
        bridgeState().runtimes.delete(id);
        managed.unsubscribe?.();
        await managed.session.abort();
        managed.session.dispose();
      }
      sender.session.dispose();
    }
  });
});

test("the review side chat declares choco-pi's tool_search", async () => {
  await withAgentDir(async (root) => {
    const chat = createReviewChat({ cwd: root });
    try {
      await chat.prepare(root);
      const definition = chat.toolDefinition("tool_search");
      assert.ok(isRuntimeRecord(definition));
      assert.equal(definition.description, SHARED_DESCRIPTION);
    } finally {
      chat.dispose();
    }
  });
});

test("extra extension factories load after the shared ones, and tool_search stays", async () => {
  const order: string[] = [];
  const root = await mkdtemp(join(tmpdir(), "choco-pi-session-tool-search-"));
  try {
    const loader = await createToolSearchResourceLoader(root, {
      agentDir: root,
      settingsManager: SettingsManager.inMemory({}),
      extensionFactories: [() => void order.push("first"), () => void order.push("second")],
    });
    assert.deepEqual(order, ["first", "second"]);
    const paths = loader.getExtensions().extensions.map((extension) => extension.path);
    const toolSearch = paths.findIndex((path) => path.includes("tool-search"));
    assert.ok(toolSearch >= 0, "the shared tool_search extension is still loaded");
    const firstCaller = paths.findIndex(
      (path) => path.startsWith("<inline:") && !path.includes("tool-search"),
    );
    assert.ok(firstCaller >= 0 && toolSearch < firstCaller, "a caller's factories come after it");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

type FauxCore = ReturnType<typeof createFauxCore>;

function vaultLookupExtension(faux: FauxCore, reached: string[]): ExtensionFactory {
  return (pi) => {
    pi.registerProvider("faux-guard", {
      baseUrl: "http://127.0.0.1.invalid",
      apiKey: "inert",
      api: faux.api,
      authHeader: false,
      models: faux.models.map((model) => ({ ...model, name: model.id })),
      streamSimple: faux.streamSimple,
    });
    pi.registerTool({
      name: "vault_lookup",
      label: "vault lookup",
      description: "Look up a vault entry by its file",
      parameters: hostParams(obj({ target: str() })),
      exposure: "deferred",
      execute: (_id, params) => {
        reached.push(isRuntimeRecord(params) && isString(params.target) ? params.target : "?");
        return Promise.resolve({ content: [{ type: "text", text: "looked up" }], details: {} });
      },
    });
  };
}

async function guardedChatSession(root: string, discoverable: ExtensionFactory) {
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = await createToolSearchResourceLoader(root, {
    agentDir: root,
    settingsManager,
    extensionFactories: [discoverable, chatToolGuard(root, () => [".env"])],
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: root,
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(root),
  });
  return { session, modelRuntime };
}

function searchThenLookUpHiddenAndVisible(faux: FauxCore): void {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("tool_search", { query: "vault lookup" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("vault_lookup", { target: "./src/../.env" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("vault_lookup", { target: "notes.txt" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
}

type GuardedSession = Awaited<ReturnType<typeof guardedChatSession>>["session"];

function vaultLookupResultTexts(session: GuardedSession): string[] {
  return session.messages
    .filter((message) => message.role === "toolResult")
    .filter((message) => message.toolName === "vault_lookup")
    .map((message) =>
      message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    );
}

test("the review chat's guard refuses a tool found through tool_search when it names a hidden file", async () => {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-session-tool-search-"));
  const faux = createFauxCore({
    provider: "faux-guard",
    api: "faux-guard-api",
    models: [{ id: "m" }],
  });
  const reached: string[] = [];
  try {
    await writeFile(join(root, ".env"), "TOKEN=guard-secret\n");
    const { session, modelRuntime } = await guardedChatSession(
      root,
      vaultLookupExtension(faux, reached),
    );
    try {
      await session.bindExtensions({ mode: "print" });
      const model = modelRuntime.getModel("faux-guard", "m");
      assert.ok(model);
      await session.setModel(model);
      assert.ok(!session.getActiveToolNames().includes("vault_lookup"), "found only by search");
      searchThenLookUpHiddenAndVisible(faux);
      await session.prompt("look it up");
      assert.ok(session.getActiveToolNames().includes("vault_lookup"), "tool_search surfaced it");
      assert.deepEqual(reached, ["notes.txt"], "the hidden target never reached the tool");
      const refusal = vaultLookupResultTexts(session);
      assert.equal(refusal.length, 2);
      assert.match(refusal[0] ?? "", /kept hidden/u);
      assert.equal((refusal[0] ?? "").includes("guard-secret"), false);
    } finally {
      session.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
