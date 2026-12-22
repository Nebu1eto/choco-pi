import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { CacheManager } from "../clients/cache-manager.ts";
import { BiomeClient } from "../clients/biome-client.ts";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import { isPathIgnoredByLoadedProject } from "../clients/file-utils.ts";
import { MetricsClient } from "../clients/metrics-client.ts";
import { resetProjectLensConfigCache } from "../clients/project-lsp-config.ts";
import { registerReadBridge } from "../clients/read-bridge.ts";
import {
  buildOrUpdateGraph,
  waitForReviewGraphPersistsForTests,
} from "../clients/review-graph/builder.ts";
import { RuffClient } from "../clients/ruff-client.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { handleToolCall } from "../clients/runtime-tool-call.ts";
import { handleToolResult } from "../clients/runtime-tool-result.ts";
import { SgRunner } from "../clients/sg-runner.ts";
import { resolveStartupScanContextAsync } from "../clients/startup-scan.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

const execFileAsync = promisify(execFile);

async function withScratch(prefix: string, run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  resetProjectLensConfigCache();
  try {
    await run(root);
  } finally {
    resetProjectLensConfigCache();
    await rm(root, { recursive: true, force: true });
  }
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
}

function readyClient<T>(client: T) {
  return { kind: "ready" as const, client };
}

function runToolCall(runtime: RuntimeCoordinator, root: string, filePath: string, dbg: string[]) {
  return handleToolCall({
    event: { toolName: "read", input: { path: filePath } },
    ctx: { cwd: root },
    lensEnabled: true,
    getFlag: (flag) => flag === "no-lsp",
    dbg: (message) => dbg.push(message),
    runtime,
    cacheManager: new CacheManager(),
    ensureLSPConfigInitialized: () => Promise.resolve(),
    updateLspStatus: () => {},
    resetLSPService: () => {},
  });
}

test("concurrent cold read tool_calls leave both nested-ignored targets unrecordable by the bridge", async () => {
  await withScratch("review-walk-bridge-", async (root) => {
    await writeFiles(root, {
      ".git/HEAD": "ref: refs/heads/main\n",
      "left/.choco-pi-lsp.json": JSON.stringify({ ignore: ["hidden.ts"] }),
      "left/hidden.ts": "export const l = 1;\n",
      "right/.choco-pi-lsp.json": JSON.stringify({ ignore: ["hidden.ts"] }),
      "right/hidden.ts": "export const r = 1;\n",
    });
    const runtime = new RuntimeCoordinator();
    runtime.projectRoot = root;
    const recorded: string[] = [];
    const pending: Promise<void>[] = [];
    const bridge = registerReadBridge({
      getReadGuard: () => ({
        recordReadAsync: (record) => {
          recorded.push(relative(root, record.filePath));
          return Promise.resolve();
        },
        trackPendingRead: (_filePath, recording) => {
          pending.push(recording);
        },
      }),
      getTurnIndex: () => 0,
      peekWriteIndex: () => 0,
      isRecordable: (filePath) => !isPathIgnoredByLoadedProject(filePath, runtime.projectRoot),
    });
    assert.ok(bridge);
    const targets = [join(root, "left", "hidden.ts"), join(root, "right", "hidden.ts")];
    await Promise.all(targets.map((filePath) => runToolCall(runtime, root, filePath, [])));
    for (const filePath of targets) {
      bridge.recordRead({ filePath, requestedOffset: 1, requestedLimit: 1, consumer: "test" });
    }
    await Promise.all(pending);
    assert.deepEqual(recorded, []);
  });
});

test("a bash tool_result whose session resets during its ignore lookup records no synthetic write", async () => {
  await withScratch("review-walk-shell-", async (root) => {
    await writeFiles(root, { "src/a.ts": "x" });
    const runtime = new RuntimeCoordinator();
    runtime.projectRoot = root;
    const dbg: string[] = [];
    const pending = handleToolResult({
      event: { toolName: "bash", input: { command: "printf x > src/a.ts" }, content: [] },
      getFlag: (flag) => (flag === "no-lsp" ? true : undefined),
      dbg: (message) => dbg.push(message),
      runtime,
      cacheManager: new CacheManager(),
      biomeClient: readyClient(new BiomeClient()),
      ruffClient: readyClient(new RuffClient()),
      metricsClient: readyClient(new MetricsClient()),
      resetLSPService: () => {},
      agentBehaviorRecord: () => [],
      formatBehaviorWarnings: () => "",
      readGuard: runtime.readGuard,
      sessionId: "session-1",
    });
    runtime.resetForSession();
    await pending;
    assert.equal(runtime.peekWriteIndex(), 0);
    assert.deepEqual(
      dbg.filter((line) => line.startsWith("tool_result: tracking turn state")),
      [],
    );
  });
});

