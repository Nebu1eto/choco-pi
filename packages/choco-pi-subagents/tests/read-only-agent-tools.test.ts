import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { obj } from "@earendil-works/pi-schema";

import { publishLeanSurface } from "../../../profile/extensions/lib/tool-surface.ts";
import { collectBridgedTools } from "../../choco-pi-code-mode/src/tools/code-mode/registered-tool-bridge.ts";
import { getAgentConfigIn, registerAgents } from "../src/agent-types.ts";
import {
  getRememberAgents,
  readOnlyToolCallBlock,
  resolveAgentMaxTurns,
  runAgent,
  setRememberAgents,
} from "../src/agent-runner.ts";
import { loadCustomAgents } from "../src/custom-agents.ts";
import type { AgentConfig } from "../src/types.ts";
import type { HostValue } from "../src/value-guards.ts";
import { hostParams } from "../src/schema-bridge.ts";
import { fakeLspCalls } from "./fixtures/fake-lsp-extension.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { isString } from "../src/value-guards.ts";
import { makeExtensionContext } from "./sdk-fixture.ts";
import { makeExtensionAPI } from "./sdk-fixture.ts";
import { toolContext } from "./fixtures/tool-context.ts";

const PROVIDER = "faux-read-only";
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const FIXTURE_URL = pathToFileURL(
  resolve(import.meta.dirname, "fixtures/fake-lsp-extension.ts"),
).href;

const ADVISOR_TOOLS = [
  "read",
  "find",
  "ls",
  "lsp_navigation",
  "read_symbol",
  "read_enclosing",
  "symbol_search",
  "ast_grep_search",
  "ast_grep_outline",
];

interface Fixture {
  root: string;
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  lspPath: string;
  setResponses(steps: FauxResponseStep[]): void;
  close(): Promise<void>;
}

interface FixtureRoot {
  root: string;
  lspPath: string;
  restore: () => void;
}

type FauxCore = ReturnType<typeof createFauxCore>;

async function prepareFixtureRoot(): Promise<FixtureRoot> {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-read-only-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRemember = getRememberAgents();
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  setRememberAgents(false);
  await mkdir(join(root, "agent"), { recursive: true });
  const lspDir = join(root, "extensions", "choco-pi-lsp");
  await mkdir(lspDir, { recursive: true });
  const lspPath = join(lspDir, "index.ts");
  await writeFile(lspPath, `export { default } from ${JSON.stringify(FIXTURE_URL)};\n`);
  return {
    root,
    lspPath,
    restore: () => {
      setRememberAgents(previousRemember);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    },
  };
}

async function fauxModelRuntime(): Promise<ModelRuntime> {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(PROVIDER, () => promiseFrom(() => ({ type: "api_key", key: "inert" })));
  return ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
}

async function startParentSession(root: string, faux: FauxCore, modelRuntime: ModelRuntime) {
  const settingsManager = SettingsManager.inMemory({});
  let parentPi: ExtensionAPI | undefined;
  let parentCtx: ExtensionContext | undefined;
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: join(root, "agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (api) => {
        parentPi = api;
        api.on("session_start", (_event, context) => {
          parentCtx = context;
        });
      },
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
    ],
  });
  await loader.reload();
  const { session: parent } = await createAgentSession({
    cwd: root,
    agentDir: join(root, "agent"),
    modelRuntime,
    settingsManager,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(root),
  });
  await parent.bindExtensions({});
  return { parent, parentPi, parentCtx };
}

