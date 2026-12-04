import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  field,
  jsonl,
  verify,
  verdictOf,
  isolationCheck,
  isolationBlock as blockAfterIsolation,
  type ScenarioNotes,
} from "./assertions.ts";
import { isJsonObject, isString, type JsonObject } from "../src/json.ts";
import {
  fixtureRows,
  holderFrontmost,
  launchFixture,
  newFixtureRun,
  quitFixture,
  resizeTarget,
  unregisterFixture,
  FixtureLaunchError,
  type FixtureRun,
} from "./desktop.ts";
import { buildFixture, fixtureApps, type FixtureBuild } from "./fixture/build.ts";
import { launch, wire } from "./launch.ts";
import { environmentBlock } from "./provider.ts";
import {
  models,
  packagePath,
  piPath,
  plan,
  printable,
  scratchRoot,
  setup,
  slug,
  type Plan,
  type Tier,
  type TierBHelper,
} from "./isolation.ts";
import {
  GateError,
  command,
  gateNames,
  preflight,
  socketBusy,
  type GateName,
  type PreflightResult,
} from "./preflight.ts";
import { scenarios, type ScenarioId } from "./scenarios/index.ts";
import { list, selectModels, selectScenarios } from "./selection.ts";
import {
  KILL_GRACE_MS,
  WAIT_BOUND_MS,
  closeSink,
  drainOutput,
  escalate,
  sink,
  stopProcess,
  within,
  type Sink,
} from "./process.ts";
import type { FixtureEvidence } from "./tier-b.ts";

const SCENARIO_MS = 4 * 60_000;
const S4_HARNESS_CANCEL_MS = 2000;
const S4_DEADLINE_OVERRUN_MS = 250;
function tierADaemonArgs(p: Plan, scenario: ScenarioId, script: string): string[] {
  return [
    "--experimental-strip-types",
    script,
    "--socket",
    p.socket,
    "--script",
    scenario,
    "--log",
    p.requests,
    "--executable-path",
    join(p.helperApp, "Contents/MacOS/bridge"),
    ...(scenario === "S4" ? ["--deadline-overrun-ms", String(S4_DEADLINE_OVERRUN_MS)] : []),
  ];
}
const S4_TARGET_ENV = { CU_FIXTURE_WEB: "1" } as const;
class BlockedError extends Error {}
function scenarioMs(scenario: ScenarioId): number {
  return scenario === "S4" ? SCENARIO_MS + 60_000 : SCENARIO_MS;
}
interface Daemon {
  child: ChildProcess;
  log: Sink;
}
function daemon(p: Plan, file: string, args: string[]): Daemon {
  const log = sink(p.daemonLog);
  const child = spawn(file, args, { cwd: p.cwd, env: p.env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk: Buffer) => log.stream.write(chunk));
  child.stderr.on("data", (chunk: Buffer) => log.stream.write(chunk));
  child.once("error", (error) => log.errors.push(`spawn: ${error.message}`));
  return { child, log };
}
async function stopDaemon(target: Daemon): Promise<string[]> {
  const defects: string[] = [];
  const stop = await stopProcess(target.child, "daemon");
  if (stop) defects.push(stop);
  const drain = await drainOutput(target.child, "daemon");
  if (drain) defects.push(drain);
  defects.push(...(await closeSink(target.log, "daemon log")));
  return defects;
}
interface DaemonLauncher {
  start(p: Plan, scenario: ScenarioId): Promise<Daemon>;
}
class TierADaemon implements DaemonLauncher {
  async start(p: Plan, scenario: ScenarioId): Promise<Daemon> {
    const script = join(
      p.cwd,
      "packages/choco-pi-computer-use/tests/helpers/fake-helper-daemon.ts",
    );
    try {
      await readFile(script);
    } catch {
      throw new GateError("FAKE_DAEMON_MISSING", script);
    }
    return daemon(p, process.execPath, tierADaemonArgs(p, scenario, script));
  }
}
function proxyArgs(p: Plan, scenario: ScenarioId): string[] {
  return [
    "--experimental-strip-types",
    fileURLToPath(new URL("./proxy.ts", import.meta.url)),
    "--listen",
    p.socket,
    "--upstream",
    p.upstream ?? "",
    "--log",
    p.requests,
    ...(scenario === "S4" ? ["--cancel-typetext-after-ms", String(S4_HARNESS_CANCEL_MS)] : []),
  ];
}
class TierBProxy implements DaemonLauncher {
  start(p: Plan, scenario: ScenarioId): Promise<Daemon> {
    return new Promise((resolve) => {
      if (!p.upstream) throw new GateError("ARGUMENT", "tier b requires --helper-socket");
      resolve(daemon(p, process.execPath, proxyArgs(p, scenario)));
    });
  }
}
async function promptFor(tier: Tier, scenario: ScenarioId): Promise<string> {
  const specific = new URL(`./scenarios/${scenario}.${tier}.txt`, import.meta.url);
  try {
    await access(specific);
    return await readFile(specific, "utf8");
  } catch {
    return readFile(new URL(`./scenarios/${scenario}.txt`, import.meta.url), "utf8");
  }
}
interface Options {
  tier: Tier;
  dryRun: boolean;
  preflightOnly: boolean;
  pi: string;
  baseline?: string;
  mainDaemonPid?: number;
  helper?: TierBHelper;
  substitutions: Map<string, string>;
  requestedWaivers: Map<GateName, string>;
  modelFilter?: string[];
  scenarioFilter?: string[];
}
interface OptionDraft {
  tier: Tier;
  dryRun: boolean;
  preflightOnly: boolean;
  pi: string;
  baseline?: string;
  mainDaemonPid?: number;
  helperApp?: string;
  helperSocket?: string;
  substitutions: Map<string, string>;
  requestedWaivers: Map<GateName, string>;
  modelFilter?: string[];
  scenarioFilter?: string[];
}

