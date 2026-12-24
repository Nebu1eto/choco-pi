import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNestedTools } from "../packages/choco-pi-code-mode/src/adapter/code-mode.ts";
import type { CodeModeHost } from "../packages/choco-pi-code-mode/src/adapter/code-mode/ports.ts";
import { CodeModeDelegateRuntime } from "../packages/choco-pi-code-mode/src/tools/code-mode/delegate-runtime.ts";
import { createExecCommandTracker } from "../packages/choco-pi-code-mode/src/tools/exec/command-state.ts";
import { createExecSessionManager } from "../packages/choco-pi-code-mode/src/tools/exec/session-manager.ts";
import { makeExtensionToolContext } from "./helpers/host-fixtures.ts";
import { codeModeMutationToolResults } from "../packages/choco-pi-lsp/clients/code-mode-tool-results.ts";

function codeModeHost(): CodeModeHost {
  return {
    state: {
      config: {
        tools: { customRustBinariesDir: "", viewImageFallback: false },
        ui: { toolRenaming: false, compactTools: false, codeModeDetails: false },
        notebook: { maxHeapMiB: 64 },
      },
      executionMode: "code",
    },
    tracker: createExecCommandTracker(),
    sessions: createExecSessionManager(),
    codeMode: { policy: { isActive: () => true, executionKind: () => "code" } },
  };
}

test("files changed by a partly failed patch inside a script are analyzed", async (t) => {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "lsp-nested-patch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "a.ts"), "export const a = 1;\n");
  await writeFile(join(cwd, "b.ts"), "export const b = 1;\n");
  const extensionContext = makeExtensionToolContext({ cwd });
  const tools = createNestedTools(codeModeHost(), new Set(["edit"]), extensionContext);
  const runtime = new CodeModeDelegateRuntime(() => undefined);
  runtime.bindCell(
    "cell",
    { cwd, extensionContext },
    new Map(tools.map((tool) => [tool.name, tool])),
  );
  const patch = [
    "*** Begin Patch",
    "*** Update File: a.ts",
    "@@",
    "-export const a = 1;",
    "+export const a = 2;",
    "*** Update File: b.ts",
    "@@",
    "-export const missing = 1;",
    "+export const missing = 2;",
    "*** End Patch",
  ].join("\n");
  await assert.rejects(runtime.invokeDirect("cell", 1, "apply_patch", patch), /partially failed/);
  assert.equal(await readFile(join(cwd, "a.ts"), "utf8"), "export const a = 2;\n");

  const { traces } = runtime.attach({ kind: "result", cellId: "cell", contentItems: [] });
  const dispatched = codeModeMutationToolResults(
    { toolName: "exec", details: { codeMode: true, traces } },
    cwd,
  );
  assert.deepEqual(
    dispatched.map((event) => [event.toolName, event.input.path]),
    [["edit", join(cwd, "a.ts")]],
  );
});