async function fixture(): Promise<Fixture> {
  const { root, lspPath, restore } = await prepareFixtureRoot();
  const faux = createFauxCore({
    provider: PROVIDER,
    api: `${PROVIDER}-api`,
    models: [{ id: "m" }],
  });
  const modelRuntime = await fauxModelRuntime();
  const { parent, parentPi, parentCtx } = await startParentSession(root, faux, modelRuntime);
  const model = modelRuntime.getModel(PROVIDER, "m");
  assert.ok(model, "faux model registered");

  assert.ok(parentPi && parentCtx, "parent extension context captured");
  const ctx = makeExtensionContext(parentCtx, {
    cwd: root,
    model,
    getSystemPrompt: () => "parent system",
  });
  const pi = makeExtensionAPI(parentPi, {
    exec: () =>
      Promise.resolve({ code: 1, stdout: "", stderr: "", killed: false, truncated: false }),
    getActiveTools: () => ["read", "bash", "edit", "write"],
  });
  return {
    root,
    ctx,
    pi,
    lspPath,
    setResponses: (steps) => {
      faux.setResponses(steps);
    },
    close: async () => {
      parent.dispose();
      restore();
      await rm(root, { recursive: true, force: true });
    },
  };
}

interface ChildRun {
  session: AgentSession;
  activeAtStart: string[];
  registered: string[];
}

async function runChild(f: Fixture, type: string, steps: FauxResponseStep[]): Promise<ChildRun> {
  f.setResponses(steps);
  let session: AgentSession | undefined;
  let activeAtStart: string[] = [];
  let registered: string[] = [];
  await runAgent(f.ctx, type, "probe", {
    pi: f.pi,
    createResourceLoader: (options) =>
      new DefaultResourceLoader({
        ...options,
        additionalExtensionPaths: [...(options.additionalExtensionPaths ?? []), f.lspPath],
      }),
    onSessionCreated: (created) => {
      session = created;
      activeAtStart = created.getActiveToolNames();
      registered = created.getAllTools().map((tool) => tool.name);
    },
  });
  assert.ok(session, "runAgent created a child session");
  return { session, activeAtStart, registered };
}

function toolResults(
  session: AgentSession,
  toolName: string,
): { text: string; isError: boolean }[] {
  return session.messages.flatMap((message) =>
    message.role === "toolResult" && message.toolName === toolName
      ? [
          {
            text: message.content
              .flatMap((item) => (item.type === "text" ? [item.text] : []))
              .join("\n"),
            isError: message.isError,
          },
        ]
      : [],
  );
}

const MUTATING_CALLS = [
  fauxToolCall("lsp_navigation", { operation: "rename", path: "a.ts", new_name: "b", apply: true }),
  fauxToolCall("lsp_navigation", { operation: "rename_file", path: "a.ts", new_file_path: "b.ts" }),
  fauxToolCall("lsp_navigation", { operation: "execute_command", command: "x", apply: true }),
  fauxToolCall("lsp_navigation", { operation: "code_action", path: "a.ts", line: 1 }),
  fauxToolCall("ast_grep_replace", { pattern: "a", rewrite: "b", lang: "ts" }),
];
const READ_CALLS = [
  fauxToolCall("lsp_navigation", { operation: "definition", path: "a.ts", line: 1 }),
  fauxToolCall("lsp_navigation", { operation: "references", path: "a.ts", line: 1 }),
  fauxToolCall("lsp_navigation", { operation: "hover", path: "a.ts", line: 1 }),
];

function explorer(name: string, disallowedTools: string[] | undefined): AgentConfig {
  return {
    name,
    description: `${name} probe`,
    extensions: ["choco-pi-lsp"],
    extSelectors: [
      "ext:choco-pi-lsp/lsp_navigation",
      "ext:choco-pi-lsp/ast_grep_replace",
      "ext:choco-pi-lsp/diagnostic_mark",
    ],
    disallowedTools,
    skills: false,
    systemPrompt: "probe",
    promptMode: "replace",
  };
}

function lspNavigationOperations(): string[] {
  return fakeLspCalls()
    .filter((call) => call.name === "lsp_navigation")
    .map((call) => call.operation ?? "(none)")
    .sort();
}

interface BridgeOutcome {
  outcome: string;
}

