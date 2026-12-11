import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  createEventBus,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionFactory,
  type FileEntry,
  type ToolExposure,
} from "@earendil-works/pi-coding-agent";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { hostParams } from "../profile/extensions/lib/schema-bridge.ts";
import toolSearch, {
  ALWAYS_ACTIVE_TOOL_NAMES,
  LEAN_SURFACE_SYMBOL,
} from "../profile/extensions/tool-search.ts";
import { isPrefixLocked } from "../profile/extensions/lib/prefix-lock.ts";
import { assertStringArray, globalPropertyValue, hasFunctions } from "./helpers/runtime-load.ts";
import {
  defaultExtensionToolContext,
  loadFixtureExtension,
  makeExtensionContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";
import { makeToolInfo } from "./test-fixtures.ts";

const LoadedTools = compile(obj({ loaded: arr(str()) }, { open: true }));
const CodeModeSearch = compile(
  obj(
    {
      mode: str(),
      loaded: arr(str()),
      tools: arr(obj({ name: str(), call: str() }, { open: true })),
    },
    { open: true },
  ),
);

interface FakeTool {
  name: string;
  exposure?: ToolExposure;
}

interface FakeHost {
  tools: FakeTool[];
  active: string[];
  commits: string[][];
  registered: string[];
  emit(event: "session_start" | "before_agent_start" | "model_select"): void;
}

async function fakeHost(tools: FakeTool[], active: string[]): Promise<FakeHost> {
  const ctx = makeExtensionContext({
    sessionManager: makeReadonlySessionManager({ getBranch: () => [] }),
  });
  let emitLoaded: (event: string) => void = () => undefined;
  const host: FakeHost = {
    tools,
    active,
    commits: [],
    registered: [],
    emit: (event) => {
      emitLoaded(event);
    },
  };
  const extension = await loadFixtureExtension(toolSearch, {
    registerTool: (tool) => {
      host.registered.push(tool.name);
    },
    getAllTools: () =>
      host.tools.map((tool) => makeToolInfo(tool.name, { exposure: tool.exposure ?? "direct" })),
    getActiveTools: () => host.active,
    setActiveTools: (names) => {
      host.commits.push([...names]);
      host.active = [...names];
    },
    events: createEventBus(),
  });
  emitLoaded = (event) => {
    for (const handler of extension.handlers(event)) void handler({ type: event }, ctx);
  };
  return host;
}

const searchTool: FakeTool = { name: "tool_search", exposure: "model-only" };

test("registers choco-pi's tool_search, which replaces Pi's built-in", async () => {
  const host = await fakeHost([searchTool], []);
  assert.deepEqual(host.registered, ["tool_search"]);
});

test("activates tool_search with the lean surface before the first request", async () => {
  const host = await fakeHost(
    [{ name: "read" }, { name: "deferred_probe" }, { name: "apply_patch" }, searchTool],
    ["deferred_probe"],
  );
  host.emit("session_start");
  host.emit("before_agent_start");
  assert.deepEqual(host.active, ["read", "apply_patch", "tool_search"]);
  assert.equal(host.commits.length, 1);
  assert.equal(isPrefixLocked(), true);

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.commits.length, 1, "the cancelled deferred commit must not run");
});

test("omits tool_search when it is not registered", async () => {
  const host = await fakeHost([{ name: "read" }], []);
  host.emit("session_start");
  host.emit("before_agent_start");
  assert.deepEqual(host.active, ["read"]);
});

test("search loads after the lock survive later turns and model changes", async () => {
  const host = await fakeHost(
    [{ name: "read" }, searchTool, { name: "mcp__radius__issues", exposure: "deferred" }],
    [],
  );
  host.emit("session_start");
  host.emit("before_agent_start");
  assert.deepEqual(host.active, ["read", "tool_search"]);

  host.active = [...host.active, "mcp__radius__issues"];
  const commits = host.commits.length;
  host.emit("before_agent_start");
  assert.equal(host.commits.length, commits, "the locked surface is never rewritten");

  host.emit("model_select");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(host.active, ["read", "mcp__radius__issues", "tool_search"]);
});

