import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createEventBus,
  createExtensionRuntime,
  createSyntheticSourceInfo,
  type CustomEntry,
  type ExtensionAPI,
  type SessionEntry,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/index.js";
import { readCodemodeStore } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/execute.js";
import { isObjectValue, isStringValue, type BoundaryValue } from "../src/tools/boundary.ts";
import { hostParams } from "../src/schema-bridge.ts";
import { codeModeHostBinaryPath } from "../src/tools/code-mode/binary.ts";
import { CATALOG_TOOL_NAME } from "../src/tools/code-mode/catalog-tool-name.ts";
import { CodeModeHostClient } from "../src/tools/code-mode/host-client.ts";
import {
  CODEMODE_STORE_ENTRY_TYPE,
  type CodemodeStoreEntryData,
  STORE_BRIDGE_TOOL_NAME,
} from "../src/tools/code-mode/session-store.ts";
import { formatRuntimeResponseWithArtifacts } from "../src/tools/code-mode/tool-result.ts";
import { registerCodeModeTools } from "../src/tools/code-mode/tools.ts";
import type {
  CodeModeToolDefinition,
  ProgrammaticCodeModeToolDefinition,
  RuntimeResponse,
  ToolExecutionContext,
} from "../src/tools/code-mode/types.ts";
import {
  makeExtensionToolContext,
  makeReadonlySessionManager,
} from "../../../tests/helpers/host-fixtures.ts";
import { makeToolLoadout } from "./host-fixtures.ts";

function namedAgentTool(name: string): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: hostParams(obj({}, { open: true })),
    execute: () => Promise.resolve({ content: [], details: undefined }),
  };
}

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8G8AAAAASUVORK5CYII=";

function textOutputs(response: RuntimeResponse): string[] {
  return response.contentItems
    .filter((item) => item.type === "input_text" && isStringValue(item.text))
    .map((item) => item.text ?? "");
}

function makeBranchContext(
  branch: SessionEntry[],
  onCommit: (delta: CodemodeStoreEntryData) => void,
): ToolExecutionContext {
  const extensionContext = makeExtensionToolContext({
    cwd: process.cwd(),
    hasUI: false,
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => "parity-session",
      getBranch: () => [...branch],
      getLeafId: () => (branch.length > 0 ? branch[branch.length - 1]!.id : null),
    }),
  });
  return {
    cwd: process.cwd(),
    extensionContext,
    commitStoreEntries: onCommit,
  };
}

function appendStoreEntry(branch: SessionEntry[], delta: CodemodeStoreEntryData): void {
  const entry: CustomEntry = {
    type: "custom",
    id: `store-${branch.length + 1}`,
    parentId: branch.length > 0 ? branch[branch.length - 1]!.id : null,
    timestamp: new Date().toISOString(),
    customType: CODEMODE_STORE_ENTRY_TYPE,
    data: delta,
  };
  branch.push(entry);
}
function sampleCatalogTools(): CodeModeToolDefinition[] {
  const weatherTool: ProgrammaticCodeModeToolDefinition = {
    name: "mcp_weather_forecast",
    usage: "await tools.mcp_weather_forecast({ city })",
    summary: "Fetch weather forecast for a city.",
    description: "Returns a multi-day weather forecast for the requested city.",
    deferLoading: true,
    exposure: "deferred",
    kind: "function",
    namespace: {
      name: "mcp:weather",
      aliases: ["weather"],
      description: "Weather forecast tools",
      instructions: "Always pass an ISO country code with ambiguous cities.",
    },
    inputSchema: {
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city"],
    },
    promptGuidelines: ["Prefer metric units."],
    invoke(input) {
      return Promise.resolve({ ok: true, input });
    },
  };
  const hiddenTool: ProgrammaticCodeModeToolDefinition = {
    name: "secret_hidden_tool",
    usage: "await tools.secret_hidden_tool()",
    description: "Must not be discoverable.",
    deferLoading: true,
    exposure: "hidden",
    kind: "function",
    inputSchema: { type: "object", properties: {} },
    invoke() {
      return Promise.resolve(null);
    },
  };
  return [weatherTool, hiddenTool];
}

const binary = codeModeHostBinaryPath();
const client = new CodeModeHostClient({ binary, tools: [] });
test.after(async () => {
  await client.shutdown();
});

