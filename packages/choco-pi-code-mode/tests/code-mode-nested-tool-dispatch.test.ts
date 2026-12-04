import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  createBashTool,
  createBashToolDefinition,
  createSyntheticSourceInfo,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bool, compile, num, obj, opt, str } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { hostParams } from "../src/schema-bridge.ts";
import { isObjectValue } from "../src/tools/boundary.ts";
import type { BoundaryValue } from "../src/tools/boundary.ts";
import { toNestedTool } from "../src/adapter/code-mode/nested-tool-adapter.ts";
import { collectBridgedTools } from "../src/tools/code-mode/registered-tool-bridge.ts";
import { createToolContextFixture } from "./tool-context-fixture.ts";

const isShellResult = compile(
  obj(
    {
      output: str(),
      truncated: bool(),
      full_output_path: opt(str()),
      exit_code: num(),
      wall_time_seconds: num(),
    },
    { open: true },
  ),
).check;

async function scratchDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-nested-dispatch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function shellResult(value: BoundaryValue) {
  assert.ok(isShellResult(value), `not a shell result: ${JSON.stringify(value)}`);
  return value;
}

function nestedBash(cwd: string) {
  const {
    renderCall: _typedCallRenderer,
    renderResult: _typedResultRenderer,
    ...definition
  } = createBashToolDefinition(cwd, { exposeSessionEnvironment: false });
  return toNestedTool(definition, "await tools.bash({ command })");
}

function directContext(cwd: string) {
  return { cwd, toolCallId: "exec-1", extensionContext: createToolContextFixture({ cwd }) };
}

test("nested bash with empty output resolves to an empty string", async (t) => {
  const cwd = await scratchDir(t);
  const value = await nestedBash(cwd).invoke(
    { command: "true" },
    directContext(cwd),
    new AbortController().signal,
  );
  const result = shellResult(value);
  assert.equal(result.output, "");
  assert.notEqual(result.output, "(no output)");
  assert.equal(result.exit_code, 0);
  assert.equal(result.truncated, false);
  assert.equal(result.full_output_path, undefined);
});

test("nested bash failure propagates its non-zero exit code and output", async (t) => {
  const cwd = await scratchDir(t);
  const value = await nestedBash(cwd).invoke(
    { command: "printf 'boom'; exit 3" },
    directContext(cwd),
    new AbortController().signal,
  );
  const result = shellResult(value);
  assert.equal(result.exit_code, 3);
  assert.equal(result.output, "boom");
});

test("nested bash truncation surfaces truncated and the full output path", async (t) => {
  const cwd = await scratchDir(t);
  const value = await nestedBash(cwd).invoke(
    { command: "head -c 1572864 /dev/zero | tr '\\0' a" },
    directContext(cwd),
    new AbortController().signal,
  );
  const result = shellResult(value);
  const fullOutputPath = result.full_output_path;
  if (fullOutputPath) t.after(() => rm(fullOutputPath, { force: true }));
  assert.equal(result.exit_code, 0);
  assert.equal(result.truncated, true);
  assert.ok(fullOutputPath);
  await access(fullOutputPath);
  assert.match(result.output, /\[\.\.\. \d+ bytes omitted \.\.\.\]/);
  assert.ok(result.output.length < 1572864);
});

test("the direct path hands the caller's own tool context to execute", async () => {
  const extensionContext = createToolContextFixture();
  let received: ExtensionToolContext | undefined;
  const tool = toNestedTool(
    {
      name: "probe",
      label: "probe",
      description: "probe",
      parameters: hostParams(obj({}, { open: true })),
      execute(_id, _params, _signal, _onUpdate, ctx) {
        received = ctx;
        return Promise.resolve({ content: [{ type: "text", text: "" }], details: undefined });
      },
    },
    "await tools.probe()",
  );
  const value = await tool.invoke(
    {},
    { cwd: "/tmp", extensionContext },
    new AbortController().signal,
  );
  assert.equal(received, extensionContext);
  assert.equal(value, "(no output)", "non-shell text fallback is unchanged");
});

function bridged(definition: ToolDefinition) {
  const [tool] = collectBridgedTools({
    getAllRegisteredTools: () => [
      { definition, sourceInfo: createSyntheticSourceInfo("test", { source: "test" }) },
    ],
  });
  assert.ok(tool);
  return tool;
}

