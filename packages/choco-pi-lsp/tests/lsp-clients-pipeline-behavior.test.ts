import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { advisoryFileHashAsync } from "../clients/advisory-provenance.ts";
import { BiomeClient } from "../clients/biome-client.ts";
import { readyClient } from "../clients/bootstrap.ts";
import { FormatService, type FormatSummary } from "../clients/format-service.ts";
import { MetricsClient } from "../clients/metrics-client.ts";
import { runAutofix, runPipeline, type PipelineDeps } from "../clients/pipeline.ts";
import { RuffClient } from "../clients/ruff-client.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

type Flags = Record<string, boolean>;

function flagReader(flags: Flags) {
  return (name: string) => flags[name];
}

function fakeFixer<T extends BiomeClient | RuffClient>(
  client: T,
  events: string[],
  label: string,
): T {
  client.ensureAvailable = () => {
    events.push(`${label}:ensure`);
    return Promise.resolve(true);
  };
  client.fixFileAsync = (filePath: string) => {
    events.push(`${label}:fix:${path.basename(filePath)}`);
    return Promise.resolve({ success: true, changed: true, fixed: 2 });
  };
  return client;
}

function formatServiceReturning(summary: () => Promise<FormatSummary>): FormatService {
  const service = new FormatService("pipeline-test");
  service.recordReadAsync = async () => {};
  service.formatFile = summary;
  return service;
}

function pipelineDeps(
  events: string[],
  format: FormatService = formatServiceReturning(() =>
    Promise.reject(new Error("format not expected")),
  ),
): PipelineDeps {
  return {
    biomeClient: readyClient(fakeFixer(new BiomeClient(), events, "biome")),
    ruffClient: readyClient(fakeFixer(new RuffClient(), events, "ruff")),
    metricsClient: readyClient(new MetricsClient()),
    getFormatService: () => format,
    fixedThisTurn: new Set<string>(),
  };
}

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-pipeline-"));
  const previousDataDir = process.env.PILENS_DATA_DIR;
  process.env.PILENS_DATA_DIR = path.join(root, "data");
  try {
    await writeFile(path.join(root, "notes.txt"), "hello\n");
    await writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
    await writeFile(path.join(root, "b.py"), "x = 1\n");
    await run(root);
  } finally {
    if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
    else process.env.PILENS_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true });
  }
}

test("autofix reports why it skipped a file", async () => {
  await withProject(async (root) => {
    const events: string[] = [];
    const deps = pipelineDeps(events);
    const messages: string[] = [];
    const dbg = (message: string) => messages.push(message);
    const notes = path.join(root, "notes.txt");
    const skipped = (skipReason: string) => ({
      fixedCount: 0,
      autofixTools: [],
      attemptedTools: [],
      changedFiles: [],
      needsContentRefresh: false,
      skipReason,
    });
    assert.deepEqual(
      await runAutofix(notes, root, flagReader({}), dbg, deps),
      skipped("no_policy"),
    );
    assert.deepEqual(
      await runAutofix(notes, root, flagReader({ "no-autofix": true }), dbg, deps, () => "cli"),
      skipped("disabled_by_flag"),
    );
    assert.ok(messages.includes(`autofix: skipped for ${notes} (--no-autofix, source=cli)`));
    deps.fixedThisTurn.add(notes);
    assert.deepEqual(
      await runAutofix(notes, root, flagReader({}), dbg, deps),
      skipped("already_fixed_this_turn"),
    );
    assert.deepEqual(events, []);
  });
});

test("autofix runs the preferred safe tool and records what changed", async () => {
  await withProject(async (root) => {
    const events: string[] = [];
    const deps = pipelineDeps(events);
    const messages: string[] = [];
    const dbg = (message: string) => messages.push(message);
    const source = path.join(root, "a.ts");
    assert.deepEqual(await runAutofix(source, root, flagReader({}), dbg, deps), {
      fixedCount: 2,
      autofixTools: ["biome:2"],
      attemptedTools: ["biome"],
      changedFiles: [source],
      needsContentRefresh: true,
    });
    assert.ok(messages.includes(`autofix: biome fixed 2 issue(s) in ${source}`));
    const python = path.join(root, "b.py");
    assert.deepEqual((await runAutofix(python, root, flagReader({}), dbg, deps)).autofixTools, [
      "ruff:2",
    ]);
    assert.deepEqual(events, ["biome:ensure", "biome:fix:a.ts", "ruff:ensure", "ruff:fix:b.py"]);
    assert.ok(deps.fixedThisTurn.has(source) && deps.fixedThisTurn.has(python));
  });
});

