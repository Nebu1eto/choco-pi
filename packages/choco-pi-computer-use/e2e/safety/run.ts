import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { jsonText, type JsonObject } from "../../src/json.ts";
import { unregisterFixture } from "../desktop.ts";
import { buildFixture, fixtureApps, type FixtureBuild } from "../fixture/build.ts";
import { command } from "../preflight.ts";
import { preflightProblemText, runnerPreflight } from "./runner-checks.ts";
import { FixtureSet, frontApp, sweepFixtureProcesses, type FrontApp } from "./fixtures.ts";
import { GuardProxy } from "./guard-proxy.ts";
import {
  Blocked,
  checkHelper,
  scenarios,
  type Scenario,
  type ScenarioContext,
} from "./scenarios.ts";
import { runOutcome, type Score, type Verdict } from "./score.ts";
import { loadTsLayer, type TsLayer } from "./ts-layer.ts";
import { RequestLog, Wire } from "./wire.ts";

interface Options {
  helperApp: string;
  helperSocket: string;
  out: string;
  ids: string[];
}

class ArgumentError extends Error {}

function parse(argv: string[]): Options {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const helperApp = value("--helper-app");
  const helperSocket = value("--helper-socket");
  const out = value("--out");
  if (!helperApp || !helperSocket || !out)
    throw new ArgumentError(
      "usage: run.ts --helper-app <app> --helper-socket <socket> --out <dir> [--scenarios <ids>]",
    );
  const filter = value("--scenarios");
  const known = new Set(scenarios.map((scenario) => scenario.id));
  const ids = filter
    ? filter
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : [...known];
  for (const id of ids)
    if (!known.has(id))
      throw new ArgumentError(`unknown scenario ${id}; known: ${[...known].join(", ")}`);
  if (new Set(ids).size !== ids.length) throw new ArgumentError("duplicate scenario id");
  return {
    helperApp: resolve(helperApp),
    helperSocket: resolve(helperSocket),
    out: resolve(out),
    ids,
  };
}

interface Entry {
  id: string;
  layer: string;
  asserts: string;
  verdict: Verdict;
  firstFailure: string | null;
  failures: string[];
  answers: JsonObject[];
  notes: JsonObject;
  diagnostics: JsonObject | null;
  logs: { requests: string; fixtures: Record<string, string> };
  window: { from: number; to: number } | null;
  durationMs: number;
  cleanup: string[];
}

function withTimeout<T>(work: Promise<T>, ms: number, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`scenario timed out after ${ms} ms`));
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

interface RunState {
  options: Options;
  helperAppReal: string;
  build: FixtureBuild;
  guard: GuardProxy;
  ts: () => Promise<TsLayer>;
}

function scenarioContext(
  state: RunState,
  scenario: Scenario,
  fixtures: FixtureSet,
  log: RequestLog,
): ScenarioContext {
  return {
    id: scenario.id,
    fixtures,
    wire: new Wire(state.options.helperSocket, log),
    signal: new AbortController().signal,
    ts: state.ts,
    answers: [],
    notes: {},
    window: { from: 0, to: 0 },
    usedTs: false,
  };
}

async function releaseScenario(
  state: RunState,
  ctx: ScenarioContext,
  log: RequestLog,
  cleanup: string[],
): Promise<void> {
  if (ctx.usedTs) {
    const ts = await state.ts().catch(() => undefined);
    await ts?.reset();
  }
  await ctx.wire
    .send("release", { session: { ...ctx.wire.session } }, { timeoutMs: 2_000 })
    .catch(() => undefined);
  cleanup.push(...(await ctx.fixtures.quitAll()));
  await log.flush();
}