test("a fresh session start carries search-loaded tools but not inactive-by-policy direct tools", async () => {
  const host = await fakeHost(
    [
      { name: "read" },
      searchTool,
      { name: "mcp__radius__issues", exposure: "deferred" },
      { name: "session_create" },
      { name: "probe_hidden", exposure: "hidden" },
    ],
    ["read", "session_create", "mcp__radius__issues", "probe_hidden"],
  );
  host.emit("session_start");
  host.emit("before_agent_start");
  assert.deepEqual(host.active, ["read", "mcp__radius__issues", "tool_search"]);
});

test("keeps tool_search with exposure model-only declarable on the lean surface", async () => {
  const host = await fakeHost(
    [{ name: "read" }, { name: "tool_search", exposure: "model-only" }],
    [],
  );
  host.emit("session_start");
  host.emit("before_agent_start");
  assert.deepEqual(host.active, ["read", "tool_search"]);
});

test("omits grep from the default lean surface because it is not always-active", async () => {
  const host = await fakeHost([{ name: "read" }, { name: "grep" }, searchTool], ["read", "grep"]);
  host.emit("session_start");
  host.emit("before_agent_start");
  assert.ok(!host.active.includes("grep"));
});

test("an always-active name with no registered tool does not corrupt the active set", async () => {
  const host = await fakeHost([{ name: "read" }, searchTool], []);
  host.emit("session_start");
  host.emit("before_agent_start");
  for (const name of host.active) {
    assert.ok(
      host.tools.some((tool) => tool.name === name),
      `${name} is registered`,
    );
  }
});

test("publishes the lean surface for sub-agents under a stable symbol", async () => {
  await fakeHost([], []);
  const policy = globalPropertyValue(LEAN_SURFACE_SYMBOL);
  assert.ok(hasFunctions(policy, ["alwaysActive"]), "the lean surface policy is published");
  const alwaysActive = policy.alwaysActive();
  assertStringArray(alwaysActive, "the policy lists the always-active tools");
  assert.equal(LEAN_SURFACE_SYMBOL, Symbol.for("choco-pi.tool-search.lean-surface"));
  assert.ok(alwaysActive.includes("tool_search"));
  for (const name of ["session_create", "shell_stop"]) {
    assert.ok(!alwaysActive.includes(name), `${name} must be bridge-only`);
  }
});

test("the native tier contains only core calls and rich-artifact tools", () => {
  assert.deepEqual(
    [...ALWAYS_ACTIVE_TOOL_NAMES],
    [
      "read",
      "bash",
      "edit",
      "write",
      "exec",
      "wait",
      "apply_patch",
      "exec_command",
      "write_stdin",
      "shell_start",
      "shell_read",
      "find",
      "ls",
      "Agent",
      "get_subagent_result",
      "agent_message",
      "subagent_tree",
      "workflow_run",
      "workflow_update",
      "stop_subagent",
      "tool_search",
      "agent_browser",
      "view_image",
      "symbol_search",
      "ast_grep_outline",
      "ast_grep_search",
      "read_symbol",
    ],
  );
});

interface SdkSession {
  session: AgentSession;
  modelRuntime: ModelRuntime;
  close(): Promise<void>;
}