function parseMainDaemonPid(draft: OptionDraft, value: string): boolean {
  draft.mainDaemonPid = Number(value);
  if (!Number.isSafeInteger(draft.mainDaemonPid) || draft.mainDaemonPid <= 0)
    throw new GateError("ARGUMENT", "invalid daemon pid");
  return true;
}

function parseSubstitution(draft: OptionDraft, value: string): boolean {
  const [from, to] = value.split("=");
  if (!models.some((model) => model === from) || !to?.includes("/"))
    throw new GateError("ARGUMENT", "invalid substitution");
  draft.substitutions.set(from, to);
  return true;
}

function parseGateWaiver(draft: OptionDraft, waiver: string): boolean {
  const separator = waiver.indexOf("=");
  const gate = gateNames.find((name) => name === waiver.slice(0, separator));
  const reason = waiver.slice(separator + 1).trim();
  if (
    separator < 0 ||
    !gate ||
    !reason ||
    Array.from(reason).some((character) => character.charCodeAt(0) < 32) ||
    draft.requestedWaivers.has(gate)
  )
    throw new GateError(
      "ARGUMENT",
      "--waive-gate requires a unique lint|fmt:check|typecheck|test=<reason>",
    );
  draft.requestedWaivers.set(gate, reason);
  return true;
}

const OPTION_SWITCHES = new Map<string, (draft: OptionDraft) => void>([
  [
    "--dry-run",
    (draft) => {
      draft.dryRun = true;
    },
  ],
  [
    "--preflight-only",
    (draft) => {
      draft.preflightOnly = true;
    },
  ],
]);

