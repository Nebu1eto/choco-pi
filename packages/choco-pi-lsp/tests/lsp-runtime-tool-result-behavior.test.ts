import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BehaviorWarning } from "../clients/agent-behavior-client.ts";
import { BiomeClient } from "../clients/biome-client.ts";
import { readyClient } from "../clients/bootstrap.ts";
import { CacheManager } from "../clients/cache-manager.ts";
import { MetricsClient } from "../clients/metrics-client.ts";
import { RuffClient } from "../clients/ruff-client.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { handleToolResult } from "../clients/runtime-tool-result.ts";

type ToolResultDeps = Parameters<typeof handleToolResult>[0];
type ToolResultEvent = ToolResultDeps["event"];
type ToolResultOutcome = Awaited<ReturnType<typeof handleToolResult>>;

interface RunOptions {
  flags?: Record<string, boolean>;
  getFlag?: ToolResultDeps["getFlag"];
  warnings?: BehaviorWarning[];
}

interface ToolResultHarness {
  cwd: string;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  file(name: string, content: string): Promise<string>;
  run(
    event: Partial<ToolResultEvent> & { toolName: string },
    options?: RunOptions,
  ): Promise<ToolResultOutcome>;
  ownDbg(): string[];
}

const OWN_DBG_PREFIXES = ["tool_result", "path_attribution", "runPipeline crashed", "turn state"];

function normalize(text: string, cwd: string): string {
  return text.replaceAll(cwd, "<cwd>").replaceAll(/\d+ms/g, "<n>ms");
}

async function withToolResultHarness(body: (harness: ToolResultHarness) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-runtime-tool-result-"));
  const runtime = new RuntimeCoordinator();
  runtime.projectRoot = cwd;
  const cacheManager = new CacheManager();
  const dbg: string[] = [];
  const harness: ToolResultHarness = {
    cwd,
    runtime,
    cacheManager,
    async file(name, content) {
      const filePath = join(cwd, name);
      await writeFile(filePath, content);
      return filePath;
    },
    run(event, options = {}) {
      const flags = new Map([["no-lsp", true], ...Object.entries(options.flags ?? {})]);
      return handleToolResult({
        event: { input: {}, content: [], ...event },
        getFlag: options.getFlag ?? ((name) => flags.get(name)),
        dbg: (msg) => dbg.push(normalize(msg, cwd)),
        runtime,
        cacheManager,
        biomeClient: readyClient(new BiomeClient()),
        ruffClient: readyClient(new RuffClient()),
        metricsClient: readyClient(new MetricsClient()),
        resetLSPService: () => dbg.push("tool_result test: reset LSP"),
        agentBehaviorRecord: () => options.warnings ?? [],
        formatBehaviorWarnings: (warnings) => `behavior warnings: ${warnings.length}`,
        readGuard: runtime.readGuard,
        sessionId: "session-1",
      });
    },
    ownDbg: () =>
      dbg.splice(0).filter((line) => OWN_DBG_PREFIXES.some((prefix) => line.startsWith(prefix))),
  };
  try {
    await body(harness);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function texts(outcome: ToolResultOutcome, cwd: string): string[] {
  assert.ok(outcome);
  return outcome.content.map((block) =>
    block.type === "text" ? normalize(block.text, cwd) : block.type,
  );
}

const ANALYZED_WRITE_DBG = (name: string) => [
  `tool_result: tracking turn state for write on <cwd>/${name}`,
  `tool_result: resolved dispatch cwd <cwd> for <cwd>/${name} (turnState cwd <cwd>)`,
  "tool_result: details.diff=missing, details keys: ",
  `tool_result fired for: <cwd>/${name} (turn_state: <n>ms)`,
  `tool_result: queued deferred format for <cwd>/${name}`,
];

test("tool_result ignores non-mutating tools, missing paths and external files", async () => {
  await withToolResultHarness(async (harness) => {
    assert.equal(await harness.run({ toolName: "read", input: { path: "a.txt" } }), undefined);
    assert.equal(await harness.run({ toolName: "write", input: {} }), undefined);
    assert.equal(
      await harness.run({ toolName: "write", input: { path: "/elsewhere/outside.txt" } }),
      undefined,
    );
    assert.deepEqual(harness.ownDbg(), [
      'tool_result: skipped turn tracking - toolName="read" (not write/edit)',
      'tool_result: skipped turn tracking - no filePath for toolName="write"',
      "tool_result: skipped pipeline - file outside project root or in node_modules: /elsewhere/outside.txt",
    ]);
  });
});

test("tool_result refuses a relative path without a recorded tool_call attribution", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("a.txt", "hello\n");
    const outcome = await harness.run({
      toolName: "write",
      toolCallId: "t9",
      input: { path: "a.txt" },
    });
    assert.equal(outcome, undefined);
    assert.deepEqual(harness.ownDbg(), [
      "path_attribution_missing: no recorded resolution basis for toolCallId=t9, refusing relative path a.txt (would have guessed <cwd>/a.txt)",
    ]);
  });
});

