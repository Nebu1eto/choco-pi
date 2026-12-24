import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CacheManager } from "../clients/cache-manager.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { handleToolCall, type ToolCallResult } from "../clients/runtime-tool-call.ts";
import { assertDbgIncludes } from "./dbg-assertions.ts";

interface CallOptions {
  flags?: Record<string, boolean>;
  lensEnabled?: boolean;
  toolCallId?: string;
  getFlag?: (name: string) => boolean | undefined;
}

interface ToolInput {
  path?: string;
  command?: string;
  content?: string;
  offset?: number;
  limit?: number;
  edits?: Array<{ oldText: string; newText: string }>;
}

interface ToolCallHarness {
  cwd: string;
  runtime: RuntimeCoordinator;
  dbg: string[];
  file(name: string, content: string): Promise<string>;
  call(toolName: string, input: ToolInput, options?: CallOptions): Promise<ToolCallResult>;
  takeDbg(): string[];
}

const SAMPLE = [
  'const s = "a\\tb";',
  "function f() {",
  "    if (x) {",
  "        y();",
  "    }",
  "    return 1;",
  "}",
  "",
].join("\n");

async function withToolCallHarness(body: (harness: ToolCallHarness) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-runtime-tool-call-"));
  const runtime = new RuntimeCoordinator();
  runtime.projectRoot = cwd;
  const cacheManager = new CacheManager();
  const dbg: string[] = [];
  const harness: ToolCallHarness = {
    cwd,
    runtime,
    dbg,
    async file(name, content) {
      const filePath = join(cwd, name);
      await writeFile(filePath, content);
      return filePath;
    },
    call(toolName, input, options = {}) {
      const flags = new Map([["no-lsp", true], ...Object.entries(options.flags ?? {})]);
      return handleToolCall({
        event: { toolName, toolCallId: options.toolCallId, input },
        ctx: { cwd },
        lensEnabled: options.lensEnabled ?? true,
        getFlag: options.getFlag ?? ((name) => flags.get(name)),
        dbg: (msg) => dbg.push(msg.replaceAll(cwd, "<cwd>")),
        runtime,
        cacheManager,
        ensureLSPConfigInitialized: (configCwd) => {
          dbg.push(`lsp config ${configCwd.replaceAll(cwd, "<cwd>")}`);
          return Promise.resolve();
        },
        updateLspStatus: () => {},
        resetLSPService: () => {},
      });
    },
    takeDbg: () => dbg.splice(0),
  };
  try {
    await body(harness);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function blockReason(result: ToolCallResult): string {
  assert.ok(result);
  assert.equal(result.block, true);
  return (result.reason ?? "").replaceAll(/\/[^\s`"]*lsp-runtime-tool-call-[^/]+/g, "<cwd>");
}

test("tool_call ignores a disabled lens and tools without a file path", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file("a.ts", SAMPLE);
    assert.equal(await harness.call("read", { path: "a.ts" }, { lensEnabled: false }), undefined);
    assert.equal(await harness.call("bash", { command: "ls" }), undefined);
    assert.deepEqual(harness.takeDbg(), []);
  });
});

test("tool_call records mutation attribution for a missing write target", async () => {
  await withToolCallHarness(async (harness) => {
    const result = await harness.call(
      "write",
      { path: "nope.ts", content: "x" },
      { toolCallId: "call-1" },
    );
    assert.equal(result, undefined);
    assertDbgIncludes(harness.takeDbg(), ["tool_call fired for: <cwd>/nope.ts (exists: false)"]);
    const attribution = harness.runtime.takeToolCallAttribution("call-1");
    assert.equal(attribution?.resolvedPath, join(harness.cwd, "nope.ts"));
    assert.equal(attribution?.skipped, false);
    assert.equal(attribution?.originCwd, harness.cwd);
  });
});

test("tool_call skips gitignored files", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file(".gitignore", "ignored.ts\n");
    await harness.file("ignored.ts", "x\n");
    assert.equal(await harness.call("read", { path: "ignored.ts" }), undefined);
    assertDbgIncludes(harness.takeDbg(), [
      "tool_call fired for: <cwd>/ignored.ts (exists: true)",
      "tool_call: skipping gitignored file <cwd>/ignored.ts",
    ]);
  });
});

test("tool_call reports LSP warm-up skips and initializes LSP config when LSP is enabled", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file("notes.txt", "hello\n");
    const result = await harness.call(
      "read",
      { path: "notes.txt" },
      { flags: { "no-lsp": false } },
    );
    assert.equal(result, undefined);
    assertDbgIncludes(harness.takeDbg(), [
      "lsp config <cwd>",
      "tool_call fired for: <cwd>/notes.txt (exists: true)",
      "lsp auto-touch skipped: notes.txt (file kind not LSP-capable)",
      "lsp read warm skipped: notes.txt (file not eligible for LSP warm)",
    ]);
  });
});

test("tool_call expands a narrow read to the enclosing symbol", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  await withToolCallHarness(async (harness) => {
    await mkdir(join(harness.cwd, ".harness"));
    await harness.file(
      ".harness/a.ts",
      "export function f() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\n",
    );
    const input = { path: ".harness/a.ts", offset: 3, limit: 1 };
    assert.equal(await harness.call("read", input, { flags: { "no-lsp": false } }), undefined);
    assert.deepEqual(input, { path: ".harness/a.ts", offset: 1, limit: 5 });
    assertDbgIncludes(harness.takeDbg(), [
      "lsp config <cwd>/.harness",
      "tool_call fired for: <cwd>/.harness/a.ts (exists: true)",
      "lsp auto-touch skipped: a.ts (internal/support artifact)",
      "lsp read warm skipped: a.ts (file not eligible for LSP warm)",
      "ts expanded read: a.ts lines 3–3 → f (1–5)",
    ]);
  });
});

test("tool_call blocks an edit of an unread file and allows it after a read", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file("a.ts", SAMPLE);
    const edit = { path: "a.ts", edits: [{ oldText: "    return 1;", newText: "    return 2;" }] };
    const blocked = blockReason(await harness.call("edit", edit));
    assert.ok(blocked.startsWith("🔄 RETRYABLE — Edit without read"), blocked);
    assert.ok(blocked.includes(`read path="<cwd>/a.ts"`), blocked);
    assert.equal(await harness.call("read", { path: "a.ts" }), undefined);
    assert.equal(await harness.call("edit", edit), undefined);
  });
});

test("tool_call autopatches escaped tabs, trailing whitespace and indentation in oldText", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file("a.ts", SAMPLE);
    await harness.call("read", { path: "a.ts" });
    const escaped = {
      path: "a.ts",
      edits: [{ oldText: 'const s = "a\tb";', newText: "const s = 1;" }],
    };
    assert.equal(await harness.call("edit", escaped), undefined);
    assert.equal(escaped.edits[0].oldText, 'const s = "a\\tb";');
    const trailing = {
      path: "a.ts",
      edits: [{ oldText: "    return 1;   \n}", newText: "    return 2;   \n}" }],
    };
    assert.equal(await harness.call("edit", trailing), undefined);
    assert.deepEqual(trailing.edits[0], {
      oldText: "    return 1;\n}",
      newText: "    return 2;   \n}",
    });
    const indented = {
      path: "a.ts",
      edits: [{ oldText: "  if (x) {\n      y();\n  }", newText: "  if (z) {\n      y();\n  }" }],
    };
    assert.equal(await harness.call("edit", indented), undefined);
    assert.deepEqual(indented.edits[0], {
      oldText: "    if (x) {\n        y();\n    }",
      newText: "    if (z) {\n        y();\n    }",
    });
  });
});

test("tool_call partially applies the matching edits of a batch", async () => {
  await withToolCallHarness(async (harness) => {
    const filePath = await harness.file("a.ts", SAMPLE);
    await harness.call("read", { path: "a.ts" });
    const edit = {
      path: "a.ts",
      edits: [
        { oldText: "return 1;", newText: "return 2;" },
        { oldText: "nonexistent", newText: "x" },
      ],
    };
    const reason = blockReason(await harness.call("edit", edit));
    assert.ok(reason.startsWith("⚠️ PARTIAL APPLY — 1 edit applied (edits[0])"), reason);
    assert.ok(reason.includes("edits[0] was applied — do NOT re-submit it."), reason);
    assert.ok(reason.includes("\n\nPost-apply analysis:\n"), reason);
    assert.ok((await readFile(filePath, "utf8")).includes("    return 2;"));
  });
});

test("tool_call escalates an oldText that keeps failing to match", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file("a.ts", SAMPLE);
    await harness.call("read", { path: "a.ts" });
    const edit = () => ({ path: "a.ts", edits: [{ oldText: "nonexistent", newText: "x" }] });
    const first = blockReason(await harness.call("edit", edit()));
    assert.ok(first.startsWith("🔄 RETRYABLE — Edit target not found"), first);
    const second = blockReason(await harness.call("edit", edit()));
    assert.ok(second.startsWith("🛑 RE-READ REQUIRED"), second);
  });
});

test("tool_call blocks a write that redefines an export cached from another file", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file("a.ts", SAMPLE);
    harness.runtime.cachedExports.set("beta", join(harness.cwd, "b.ts"));
    const result = await harness.call("write", {
      path: "a.ts",
      content: "export function beta() {}\n",
    });
    assert.equal(
      blockReason(result),
      "🔴 STOP - Redefining existing export(s). Import instead:\n  • `beta` already exists in b.ts",
    );
  });
});

test("tool_call degrades to undefined when the handler throws", async () => {
  await withToolCallHarness(async (harness) => {
    await harness.file("a.ts", SAMPLE);
    const result = await harness.call(
      "read",
      { path: "a.ts" },
      {
        getFlag: () => {
          throw new Error("flag boom");
        },
      },
    );
    assert.equal(result, undefined);
    const [first, second] = harness.takeDbg();
    assert.equal(first, "tool_call handler threw for read (degraded, not blocking): flag boom");
    assert.ok(second.startsWith("tool_call handler stack: Error: flag boom"), second);
  });
});