test("live host: console.* emits <console_output> on normal return, thrown error, and yield_control + wait", async () => {
  const ctx = makeBranchContext([], () => {});

  const normal = await client.execute(
    [
      'console.log("hello", 42);',
      'console.warn("careful");',
      'console.error("oops");',
      'return "done";',
    ].join("\n"),
    ctx,
  );
  assert.equal(normal.kind, "result");
  assert.equal(normal.errorText, undefined);
  assert.deepEqual(textOutputs(normal), [
    "done",
    "<console_output>\nhello 42\ncareful\noops\n</console_output>",
  ]);

  const errored = await client.execute(
    ['console.log("before-boom");', 'throw new Error("boom-console");'].join("\n"),
    ctx,
  );
  assert.equal(errored.kind, "result");
  assert.match(errored.errorText ?? "", /boom-console/);
  assert.ok(
    textOutputs(errored).some(
      (item) => item === "<console_output>\nbefore-boom\n</console_output>",
    ),
  );

  const yielded = await client.execute(
    [
      'console.log("phase-1");',
      "yield_control();",
      "await new Promise((resolve) => setTimeout(resolve, 25));",
      'console.log("phase-2");',
      'return "resumed";',
    ].join("\n"),
    ctx,
  );
  assert.equal(yielded.kind, "yielded");
  assert.deepEqual(textOutputs(yielded), ["<console_output>\nphase-1\n</console_output>"]);

  const resumed = await client.wait(yielded.cellId, 5_000, ctx);
  assert.equal(resumed.kind, "result");
  assert.equal(resumed.errorText, undefined);
  assert.deepEqual(textOutputs(resumed), [
    "resumed",
    "<console_output>\nphase-2\n</console_output>",
  ]);
});

test("live host: top-level return, trailing comments, and exact 1-based line numbers", async () => {
  const ctx = makeBranchContext([], () => {});

  const strRes = await client.execute('return "plain-text"; // trailing', ctx);
  assert.equal(strRes.kind, "result");
  assert.equal(strRes.errorText, undefined);
  assert.deepEqual(textOutputs(strRes), ["plain-text"]);

  const objRes = await client.execute("return { ok: true, count: 3 }; // end", ctx);
  assert.equal(objRes.kind, "result");
  assert.equal(objRes.errorText, undefined);
  assert.deepEqual(textOutputs(objRes), ['{"ok":true,"count":3}']);

  const undefRes = await client.execute("const x = 1; return undefined;", ctx);
  assert.equal(undefRes.kind, "result");
  assert.equal(undefRes.errorText, undefined);
  assert.deepEqual(textOutputs(undefRes), []);

  const line1Err = await client.execute('throw new Error("fail-line-1"); // comment', ctx);
  assert.equal(line1Err.kind, "result");
  assert.match(line1Err.errorText ?? "", /fail-line-1/);
  assert.match(line1Err.errorText ?? "", /:1:/);

  const line3Err = await client.execute(
    ["const a = 1;", "const b = 2;", 'throw new Error("fail-line-3"); // end'].join("\n"),
    ctx,
  );
  assert.equal(line3Err.kind, "result");
  assert.match(line3Err.errorText ?? "", /fail-line-3/);
  assert.match(line3Err.errorText ?? "", /:3:/);

  const syntaxErr = await client.execute(["const ok = 1;", "const broken = (;"].join("\n"), ctx);
  assert.equal(syntaxErr.kind, "result");
  assert.ok(syntaxErr.errorText);
  assert.match(syntaxErr.errorText, /SyntaxError|Unexpected token/i);
});