const telemetry = { model: "m", sessionId: "s", turnIndex: 1, writeIndex: 2 };

test("a clean file produces the all-clear summary", async () => {
  await withProject(async (root) => {
    const filePath = path.join(root, "notes.txt");
    const result = await runPipeline(
      {
        filePath,
        cwd: root,
        toolName: "write",
        autofixMode: "deferred",
        getFlag: flagReader({ "no-lsp": true }),
        dbg: () => {},
        telemetry,
      },
      pipelineDeps([]),
    );
    assert.match(result.output, /^✓ \d+ms$/);
    assert.equal(result.hasBlockers, false);
    assert.equal(result.cascadePromise, undefined);
    assert.equal(result.fileModified, false);
    assert.deepEqual(result.changedFiles, []);
    assert.equal(result.postMutation, undefined);
  });
});

test("immediate autofix makes the target content authoritative", async () => {
  await withProject(async (root) => {
    const filePath = path.join(root, "a.ts");
    const result = await runPipeline(
      {
        filePath,
        cwd: root,
        toolName: "write",
        autofixMode: "immediate",
        getFlag: flagReader({ "no-lsp": true, "no-autoformat": true }),
        dbg: () => {},
        telemetry,
      },
      pipelineDeps([]),
    );
    assert.equal(
      result.output,
      "\n\n✅ Auto-fixed 2 issue(s) (biome:2)\n\n⚠️ **The attached full content for a.ts is authoritative after autofix. You MUST re-read any other modified side-effect files before editing them.**\nModified files:\n  - a.ts",
    );
    assert.equal(result.fileModified, true);
    assert.deepEqual(result.changedFiles, [filePath]);
    assert.deepEqual(result.postMutation, {
      filePath,
      content: "export const a = 1;\n",
      source: "autofix",
    });
  });
});

test("immediate formatting reports changes and formatter failures", async () => {
  await withProject(async (root) => {
    const filePath = path.join(root, "notes.txt");
    const changed = formatServiceReturning(async () => {
      await writeFile(filePath, "formatted\n");
      return {
        filePath,
        formatters: [
          { name: "oxfmt", changed: true, success: true },
          { name: "biome", changed: false, success: false, error: "boom" },
          { name: "x", changed: false, success: false },
        ],
        anyChanged: true,
        allSucceeded: false,
      };
    });
    const context = {
      filePath,
      cwd: root,
      toolName: "edit",
      getFlag: flagReader({ "no-lsp": true, "immediate-format": true }),
      dbg: () => {},
      telemetry,
    };
    const formatted = await runPipeline(context, pipelineDeps([], changed));
    assert.equal(
      formatted.output,
      "\n\n⚠️ Auto-format failed: biome: boom; x: unknown error\n\n⚠️ **File was modified by auto-format/fix. You MUST re-read modified file(s) before making any further edits — the content on disk has changed (whitespace, indentation, quotes, or code). Editing from memory will produce mismatches.**\nModified files:\n  - notes.txt",
    );
    assert.deepEqual(formatted.formattersUsed, ["oxfmt", "biome", "x"]);
    assert.deepEqual(formatted.changedFiles, [filePath]);
    assert.equal(formatted.analyzedContentHash, await advisoryFileHashAsync(filePath));
    const exploded = formatServiceReturning(() => Promise.reject(new Error("format exploded")));
    const failed = await runPipeline(context, pipelineDeps([], exploded));
    assert.equal(failed.output, "\n\n⚠️ Auto-format failed: format exploded");
    assert.equal(failed.fileModified, false);
  });
});
