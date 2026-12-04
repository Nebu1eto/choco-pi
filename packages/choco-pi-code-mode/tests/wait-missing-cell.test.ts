import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";
import type { HostSchema } from "../src/schema-bridge.ts";
import type { BoundaryValue } from "../src/tools/boundary.ts";
import {
  SharedCodeModeRuntime,
  type CodeModeExecutionClient,
} from "../src/tools/code-mode/shared-runtime.ts";
import type { RuntimeResponse } from "../src/tools/code-mode/types.ts";
import type { CodeModeToolDefinition } from "../src/tools/code-mode/types.ts";
import { WAIT_DESCRIPTION } from "../src/tools/code-mode/custom-tool-prompt.ts";
import {
  makeExtensionAPI,
  makeExtensionToolContext,
} from "../../../tests/helpers/host-fixtures.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
      const sourceUrl = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(sourceUrl)) return nextResolve(sourceUrl.href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { registerPublicCodeModeTools } = await import("../src/tools/code-mode/public-tools.ts");

interface WaitTool {
  run(id: string, params: BoundaryValue): Promise<AgentToolResult<unknown>>;
}

class FixtureCodeModeRuntime extends SharedCodeModeRuntime {
  readonly #client: CodeModeExecutionClient;
  readonly #nestedTools: CodeModeToolDefinition[];

  constructor(client: CodeModeExecutionClient, nestedTools: CodeModeToolDefinition[]) {
    super();
    this.#client = client;
    this.#nestedTools = nestedTools;
  }

  override getClient(): Promise<CodeModeExecutionClient> {
    return Promise.resolve(this.#client);
  }

  override collectTools(): CodeModeToolDefinition[] {
    return this.#nestedTools;
  }

  override collectRenderTools(): CodeModeToolDefinition[] {
    return [];
  }

  override useRichRendering(): boolean {
    return false;
  }
}

function waitToolFrom<TParams extends HostSchema, TDetails, TState>(
  tool: ToolDefinition<TParams, TDetails, TState>,
): WaitTool {
  const validator = compile(tool.parameters);
  const isWaitParams = (value: BoundaryValue): value is Parameters<typeof tool.execute>[1] =>
    validator.check(value);
  const ctx = makeExtensionToolContext({ cwd: "/work" });
  return {
    run(id, params) {
      assert.ok(isWaitParams(params), "wait parameters must match the registered schema");
      return tool.execute(id, params, undefined, undefined, ctx);
    },
  };
}

function registerWaitTool(
  client: CodeModeExecutionClient,
  nestedTools: CodeModeToolDefinition[] = [],
): WaitTool {
  let wait: WaitTool | undefined;
  const pi = makeExtensionAPI({
    registerTool: (tool) => {
      if (tool.name === "wait") wait = waitToolFrom(tool);
    },
  });
  registerPublicCodeModeTools(pi, new FixtureCodeModeRuntime(client, nestedTools));
  assert.ok(wait);
  return wait;
}

function textOf(item: AgentToolResult<unknown>["content"][number]): string | undefined {
  return item.type === "text" ? item.text : undefined;
}
function response(kind: RuntimeResponse["kind"], cellId: string): RuntimeResponse {
  if (kind === "yielded") return { kind, cellId, contentItems: [] };
  if (kind === "terminated") return { kind, cellId, contentItems: [] };
  return { kind, cellId, contentItems: [] };
}

test("missing wait cell returns guidance and clears adaptive wait attempts", async () => {
  const waits: number[] = [];
  let waitCount = 0;
  const client: CodeModeExecutionClient = {
    execute: () => Promise.reject(new Error("not used")),
    wait(cellId: string, yieldTimeMs: number) {
      waits.push(yieldTimeMs);
      waitCount += 1;
      if (waitCount === 1) return Promise.resolve(response("yielded", cellId));
      return Promise.resolve({
        ...response("result", cellId),
        missingCell: true as const,
        errorText: `exec cell ${cellId} not found`,
      });
    },
    terminate: () => Promise.reject(new Error("not used")),
    shutdown: () => Promise.resolve(),
  };
  const wait = registerWaitTool(client);

  await wait.run("wait-1", { cell_id: "stale-cell", yield_time_ms: 1_000 });
  const missing = await wait.run("wait-2", { cell_id: "stale-cell", yield_time_ms: 1_000 });
  await wait.run("wait-3", { cell_id: "stale-cell", yield_time_ms: 1_000 });

  assert.deepEqual(waits, [5_000, 10_000, 5_000]);
  assert.deepEqual(missing, {
    content: [
      {
        type: "text",
        text: 'Exec cell "stale-cell" does not exist in this session. Exec cells do not survive a session restart and cannot be referenced across sessions. Re-run the script with exec instead of waiting.',
      },
    ],
    details: {
      codeMode: true,
      cellId: "stale-cell",
      status: "result",
    },
  });
  assert.equal("isError" in missing, false);
});

test("terminating a missing cell reports that it is already gone", async () => {
  const client: CodeModeExecutionClient = {
    execute: () => Promise.reject(new Error("not used")),
    wait: () => Promise.reject(new Error("not used")),
    terminate(cellId: string) {
      return Promise.resolve({
        ...response("result", cellId),
        missingCell: true as const,
        errorText: `exec cell ${cellId} not found`,
      });
    },
    shutdown: () => Promise.resolve(),
  };
  const wait = registerWaitTool(client);

  const result = await wait.run("wait-terminate", { cell_id: "gone-cell", terminate: true });

  assert.deepEqual(result, {
    content: [{ type: "text", text: 'Exec cell "gone-cell" is already gone.' }],
    details: {
      codeMode: true,
      cellId: "gone-cell",
      status: "terminated",
    },
  });
  assert.equal("isError" in result, false);
});

test("wait distinguishes exec cells from managed command sessions", () => {
  assert.match(WAIT_DESCRIPTION, /Cell IDs do not survive restart/);
  assert.match(WAIT_DESCRIPTION, /exec_command session IDs belong to write_stdin/);
});

test("numeric missing cell resumes an available exec session exactly once", async () => {
  const invocations: unknown[] = [];
  const writeStdin: CodeModeToolDefinition = {
    name: "write_stdin",
    usage: "await tools.write_stdin({ session_id: 7 })",
    deferLoading: false,
    kind: "function",
    invoke(input) {
      invocations.push(input);
      return Promise.resolve({ output: "resumed output", exit_code: 0 });
    },
  };
  const client: CodeModeExecutionClient = {
    execute() {
      throw new Error("execute not used");
    },
    wait(cellId) {
      return Promise.resolve({
        ...response("result", cellId),
        missingCell: true,
        errorText: `exec cell ${cellId} not found`,
      });
    },
    terminate() {
      throw new Error("terminate not used");
    },
    shutdown() {
      return Promise.resolve();
    },
  };
  const wait = registerWaitTool(client, [writeStdin]);
  const resumed = await wait.run("wait-resume", { cell_id: "7", yield_time_ms: 1_000 });

  assert.deepEqual(invocations, [{ session_id: 7, yield_time_ms: 1_000 }]);
  assert.deepEqual(resumed.content.map(textOf), [
    "Recovered wait cell_id 7 as exec_command session_id 7 and continued it with write_stdin",
    "resumed output",
    "Process exited with code 0",
  ]);

  const denied = registerWaitTool(client);
  const missing = await denied.run("wait-denied", { cell_id: "7", yield_time_ms: 1_000 });
  assert.match(
    (missing.content[0] ? textOf(missing.content[0]) : undefined) ?? "",
    /does not exist in this session/,
  );
  assert.equal(invocations.length, 1);
});