test("live host: store/load persists across cells, rolls back on throw, commits after yield+wait, and flushes on exit()", async () => {
  const branch: SessionEntry[] = [];
  const commit = (delta: CodemodeStoreEntryData) => {
    appendStoreEntry(branch, delta);
  };

  const first = await client.execute(
    ['store("counter", 1);', 'store("meta", { nested: true });', 'return load("counter");'].join(
      "\n",
    ),
    makeBranchContext(branch, commit),
  );
  assert.equal(first.kind, "result");
  assert.equal(first.errorText, undefined);
  assert.deepEqual(textOutputs(first), ["1"]);
  assert.equal(
    (first.traces ?? []).some(
      (t) => t.name === STORE_BRIDGE_TOOL_NAME || t.name === CATALOG_TOOL_NAME,
    ),
    false,
  );
  assert.equal(branch.length, 1);

  const second = await client.execute(
    'return { counter: load("counter"), meta: load("meta") };',
    makeBranchContext(branch, commit),
  );
  assert.equal(second.kind, "result");
  assert.equal(second.errorText, undefined);
  assert.deepEqual(textOutputs(second), ['{"counter":1,"meta":{"nested":true}}']);

  const failed = await client.execute(
    ['store("counter", 999);', 'throw new Error("rollback-me");'].join("\n"),
    makeBranchContext(branch, commit),
  );
  assert.equal(failed.kind, "result");
  assert.match(failed.errorText ?? "", /rollback-me/);
  assert.equal(branch.length, 1);

  const afterRollback = await client.execute(
    'return load("counter");',
    makeBranchContext(branch, commit),
  );
  assert.deepEqual(textOutputs(afterRollback), ["1"]);

  const yieldCtx = makeBranchContext(branch, commit);
  const yielded = await client.execute(
    [
      'store("stage", "before-yield");',
      "yield_control();",
      "await new Promise((resolve) => setTimeout(resolve, 25));",
      'store("stage", "after-yield");',
      'return load("stage");',
    ].join("\n"),
    yieldCtx,
  );
  assert.equal(yielded.kind, "yielded");
  assert.equal(branch.length, 1);

  const waited = await client.wait(yielded.cellId, 5_000, yieldCtx);
  assert.equal(waited.kind, "result");
  assert.equal(waited.errorText, undefined);
  assert.deepEqual(textOutputs(waited), ["after-yield"]);
  assert.equal(branch.length, 2);

  const exited = await client.execute(
    ['store("exitedKey", 77);', "exit();", 'store("neverRuns", 1);'].join("\n"),
    makeBranchContext(branch, commit),
  );
  assert.equal(exited.kind, "result");
  assert.equal(exited.errorText, undefined);
  assert.deepEqual(textOutputs(exited), []);
  assert.equal(branch.length, 3);

  const afterExit = await client.execute(
    'return { exitedKey: load("exitedKey"), neverRuns: load("neverRuns") ?? null };',
    makeBranchContext(branch, commit),
  );
  assert.equal(afterExit.kind, "result");
  assert.deepEqual(textOutputs(afterExit), ['{"exitedKey":77,"neverRuns":null}']);
});

test("live host: searchTools, describeTool, and describeNamespace work inside a cell without trace rows", async () => {
  const tools = sampleCatalogTools();
  const ctx = makeBranchContext([], () => {});
  const response = await client.execute(
    [
      'const hits = await searchTools("weather forecast", { namespace: "weather" });',
      'const detail = await describeTool("mcp_weather_forecast");',
      'const ns = await describeNamespace("weather");',
      'const hidden = await describeTool("secret_hidden_tool");',
      "return { hits: hits.map((h) => h.name), detailName: detail?.name, nsName: ns?.name, hidden };",
    ].join("\n"),
    ctx,
    undefined,
    tools,
  );
  assert.equal(response.kind, "result");
  assert.equal(response.errorText, undefined);
  assert.equal(
    (response.traces ?? []).some(
      (t) => t.name === CATALOG_TOOL_NAME || t.name === STORE_BRIDGE_TOOL_NAME,
    ),
    false,
  );
  const outputs = textOutputs(response);
  assert.equal(outputs.length, 1);
  const parsed: unknown = JSON.parse(outputs[0]!);
  assert.deepEqual(parsed, {
    hits: ["mcp_weather_forecast"],
    detailName: "mcp_weather_forecast",
    nsName: "mcp:weather",
    hidden: null,
  });
});

test("live host: api() answers inside a cell and a case variant calls the canonical tool", async () => {
  const tools = sampleCatalogTools();
  const ctx = makeBranchContext([], () => {});
  const response = await client.execute(
    [
      'text(await api("weather"));',
      'text(await api("MCP_Weather_Forecast"));',
      'text(JSON.stringify(await tools.MCP_WEATHER_FORECAST({ city: "Seoul" })));',
    ].join("\n"),
    ctx,
    undefined,
    tools,
  );
  assert.equal(response.kind, "result");
  assert.equal(response.errorText, undefined);
  const [namespace, tool, called] = textOutputs(response);
  assert.match(namespace ?? "", /^\/\/ mcp:weather\n\/\/ Always pass an ISO country code/);
  assert.match(
    namespace ?? "",
    /tools\.mcp_weather_forecast\(args: \{ city: string \/\* City name \*\/ \}\)/,
  );
  assert.match(tool ?? "", /\/\/ - Prefer metric units\./);
  assert.equal(called, JSON.stringify({ ok: true, input: { city: "Seoul" } }));
  assert.deepEqual(
    (response.traces ?? []).map((trace) => trace.name),
    ["mcp_weather_forecast"],
  );
});

