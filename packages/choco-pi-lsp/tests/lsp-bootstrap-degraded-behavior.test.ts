import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentBehaviorClient } from "../clients/agent-behavior-client.ts";
import { BiomeClient } from "../clients/biome-client.ts";
import {
  BOOTSTRAP_CLIENT_FACTORIES,
  degradedClient,
  loadClientSlots,
  readyClient,
} from "../clients/bootstrap.ts";
import { isPartialTurnEndFindingsCache } from "../clients/cache-record-schemas.ts";
import { CacheManager } from "../clients/cache-manager.ts";
import { getLSPService, resetLSPService } from "../clients/lsp/index.ts";
import { MetricsClient } from "../clients/metrics-client.ts";
import { runAutofix } from "../clients/pipeline.ts";
import { fetchFreshProjectDiagnostics } from "../clients/project-diagnostics/fresh-fetch.ts";
import { RuffClient } from "../clients/ruff-client.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { scanTodoDirectory } from "../clients/runtime-session.ts";
import { agentBehaviorCallbacks, handleToolResult } from "../clients/runtime-tool-result.ts";
import { handleTurnEnd } from "../clients/runtime-turn.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

const LOAD_FAILURE = new Error("analyzer module failed to load");

async function withProject<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "lsp-bootstrap-degraded-"));
  try {
    await writeFile(join(root, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
    await writeFile(join(root, "b.py"), "x = 1\n");
    return await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

class FixingRuffClient extends RuffClient {
  override ensureAvailable(): Promise<boolean> {
    return Promise.resolve(true);
  }

  override fixFileAsync() {
    return Promise.resolve({ success: true, changed: true, fixed: 3 });
  }
}

class SilentBehaviorClient extends AgentBehaviorClient {
  override recordToolCall() {
    return [];
  }
}

function recordingDbg(root: string) {
  const lines: string[] = [];
  const dbg = (message: string) => lines.push(message.replaceAll(root, "<root>"));
  return { lines, dbg };
}

test("autofix skips a degraded biome client while a ready ruff client in the same bundle still fixes", async () => {
  await withProject(async (root) => {
    const { lines, dbg } = recordingDbg(root);
    const deps = {
      biomeClient: degradedClient(LOAD_FAILURE),
      ruffClient: readyClient(new FixingRuffClient()),
      fixedThisTurn: new Set<string>(),
    };
    const typescript = await runAutofix(join(root, "a.ts"), root, () => undefined, dbg, deps);
    const python = await runAutofix(join(root, "b.py"), root, () => undefined, dbg, deps);
    assert.deepEqual(typescript, {
      fixedCount: 0,
      autofixTools: [],
      attemptedTools: ["biome"],
      changedFiles: [],
      needsContentRefresh: false,
    });
    assert.deepEqual(python.autofixTools, ["ruff:3"]);
    assert.deepEqual([...deps.fixedThisTurn], [join(root, "b.py")]);
    assert.ok(lines.includes("autofix: biome unavailable or unsupported for <root>/a.ts"));
  });
});

test("fresh project diagnostics report a degraded opengrep client as cold", async () => {
  await withProject(async (root) => {
    const clients = await loadClientSlots({
      ...BOOTSTRAP_CLIENT_FACTORIES,
      opengrepClient: () => Promise.reject(LOAD_FAILURE),
    });
    const result = await fetchFreshProjectDiagnostics(new CacheManager(), root, clients);
    assert.deepEqual(result.cold, ["test-runner", "opengrep"]);
    assert.equal(result.coldReasons?.opengrep, "opengrep binary unavailable");
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.runners, []);
  });
});

function writeResultDeps(
  root: string,
  behavior: ReturnType<typeof agentBehaviorCallbacks>,
  isLspDisabled = true,
) {
  const runtime = new RuntimeCoordinator();
  runtime.projectRoot = root;
  return {
    event: { toolName: "write", input: { path: join(root, "a.ts") }, content: [] },
    getFlag: (name: string) => (name === "no-lsp" && isLspDisabled) || name === "no-autofix",
    dbg: () => {},
    runtime,
    cacheManager: new CacheManager(),
    biomeClient: readyClient(new BiomeClient()),
    ruffClient: readyClient(new RuffClient()),
    metricsClient: readyClient(new MetricsClient()),
    resetLSPService: () => {},
    readGuard: runtime.readGuard,
    ...behavior,
  };
}

function outcomeTexts(outcome: Awaited<ReturnType<typeof handleToolResult>>) {
  return outcome?.content.map((block) =>
    block.type === "text" ? block.text.replaceAll(/\d+ms/g, "<n>ms") : block.type,
  );
}

async function writeOutcome(behavior: ReturnType<typeof agentBehaviorCallbacks>) {
  return withProject(async (root) =>
    outcomeTexts(await handleToolResult(writeResultDeps(root, behavior))),
  );
}

test("a degraded agent-behavior client adds no behavior warnings to a write result", async () => {
  const silent = agentBehaviorCallbacks(readyClient(new SilentBehaviorClient()));
  const degraded = agentBehaviorCallbacks(degradedClient(LOAD_FAILURE));
  const expected = await writeOutcome(silent);
  assert.deepEqual(expected, ["✓ JavaScript/TypeScript clean · <n>ms"]);
  assert.deepEqual(await writeOutcome(degraded), expected);
});

test("a file no language server answered for is never reported clean", async () => {
  const service = getLSPService();
  service.touchFile = () => Promise.resolve(undefined);
  const silent = agentBehaviorCallbacks(readyClient(new SilentBehaviorClient()));
  try {
    const outcome = await withProject(async (root) => {
      await writeFile(join(root, "a.ts"), "export const value = 1;\n");
      return outcomeTexts(await handleToolResult(writeResultDeps(root, silent, false)));
    });
    assert.doesNotMatch((outcome ?? []).join("\n"), /✓|TypeScript clean/);
  } finally {
    resetLSPService();
  }
});

function erroringNeighborCascade(filePath: string, neighbor: string) {
  const diagnostic = {
    id: "d1",
    message: "bad",
    filePath: neighbor,
    severity: "error" as const,
    semantic: "blocking" as const,
    tool: "tsc",
  };
  const impact = {
    filePath,
    changedSymbols: [],
    directImporters: [],
    directCallers: [],
    neighborFiles: [],
    riskFlags: [],
  };
  const neighbors = [
    { filePath: neighbor, reason: "imports" as const, diagnostics: [diagnostic], lspTouched: true },
  ];
  return {
    filePath,
    result: { filePath, impact, neighbors, formatted: "CASCADE SECTION" },
    neighborCount: 1,
    diagnosticCount: 1,
  };
}

async function runTurnWithDegradedTestRunner(root: string) {
  const runtime = new RuntimeCoordinator();
  runtime.projectRoot = root;
  const cacheManager = new CacheManager();
  const filePath = join(root, "a.ts");
  await cacheManager.addModifiedRangeAsync(
    filePath,
    { start: 1, end: 2 },
    false,
    root,
    runtime.turnSessionId,
  );
  runtime.appendCascadePromise(
    Promise.resolve(erroringNeighborCascade(filePath, join(root, "n.ts"))),
  );
  const { lines, dbg } = recordingDbg(root);
  await handleTurnEnd({
    ctxCwd: root,
    getFlag: (name) => name === "no-lsp",
    dbg,
    runtime,
    cacheManager,
    testRunnerClient: degradedClient(LOAD_FAILURE),
    resetLSPService: () => {},
    resetFormatService: () => {},
  });
  const findings = await cacheManager.readCacheAsync(
    "turn-end-findings",
    root,
    isPartialTurnEndFindingsCache,
  );
  return { dbg: lines, content: findings?.data?.content };
}

test("a degraded test runner reports cascade neighbors without test suggestions", async () => {
  await withProject(async (root) => {
    const turn = await runTurnWithDegradedTestRunner(root);
    assert.equal(turn.content, "CASCADE SECTION");
    assert.ok(turn.dbg.includes("turn_end: a.ts → no test file found"), turn.dbg.join("\n"));
  });
});

test("a degraded todo scanner yields no items from the directory fallback", async () => {
  assert.deepEqual(await scanTodoDirectory(degradedClient(LOAD_FAILURE), tmpdir()), []);
});