async function sdkSession(
  factories: ExtensionFactory[],
  entries?: FileEntry[],
  tools?: string[],
): Promise<SdkSession> {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-tool-search-"));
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
    extensionFactories: factories,
  });
  await loader.reload();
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
    resourceLoader: loader,
    settingsManager,
    sessionManager: SessionManager.inMemory(root, undefined, entries),
    tools,
  });
  await session.bindExtensions({});
  return {
    session,
    modelRuntime,
    close: async () => {
      session.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function runToolSearch(session: AgentSession, query: string): Promise<string[]> {
  const definition = session.getToolDefinition("tool_search");
  assert.ok(definition, "tool_search is registered");
  const result = await definition.execute(
    "search",
    { query },
    undefined,
    undefined,
    defaultExtensionToolContext(),
  );
  const details = result.details;
  assert.ok(LoadedTools.check(details), "tool_search reports the tools it loaded");
  return details.loaded;
}

test("real Pi session: tool_search is active on turn one and loads late deferred tools", async () => {
  let registerLate: (() => void) | undefined;
  const lateDeferred: ExtensionFactory = (pi) => {
    registerLate = () => {
      pi.registerTool({
        name: "mcp__radius__list_issues",
        label: "list issues",
        description: "List Radius issues for a project",
        parameters: hostParams(obj({}, { open: true })),
        exposure: "deferred",
        execute: () =>
          Promise.resolve({
            content: [{ type: "text", text: "issues" }],
            details: {},
          }),
      });
    };
  };
  const fixture = await sdkSession([toolSearch, lateDeferred]);
  try {
    const { session } = fixture;
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(session.getActiveToolNames().includes("tool_search"));
    const searchDef = session.getToolDefinition("tool_search");
    assert.equal(searchDef?.exposure, "model-only");
    assert.equal(searchDef?.reachesTools?.({}), "all");
    assert.ok(!session.getActiveToolNames().includes("mcp__radius__list_issues"));

    registerLate?.();
    assert.ok(
      session.getCallableToolNames().includes("mcp__radius__list_issues"),
      "a deferred tool is callable through ctx.executeTool() without activation",
    );
    assert.deepEqual(await runToolSearch(session, "radius issues"), ["mcp__radius__list_issues"]);
    assert.ok(session.getActiveToolNames().includes("mcp__radius__list_issues"));
  } finally {
    await fixture.close();
  }
});

interface LateToolFixture {
  session: AgentSession;
  started: string[];
  registerLate(): void;
  prompt(text: string): Promise<void>;
  close(): Promise<void>;
}

const LATE_TOOL = "mcp__late__probe";
const UNRECORDED_TOOL = "extra_direct";

interface LateToolOptions {
  resume?: FileEntry[];
  toolSearch?: boolean;
  tools?: string[];
}

async function lateToolFixture(options: LateToolOptions = {}): Promise<LateToolFixture> {
  const faux = createFauxCore({
    provider: "faux-tree",
    api: "faux-tree-api",
    models: [{ id: "m" }],
  });
  let registerLate = (): void => assert.fail("fixture extension did not load");
  const fixtureTools: ExtensionFactory = (pi) => {
    pi.registerProvider("faux-tree", {
      baseUrl: "http://127.0.0.1.invalid",
      apiKey: "inert",
      api: faux.api,
      authHeader: false,
      models: faux.models.map((model) => ({ ...model, name: model.id })),
      streamSimple: faux.streamSimple,
    });
    pi.registerTool({
      name: UNRECORDED_TOOL,
      label: "extra direct",
      description: "A direct tool the lean surface leaves inactive",
      parameters: hostParams(obj({}, { open: true })),
      execute: () =>
        Promise.resolve({
          content: [{ type: "text", text: "extra" }],
          details: {},
        }),
    });
    registerLate = () => {
      pi.registerTool({
        name: LATE_TOOL,
        label: "late probe",
        description: "A recorded tool whose server connects late",
        parameters: hostParams(obj({}, { open: true })),
        exposure: "deferred",
        execute: () =>
          Promise.resolve({
            content: [{ type: "text", text: "late" }],
            details: {},
          }),
      });
    };
  };
  const search = options.toolSearch === false ? createToolSearchExtension() : toolSearch;
  const fixture = await sdkSession([search, fixtureTools], options.resume, options.tools);
  const { session, modelRuntime } = fixture;
  const model = modelRuntime.getModel("faux-tree", "m");
  assert.ok(model, "faux model registered");
  await session.setModel(model);
  await new Promise((resolve) => setImmediate(resolve));
  return {
    session,
    started: session.getActiveToolNames(),
    registerLate: () => {
      registerLate();
    },
    prompt: async (text) => {
      faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
      await session.prompt(text);
    },
    close: () => fixture.close(),
  };
}

function recordTools(sessionManager: SessionManager, declared: readonly string[]): void {
  sessionManager.appendMessage({
    role: "system",
    content: "",
    toolsAdded: declared.map((name) => ({
      name,
      description: name,
      parameters: hostParams(obj({}, { open: true })),
    })),
    timestamp: Date.now(),
  });
}

function appendUserTurn(sessionManager: SessionManager, text: string): string {
  return sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  });
}

async function recordAndNavigateBack(session: AgentSession, declared: string[]): Promise<void> {
  recordTools(session.sessionManager, declared);
  const target = appendUserTurn(session.sessionManager, "first");
  appendUserTurn(session.sessionManager, "second");
  assert.equal((await session.navigateTree(target, { summarize: false })).cancelled, false);
}

