import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
import { RUNNERS, TestRunnerClient } from "../clients/test-runner-client.ts";
import { TodoScanner } from "../clients/todo-scanner.ts";
import { assertDbgIncludes } from "./dbg-assertions.ts";

class UnavailableAstGrep extends AstGrepClient {
  override ensureAvailable(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

class UnavailableOpengrep extends OpengrepClient {
  override ensureAvailable(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

class VitestRunner extends TestRunnerClient {
  override detectRunnerAsync() {
    return Promise.resolve({ runner: "vitest", config: RUNNERS.vitest });
  }
}

class AbsentGo extends GoClient {
  override isGoAvailableAsync(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

class PresentRust extends RustClient {
  override isAvailableAsync(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

interface SessionHarness {
  cwd: string;
  runtime: RuntimeCoordinator;
  cacheManager: CacheManager;
  dbg: string[];
  notices: string[];
  logs: string[];
  ensured: string[];
  lspResets: number;
  start(options?: { lsp?: boolean; warmup?: boolean }): Promise<void>;
  takeDbg(): string[];
  waitForDbg(line: string): Promise<void>;
}

const BASE_ENV = {
  CHOCO_PI_LSP_SUBAGENT_FULL: "1",
  CHOCO_PI_LSP_ALLOW_SLOW_FS_SCAN: "1",
  CHOCO_PI_LSP_COLD_START_QUICK: "0",
};

function normalize(line: string, cwd: string): string {
  return line
    .replaceAll(cwd, "<cwd>")
    .replaceAll(/path=\S+ currentSeq/g, "path=<snapshot> currentSeq")
    .replaceAll(/\d+ms\b/g, "<n>ms")
    .replaceAll(/(queuedMs|runMs)=\d+/g, "$1=<n>");
}

async function writeProject(cwd: string): Promise<void> {
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({ name: "x", devDependencies: { prettier: "1" } }),
  );
  await writeFile(join(cwd, "tsconfig.json"), "{}");
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "src/a.ts"), "export const a = 1; // TODO fix\n");
}

async function withEnv(env: Record<string, string | undefined>, body: () => Promise<void>) {
  const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  const apply = (values: Map<string, string | undefined>) => {
    for (const [key, value] of values) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(new Map(Object.entries(env)));
  try {
    await body();
  } finally {
    apply(previous);
  }
}

function createSessionHarness(cwd: string): SessionHarness {
  const runtime = new RuntimeCoordinator();
  const cacheManager = new CacheManager();
  const harness: SessionHarness = {
    cwd,
    runtime,
    cacheManager,
    dbg: [],
    notices: [],
    logs: [],
    ensured: [],
    lspResets: 0,
    start: (options = {}) =>
      handleSessionStart({
        ctxCwd: cwd,
        getFlag: (name) =>
          name === "no-lsp" ? !options.lsp : name === "lsp-warmup" && options.warmup,
        notify: (msg, level) => harness.notices.push(`${level}: ${normalize(msg, cwd)}`),
        dbg: (msg) => harness.dbg.push(normalize(msg, cwd)),
        log: (msg) => harness.logs.push(msg),
        runtime,
        metricsClient: readyClient(new MetricsClient()),
        cacheManager,
        todoScanner: readyClient(new TodoScanner()),
        astGrepClient: new UnavailableAstGrep(),
        biomeClient: readyClient(new BiomeClient()),
        ruffClient: readyClient(new RuffClient()),
        opengrepClient: readyClient(new UnavailableOpengrep()),
        testRunnerClient: readyClient(new VitestRunner()),
        goClient: readyClient(new AbsentGo()),
        rustClient: readyClient(new PresentRust()),
        ensureTool: (name) => {
          harness.ensured.push(name);
          return Promise.resolve(null);
        },
        cleanStaleTsBuildInfo: () => Promise.resolve([]),
        resetDispatchBaselines: () => {},
        resetLSPService: () => {
          harness.lspResets += 1;
        },
      }),
    takeDbg: () => harness.dbg.splice(0),
    async waitForDbg(line) {
      for (let attempt = 0; attempt < 200 && !harness.dbg.includes(line); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.ok(harness.dbg.includes(line), `missing ${line}:\n${harness.dbg.join("\n")}`);
    },
  };
  return harness;
}

async function withSessionHarness(
  env: Record<string, string | undefined>,
  body: (harness: SessionHarness) => Promise<void>,
) {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-runtime-session-"));
  try {
    await writeProject(cwd);
    await withEnv({ ...BASE_ENV, ...env }, () => body(createSessionHarness(cwd)));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const SNAPSHOT_MISS = ["project_snapshot: miss reason=missing"];

const PROFILE_DBG = [
  "session_start scan-context source=computed",
  "session_start language-profile source=computed",
  "session_start language profile: json, jsts",
];

const TASK_SCHEDULE_DBG = [
  "session_start: launching background scans (todo, ast-grep exports, project index)",
  "session_start task todo: scheduled",
  "session_start task opengrep: scheduled",
  "session_start task call-graph: scheduled",
  "session_start task codebase-model: scheduled",
  "session_start task ast-grep-exports: scheduled",
  "session_start task word-index: scheduled",
];

test("session_start in full mode profiles the project, preinstalls defaults and schedules scans", async () => {
  await withSessionHarness({ CHOCO_PI_LSP_STARTUP_MODE: "full" }, async (harness) => {
    await harness.start();
    assertDbgIncludes(harness.dbg, [
      "session_start startup mode: full",
      ...SNAPSHOT_MISS,
      ...PROFILE_DBG,
      "session_start: pre-install defaults -> biome",
      "session_start tools: Test runner (vitest), Rust (cargo)",
      "project_snapshot: saved seq=0 exports=0",
      ...TASK_SCHEDULE_DBG,
      "session_start total: <n>ms (interactive path; background tasks may continue)",
    ]);
    assert.deepEqual(harness.logs, ["Active tools: Test runner (vitest), Rust (cargo)"]);
    assert.equal(harness.ensured[0], "biome");
    assert.deepEqual(harness.notices, []);
    assert.equal(harness.runtime.projectRoot, harness.cwd);
    assert.equal(harness.lspResets, 0);
    await harness.waitForDbg("session_start task word-index: end");
    await harness.waitForDbg("session_start task todo: end");
    await harness.waitForDbg("session_start: prettier install failed silently");
    const background = harness.takeDbg();
    assert.ok(background.includes("session_start opengrep: not available (install failed?)"));
    assert.ok(background.includes("session_start TODO scan: 1 items (baseline stored)"));
    assert.ok(background.includes("session_start: project uses prettier, ensuring install..."));
    assert.deepEqual(harness.ensured, ["biome", "prettier"]);
  });
});

test("session_start reuses a fresh project snapshot on the next session", async () => {
  await withSessionHarness({ CHOCO_PI_LSP_STARTUP_MODE: "minimal" }, async (harness) => {
    await harness.start();
    harness.takeDbg();
    await harness.start();
    const dbg = harness.takeDbg();
    assert.ok(dbg.includes("session_start scan-context source=snapshot"), dbg.join("\n"));
    assert.ok(dbg.includes("session_start language-profile source=snapshot"), dbg.join("\n"));
  });
});

test("session_start in minimal mode skips preinstall, prettier and background scans", async () => {
  await withSessionHarness({ CHOCO_PI_LSP_STARTUP_MODE: "minimal" }, async (harness) => {
    await harness.start();
    const dbg = harness.takeDbg();
    assertDbgIncludes(dbg, [
      "session_start startup mode: minimal",
      ...PROFILE_DBG,
      "session_start: skipping tool preinstall (startup mode)",
      "session_start: skipping prettier preinstall probe (startup mode)",
      "session_start tools: Test runner (vitest), Rust (cargo)",
      "session_start: skipping startup background scans (startup mode)",
    ]);
    assert.ok(!dbg.some((line) => line.startsWith("session_start task ")), dbg.join("\n"));
    assert.deepEqual(harness.ensured, []);
  });
});

test("session_start in quick mode resets LSP and defers tool probes", async () => {
  await withSessionHarness({ CHOCO_PI_LSP_STARTUP_MODE: "quick" }, async (harness) => {
    await harness.start({ lsp: true });
    const dbg = harness.takeDbg();
    assertDbgIncludes(dbg, [
      "session_start startup mode: quick",
      "session_start tools: LSP Service",
      "session_start total: <n>ms (interactive path)",
    ]);
    assert.ok(!dbg.some((line) => line.includes("language-profile")), dbg.join("\n"));
    assert.deepEqual(harness.logs, ["Active tools: LSP Service"]);
    assert.equal(harness.lspResets, 1);
  });
});

test("session_start in quick mode runs the one-time background warmup", async () => {
  await withSessionHarness(
    {
      CHOCO_PI_LSP_STARTUP_MODE: "quick",
      CHOCO_PI_LSP_COLD_START_QUICK: undefined,
      CHOCO_PI_LSP_WARMUP_DELAY_MS: "0",
    },
    async (harness) => {
      await harness.start();
      await harness.waitForDbg("warmup: total <n>ms");
      const warmup = harness.takeDbg().filter((line) => line.startsWith("warmup:"));
      assert.deepEqual(warmup, [
        "warmup: starting background warmup",
        "warmup: scan-context done in <n>ms (canWarm=true)",
        "warmup: language-profile done in <n>ms",
        "warmup: word-index done in <n>ms",
        "warmup: skipping LSP pre-warm (no-lsp)",
        "warmup: total <n>ms",
      ]);
    },
  );
});

const WARMUP_ENV = { CHOCO_PI_LSP_COLD_START_QUICK: undefined, CHOCO_PI_LSP_WARMUP_DELAY_MS: "0" };
const WARM_FILES_TRIED = "session_start lsp-warm: 0/1 opened (1 err)";

async function removeProjectMarkers(cwd: string): Promise<void> {
  await Promise.all(["package.json", "tsconfig.json"].map((name) => rm(join(cwd, name))));
}

for (const [mode, disabledLine] of [
  ["full", "session_start lsp-warm: skipping pre-warm (warmup disabled)"],
  ["quick", "warmup: skipping LSP pre-warm (warmup disabled)"],
] as const) {
  const env = { ...WARMUP_ENV, CHOCO_PI_LSP_STARTUP_MODE: mode };

  test(`session_start in ${mode} mode warms configured files while automatic warmup is off`, async () => {
    for (const warmable of [true, false]) {
      globalThis.__piLensScheduledWarmup = undefined;
      await withSessionHarness(env, async (harness) => {
        await writeFile(join(harness.cwd, "pi-lsp.json"), '{"warmFiles":["src/missing.ts"]}');
        if (!warmable) await removeProjectMarkers(harness.cwd);
        await harness.start({ lsp: true });
        await harness.waitForDbg(WARM_FILES_TRIED);
        assert.ok(!harness.dbg.includes(disabledLine), harness.dbg.join("\n"));
      });
    }
  });

  test(`session_start in ${mode} mode warms nothing without warm files or automatic warmup`, async () => {
    globalThis.__piLensScheduledWarmup = undefined;
    await withSessionHarness(env, async (harness) => {
      await harness.start({ lsp: true });
      await harness.waitForDbg(disabledLine);
      assert.ok(!harness.dbg.some((line) => line.includes("opened (")), harness.dbg.join("\n"));
    });
  });
}

test("automatic warmup skips a directory that is not a project", async () => {
  await withSessionHarness({ CHOCO_PI_LSP_STARTUP_MODE: "full" }, async (harness) => {
    await removeProjectMarkers(harness.cwd);
    await harness.start({ lsp: true, warmup: true });
    await harness.waitForDbg(
      "session_start lsp-warm: skipping dominant-language auto-warm (no-project-root)",
    );
  });
});