test("live host: image() saves to disk with note and over-budget text spills with fullOutputPath", async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), "choco-pi-parity-artifacts-"));
  try {
    const ctx = makeBranchContext([], () => {});
    const imgSource = [
      "image(",
      JSON.stringify(`data:image/png;base64,${ONE_BY_ONE_PNG_BASE64}`),
      ");",
    ].join("");
    const imgResponse = await client.execute(imgSource, ctx);
    assert.equal(imgResponse.kind, "result");
    const formattedImg = await formatRuntimeResponseWithArtifacts(imgResponse, { artifactDir });
    const imageBlock = formattedImg.content.find((block) => block.type === "image");
    assert.ok(imageBlock);
    const savedNote = formattedImg.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .find((block) => block.text.includes("[Image saved to "));
    assert.ok(savedNote);
    const match = /\[Image saved to ([^\s\]]+)/.exec(savedNote.text);
    assert.ok(match?.[1]);
    const imageStat = await stat(match[1]);
    assert.ok(imageStat.size > 0);

    const bigResponse = await client.execute(
      'return "HEAD_MARKER\\n" + "x".repeat(4000) + "\\nTAIL_MARKER";',
      ctx,
    );
    assert.equal(bigResponse.kind, "result");
    assert.equal(bigResponse.errorText, undefined);
    const formattedBig = await formatRuntimeResponseWithArtifacts(bigResponse, {
      artifactDir,
      maxTokens: 100,
    });
    const fullPath = formattedBig.details.fullOutputPath;
    assert.ok(fullPath);
    const truncatedText = formattedBig.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    assert.match(truncatedText, /HEAD_MARKER/);
    assert.match(truncatedText, /TAIL_MARKER/);
    assert.match(truncatedText, /tokens truncated/);
    const spilled = await readFile(fullPath, "utf8");
    assert.ok(spilled.includes("HEAD_MARKER"));
    assert.ok(spilled.includes("TAIL_MARKER"));
    assert.ok(spilled.length > 4000);
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("exec reachesTools, prepareLoadout in only mode, and prompt inlineBudget parity", async () => {
  const eventBus = createEventBus();
  const runtime = createExtensionRuntime();
  let mode: "on" | "only" = "only";
  const inlineBudget = 80;
  runtime.getSettings = () =>
    SettingsManager.inMemory({ codemode: { mode, inlineBudget } }).getSettings();
  const tools: CodeModeToolDefinition[] = Array.from({ length: 12 }, (_, index) => ({
    name: `extra_tool_${index}`,
    usage: `await tools.extra_tool_${index}({})`,
    summary: `Extra bridged tool number ${index} with a descriptive summary.`,
    description: `Extra bridged tool number ${index} with a descriptive summary.`,
    deferLoading: true,
    kind: "function",
    invoke() {
      return Promise.resolve(null);
    },
  }));
  let registration: Awaited<ReturnType<typeof registerCodeModeTools>> | undefined;
  const extension = await loadExtensionFromFactory(
    async (pi: ExtensionAPI) => {
      registration = await registerCodeModeTools(pi, {
        getTools: () => tools,
      });
    },
    process.cwd(),
    eventBus,
    runtime,
    "code-mode-parity-loadout",
  );
  try {
    const execTool = extension.tools.get("exec")?.definition;
    assert.ok(execTool);
    assert.ok(execTool.reachesTools);
    assert.deepEqual(
      execTool.reachesTools({ code: "await tools.alpha({}); await tools.beta({});" }),
      ["alpha", "beta"],
    );
    assert.equal(execTool.reachesTools({ code: 'await searchTools("x");' }), "all");

    assert.ok(execTool.prepareLoadout);
    const loadout = makeToolLoadout({
      declared: ["exec", "wait", "Agent", "edit", "write", "observe_ui", "custom_direct"].map(
        namedAgentTool,
      ),
      callable: ["Agent", "edit", "write", "observe_ui", "custom_direct"].map(namedAgentTool),
    });
    assert.deepEqual(execTool.prepareLoadout(loadout), {
      hiddenDeclarations: ["observe_ui", "custom_direct"],
    });
    const beforeHandlers = extension.handlers.get("before_agent_start") ?? [];
    assert.ok(beforeHandlers.length > 0);
    const ctx = makeExtensionToolContext({ cwd: process.cwd(), hasUI: false });
    let eventResult: BoundaryValue;
    for (const handler of beforeHandlers) {
      const next = await handler({ type: "before_agent_start", systemPrompt: "BASE" }, ctx);
      if (next !== undefined) eventResult = next;
    }
    assert.deepEqual(execTool.prepareLoadout(loadout), {
      hiddenDeclarations: ["custom_direct"],
    });
    mode = "on";
    assert.equal(execTool.prepareLoadout(loadout), undefined);

    assert.ok(
      isObjectValue(eventResult) &&
        "systemPrompt" in eventResult &&
        isStringValue(eventResult.systemPrompt),
    );
    assert.ok(registration);
    const systemPrompt = eventResult.systemPrompt;
    const refreshed = registration.refreshPromptTools(systemPrompt, ctx);
    assert.equal(refreshed, systemPrompt);
  } finally {
    await registration?.shutdown();
  }
});

type ToolParameters = ReturnType<typeof hostParams>;

function registeredLoadoutTools(parameters: ToolParameters, calls: string[]) {
  const readAgentTool: AgentTool = {
    name: "read",
    label: "Read",
    description: "Read a file",
    parameters,
    execute(_id, params) {
      calls.push(`registered:read:${JSON.stringify(params)}`);
      return Promise.resolve({
        content: [{ type: "text", text: "README body" }],
        details: undefined,
      });
    },
  };
  const grepAgentTool: AgentTool = {
    name: "grep",
    label: "Grep",
    description: "Search files",
    parameters,
    execute(_id, params) {
      calls.push(`registered:grep:${JSON.stringify(params)}`);
      return Promise.resolve({
        content: [{ type: "text", text: "match" }],
        details: undefined,
        structuredContent: { matches: ["src/index.ts:1"] },
      });
    },
  };
  const lspAgentTool: AgentTool = {
    name: "lsp_diagnostics",
    label: "LSP Diagnostics",
    description: "Check diagnostics",
    parameters,
    execute(_id, params) {
      calls.push(`registered:lsp_diagnostics:${JSON.stringify(params)}`);
      return Promise.resolve({
        content: [{ type: "text", text: "clean" }],
        details: undefined,
        structuredContent: { errors: 0 },
      });
    },
  };
  const webSearchAgentTool: AgentTool = {
    name: "web_search",
    label: "Web Search",
    description: "Search web",
    parameters,
    execute() {
      calls.push("registered:web_search");
      return Promise.resolve({
        content: [{ type: "text", text: "wrong-path" }],
        details: undefined,
      });
    },
  };
  return { readAgentTool, grepAgentTool, lspAgentTool, webSearchAgentTool };
}

function testCatalogEntry(
  name: string,
  description: string,
  parameters: ToolParameters,
  exposure: "direct" | "deferred",
) {
  return {
    name,
    description,
    parameters,
    exposure,
    sourceInfo: createSyntheticSourceInfo("test", { source: "test" }),
  };
}

function loadoutExecutionContext(webSearchAgentTool: AgentTool, calls: string[]) {
  return makeExtensionToolContext({
    cwd: process.cwd(),
    hasUI: false,
    tools: [webSearchAgentTool],
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => "loadout-session",
      getBranch: () => [],
    }),
    executeTool: (name, args) => {
      calls.push(`executeTool:${name}:${JSON.stringify(args)}`);
      return Promise.resolve({
        toolCall: { type: "toolCall", id: "loadout-call", name, arguments: {} },
        isError: false,
        result: { content: [{ type: "text", text: "session-web-result" }], details: undefined },
      });
    },
  });
}