const OPTION_VALUES = new Map<string, (draft: OptionDraft, value: string) => boolean>([
  [
    "--tier",
    (draft, value) => {
      if (value !== "a" && value !== "b") return false;
      draft.tier = value;
      return true;
    },
  ],
  [
    "--pi",
    (draft, value) => {
      draft.pi = value;
      return true;
    },
  ],
  [
    "--baseline",
    (draft, value) => {
      draft.baseline = value;
      return true;
    },
  ],
  [
    "--helper-app",
    (draft, value) => {
      draft.helperApp = value;
      return true;
    },
  ],
  [
    "--helper-socket",
    (draft, value) => {
      draft.helperSocket = value;
      return true;
    },
  ],
  [
    "--models",
    (draft, value) => {
      if (draft.modelFilter) return false;
      draft.modelFilter = list("--models", value);
      return true;
    },
  ],
  [
    "--scenarios",
    (draft, value) => {
      if (draft.scenarioFilter) return false;
      draft.scenarioFilter = list("--scenarios", value);
      return true;
    },
  ],
  ["--main-daemon-pid", parseMainDaemonPid],
  ["--substitute", parseSubstitution],
  ["--waive-gate", parseGateWaiver],
]);

function applyOption(draft: OptionDraft, arg: string, value: string | undefined): number {
  const toggle = OPTION_SWITCHES.get(arg);
  if (toggle) {
    toggle(draft);
    return 0;
  }
  const option = OPTION_VALUES.get(arg);
  if (value && option?.(draft, value)) return 1;
  throw new GateError("ARGUMENT", `unexpected ${arg}`);
}

function options(argv: string[]): Options {
  const draft: OptionDraft = {
    tier: "a",
    dryRun: false,
    preflightOnly: false,
    pi: piPath,
    substitutions: new Map(),
    requestedWaivers: new Map(),
  };
  for (let i = 0; i < argv.length; i++) i += applyOption(draft, argv[i], argv[i + 1]);
  const { helperApp, helperSocket, tier } = draft;
  if ((helperApp === undefined) !== (helperSocket === undefined) || (helperApp && tier !== "b"))
    throw new GateError("ARGUMENT", "--helper-app and --helper-socket go together, tier b only");
  return {
    tier,
    dryRun: draft.dryRun,
    preflightOnly: draft.preflightOnly,
    pi: draft.pi,
    baseline: draft.baseline,
    mainDaemonPid: draft.mainDaemonPid,
    helper: helperApp && helperSocket ? { app: helperApp, socket: helperSocket } : undefined,
    substitutions: draft.substitutions,
    requestedWaivers: draft.requestedWaivers,
    modelFilter: draft.modelFilter,
    scenarioFilter: draft.scenarioFilter,
  };
}
async function sessionRows(root: string, sessionId: string): Promise<ReturnType<typeof jsonl>> {
  const directories = await readdir(join(root, "sessions"), { recursive: true });
  const path = directories.find((name) => name.endsWith(`_${sessionId}.jsonl`));
  if (!path) throw new Error(`SESSION_MISSING ${sessionId}`);
  return jsonl(join(root, "sessions", path));
}
function alive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}
async function mainDaemonPids(explicit?: number): Promise<number[]> {
  if (explicit) return [explicit];
  const found = await command("pgrep", ["-f", "bridge serve --socket"]);
  const pids = found.stdout
    .trim()
    .split("\n")
    .map(Number)
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  if (found.code !== 0 || pids.length === 0)
    throw new GateError("MAIN_DAEMON_MISSING", "pass --main-daemon-pid");
  return pids;
}
async function checkTierB(p: Plan): Promise<string> {
  const socket = p.upstream;
  if (!socket) throw new GateError("ARGUMENT", "tier b requires --helper-socket");
  const diagnostics = await wire(socket, { id: randomUUID(), cmd: "diagnostics" });
  const values = field(diagnostics, "result");
  const executable = field(values, "executablePath");
  if (
    field(values, "protocolVersion") !== 8 ||
    !isString(executable) ||
    (await realpath(executable)) !== (await realpath(join(p.helperApp, "Contents/MacOS/bridge")))
  )
    throw new GateError("HELPER_DIAGNOSTICS", "protocol or dev executable mismatch");
  const permissions = await wire(socket, { id: randomUUID(), cmd: "checkPermissions" });
  const granted = field(permissions, "result");
  if (
    field(granted, "accessibility") !== true ||
    field(granted, "screenRecordingCapturable") !== true
  )
    throw new GateError(
      "PERMISSIONS",
      "System Settings: Privacy & Security > Accessibility and Screen & System Audio Recording",
    );
  return executable;
}
async function ownerFree(socket: string): Promise<void> {
  const session = { id: `e2e-harness-${randomUUID()}`, generation: 0 };
  const until = Date.now() + 40_000;
  for (;;) {
    const claimed = await wire(socket, { id: randomUUID(), cmd: "claim", session });
    if (claimed.ok === true) {
      const released = await wire(socket, { id: randomUUID(), cmd: "release", session });
      if (field(field(released, "result"), "released") !== true)
        throw new BlockedError("owner: harness claim was not released");
      return;
    }
    if (field(field(claimed, "error"), "code") !== "owned_by_other_session" || Date.now() > until)
      throw new BlockedError(`owner: ${JSON.stringify(field(claimed, "error"))}`);
    await new Promise((done) => setTimeout(done, 2000));
  }
}
async function ready(socket: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (await socketBusy(socket)) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new GateError("DAEMON_START_FAILED", socket);
}
interface ScenarioVerdict {
  tier: Tier;
  model: string;
  scenario: ScenarioId;
  verdict: string;
  notes?: ScenarioNotes;
}