function sessionThatRecorded(
  declared: readonly string[],
  removed: readonly string[] = [],
): FileEntry[] {
  const sessionManager = SessionManager.inMemory();
  recordTools(sessionManager, declared);
  appendUserTurn(sessionManager, "earlier turn");
  if (removed.length > 0) {
    sessionManager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: removed.map((name) => ({ name })),
      timestamp: Date.now(),
    });
    appendUserTurn(sessionManager, "later turn");
  }
  const header = sessionManager.getHeader();
  assert.ok(header);
  return [header, ...sessionManager.getEntries()];
}

test("real Pi session: /tree keeps the lean surface instead of activating unrecorded tools", async () => {
  const fixture = await lateToolFixture();
  try {
    const lean = fixture.started;
    assert.ok(lean.includes("tool_search"));
    assert.ok(!lean.includes(UNRECORDED_TOOL));
    await recordAndNavigateBack(fixture.session, lean);
    assert.deepEqual(fixture.session.getActiveToolNames(), lean);
  } finally {
    await fixture.close();
  }
});

test("real Pi session: a recorded tool registered after /tree is active on the next request", async () => {
  const fixture = await lateToolFixture();
  try {
    await recordAndNavigateBack(fixture.session, [...fixture.started, LATE_TOOL]);
    assert.deepEqual(fixture.session.getActiveToolNames(), fixture.started);

    fixture.registerLate();
    await fixture.prompt("go");
    const active = fixture.session.getActiveToolNames();
    assert.ok(active.includes(LATE_TOOL), "the recorded tool is active once registered");
    assert.ok(!active.includes(UNRECORDED_TOOL), "the unrecorded tool stays inactive");
  } finally {
    await fixture.close();
  }
});

test("real Pi session: a recorded tool still unregistered at the next request expires", async () => {
  const fixture = await lateToolFixture();
  try {
    await recordAndNavigateBack(fixture.session, [...fixture.started, LATE_TOOL]);
    await fixture.prompt("before registration");
    fixture.registerLate();
    await fixture.prompt("after registration");
    assert.ok(!fixture.session.getActiveToolNames().includes(LATE_TOOL));
  } finally {
    await fixture.close();
  }
});

for (const toolSearchLoaded of [false, true]) {
  const subject = toolSearchLoaded ? "with the lean surface" : "Pi alone (control)";
  test(`real Pi session: ${subject} keeps a searched tool that registers after resume`, async () => {
    const fixture = await lateToolFixture({
      resume: sessionThatRecorded(["read", "tool_search", LATE_TOOL]),
      toolSearch: toolSearchLoaded,
    });
    try {
      assert.ok(!fixture.started.includes(LATE_TOOL), "the tool is not registered at startup");
      fixture.registerLate();
      await fixture.prompt("go");
      assert.ok(fixture.session.getActiveToolNames().includes(LATE_TOOL));
    } finally {
      await fixture.close();
    }
  });
}

for (const [tools, kept] of [
  [`-${LATE_TOOL}`, false],
  [`-${LATE_TOOL},+${LATE_TOOL}`, true],
  [`+${LATE_TOOL},-${LATE_TOOL}`, false],
  ["-read", true],
] as const) {
  for (const recorded of [
    ["read", "tool_search", LATE_TOOL],
    ["read", "tool_search", UNRECORDED_TOOL, LATE_TOOL],
  ]) {
    const loadout = recorded.includes(UNRECORDED_TOOL) ? " after a lean narrowing" : "";
    test(`real Pi session: --tools ${tools} ${kept ? "keeps" : "removes"} the resumed late tool${loadout}`, async () => {
      const argv = process.argv;
      process.argv = [...argv.slice(0, 2), "--tools", tools];
      try {
        const fixture = await lateToolFixture({
          resume: sessionThatRecorded(recorded),
          tools: tools.split(","),
        });
        try {
          fixture.registerLate();
          await fixture.prompt("go");
          assert.equal(fixture.session.getActiveToolNames().includes(LATE_TOOL), kept);
        } finally {
          await fixture.close();
        }
      } finally {
        process.argv = argv;
      }
    });
  }
}