const LOADOUT_EXEC_CODE = [
  'const r = await tools.read({ query: "README.md" });',
  'const g = await tools.grep({ query: "index" });',
  'const d = await tools.lsp_diagnostics({ query: "src" });',
  'const w = await tools.web_search({ query: "pi" });',
  "return { r, g, d, w };",
].join("\n");

test("live exec dispatches inactive direct tools captured via prepareLoadout.registered and keeps ctx.executeTool for callable tools", async () => {
  const eventBus = createEventBus();
  const runtime = createExtensionRuntime();
  runtime.getSettings = () => SettingsManager.inMemory({ codemode: { mode: "on" } }).getSettings();
  const calls: string[] = [];
  const paramsSchema = hostParams(obj({ query: str() }, { open: true }));
  const { readAgentTool, grepAgentTool, lspAgentTool, webSearchAgentTool } = registeredLoadoutTools(
    paramsSchema,
    calls,
  );
  runtime.getAllTools = () => [
    testCatalogEntry("read", "Read a file", paramsSchema, "direct"),
    testCatalogEntry("grep", "Search files", paramsSchema, "direct"),
    testCatalogEntry("lsp_diagnostics", "Check diagnostics", paramsSchema, "direct"),
    testCatalogEntry("web_search", "Search web", paramsSchema, "deferred"),
  ];
  let registration: Awaited<ReturnType<typeof registerCodeModeTools>> | undefined;
  const extension = await loadExtensionFromFactory(
    async (pi: ExtensionAPI) => {
      registration = await registerCodeModeTools(pi, {
        getTools: () => [],
      });
    },
    process.cwd(),
    eventBus,
    runtime,
    "code-mode-parity-registered-loadout",
  );
  try {
    const execTool = extension.tools.get("exec")?.definition;
    assert.ok(execTool?.prepareLoadout);
    const loadout = makeToolLoadout({
      declared: [namedAgentTool("exec")],
      callable: [webSearchAgentTool],
      registered: [readAgentTool, grepAgentTool, lspAgentTool, webSearchAgentTool],
    });
    execTool.prepareLoadout(loadout);

    const result = await execTool.execute(
      "call-1",
      { code: LOADOUT_EXEC_CODE },
      undefined,
      undefined,
      loadoutExecutionContext(webSearchAgentTool, calls),
    );
    const textOutput = result.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    const payload = textOutput.replace(/^Script completed\n/, "");
    assert.deepEqual(JSON.parse(payload), {
      r: "README body",
      g: { matches: ["src/index.ts:1"] },
      d: { errors: 0 },
      w: "session-web-result",
    });
    assert.deepEqual(calls, [
      'registered:read:{"query":"README.md"}',
      'registered:grep:{"query":"index"}',
      'registered:lsp_diagnostics:{"query":"src"}',
      'executeTool:web_search:{"query":"pi"}',
    ]);
  } finally {
    await registration?.shutdown();
  }
});