type ScenarioRow = (typeof scenarios)[number];

interface RunContext {
  args: Options;
  root: string;
  checked: PreflightResult;
  resolved: string[];
  selectedScenarios: ScenarioId[];
  scenarioRows: ScenarioRow[];
  system: string;
  summaryPath: string;
  verdicts: ScenarioVerdict[];
  tierB?: JsonObject;
  build?: FixtureBuild;
}

interface ScenarioRun {
  context: RunContext;
  launcher: DaemonLauncher;
  owned: Set<Daemon>;
  model: string;
  scenario: ScenarioId;
  prompt: string;
  modelDeadline: number;
  defects: string[];
}

interface AttemptState {
  run: ScenarioRun;
  attempt: number;
  p: Plan;
  daemon: Daemon;
  budget: number;
  deadline: AbortController;
  timedOut: boolean;
  fixtureRun?: FixtureRun;
  helperExecutable?: string;
  tierBClosed: boolean;
}

interface AttemptOutcome {
  verdict: string;
  notes?: ScenarioNotes;
  isolation?: string[];
  backoff?: number;
}

interface LaunchedPi {
  result: LaunchResult;
  piStart: number;
  piEnd: number;
}

interface PiEvidence extends LaunchedPi {
  events: JsonRows;
  session: JsonRows;
}

type LaunchResult = Awaited<ReturnType<typeof launch>>;
type JsonRows = Awaited<ReturnType<typeof jsonl>>;

async function writeSummary(context: RunContext, status: string): Promise<void> {
  const { args, verdicts } = context;
  const content: JsonObject = {
    tier: args.tier,
    models: context.resolved,
    filters: {
      models: args.modelFilter ?? null,
      scenarios: args.scenarioFilter ? context.selectedScenarios : null,
    },
    baseline: context.checked.baseline ?? null,
    gateWaivers: context.checked.waivers.map((waiver) => ({ ...waiver })),
  };
  if (context.tierB) content.tierB = context.tierB;
  content.status = status;
  await writeFile(context.summaryPath, `${JSON.stringify({ ...content, verdicts }, null, 2)}\n`);
}

function initialStatus(args: Options): string {
  if (args.dryRun) return "dry-run";
  return args.preflightOnly ? "preflight-only" : "running";
}