test("real Pi session: a tool the transcript removed stays inactive after resume", async () => {
  const fixture = await lateToolFixture({
    resume: sessionThatRecorded(["read", "tool_search", LATE_TOOL], [LATE_TOOL]),
  });
  try {
    fixture.registerLate();
    await fixture.prompt("go");
    assert.ok(!fixture.session.getActiveToolNames().includes(LATE_TOOL));
  } finally {
    await fixture.close();
  }
});

test("loading for a subagent child registers no tool_search; the child gets its scoped copy", async () => {
  const slot = Symbol.for("pi-subagents:manager");
  const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
  Object.defineProperty(globalThis, slot, {
    configurable: true,
    writable: true,
    value: { isChildSessionContext: () => true, isChildSessionId: () => false },
  });
  try {
    assert.deepEqual((await fakeHost([searchTool], [])).registered, []);
  } finally {
    if (previous) Object.defineProperty(globalThis, slot, previous);
    else Reflect.deleteProperty(globalThis, slot);
  }
});

test("real Pi session: tool_search activates a direct tool the lean surface withholds, and it stays", async () => {
  const fixture = await lateToolFixture();
  try {
    assert.ok(!fixture.started.includes(UNRECORDED_TOOL), "the lean surface withholds it");
    assert.deepEqual(await runToolSearch(fixture.session, "extra direct"), [UNRECORDED_TOOL]);
    const before = fixture.session.getActiveToolNames();
    assert.deepEqual(
      before.slice(0, fixture.started.length),
      fixture.started,
      "activation only adds",
    );
    await fixture.prompt("go");
    assert.ok(fixture.session.getActiveToolNames().includes(UNRECORDED_TOOL));
  } finally {
    await fixture.close();
  }
});

test("real Pi session: in Code Mode tool_search lists exec-callable tools and loads nothing", async () => {
  const codeMode: ExtensionFactory = (pi) => {
    for (const name of ["exec", "wait", "symbol_search"]) {
      pi.registerTool({
        name,
        label: name,
        description: name,
        parameters: hostParams(obj({}, { open: true })),
        execute: () => Promise.resolve({ content: [{ type: "text", text: name }], details: {} }),
      });
    }
  };
  const fixture = await sdkSession([toolSearch, codeMode]);
  try {
    const { session } = fixture;
    await new Promise((resolve) => setImmediate(resolve));
    session.setActiveToolsByName(["exec", "wait", "tool_search"]);
    const active = session.getActiveToolNames();
    const definition = session.getToolDefinition("tool_search");
    assert.ok(definition);
    const result = await definition.execute(
      "search",
      { query: "symbol_search" },
      undefined,
      undefined,
      defaultExtensionToolContext(),
    );
    const details = result.details;
    assert.ok(CodeModeSearch.check(details), "Code Mode search reports its matches");
    assert.equal(details.mode, "code");
    assert.deepEqual(details.loaded, []);
    assert.equal(details.tools[0]?.name, "symbol_search");
    assert.match(details.tools[0]?.call ?? "", /^tools\.symbol_search\(\) inside exec$/);
    assert.deepEqual(session.getActiveToolNames(), active, "the active tool set is unchanged");
  } finally {
    await fixture.close();
  }
});

const UNDECLARABLE_TOOL = "mcp__atlas__aggregate";
const DECLARABLE_TOOL = "mcp__atlas__find";

const ToolSearchDetails = compile(
  obj(
    {
      loaded: arr(str()),
      tools: arr(obj({ name: str(), call: str() }, { open: true })),
    },
    { open: true },
  ),
);

function registerAtlasTools(pi: ExtensionAPI): void {
  for (const [name, description, parameters] of [
    [
      UNDECLARABLE_TOOL,
      "Aggregate Atlas documents with a vector search stage",
      hostParams(obj({ $vectorSearch: str() })),
    ],
    [DECLARABLE_TOOL, "Find Atlas documents by query", hostParams(obj({ query: str() }))],
  ] as const) {
    pi.registerTool({
      name,
      label: name,
      description,
      parameters,
      exposure: "codemode",
      execute: () => Promise.resolve({ content: [{ type: "text", text: name }], details: {} }),
    });
  }
}

