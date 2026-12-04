import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AstGrepClient } from "../clients/ast-grep-client.ts";
import { BiomeClient } from "../clients/biome-client.ts";
import { readyClient } from "../clients/bootstrap.ts";
import { CacheManager } from "../clients/cache-manager.ts";
import { GoClient } from "../clients/go-client.ts";
import { MetricsClient } from "../clients/metrics-client.ts";
import { OpengrepClient } from "../clients/opengrep-client.ts";
import { RuffClient } from "../clients/ruff-client.ts";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { handleSessionStart } from "../clients/runtime-session.ts";
import { RustClient } from "../clients/rust-client.ts";
import { TestRunnerClient } from "../clients/test-runner-client.ts";
import { TodoScanner } from "../clients/todo-scanner.ts";

class UnavailableAstGrep extends AstGrepClient {
  override ensureAvailable(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

class AbsentGo extends GoClient {
  override isGoAvailableAsync(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

class GatedRust extends RustClient {
  private readonly gate: Promise<boolean>;

  constructor(gate: Promise<boolean>) {
    super();
    this.gate = gate;
  }

  override isAvailableAsync(): Promise<boolean> {
    return this.gate;
  }
}

interface StartedSession {
  readonly dbg: string[];
  readonly logs: string[];
  readonly done: Promise<void>;
}

function startSession(
  runtime: RuntimeCoordinator,
  cwd: string,
  rustAvailable: Promise<boolean> = Promise.resolve(false),
): StartedSession {
  const dbg: string[] = [];
  const logs: string[] = [];
  const done = handleSessionStart({
    ctxCwd: cwd,
    getFlag: (name) => name === "no-lsp",
    notify: () => {},
    dbg: (msg) => {
      dbg.push(msg);
    },
    log: (msg) => {
      logs.push(msg);
    },
    runtime,
    metricsClient: readyClient(new MetricsClient()),
    cacheManager: new CacheManager(),
    todoScanner: readyClient(new TodoScanner()),
    astGrepClient: new UnavailableAstGrep(),
    biomeClient: readyClient(new BiomeClient()),
    ruffClient: readyClient(new RuffClient()),
    opengrepClient: readyClient(new OpengrepClient()),
    testRunnerClient: readyClient(new TestRunnerClient()),
    goClient: readyClient(new AbsentGo()),
    rustClient: readyClient(new GatedRust(rustAvailable)),
    ensureTool: () => Promise.resolve(null),
    cleanStaleTsBuildInfo: () => Promise.resolve([]),
    resetDispatchBaselines: () => {},
    resetLSPService: () => {},
  });
  return { dbg, logs, done };
}

async function projectDir(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-session-owner-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "owner" }));
  await writeFile(join(cwd, "tsconfig.json"), "{}");
  await writeFile(join(cwd, "a.ts"), "export const a = 1;\n");
  return cwd;
}

function withEnv(t: TestContext, env: Record<string, string | undefined>): void {
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  const apply = (entries: ReadonlyArray<readonly [string, string | undefined]>) => {
    for (const [key, value] of entries) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(Object.entries(env));
  t.after(() => {
    apply(previous);
  });
}

async function waitFor(condition: () => boolean, describe: () => string): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(condition(), describe());
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test("a startup superseded while probing tools leaves the new session untouched", async (t) => {
  withEnv(t, {
    CHOCO_PI_LSP_STARTUP_MODE: "minimal",
    CHOCO_PI_LSP_SUBAGENT_FULL: "1",
    CHOCO_PI_LSP_ALLOW_SLOW_FS_SCAN: "1",
  });
  const runtime = new RuntimeCoordinator();
  const [oldCwd, newCwd] = [await projectDir(t), await projectDir(t)];
  let releaseOldProbe = (_available: boolean) => {};
  const oldProbe = new Promise<boolean>((resolve) => {
    releaseOldProbe = resolve;
  });

  const superseded = startSession(runtime, oldCwd, oldProbe);
  await waitFor(
    () => superseded.dbg.some((line) => line.includes("test-runner-detect")),
    () => superseded.dbg.join("\n"),
  );
  const current = startSession(runtime, newCwd);
  await current.done;
  const currentRules = runtime.projectRulesScan;
  const supersededDbgBeforeRelease = superseded.dbg.length;

  releaseOldProbe(true);
  await superseded.done;

  assert.equal(runtime.projectRoot, newCwd);
  assert.equal(runtime.projectRulesScan, currentRules);
  assert.deepEqual(superseded.logs, []);
  assert.deepEqual(superseded.dbg.slice(supersededDbgBeforeRelease), []);
});

test("a cold-start warmup superseded before it fires yields to the new session", async (t) => {
  withEnv(t, {
    CHOCO_PI_LSP_STARTUP_MODE: "quick",
    CHOCO_PI_LSP_COLD_START_QUICK: undefined,
    CHOCO_PI_LSP_WARMUP_DELAY_MS: "0",
    CHOCO_PI_LSP_SUBAGENT_FULL: "1",
    CHOCO_PI_LSP_ALLOW_SLOW_FS_SCAN: "1",
  });
  const runtime = new RuntimeCoordinator();
  const [oldCwd, newCwd] = [await projectDir(t), await projectDir(t)];

  const superseded = startSession(runtime, oldCwd);
  const current = startSession(runtime, newCwd);
  await Promise.all([superseded.done, current.done]);

  await waitFor(
    () => current.dbg.some((line) => line.startsWith("warmup: total")),
    () => `new session never warmed up:\n${current.dbg.join("\n")}`,
  );
  await settle();
  assert.deepEqual(
    superseded.dbg.filter((line) => line.startsWith("warmup:")),
    [],
  );
});