async function prepareRun(): Promise<RunContext> {
  const args = options(process.argv.slice(2));
  const selectedScenarios = selectScenarios(args.tier, args.scenarioFilter);
  const pairs = models.map((original) => ({
    original,
    resolved: args.substitutions.get(original) ?? original,
  }));
  selectModels(pairs, args.modelFilter);
  const root = scratchRoot();
  try {
    await setup(root, args.tier);
  } catch (error) {
    throw new GateError("ISOLATION_DIR", error instanceof Error ? error.message : String(error));
  }
  const checked = await preflight({
    root,
    tier: args.tier,
    executable: args.pi,
    substitutions: args.substitutions,
    dryRun: args.dryRun,
    baseline: args.baseline,
    requireBaseline: args.preflightOnly || !args.dryRun,
    requestedWaivers: args.requestedWaivers,
    helper: args.helper,
  });
  if (checked.models.some((model, index) => model !== pairs[index]?.resolved))
    throw new GateError("ARGUMENT", "preflight model resolution mismatch");
  const context: RunContext = {
    args,
    root,
    checked,
    resolved: selectModels(pairs, args.modelFilter),
    selectedScenarios,
    scenarioRows: scenarios.filter((row) => selectedScenarios.includes(row.id)),
    system: "",
    summaryPath: join(root, "summary.json"),
    verdicts: [],
  };
  await writeSummary(context, initialStatus(args));
  context.system = await readFile(new URL("./scenarios/system.txt", import.meta.url), "utf8");
  return context;
}

function announceRun(context: RunContext): void {
  console.log(
    `E2E=${context.root}\nmodels=${context.resolved.join(",")}\nscenarios=${context.selectedScenarios.join(",")}`,
  );
  for (const waiver of context.checked.waivers)
    console.log(
      `Gate waiver: ${waiver.gate} | baseline=${waiver.baselineStatus} | reason=${waiver.reason}`,
    );
  console.log(`summary=${context.summaryPath}`);
}

async function printDryRunPlan(
  context: RunContext,
  model: string,
  scenario: ScenarioRow,
): Promise<void> {
  const { args, root } = context;
  const prompt = await promptFor(args.tier, scenario.id);
  const p = plan(root, args.tier, model, scenario.id, prompt, context.system, args.pi, args.helper);
  console.log(`\n${args.tier}/${model}/${scenario.id}\n${printable(p)}`);
  const fake = join(p.cwd, "packages/choco-pi-computer-use/tests/helpers/fake-helper-daemon.ts");
  console.log(
    `daemon=${JSON.stringify(
      args.tier === "a"
        ? [process.execPath, ...tierADaemonArgs(p, scenario.id, fake)]
        : [process.execPath, ...proxyArgs(p, scenario.id)],
    )}`,
  );
  if (args.tier === "b")
    console.log(
      `fixture=open -n --env CU_FIXTURE_LOG=${join(p.fixtureDir, "holder.jsonl")} <${fixtureApps.holder.name}.app>; open -n -g --env CU_FIXTURE_LOG=${join(p.fixtureDir, "target.jsonl")} <${fixtureApps.target.name}.app>`,
    );
}

async function printDryRun(context: RunContext): Promise<void> {
  for (const model of context.resolved)
    for (const scenario of context.scenarioRows) await printDryRunPlan(context, model, scenario);
  console.log("dry-run: no Pi process spawned; version/model-list and live daemon gates deferred");
}

async function baselineDaemonsAlive(pids: number[]): Promise<boolean> {
  return (await Promise.all(pids.map(alive))).every(Boolean);
}

async function buildTierBFixture(context: RunContext): Promise<void> {
  const { args, root } = context;
  let build: FixtureBuild;
  try {
    build = await buildFixture(join(root, "b", "fixture"));
  } catch (error) {
    throw new GateError("FIXTURE_BUILD", error instanceof Error ? error.message : String(error));
  }
  context.build = build;
  context.tierB = {
    helperApp: args.helper?.app ?? null,
    helperSocket: args.helper?.socket ?? null,
    proxySocket: join(root, "b", "bridge.sock"),
    fixtureHash: build.hash,
    fixtureDir: build.dir,
    s4HarnessCancelMs: S4_HARNESS_CANCEL_MS,
  };
  await writeSummary(context, "running");
  console.log(`fixture=${build.dir}`);
}