async function bridgedNavigation(
  base: ExtensionContext,
  session: AgentSession,
  active: boolean,
  input: HostValue,
): Promise<BridgeOutcome> {
  const definition: ToolDefinition = {
    name: "lsp_navigation",
    label: "lsp_navigation",
    description: "lsp_navigation",
    parameters: hostParams(obj({}, { open: true })),
    execute() {
      return promiseFrom(() => {
        return { content: [{ type: "text", text: "ran:direct" }], details: undefined };
      });
    },
  };
  const [tool] = collectBridgedTools({
    getAllRegisteredTools: () => [
      { definition, sourceInfo: createSyntheticSourceInfo("test", { source: "test" }) },
    ],
  });
  assert.ok(tool, "lsp_navigation is bridged");
  const extensionContext: ExtensionToolContext = {
    ...toolContext(
      makeExtensionContext(base, {
        cwd: session.sessionManager.getCwd(),
        sessionManager: session.sessionManager,
      }),
    ),
    tools: active
      ? [
          {
            name: "lsp_navigation",
            label: "lsp_navigation",
            description: "lsp_navigation",
            parameters: {},
            execute: () => Promise.resolve({ content: [], details: undefined }),
          },
        ]
      : [],
    executeTool: (name: string) =>
      promiseFrom(() => ({
        toolCall: { type: "toolCall", id: "exec-1/1", name, arguments: {} },
        result: { content: [{ type: "text", text: "ran:session" }], details: {} },
        isError: false,
      })),
  };
  try {
    const value = await tool.invoke(
      input,
      { cwd: "/tmp", toolCallId: "exec-1", extensionContext },
      new AbortController().signal,
    );
    assert.ok(isString(value), "bridged tool returns text");
    return { outcome: value };
  } catch (error) {
    return { outcome: error instanceof Error ? error.message : String(error) };
  }
}

test("readOnlyToolCallBlock refuses file-changing operations and passes reads", () => {
  const blocked: [string, HostValue][] = [
    ["lsp_navigation", { operation: "rename", apply: true }],
    ["lsp_navigation", { operation: "rename" }],
    ["lsp_navigation", { operation: "rename_file" }],
    ["lsp_navigation", { operation: "renameFile" }],
    ["lsp_navigation", { operation: "code_action" }],
    ["lsp_navigation", { operation: "execute_command", apply: true }],
    ["lsp_navigation", { operation: "executeCommand" }],
    ["lsp_navigation", { operation: "definition", apply: true }],
    ["lsp_navigation", { operation: "definition", apply: "true" }],
    ["ast_grep_replace", {}],
    ["diagnostic_mark", { disposition: "suppress" }],
  ];
  for (const [tool, input] of blocked) {
    const result = readOnlyToolCallBlock(tool, input);
    assert.equal(result?.block, true, `${tool} ${JSON.stringify(input)}`);
    assert.match(result.reason, /^read-only agent: [a-z_]+\/?[A-Za-z_]* can change files$/);
  }
  assert.equal(
    readOnlyToolCallBlock("lsp_navigation", { operation: "rename_file" })?.reason,
    "read-only agent: lsp_navigation/rename_file can change files",
  );
  for (const operation of [
    "definition",
    "references",
    "hover",
    "document_symbol",
    "incoming_calls",
  ]) {
    assert.equal(readOnlyToolCallBlock("lsp_navigation", { operation }), undefined, operation);
    assert.equal(readOnlyToolCallBlock("lsp_navigation", { operation, apply: false }), undefined);
  }
  assert.equal(readOnlyToolCallBlock("diagnostic_mark", { disposition: "defer" }), undefined);
  assert.equal(readOnlyToolCallBlock("ast_grep_search", {}), undefined);
  assert.equal(readOnlyToolCallBlock("read", { path: "a" }), undefined);
});