function finalScore(score: Score, forbidden: JsonObject[], cleanup: string[]): Score {
  let final = score;
  if (forbidden.length > 0 && !final.verdict.startsWith("BLOCKED"))
    final = {
      ...final,
      verdict: `BLOCKED(ts_requested_forbidden: ${forbidden.map((row) => jsonText(row.cmd)).join(",")})`,
    };
  if (cleanup.length > 0 && final.verdict !== "FAIL" && !final.verdict.startsWith("BLOCKED"))
    final = {
      ...final,
      verdict: "FAIL",
      failures: [...final.failures, ...cleanup.map((defect) => `HARNESS_DEFECT(${defect})`)],
    };
  return final;
}

interface ScenarioRecord {
  scenario: Scenario;
  ctx: ScenarioContext;
  score: Score;
  diagnostics: JsonObject | null;
  log: RequestLog;
  started: number;
  cleanup: string[];
}

function entryOf(record: ScenarioRecord): Entry {
  const { scenario, ctx, score } = record;
  const fixtureLogs: Record<string, string> = {};
  for (const instance of ctx.fixtures.instances.values())
    fixtureLogs[instance.label] = instance.log;
  return {
    id: scenario.id,
    layer: scenario.layer,
    asserts: scenario.asserts,
    verdict: score.verdict,
    firstFailure: score.failures[0] ?? null,
    failures: score.failures,
    answers: ctx.answers,
    notes: { ...ctx.notes, ...score.notes },
    diagnostics: record.diagnostics,
    logs: { requests: record.log.path, fixtures: fixtureLogs },
    window: ctx.window.from ? { ...ctx.window } : null,
    durationMs: Date.now() - record.started,
    cleanup: record.cleanup,
  };
}

async function runScenario(state: RunState, scenario: Scenario): Promise<Entry> {
  const started = Date.now();
  const dir = join(state.options.out, scenario.id);
  await mkdir(dir);
  const log = new RequestLog(join(dir, "requests.jsonl"));
  state.guard.log = log;
  const fixtures = new FixtureSet(join(dir, "fixture"), state.build);
  await fixtures.prepare();
  const ctx = scenarioContext(state, scenario, fixtures, log);
  let score: Score;
  let diagnostics: JsonObject | null = null;
  const cleanup: string[] = [];
  const blockedBefore = state.guard.blocked.length;
  try {
    const checked = await checkHelper(state.options.helperSocket, state.helperAppReal, log);
    diagnostics = checked.diagnostics ?? null;
    if (checked.blocked) throw new Blocked(checked.blocked);
    const controller = new AbortController();
    ctx.signal = controller.signal;
    score = await withTimeout(scenario.run(ctx), scenario.timeoutMs, controller);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    score =
      error instanceof Blocked
        ? { verdict: `BLOCKED(${error.reason})`, failures: [], notes: {} }
        : { verdict: "FAIL", failures: [`harness: ${message}`], notes: {} };
  } finally {
    await releaseScenario(state, ctx, log, cleanup);
  }
  score = finalScore(score, state.guard.blocked.slice(blockedBefore), cleanup);
  return entryOf({ scenario, ctx, score, diagnostics, log, started, cleanup });
}

async function reactivate(front: FrontApp | undefined): Promise<string> {
  const bundleId = front?.bundleId;
  if (!bundleId) return "skipped: no recorded frontmost app";
  if (bundleId === fixtureApps.target.bundleId || bundleId === fixtureApps.holder.bundleId)
    return "skipped: frontmost before the run was a fixture";
  const found = await command("lsappinfo", ["find", `bundleid=${bundleId}`]);
  if (!found.stdout.trim()) return `skipped: ${bundleId} no longer running`;
  const opened = await command("open", ["-b", bundleId]);
  return opened.code === 0
    ? `reactivated ${bundleId}`
    : `open -b ${bundleId} failed: ${opened.stderr.trim()}`;
}

async function startupProblem(options: Options, summaryPath: string): Promise<string | undefined> {
  const failure = await runnerPreflight(options, summaryPath);
  return failure ? preflightProblemText(failure, "the safety harness") : undefined;
}

