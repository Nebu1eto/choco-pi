import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { isFunction, type RuntimeValue } from "@choco-pi/shared/runtime-values";
import { CacheManager } from "../clients/cache-manager.ts";
import { codeModeMutationToolResults } from "../clients/code-mode-tool-results.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { isObjectRecord } from "../clients/runtime-guards.ts";
import { createActivation } from "../extension/activation.ts";
import { registerToolHooks } from "../extension/tool-hooks.ts";

const PATCHED_SOURCE = "export function run(input: string): string {\n  return eval(input);\n}\n";
const PATCH_OUTPUT = "Applied patch successfully\nChanged files: 3";
const PATCH_RESULT = {
  changedFiles: ["run.ts", "added.ts", "old.ts"],
  createdFiles: ["added.ts"],
  deletedFiles: ["old.ts"],
  movedFiles: [],
  fuzz: 0,
};
const PATCH_DETAILS = { status: "success", result: PATCH_RESULT };
const PARTIAL_PATCH_DETAILS = { status: "partial_failure", result: PATCH_RESULT };
const CONTENT = [{ type: "text", text: PATCH_OUTPUT }];

class ObservedRuntime extends RuntimeCoordinator {
  readonly received: string[] = [];

  override recordMutationToolReceipt(filePath: string, toolName: "write" | "edit") {
    this.received.push(`${toolName} ${path.basename(filePath)}`);
    return super.recordMutationToolReceipt(filePath, toolName);
  }
}

function invoke(fn: RuntimeValue, ...args: RuntimeValue[]): Promise<RuntimeValue> {
  assert.ok(isFunction(fn));
  return Promise.resolve(fn(...args));
}

async function openToolHooks(t: TestContext) {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), "lsp-patch-result-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const name of ["run.ts", "added.ts"]) await writeFile(path.join(cwd, name), PATCHED_SOURCE);
  const runtime = new ObservedRuntime();
  runtime.projectRoot = cwd;
  const handlers = new Map<string, RuntimeValue[]>();
  const host = {
    on: (event: string, handler: RuntimeValue) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    events: { on: () => () => {}, emit: () => {} },
    registerFlag: () => {},
    getFlag: (name: string) => name === "no-lsp",
    getActiveTools: () => [],
    getAllTools: () => [],
  };
  await invoke(registerToolHooks, await invoke(createActivation, host, runtime));
  const ctx = {
    cwd,
    ui: { notify: () => {}, setStatus: () => {} },
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => cwd },
  };
  const toolResult = async (event: Record<string, RuntimeValue>) => {
    const results: RuntimeValue[] = [];
    for (const handler of handlers.get("tool_result") ?? []) {
      const payload = { type: "tool_result", toolCallId: "patch-1", isError: false, ...event };
      results.push(await invoke(handler, payload, ctx));
    }
    return results.filter((result) => result !== undefined);
  };
  return { cwd, runtime, toolResult };
}

const PATCH_EVENTS = {
  "a partly failed top-level apply_patch": {
    toolName: "apply_patch",
    input: { input: "*** Begin Patch" },
    content: CONTENT,
    details: PARTIAL_PATCH_DETAILS,
    isError: true,
  },
  "a partly failed apply_patch nested in exec": {
    toolName: "exec",
    input: { code: "" },
    content: CONTENT,
    details: {
      codeMode: true,
      traces: [
        {
          name: "apply_patch",
          status: "error",
          error: "apply_patch partially failed",
          input: "*** Begin Patch",
          result: { content: CONTENT, details: PARTIAL_PATCH_DETAILS },
        },
      ],
    },
  },
  "a top-level apply_patch": {
    toolName: "apply_patch",
    input: { input: "*** Begin Patch" },
    content: CONTENT,
    details: PATCH_DETAILS,
  },
  "an apply_patch nested in exec": {
    toolName: "exec",
    input: { code: "" },
    content: CONTENT,
    details: {
      codeMode: true,
      traces: [
        {
          name: "apply_patch",
          status: "done",
          input: "*** Begin Patch",
          result: { content: CONTENT, details: PATCH_DETAILS },
        },
      ],
    },
  },
};

for (const [name, event] of Object.entries(PATCH_EVENTS))
  test(`${name} adds diagnostics once per file after the tool output`, async (t) => {
    const { cwd, runtime, toolResult } = await openToolHooks(t);
    const results = await toolResult(event);
    assert.equal(results.length, 1);
    const [result] = results;
    assert.ok(isObjectRecord(result) && Array.isArray(result.content));
    assert.deepEqual(result.content[0], CONTENT[0]);
    const output = JSON.stringify(result.content);
    assert.equal(output.split("Applied patch successfully").length - 1, 1, output);
    assert.equal(output.split("eval() detected").length - 1, 2, output);
    assert.doesNotMatch(output, /crashed/);
    assert.deepEqual(runtime.received, ["edit run.ts", "write added.ts", "edit old.ts"]);
    const { files } = await new CacheManager().readTurnStateAsync(cwd, cwd);
    assert.ok(files["added.ts"], Object.keys(files).join(", "));
  });

const UNCHANGED_PATCH_EVENTS = {
  failed: { details: {}, isError: true },
  "marked as an error": { details: PATCH_DETAILS, isError: true },
  "without file lists": { details: { status: "success", result: {} } },
};

for (const [name, event] of Object.entries(UNCHANGED_PATCH_EVENTS))
  test(`a top-level apply_patch ${name} keeps its result`, async (t) => {
    const { runtime, toolResult } = await openToolHooks(t);
    const patch = { toolName: "apply_patch", input: { input: "" }, content: CONTENT };
    assert.deepEqual(await toolResult({ ...patch, ...event }), []);
    assert.deepEqual(runtime.received, []);
  });

test("dispatches changed files from a nested code-mode apply_patch result", () => {
  const content = [{ type: "text", text: "Applied patch successfully" }];
  const events = codeModeMutationToolResults(
    {
      details: {
        codeMode: true,
        traces: [
          {
            name: "apply_patch",
            status: "done",
            input: "*** Begin Patch",
            result: {
              content,
              details: {
                status: "success",
                result: {
                  changedFiles: ["clients/env-utils.ts"],
                  createdFiles: [],
                },
              },
            },
          },
        ],
      },
    },
    "/worktree",
  );

  assert.deepEqual(events, [
    {
      toolName: "edit",
      input: { path: "/worktree/clients/env-utils.ts" },
      content,
      details: {
        status: "success",
        result: {
          changedFiles: ["clients/env-utils.ts"],
          createdFiles: [],
        },
      },
    },
  ]);
});