test("callable bridged tools dispatch through ctx.executeTool", async (t) => {
  const cwd = await scratchDir(t);
  const bashTool = createBashTool(cwd, { exposeSessionEnvironment: false });
  let directExecutions = 0;
  const calls: Array<{ name: string; args: unknown; signal: AbortSignal | undefined }> = [];
  const bashValidator = compile(bashTool.parameters, {
    formats,
    coerce: true,
    unresolvedRefs: "reject",
  });
  const extensionContext = createToolContextFixture({
    cwd,
    tools: [
      {
        ...bashTool,
        execute: (id, params, signal, onUpdate) => {
          const parsed = bashValidator.parse(params);
          assert.ok(parsed.ok);
          return bashTool.execute(id, parsed.value, signal, onUpdate);
        },
      },
    ],
    async executeTool(name, args, options) {
      calls.push({ name, args, signal: options?.signal });
      assert.ok(bashValidator.check(args));
      const toolCall = {
        type: "toolCall" as const,
        id: `exec-1/${calls.length}`,
        name,
        arguments: { command: args.command },
      };
      const result = await bashTool.execute(toolCall.id, args, options?.signal);
      return { toolCall, result, isError: result.isError === true };
    },
  });
  const tool = bridged({
    name: "bash",
    label: "bash",
    description: "bash",
    parameters: bashTool.parameters,
    execute() {
      directExecutions += 1;
      return Promise.reject(new Error("direct execution must not run"));
    },
  });
  const controller = new AbortController();
  const context = { cwd, toolCallId: "exec-1", extensionContext };

  const empty = shellResult(await tool.invoke({ command: "true" }, context, controller.signal));
  assert.equal(empty.output, "");

  const failed = shellResult(
    await tool.invoke({ command: "printf 'bad'; exit 4" }, context, controller.signal),
  );
  assert.equal(failed.exit_code, 4);
  assert.equal(failed.output, "bad");

  assert.equal(directExecutions, 0);
  assert.deepEqual(
    calls.map((call) => [call.name, call.args]),
    [
      ["bash", { command: "true" }],
      ["bash", { command: "printf 'bad'; exit 4" }],
    ],
  );
  assert.ok(calls.every((call) => call.signal === controller.signal));
});

test("session errors without structured content reject with the tool's text", async () => {
  const definition: ToolDefinition = {
    name: "lookup",
    label: "lookup",
    description: "lookup",
    parameters: hostParams(obj({ key: str() }, { open: true })),
    execute() {
      return Promise.reject(new Error("direct execution must not run"));
    },
  };
  const extensionContext = createToolContextFixture({
    tools: [
      {
        ...definition,
        execute: () => Promise.resolve({ content: [], details: undefined }),
      },
    ],
    executeTool(name, args) {
      return Promise.resolve({
        toolCall: { type: "toolCall", id: "exec-1/1", name, arguments: {} },
        result: {
          content: [{ type: "text", text: `blocked ${isObjectValue(args) ? "object" : "?"}` }],
          details: {},
        },
        isError: true,
      });
    },
  });
  await assert.rejects(
    bridged(definition).invoke(
      { key: "a" },
      { cwd: "/tmp", toolCallId: "exec-1", extensionContext },
      new AbortController().signal,
    ),
    /blocked object/,
  );
});

test("registered tools the session cannot call keep running their definition", async () => {
  let directExecutions = 0;
  const extensionContext = createToolContextFixture();
  const tool = bridged({
    name: "inactive",
    label: "inactive",
    description: "inactive",
    parameters: hostParams(obj({}, { open: true })),
    execute(_id, _params, _signal, _onUpdate, ctx) {
      return new Promise((resolve) => {
        directExecutions += 1;
        assert.equal(ctx, extensionContext);
        resolve({ content: [{ type: "text", text: "ran" }], details: undefined });
      });
    },
  });
  assert.equal(
    await tool.invoke({}, { cwd: "/tmp", extensionContext }, new AbortController().signal),
    "ran",
  );
  assert.equal(directExecutions, 1);
});

function detailsProbe(details: BoundaryValue | undefined, text = "page body") {
  return toNestedTool(
    {
      name: "fetch_probe",
      label: "fetch_probe",
      description: "fetch_probe",
      parameters: hostParams(obj({}, { open: true })),
      execute() {
        return Promise.resolve({ content: [{ type: "text", text }], details });
      },
    },
    "await tools.fetch_probe()",
  );
}