test("tool_result logs a refused attribution whose call target differs", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("a.txt", "hello\n");
    harness.runtime.recordToolCallAttribution("t1", {
      resolvedPath: join(harness.cwd, "other.txt"),
      skipped: true,
      originCwd: harness.cwd,
    });
    await harness.run({ toolName: "write", toolCallId: "t1", input: { path: "a.txt" } });
    assert.equal(
      harness.ownDbg()[0],
      "path_attribution_refused: call target <cwd>/other.txt (originCwd=<cwd>) vs tool_result resolved <cwd>/a.txt",
    );
  });
});

test("tool_result passes a failed host result through as an error", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("a.txt", "hello\n");
    const content: ToolResultEvent["content"] = [{ type: "text", text: "failed" }];
    const outcome = await harness.run({
      toolName: "write",
      isError: true,
      input: { path: "a.txt" },
      content,
    });
    assert.deepEqual(outcome, { content, isError: true });
    assert.deepEqual(harness.ownDbg(), []);
  });
});

test("tool_result analyzes a write once per file state and queues a deferred format", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("a.txt", "hello\n");
    const first = await harness.run({ toolName: "write", input: { path: "a.txt" } });
    assert.deepEqual(texts(first, harness.cwd), ["✓ <n>ms"]);
    assert.deepEqual(harness.ownDbg(), ANALYZED_WRITE_DBG("a.txt"));
    assert.equal(harness.runtime.pendingDeferredMutationCount, 1);
    assert.equal(await harness.run({ toolName: "write", input: { path: "a.txt" } }), undefined);
    assert.deepEqual(harness.ownDbg(), [
      "tool_result: skipping already-analyzed file state this turn for <cwd>/a.txt",
    ]);
  });
});

test("tool_result skips gitignored files after tracking starts", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file(".gitignore", "ign.txt\n");
    await harness.file("ign.txt", "x\n");
    assert.equal(await harness.run({ toolName: "write", input: { path: "ign.txt" } }), undefined);
    assert.deepEqual(harness.ownDbg(), [
      "tool_result: tracking turn state for write on <cwd>/ign.txt",
      "tool_result: skipping gitignored file <cwd>/ign.txt",
    ]);
  });
});

test("tool_result appends agent behavior warnings to the pipeline output", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("b.txt", "one\ntwo\n");
    const warnings: BehaviorWarning[] = [
      { type: "blind-write", message: "write without read", severity: "warning", details: {} },
    ];
    const outcome = await harness.run(
      { toolName: "write", input: { path: "b.txt" } },
      { warnings },
    );
    assert.deepEqual(texts(outcome, harness.cwd), ["✓ <n>ms\n\nbehavior warnings: 1"]);
  });
});

test("tool_result records diff ranges for an edit and defers its autofix and format", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("c.txt", "one\ntwo\nthree\n");
    await harness.run({
      toolName: "edit",
      input: { path: "c.txt" },
      details: { diff: "+2 two\n-2 old" },
    });
    const turnState = await harness.cacheManager.readTurnStateAsync(
      harness.cwd,
      harness.runtime.turnSessionId,
    );
    assert.deepEqual(turnState.files["c.txt"]?.modifiedRanges, [{ start: 2, end: 2 }]);
    const [pending] = harness.runtime.consumeDeferredFormatFiles();
    assert.deepEqual([...pending.kinds].sort(), ["autofix", "format"]);
    const dbg = harness.ownDbg();
    assert.ok(dbg.includes("tool_result: parsed 1 ranges, importsChanged=false"), dbg.join("\n"));
    assert.ok(dbg.includes("tool_result: queued deferred autofix for <cwd>/c.txt"), dbg.join("\n"));
  });
});