async function closeTierB(state: AttemptState): Promise<void> {
  if (state.tierBClosed) return;
  state.tierBClosed = true;
  const { defects } = state.run;
  try {
    defects.push(...(await stopDaemon(state.daemon)));
  } finally {
    if (state.fixtureRun) defects.push(...(await quitFixture(state.fixtureRun)));
  }
}

async function prepareTierBAttempt(state: AttemptState): Promise<void> {
  const { run, p } = state;
  const build = run.context.build;
  if (!build) throw new BlockedError("fixture: not built");
  state.helperExecutable = await checkTierB(p);
  await ownerFree(p.upstream ?? "");
  const launching = newFixtureRun(p.fixtureDir);
  state.fixtureRun = launching;
  try {
    await launchFixture(build, launching, undefined, run.scenario === "S4" ? S4_TARGET_ENV : {});
  } catch (error) {
    if (error instanceof FixtureLaunchError) run.defects.push(...error.defects);
    throw new BlockedError(`fixture: ${error instanceof Error ? error.message : String(error)}`);
  }
  const notFront = await holderFrontmost(launching);
  if (notFront) throw new BlockedError(`holder-not-frontmost: ${notFront}`);
}

async function launchPi(state: AttemptState): Promise<LaunchedPi> {
  const { p, run, budget } = state;
  const runFixture = state.fixtureRun;
  const mutate = run.scenario === "S5" && runFixture ? () => resizeTarget(runFixture) : undefined;
  const piStart = Date.now();
  const launched = await within(
    launch(p, state.deadline.signal, run.scenario, mutate),
    budget + KILL_GRACE_MS + 4 * WAIT_BOUND_MS,
  );
  const piEnd = Date.now();
  if (!launched.ok) throw new Error(`HARNESS_DEFECT launch watchdog (${launched.error})`);
  return { result: launched.value, piStart, piEnd };
}

async function fixtureEvidence(
  fixtureRun: FixtureRun | undefined,
  launched: LaunchedPi,
): Promise<FixtureEvidence | undefined> {
  return (
    fixtureRun && {
      target: await fixtureRows(fixtureRun, "target"),
      holder: await fixtureRows(fixtureRun, "holder"),
      start: launched.piStart,
      end: launched.piEnd,
      targetPid: fixtureRun.pids.target,
    }
  );
}

async function isolationFindings(
  state: AttemptState,
  events: JsonRows,
  session: JsonRows,
): Promise<string[]> {
  const { root } = state.run.context;
  const settingsValue: unknown = JSON.parse(
    await readFile(join(root, "agent/settings.json"), "utf8"),
  );
  if (!isJsonObject(settingsValue)) return ["invalid agent settings"];
  return isolationCheck(
    events,
    session,
    root,
    settingsValue,
    packagePath,
    await readFile(state.p.stderr, "utf8"),
    await readFile(state.p.events, "utf8"),
    JSON.stringify(session),
    state.helperExecutable,
  );
}

async function judgeAttempt(
  state: AttemptState,
  evidence: PiEvidence,
  outcome: AttemptOutcome,
): Promise<void> {
  const { p, run } = state;
  const { result, events, session } = evidence;
  const { root, args } = run.context;
  const requests = await jsonl(p.requests);
  const fixture = await fixtureEvidence(state.fixtureRun, evidence);
  const checked = verify(
    run.scenario,
    { events, session, requests, intervention: result.intervention, fixture },
    root,
    args.tier,
  );
  const errors = [...checked.errors];
  outcome.notes = checked.notes;
  if (run.scenario === "S1") {
    outcome.isolation = await isolationFindings(state, events, session);
    errors.push(...outcome.isolation.map((error) => `isolation: ${error}`));
  }
  if (result.code !== 0 || result.timedOut || state.timedOut)
    errors.push(`Pi exit=${result.code} timedOut=${result.timedOut || state.timedOut}`);
  outcome.verdict = verdictOf(errors, checked.inconclusive);
}