test("a read tool_call whose session resets before it resumes does not admit its target", async () => {
  await withScratch("review-walk-call-", async (root) => {
    await writeFiles(root, { "a.ts": "export const a = 1;\n" });
    const runtime = new RuntimeCoordinator();
    runtime.projectRoot = root;
    const dbg: string[] = [];
    const pending = runToolCall(runtime, root, join(root, "a.ts"), dbg);
    runtime.resetForSession();
    assert.equal(await pending, undefined);
    assert.deepEqual(
      dbg.filter((line) => line.startsWith("tool_call fired for")),
      [],
    );
  });
});

test("full startup counts a tracked but gitignored source as ignored on a cold tracked index", async () => {
  await withScratch("review-walk-startup-", async (root) => {
    await writeFiles(root, {
      "keep.ts": "export const k = 1;\n",
      "other.ts": "export const o = 1;\n",
    });
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync("git", ["add", "keep.ts"], { cwd: root });
    await writeFile(join(root, ".gitignore"), "keep.ts\n");
    const scan = await resolveStartupScanContextAsync(root, {
      homeDir: join(root, "..", "unrelated-home"),
      maxSourceFiles: 1,
      loadTrackedIndex: false,
    });
    assert.equal(scan.sourceFileCount, 1);
    assert.equal(scan.canWarmCaches, true);
  });
});

test("ast-grep apply recomputes project exclusions after its preview", async () => {
  await withScratch("review-walk-sg-", async (root) => {
    const project = join(root, "project");
    const bin = join(root, "bin");
    const log = join(root, "sg-args.log");
    await writeFiles(project, { ".gitignore": "later.ts\n", "keep.ts": "x\n", "later.ts": "x\n" });
    await mkdir(bin);
    const fakeNpx = [
      "#!/bin/sh",
      `printf "%s\\n" "$*" >> "${log}"`,
      'case "$*" in',
      `  *--json*) printf "\\n" > "${join(project, ".gitignore")}"; printf "[]";;`,
      "esac",
    ].join("\n");
    await writeFile(join(bin, "npx"), `${fakeNpx}\n`);
    await chmod(join(bin, "npx"), 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    try {
      const result = await new SgRunner(false).tempScanWithFixAsync(
        project,
        "probe",
        "id: probe\nlanguage: typescript\nrule:\n  pattern: x\n",
        true,
      );
      assert.equal(result.error, undefined);
    } finally {
      process.env.PATH = originalPath;
    }
    const calls = (await readFile(log, "utf-8")).split("\n").filter(Boolean);
    const apply = calls.find((call) => call.includes("--update-all"));
    assert.ok(apply, calls.join("\n"));
    assert.equal(apply.includes("later.ts"), false, apply);
  });
});

function recordingFirstArgument<A extends [{ toString(): string }, ...unknown[]], R>(
  original: (...args: A) => R,
  record: (firstArgument: string) => void,
): (...args: A) => R {
  return (...args) => {
    record(args[0].toString());
    return original(...args);
  };
}

function spyOnWorkspaceManifestReads(reads: string[]): () => void {
  const original = fs.readFileSync;
  const spy = recordingFirstArgument(original, (target) => {
    if (target.endsWith("pnpm-workspace.yaml")) reads.push(target);
  });
  Object.assign(fs, { readFileSync: spy });
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, { readFileSync: original });
    syncBuiltinESMExports();
  };
}

test("a relative-only JS/TS graph update does not discover workspace members", async () => {
  await withScratch("review-walk-graph-", async (scratch) => {
    process.env.CHOCO_PI_LSP_HOME = join(scratch, "lsp-home");
    const root = join(scratch, "project");
    await writeFiles(root, {
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
      "package.json": JSON.stringify({ name: "root" }),
      "packages/lib/package.json": JSON.stringify({ name: "lib" }),
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
    });
    const reads: string[] = [];
    const restore = spyOnWorkspaceManifestReads(reads);
    try {
      await buildOrUpdateGraph(root, [join(root, "src/b.ts")], new FactStore());
    } finally {
      restore();
      await waitForReviewGraphPersistsForTests();
    }
    assert.deepEqual(reads, []);
  });
});