async function invokeProbe(details: BoundaryValue | undefined, text?: string) {
  return detailsProbe(details, text).invoke(
    {},
    { cwd: "/tmp", extensionContext: createToolContextFixture() },
    new AbortController().signal,
  );
}

test("results naming stored content keep their response id and cheap scalars as snake_case", async () => {
  const value = await invokeProbe({
    responseId: "resp-1",
    urlCount: 1,
    successful: 1,
    truncated: true,
    title: "Example",
    urls: ["https://example.com"],
    nested: { large: true },
    prompt: "x".repeat(300),
    ratio: Number.NaN,
    nextOffset: null,
  });
  assert.deepEqual(value, {
    output: "page body",
    response_id: "resp-1",
    url_count: 1,
    successful: 1,
    truncated: true,
    title: "Example",
  });
});

test("web_search search_id results keep the id; empty text keeps the no-output marker", async () => {
  assert.deepEqual(await invokeProbe({ searchId: "search-1", fetchId: null, queryCount: 2 }, ""), {
    output: "(no output)",
    search_id: "search-1",
    query_count: 2,
  });
});

test("results without a retrievable id stay text", async () => {
  assert.equal(await invokeProbe({ urlCount: 1, successful: 1 }), "page body");
  assert.equal(await invokeProbe({ responseId: 7 }), "page body");
  assert.equal(await invokeProbe(undefined), "page body");
});

test("session-dispatched results keep their response_id", async () => {
  const definition: ToolDefinition = {
    name: "fetch_content",
    label: "fetch_content",
    description: "fetch_content",
    parameters: hostParams(obj({ url: str() }, { open: true })),
    execute() {
      return Promise.reject(new Error("direct execution must not run"));
    },
  };
  const extensionContext = createToolContextFixture({
    tools: [{ ...definition, execute: () => Promise.resolve({ content: [], details: undefined }) }],
    executeTool(name) {
      return Promise.resolve({
        toolCall: { type: "toolCall", id: "exec-1/1", name, arguments: {} },
        result: {
          content: [{ type: "text", text: "fetched" }],
          details: { responseId: "resp-2", urls: ["https://example.com"], urlCount: 1 },
        },
        isError: false,
      });
    },
  });
  assert.deepEqual(
    await bridged(definition).invoke(
      { url: "https://example.com" },
      { cwd: "/tmp", toolCallId: "exec-1", extensionContext },
      new AbortController().signal,
    ),
    { output: "fetched", response_id: "resp-2", url_count: 1 },
  );
});

test("session shell tools preserve full_output_error for zero and non-zero exits", async () => {
  const definition: ToolDefinition = {
    name: "powershell",
    label: "powershell",
    description: "powershell",
    parameters: hostParams(obj({ command: str() }, { open: true })),
    execute() {
      return Promise.reject(new Error("direct execution must not run"));
    },
  };
  const okStructured = {
    output: "truncated ok",
    truncated: true,
    full_output_error: "ENOSPC: no space left on device",
    exit_code: 0,
    wall_time_seconds: 0.4,
  };
  const failStructured = {
    output: "truncated boom",
    truncated: true,
    full_output_error: "EACCES: permission denied",
    exit_code: 2,
    wall_time_seconds: 0.9,
  };
  let callIndex = 0;
  const extensionContext = createToolContextFixture({
    tools: [{ ...definition, execute: () => Promise.resolve({ content: [], details: undefined }) }],
    executeTool(name) {
      callIndex += 1;
      const isFailure = callIndex === 2;
      return Promise.resolve({
        toolCall: { type: "toolCall", id: `exec-1/${callIndex}`, name, arguments: {} },
        result: {
          content: [{ type: "text", text: isFailure ? "failed" : "ok" }],
          details: undefined,
          structuredContent: isFailure ? failStructured : okStructured,
        },
        isError: isFailure,
      });
    },
  });
  const tool = bridged(definition);
  const ctx = { cwd: "/tmp", toolCallId: "exec-1", extensionContext };

  assert.deepEqual(
    await tool.invoke({ command: "Write-Output ok" }, ctx, new AbortController().signal),
    okStructured,
  );
  assert.deepEqual(
    await tool.invoke({ command: "exit 2" }, ctx, new AbortController().signal),
    failStructured,
  );
});