async function executeAttempt(state: AttemptState, outcome: AttemptOutcome): Promise<void> {
  const { p, run } = state;
  const { root, args } = run.context;
  await ready(p.socket);
  if (args.tier === "b") await prepareTierBAttempt(state);
  const launched = await launchPi(state);
  const { result } = launched;
  run.defects.push(...result.defects);
  if (args.tier === "b") await closeTierB(state);
  if (result.intervention)
    await writeFile(
      join(root, args.tier, slug(run.model), `${run.scenario}.intervention.json`),
      `${JSON.stringify(result.intervention)}\n`,
    );
  const events = await jsonl(p.events);
  const session = await sessionRows(root, p.sessionId);
  const stderr = await readFile(p.stderr, "utf8");
  const environment = await environmentBlock({
    code: result.code,
    stderr,
    events,
    requests: async () => jsonl(p.requests),
  });
  if (environment === "capacity") {
    outcome.verdict = "BLOCKED(capacity)";
    if (state.attempt < 3) outcome.backoff = [10_000, 30_000, 60_000][state.attempt];
    return;
  }
  if (environment === "provider-auth") {
    outcome.verdict = "BLOCKED(provider-auth)";
    return;
  }
  await judgeAttempt(state, { ...launched, events, session }, outcome);
}

async function startAttempt(run: ScenarioRun, attempt: number): Promise<AttemptState> {
  const { context } = run;
  const { args, root } = context;
  const p = plan(
    root,
    args.tier,
    run.model,
    run.scenario,
    run.prompt,
    context.system,
    args.pi,
    args.helper,
    attempt,
  );
  await mkdir(join(root, args.tier, slug(run.model)), { recursive: true });
  if (await socketBusy(p.socket)) throw new GateError("SOCKET_BUSY", p.socket);
  const daemon = await run.launcher.start(p, run.scenario);
  run.owned.add(daemon);
  const budget = Math.max(0, Math.min(scenarioMs(run.scenario), run.modelDeadline - Date.now()));
  return {
    run,
    attempt,
    p,
    daemon,
    budget,
    deadline: new AbortController(),
    timedOut: false,
    tierBClosed: false,
  };
}

async function runAttempt(run: ScenarioRun, attempt: number): Promise<AttemptOutcome> {
  const state = await startAttempt(run, attempt);
  let cancelDaemonKill: (() => void) | undefined;
  const timer = setTimeout(() => {
    state.timedOut = true;
    state.deadline.abort();
    cancelDaemonKill = escalate(state.daemon.child);
  }, state.budget);
  const outcome: AttemptOutcome = { verdict: "BLOCKED(unrun)" };
  try {
    await executeAttempt(state, outcome);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    outcome.verdict =
      error instanceof BlockedError
        ? `BLOCKED(${why})`
        : `FAIL(${state.timedOut ? "scenario deadline; " : ""}${why})`;
  } finally {
    clearTimeout(timer);
    cancelDaemonKill?.();
    if (run.context.args.tier === "b") await closeTierB(state);
    else run.defects.push(...(await stopDaemon(state.daemon)));
    run.owned.delete(state.daemon);
  }
  return outcome;
}

async function runScenarioAttempts(run: ScenarioRun): Promise<AttemptOutcome> {
  let outcome: AttemptOutcome = { verdict: "BLOCKED(unrun)" };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (Date.now() >= run.modelDeadline) return { verdict: "BLOCKED(model-budget)" };
    outcome = await runAttempt(run, attempt);
    const backoff = outcome.backoff;
    if (backoff === undefined) break;
    await new Promise((done) => setTimeout(done, backoff));
  }
  return outcome;
}

function withDefects(verdict: string, defects: string[]): string {
  if (!defects.length) return verdict;
  const defect = `HARNESS_DEFECT(${defects.join("; ")})`;
  return verdict === "PASS" ? `FAIL(${defect})` : `${verdict} ${defect}`;
}