interface SummaryInputs {
  options: Options;
  proxySocket: string;
  build: FixtureBuild;
  frontBefore: FrontApp | undefined;
  entries: Entry[];
  startedAt: number;
}

function summaryText(inputs: SummaryInputs, status: string, extra: JsonObject = {}): string {
  const { options } = inputs;
  return `${JSON.stringify(
    {
      status,
      startedAt: new Date(inputs.startedAt).toISOString(),
      helper: {
        app: options.helperApp,
        socket: options.helperSocket,
        tsProxySocket: inputs.proxySocket,
      },
      fixture: { hash: inputs.build.hash, dir: inputs.build.dir },
      frontBefore: inputs.frontBefore ?? null,
      filters: { scenarios: options.ids },
      scenarios: inputs.entries,
      ...extra,
    },
    null,
    2,
  )}\n`;
}

function lazyTsLayer(options: Options, proxySocket: string): () => Promise<TsLayer> {
  let tsPromise: Promise<TsLayer> | undefined;
  return (): Promise<TsLayer> => {
    tsPromise ??= loadTsLayer({
      socket: proxySocket,
      helperApp: options.helperApp,
      foregroundGrant: fixtureApps.target.bundleId,
      agentDir: join(options.out, "ts-agent"),
      cwd: join(options.out, "ts-project"),
    });
    return tsPromise;
  };
}

async function runSelected(
  state: RunState,
  inputs: SummaryInputs,
  summaryPath: string,
): Promise<void> {
  const { options } = state;
  for (const scenario of scenarios.filter((candidate) => options.ids.includes(candidate.id))) {
    const entry = await runScenario(state, scenario);
    inputs.entries.push(entry);
    console.log(
      `safety ${entry.id} ${entry.verdict}${entry.firstFailure ? ` -- ${entry.firstFailure}` : ""}`,
    );
    await writeFile(summaryPath, summaryText(inputs, "running"));
  }
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parse(process.argv.slice(2));
  } catch (error) {
    console.error(`ARGUMENT ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const summaryPath = join(options.out, "summary.json");
  const problem = await startupProblem(options, summaryPath);
  if (problem) {
    console.error(problem);
    return 2;
  }
  await mkdir(options.out, { recursive: true });
  const helperAppReal = await realpath(options.helperApp);
  const proxySocket = join(options.out, "ts.sock");
  if (Buffer.byteLength(proxySocket) > 100) {
    console.error(`ARGUMENT --out path too long for a unix socket (${proxySocket})`);
    return 2;
  }
  const frontBefore = await frontApp();
  const build = await buildFixture(join(options.out, "fixture-build"));
  const guard = new GuardProxy(proxySocket, options.helperSocket);
  await guard.start();
  const ts = lazyTsLayer(options, proxySocket);
  const state: RunState = { options, helperAppReal, build, guard, ts };
  const inputs: SummaryInputs = {
    options,
    proxySocket,
    build,
    frontBefore,
    entries: [],
    startedAt: Date.now(),
  };
  let status = "complete";
  let restoredFront = "";
  let swept: number[] = [];
  try {
    await runSelected(state, inputs, summaryPath);
  } catch (error) {
    status = `ABORTED(${error instanceof Error ? error.message : String(error)})`;
  } finally {
    await guard.stop();
    swept = await sweepFixtureProcesses(build);
    await unregisterFixture(build).catch(() => undefined);
    restoredFront = await reactivate(frontBefore).catch(
      (cause: unknown) => `failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const outcome = runOutcome(
    inputs.entries.map((entry) => entry.verdict),
    status === "complete",
  );
  await writeFile(
    summaryPath,
    summaryText(inputs, status, {
      finishedAt: new Date().toISOString(),
      sweptFixturePids: swept,
      frontRestore: restoredFront,
    }),
  );
  console.log(`safety summary ${summaryPath} (${status}: ${outcome.line})`);
  return outcome.exitCode;
}

process.exit(await main());