function declaredTools(context: TranscriptContext): string[] {
  const declared = new Set<string>();
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsRemoved ?? []) declared.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) declared.add(tool.name);
  }
  return [...declared];
}

interface AtlasFixture {
  session: AgentSession;
  requests: string[][];
  registerLate(): void;
  prompt(text: string): Promise<void>;
  close(): Promise<void>;
}

async function atlasFixture(options: {
  resume?: FileEntry[];
  registerAtStart: boolean;
}): Promise<AtlasFixture> {
  const faux = createFauxCore({
    provider: "faux-atlas",
    api: "faux-atlas-api",
    models: [{ id: "m" }],
  });
  let host: ExtensionAPI | undefined;
  const atlas: ExtensionFactory = (pi) => {
    host = pi;
    pi.registerProvider("faux-atlas", {
      baseUrl: "http://127.0.0.1.invalid",
      apiKey: "inert",
      api: faux.api,
      authHeader: false,
      models: faux.models.map((model) => ({ ...model, name: model.id })),
      streamSimple: faux.streamSimple,
    });
    if (options.registerAtStart) registerAtlasTools(pi);
  };
  const fixture = await sdkSession([toolSearch, atlas], options.resume);
  const { session, modelRuntime } = fixture;
  const model = modelRuntime.getModel("faux-atlas", "m");
  assert.ok(model, "faux model registered");
  await session.setModel(model);
  await new Promise((resolve) => setImmediate(resolve));
  const requests: string[][] = [];
  return {
    session,
    requests,
    registerLate: () => {
      assert.ok(host, "fixture extension loaded");
      registerAtlasTools(host);
    },
    prompt: async (text) => {
      faux.setResponses([
        (context) => {
          requests.push(declaredTools(context));
          return fauxAssistantMessage([fauxText("done")]);
        },
      ]);
      await session.prompt(text);
    },
    close: () => fixture.close(),
  };
}

test("real Pi session: tool_search never loads a tool whose schema providers reject, and names its exec call", async () => {
  const fixture = await atlasFixture({ registerAtStart: true });
  try {
    const { session } = fixture;
    const definition = session.getToolDefinition("tool_search");
    assert.ok(definition);
    const result = await definition.execute(
      "search",
      { query: "atlas documents" },
      undefined,
      undefined,
      defaultExtensionToolContext(),
    );
    const details = result.details;
    assert.ok(ToolSearchDetails.check(details), "tool_search reports its matches");
    assert.deepEqual(details.loaded, [DECLARABLE_TOOL]);
    const undeclarable = details.tools.find((tool) => tool.name === UNDECLARABLE_TOOL);
    assert.ok(undeclarable, "the undeclarable tool is still listed");
    assert.match(
      undeclarable.call,
      /^not loaded: .* call it only as tools\.mcp__atlas__aggregate\(.*\) inside exec$/,
    );
    assert.ok(session.getCallableToolNames().includes(UNDECLARABLE_TOOL), "exec can call it");
    await fixture.prompt("go");
    const declared = fixture.requests[0];
    assert.ok(declared, "the request ran");
    assert.ok(declared.includes(DECLARABLE_TOOL));
    assert.ok(!declared.includes(UNDECLARABLE_TOOL));
  } finally {
    await fixture.close();
  }
});

for (const registerAtStart of [true, false]) {
  const timing = registerAtStart ? "registered at startup" : "registered after resume";
  test(`real Pi session: a recorded tool whose schema providers reject is not restored when ${timing}`, async () => {
    const fixture = await atlasFixture({
      resume: sessionThatRecorded(["read", "tool_search", UNDECLARABLE_TOOL, DECLARABLE_TOOL]),
      registerAtStart,
    });
    try {
      if (!registerAtStart) fixture.registerLate();
      await fixture.prompt("go");
      const declared = fixture.requests[0];
      assert.ok(declared, "the request ran");
      assert.ok(declared.includes(DECLARABLE_TOOL), "a declarable recorded tool is restored");
      assert.ok(!declared.includes(UNDECLARABLE_TOOL), "the undeclarable tool is never declared");
      assert.ok(!fixture.session.getActiveToolNames().includes(UNDECLARABLE_TOOL));
    } finally {
      await fixture.close();
    }
  });
}