test("live host: deleting a persisted key across 3 cells and on exit() replays in Pi 1.7.0 readCodemodeStore", async () => {
  const branch: SessionEntry[] = [];
  const commit = (delta: CodemodeStoreEntryData) => {
    appendStoreEntry(branch, delta);
  };

  const cell1 = await client.execute(
    ['store("ephemeral", "temp");', 'store("keep", "yes");', 'return "c1";'].join("\n"),
    makeBranchContext(branch, commit),
  );
  assert.equal(cell1.kind, "result");
  assert.equal(cell1.errorText, undefined);
  assert.deepEqual(readCodemodeStore(branch), { ephemeral: "temp", keep: "yes" });

  const cell2 = await client.execute(
    ['store("ephemeral", undefined);', 'return load("ephemeral") === undefined;'].join("\n"),
    makeBranchContext(branch, commit),
  );
  assert.equal(cell2.kind, "result");
  assert.equal(cell2.errorText, undefined);
  assert.deepEqual(textOutputs(cell2), ["true"]);
  assert.deepEqual(readCodemodeStore(branch), { keep: "yes" });

  const cell3 = await client.execute(
    'return { ephemeral: load("ephemeral") === undefined, keep: load("keep") };',
    makeBranchContext(branch, commit),
  );
  assert.equal(cell3.kind, "result");
  assert.equal(cell3.errorText, undefined);
  assert.deepEqual(textOutputs(cell3), ['{"ephemeral":true,"keep":"yes"}']);

  const cell4 = await client.execute(
    ['store("keep", undefined);', "exit();"].join("\n"),
    makeBranchContext(branch, commit),
  );
  assert.equal(cell4.kind, "result");
  assert.equal(cell4.errorText, undefined);
  assert.deepEqual(readCodemodeStore(branch), {});

  const cell5 = await client.execute(
    'return load("keep") === undefined;',
    makeBranchContext(branch, commit),
  );
  assert.equal(cell5.kind, "result");
  assert.equal(cell5.errorText, undefined);
  assert.deepEqual(textOutputs(cell5), ["true"]);
});