test("tool_result routes a shell redirect through a synthetic write", async () => {
  await withToolResultHarness(async (harness) => {
    const outcome = await harness.run({ toolName: "bash", input: { command: "echo hi > d.txt" } });
    assert.deepEqual(texts(outcome, harness.cwd), ["✓ <n>ms"]);
    const dbg = harness.ownDbg();
    assert.equal(dbg[0], "tool_result: tracking turn state for write on <cwd>/d.txt");
    assert.equal(
      dbg.at(-1),
      'tool_result: skipped turn tracking - toolName="bash" (not write/edit)',
    );
  });
});

test("tool_result tracks files a finished exec_command read or wrote", async () => {
  await withToolResultHarness(async (harness) => {
    const readFile = await harness.file("nested-read.txt", "hello\n");
    const finished = { exit_code: 0 };
    const input = { cmd: "cat nested-read.txt", workdir: harness.cwd };
    const known = () => harness.runtime.readGuard.hasKnownPath(readFile);
    await harness.run({ toolName: "exec_command", input, details: { session_id: 4 } });
    assert.equal(known(), false, "the command is still running");
    await harness.run({ toolName: "exec_command", input, details: { exit_code: 1 } });
    assert.equal(known(), false, "the command failed");
    await harness.run({ toolName: "exec_command", input, details: finished });
    assert.equal(known(), true);
    await harness.file("d.txt", "hi\n");
    harness.ownDbg();
    const write = { cmd: "echo hi > d.txt" };
    await harness.run({ toolName: "exec_command", input: write, details: finished });
    assert.ok(
      harness.ownDbg().includes("tool_result: tracking turn state for write on <cwd>/d.txt"),
    );
  });
});

test("tool_result turns a pipeline crash into an error notice", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("e.txt", "e\n");
    const getFlag = (name: string) => {
      if (name === "no-autoformat") throw new Error("boom");
      return name === "no-lsp" ? true : undefined;
    };
    const outcome = await harness.run({ toolName: "write", input: { path: "e.txt" } }, { getFlag });
    assert.ok(outcome);
    assert.equal(outcome.isError, true);
    const [notice] = texts(outcome, harness.cwd);
    assert.ok(
      notice.startsWith("⚠️ choco-pi-lsp pipeline crashed while analyzing this write."),
      notice,
    );
    assert.ok(harness.ownDbg().includes("runPipeline crashed: Error: boom"));
  });
});

test("tool_result skips a concurrent duplicate of an in-flight file state", async () => {
  await withToolResultHarness(async (harness) => {
    await harness.file("g.txt", "g\n");
    const [first, second] = await Promise.all([
      harness.run({ toolName: "write", input: { path: "g.txt" } }),
      harness.run({ toolName: "write", input: { path: "g.txt" } }),
    ]);
    assert.deepEqual(texts(first, harness.cwd), ["✓ <n>ms"]);
    assert.equal(second, undefined);
    assert.ok(
      harness.ownDbg().includes("tool_result: skipping duplicate concurrent state for <cwd>/g.txt"),
    );
  });
});

test(
  "tool_result coalesces debounced writes of one file into one analysis",
  { timeout: 30_000 },
  async (t) => {
    process.env.CHOCO_PI_LSP_TOOL_RESULT_DEBOUNCE_MS = "20";
    try {
      await withToolResultHarness(async (harness) => {
        await harness.file("f.txt", "f\n");
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const pending = Promise.all([
          harness.run({ toolName: "write", input: { path: "f.txt" } }),
          harness.run({ toolName: "write", input: { path: "f.txt" } }),
        ]);
        const whileDebouncing: string[] = [];
        while (!whileDebouncing.some((line) => line.includes("(count=2)"))) {
          await setImmediate(undefined, { signal: t.signal });
          whileDebouncing.push(...harness.ownDbg());
        }
        t.mock.timers.tick(20);
        t.mock.timers.reset();
        const outcomes = await pending;
        assert.deepEqual(
          outcomes.map((outcome) => texts(outcome, harness.cwd)),
          [["✓ <n>ms"], ["✓ <n>ms"]],
        );
        assert.deepEqual(
          [...whileDebouncing, ...harness.ownDbg()],
          [
            "tool_result: coalesced into pending debounce for <cwd>/f.txt (count=2)",
            "tool_result: debounce fired after 2 coalesced calls for <cwd>/f.txt",
            ...ANALYZED_WRITE_DBG("f.txt"),
          ],
        );
      });
    } finally {
      delete process.env.CHOCO_PI_LSP_TOOL_RESULT_DEBOUNCE_MS;
    }
  },
);