async function recordVerdict(context: RunContext, entry: ScenarioVerdict): Promise<void> {
  console.log(`${entry.tier} ${entry.model} ${entry.scenario} ${entry.verdict}`);
  context.verdicts.push(entry);
  await writeSummary(context, "running");
}

async function runModel(
  context: RunContext,
  launcher: DaemonLauncher,
  owned: Set<Daemon>,
  model: string,
): Promise<boolean> {
  const { args } = context;
  const modelDeadline = Date.now() + 30 * 60_000;
  let isolationBlock: string | undefined;
  let allPass = true;
  for (const scenario of context.scenarioRows) {
    if (isolationBlock) {
      const verdict = `BLOCKED(${isolationBlock})`;
      context.verdicts.push({ tier: args.tier, model, scenario: scenario.id, verdict });
      await writeSummary(context, "running");
      console.log(`${args.tier} ${model} ${scenario.id} ${verdict}`);
      continue;
    }
    const prompt = await promptFor(args.tier, scenario.id);
    const defects: string[] = [];
    const run: ScenarioRun = {
      context,
      launcher,
      owned,
      model,
      scenario: scenario.id,
      prompt,
      modelDeadline,
      defects,
    };
    const outcome = await runScenarioAttempts(run);
    const verdict = withDefects(outcome.verdict, defects);
    await recordVerdict(context, {
      tier: args.tier,
      model,
      scenario: scenario.id,
      verdict,
      notes: outcome.notes,
    });
    if (verdict !== "PASS") allPass = false;
    if (scenario.id === "S1") isolationBlock = blockAfterIsolation(outcome.isolation);
    if (verdict.startsWith("BLOCKED(provider-auth)")) isolationBlock = "provider-auth";
  }
  return allPass;
}

async function releaseRun(
  context: RunContext,
  owned: Set<Daemon>,
  baselinePids: number[],
): Promise<void> {
  for (const daemon of owned) {
    for (const defect of await stopDaemon(daemon)) console.error(`HARNESS_DEFECT ${defect}`);
    owned.delete(daemon);
  }
  if (context.build) await unregisterFixture(context.build);
  if (!(await baselineDaemonsAlive(baselinePids))) console.error("MAIN_DAEMON_STOPPED");
}

async function runAll(context: RunContext, baselinePids: number[]): Promise<boolean> {
  const launcher: DaemonLauncher = context.args.tier === "a" ? new TierADaemon() : new TierBProxy();
  const owned = new Set<Daemon>();
  let allPass = true;
  try {
    for (const model of context.resolved)
      if (!(await runModel(context, launcher, owned, model))) allPass = false;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    await writeSummary(context, `ABORTED(${why})`);
    throw error;
  } finally {
    await releaseRun(context, owned, baselinePids);
  }
  if (owned.size) throw new Error("OWNED_PROCESS_REMAINS");
  return allPass;
}

async function run(): Promise<void> {
  const context = await prepareRun();
  announceRun(context);
  if (context.args.dryRun) {
    await printDryRun(context);
    return;
  }
  if (context.args.preflightOnly) {
    console.log("preflight PASS");
    return;
  }
  const baselinePids = await mainDaemonPids(context.args.mainDaemonPid);
  if (!(await baselineDaemonsAlive(baselinePids)))
    throw new GateError("MAIN_DAEMON_MISSING", baselinePids.join(","));
  if (context.args.tier === "b") await buildTierBFixture(context);
  const allPass = await runAll(context, baselinePids);
  if (!(await baselineDaemonsAlive(baselinePids))) throw new Error("MAIN_DAEMON_STOPPED");
  await writeSummary(context, allPass ? "PASS" : "FAIL_OR_BLOCKED");
  if (!allPass) throw new Error("E2E_VERDICTS_NOT_PASS");
}
try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof GateError ? 2 : 1;
}