test("live host: skips branch store replay without store() and commits only changed keys", async () => {
  const branch: SessionEntry[] = [];
  const committed: CodemodeStoreEntryData[] = [];
  let branchReads = 0;
  const context = (): ToolExecutionContext => ({
    cwd: process.cwd(),
    extensionContext: makeExtensionToolContext({
      cwd: process.cwd(),
      hasUI: false,
      sessionManager: makeReadonlySessionManager({
        getSessionId: () => "replay-session",
        getBranch: () => {
          branchReads += 1;
          return [...branch];
        },
        getLeafId: () => (branch.length > 0 ? branch[branch.length - 1]!.id : null),
      }),
    }),
    commitStoreEntries: (delta) => {
      committed.push(delta);
      appendStoreEntry(branch, delta);
    },
  });

  const seeded = await client.execute(
    ['store("k", { v: 1 });', 'store("j", 2);', 'return "seeded";'].join("\n"),
    context(),
  );
  assert.equal(seeded.kind, "result");
  assert.deepEqual(committed, [{ set: { k: { v: 1 }, j: 2 }, delete: [] }]);

  branchReads = 0;
  const plain = await client.execute("return 1 + 1;", context());
  assert.equal(plain.kind, "result");
  assert.equal(branchReads, 1);

  branchReads = 0;
  const unchanged = await client.execute(
    ['store("k", { v: 1 });', 'store("missing", undefined);', 'return "same";'].join("\n"),
    context(),
  );
  assert.equal(unchanged.kind, "result");
  assert.equal(unchanged.errorText, undefined);
  assert.equal(branchReads, 2);
  assert.equal(committed.length, 1);

  const changed = await client.execute(
    ['store("k", { v: 1 });', 'store("j", 3);', 'store("k2", undefined);', "exit();"].join("\n"),
    context(),
  );
  assert.equal(changed.kind, "result");
  assert.deepEqual(committed.slice(1), [{ set: { j: 3 }, delete: [] }]);
  assert.deepEqual(readCodemodeStore(branch), { k: { v: 1 }, j: 3 });
});

function customLeafEntry(id: string, parentId: string | null): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    customType: "other",
    data: {},
  };
}

interface MutableStoreSession {
  sessionId: string;
  activeBranch: SessionEntry[];
  readonly committed: CodemodeStoreEntryData[];
}

function mutableStoreContext(session: MutableStoreSession): ToolExecutionContext {
  return {
    cwd: process.cwd(),
    extensionContext: makeExtensionToolContext({
      cwd: process.cwd(),
      hasUI: false,
      sessionManager: makeReadonlySessionManager({
        getSessionId: () => session.sessionId,
        getBranch: () => [...session.activeBranch],
        getLeafId: () =>
          session.activeBranch.length > 0
            ? session.activeBranch[session.activeBranch.length - 1]!.id
            : null,
      }),
    }),
    commitStoreEntries: (delta) => session.committed.push(delta),
  };
}

async function storeAcrossYield(
  session: MutableStoreSession,
  key: string,
  value: number,
  changeSessionWhileYielded: () => void,
): Promise<void> {
  const yielded = await client.execute(
    [`store("${key}", ${value});`, "yield_control();", 'return "done";'].join("\n"),
    mutableStoreContext(session),
  );
  assert.equal(yielded.kind, "yielded");
  changeSessionWhileYielded();
  const resumed = await client.wait(yielded.cellId, 5_000, mutableStoreContext(session));
  assert.equal(resumed.kind, "result");
}

test("live host: discards staged store commits when session switches or branch navigates away", async () => {
  const session: MutableStoreSession = {
    sessionId: "session-a",
    activeBranch: [customLeafEntry("leaf-root", null)],
    committed: [],
  };

  await storeAcrossYield(session, "stale_session", 1, () => {
    session.sessionId = "session-b";
  });
  assert.equal(session.committed.length, 0);

  session.sessionId = "session-a";
  await storeAcrossYield(session, "stale_branch", 2, () => {
    session.activeBranch = [customLeafEntry("other-branch-leaf", null)];
  });
  assert.equal(session.committed.length, 0);

  await storeAcrossYield(session, "same_branch", 3, () => {
    session.activeBranch.push(customLeafEntry("other-branch-child", "other-branch-leaf"));
  });
  assert.deepEqual(session.committed, [{ set: { same_branch: 3 }, delete: [] }]);
});