test("MCP tools pass through structuredContent for normal and isError results", async () => {
  const definition: ToolDefinition = {
    name: "mcp_query",
    label: "mcp_query",
    description: "mcp_query",
    parameters: hostParams(obj({ query: str() }, { open: true })),
    execute() {
      return Promise.reject(new Error("direct execution must not run"));
    },
  };
  const normalPayload = {
    content: [{ type: "text", text: "rows: 2" }],
    structuredContent: { rows: [1, 2], total: 2 },
    isError: false,
  };
  const errorPayload = {
    content: [{ type: "text", text: "rate limited" }],
    structuredContent: { code: "RATE_LIMITED", retryAfterMs: 5000 },
    isError: true,
  };
  let callIndex = 0;
  const extensionContext = createToolContextFixture({
    tools: [{ ...definition, execute: () => Promise.resolve({ content: [], details: undefined }) }],
    executeTool(name) {
      callIndex += 1;
      const isError = callIndex === 2;
      return Promise.resolve({
        toolCall: { type: "toolCall", id: `exec-1/${callIndex}`, name, arguments: {} },
        result: {
          content: [{ type: "text", text: isError ? "rate limited" : "rows: 2" }],
          details: undefined,
          structuredContent: isError ? errorPayload : normalPayload,
        },
        isError,
      });
    },
  });
  const tool = bridged(definition);
  const ctx = { cwd: "/tmp", toolCallId: "exec-1", extensionContext };

  assert.deepEqual(
    await tool.invoke({ query: "SELECT 1" }, ctx, new AbortController().signal),
    normalPayload,
  );
  assert.deepEqual(
    await tool.invoke({ query: "SELECT 2" }, ctx, new AbortController().signal),
    errorPayload,
  );
});

test("read returns structured image block instead of flattening content and details", async () => {
  const imageStructured = {
    type: "image",
    data: "iVBORw0KGgo=",
    mimeType: "image/png",
    note: "Read image file [image/png]",
  };
  const definition: ToolDefinition = {
    name: "read",
    label: "read",
    description: "read",
    parameters: hostParams(obj({ path: str() }, { open: true })),
    execute() {
      return Promise.resolve({
        content: [
          { type: "text", text: imageStructured.note },
          { type: "image", data: imageStructured.data, mimeType: imageStructured.mimeType },
        ],
        details: undefined,
        structuredContent: imageStructured,
      });
    },
  };
  const extensionContext = createToolContextFixture({
    tools: [{ ...definition, execute: () => Promise.resolve({ content: [], details: undefined }) }],
    async executeTool(name) {
      const result = await definition.execute(
        "exec-1/1",
        { path: "shot.png" },
        new AbortController().signal,
        undefined,
        extensionContext,
      );
      return {
        toolCall: { type: "toolCall", id: "exec-1/1", name, arguments: { path: "shot.png" } },
        result,
        isError: false,
      };
    },
  });
  const ctx = { cwd: "/tmp", toolCallId: "exec-1", extensionContext };

  assert.deepEqual(
    await bridged(definition).invoke({ path: "shot.png" }, ctx, new AbortController().signal),
    imageStructured,
  );
  assert.deepEqual(
    await toNestedTool(definition, "await tools.read({ path })").invoke(
      { path: "shot.png" },
      ctx,
      new AbortController().signal,
    ),
    imageStructured,
  );
});

test("explicit resultValue override still takes precedence over structuredContent", async () => {
  const tool = toNestedTool(
    {
      name: "custom_override",
      label: "custom_override",
      description: "custom_override",
      parameters: hostParams(obj({}, { open: true })),
      execute() {
        return Promise.resolve({
          content: [{ type: "text", text: "ignored" }],
          details: { raw: true },
          structuredContent: { fromStructured: true },
        });
      },
    },
    "await tools.custom_override()",
    {},
    { resultValue: () => ({ overridden: true }) },
  );
  assert.deepEqual(
    await tool.invoke(
      {},
      { cwd: "/tmp", extensionContext: createToolContextFixture() },
      new AbortController().signal,
    ),
    { overridden: true },
  );
});