test("the advisor runs with exactly its lookup tools, lsp_navigation active on turn 1, and no writes", async () => {
  const f = await fixture();
  const previousAgents = new Map<string, AgentConfig>();
  try {
    publishLeanSurface();
    const agentDir = process.env.PI_CODING_AGENT_DIR;
    assert.ok(agentDir, "the fixture sets PI_CODING_AGENT_DIR");
    await symlink(join(REPO_ROOT, "profile", "agents"), join(agentDir, "agents"));
    const registry = await loadCustomAgents(REPO_ROOT);
    const advisor = registry.get("advisor");
    assert.ok(advisor, "the repository's advisor.md loads");
    registerAgents(new Map([["advisor", advisor]]));
    assert.equal(resolveAgentMaxTurns("advisor", undefined), 10);
    assert.equal(getAgentConfigIn(new Map([["advisor", advisor]]), "advisor")?.internal, true);
    fakeLspCalls().length = 0;

    const run = await runChild(f, "advisor", [
      fauxAssistantMessage([...MUTATING_CALLS, ...READ_CALLS], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("advice")]),
    ]);
    assert.deepEqual([...run.activeAtStart].sort(), [...ADVISOR_TOOLS].sort());
    assert.ok(!run.registered.includes("ast_grep_replace"), "not even registered");
    assert.ok(!run.registered.includes("edit") && !run.registered.includes("write"));

    assert.deepEqual(lspNavigationOperations(), ["definition", "hover", "references"]);
    assert.ok(!fakeLspCalls().some((call) => call.name === "ast_grep_replace"));
    const navigation = toolResults(run.session, "lsp_navigation");
    for (const operation of ["rename", "rename_file", "execute_command", "code_action"]) {
      assert.ok(
        navigation.some(
          (result) =>
            result.isError &&
            result.text.includes(`read-only agent: lsp_navigation/${operation} can change files`),
        ),
        operation,
      );
    }
    const replace = toolResults(run.session, "ast_grep_replace");
    assert.equal(replace.length, 1);
    assert.equal(replace[0]?.isError, true);
  } finally {
    registerAgents(previousAgents);
    await f.close();
  }
});

test("an explore-like child without edit and write is guarded; one with them is not", async () => {
  const f = await fixture();
  try {
    publishLeanSurface();
    registerAgents(
      new Map([
        ["explore-like", explorer("explore-like", ["edit", "write"])],
        ["implementer-like", explorer("implementer-like", undefined)],
      ]),
    );
    const steps = () => [
      fauxAssistantMessage(
        [
          ...MUTATING_CALLS,
          ...READ_CALLS,
          fauxToolCall("diagnostic_mark", { disposition: "suppress" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ];

    fakeLspCalls().length = 0;
    const explore = await runChild(f, "explore-like", steps());
    assert.ok(explore.activeAtStart.includes("lsp_navigation"));
    assert.deepEqual(lspNavigationOperations(), ["definition", "hover", "references"]);
    assert.ok(!fakeLspCalls().some((call) => call.name === "ast_grep_replace"));
    assert.ok(!fakeLspCalls().some((call) => call.name === "diagnostic_mark"));
    assert.ok(
      toolResults(explore.session, "diagnostic_mark")[0]?.text.includes(
        "read-only agent: diagnostic_mark/suppress can change files",
      ),
    );

    const rename = { operation: "rename", path: "a.ts", new_name: "b", apply: true };
    const refused = `Code mode tool error [blocked]: ${readOnlyToolCallBlock("lsp_navigation", rename)?.reason}`;
    assert.equal(
      refused,
      "Code mode tool error [blocked]: read-only agent: lsp_navigation/rename can change files",
    );
    for (const active of [false, true]) {
      assert.deepEqual(await bridgedNavigation(f.ctx, explore.session, active, rename), {
        outcome: refused,
      });
      assert.deepEqual(
        await bridgedNavigation(f.ctx, explore.session, active, {
          operation: "definition",
          path: "a.ts",
        }),
        { outcome: active ? "ran:session" : "ran:direct" },
      );
    }

    fakeLspCalls().length = 0;
    const implementer = await runChild(f, "implementer-like", steps());
    assert.deepEqual(lspNavigationOperations(), [
      "code_action",
      "definition",
      "execute_command",
      "hover",
      "references",
      "rename",
      "rename_file",
    ]);
    assert.ok(fakeLspCalls().some((call) => call.name === "ast_grep_replace"));
    assert.ok(fakeLspCalls().some((call) => call.name === "diagnostic_mark"));
    for (const active of [false, true]) {
      assert.deepEqual(await bridgedNavigation(f.ctx, implementer.session, active, rename), {
        outcome: active ? "ran:session" : "ran:direct",
      });
    }
  } finally {
    registerAgents(new Map());
    await f.close();
  }
});
