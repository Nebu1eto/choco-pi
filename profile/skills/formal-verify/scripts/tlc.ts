#!/usr/bin/env node

import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, type ModelConfig, readModelConfig, runConfig } from "./tlc-config.ts";
import {
  EC,
  type TlcBreak,
  type TlcPart,
  type TlcStats,
  type TlcTrace,
  completeRunProblem,
  endingProblem,
  hasMessage,
  readBreak,
  readFailures,
  readMessages,
  readStats,
  readTrace,
  readVersion,
  readWarnings,
  unexpectedStderr,
} from "./tlc-output.ts";
import { type CheckResult, EXIT, type RuleResult, checkResult } from "./tlc-result.ts";
import { CHECKERS, type Checker, resolveTlaTsCli, tlaTsLauncher } from "./tla-ts.ts";
import {
  JAR_NAME,
  MIN_JAVA_MAJOR,
  SETUP_SCRIPT,
  TLA_TOOLS_SHA256,
  type ProcessResult,
  defaultToolsDir,
  javaCommand,
  javaTooOld,
  killActive,
  probeJava,
  runProcess,
  sha256File,
} from "./tlc-tools.ts";

const DEFAULT_MAX_STATES = 1_000_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_HEAP_MB = 2048;
const GC_THREADS = 2;
const MAX_OUTPUT_BYTES = 64 << 20;
const MAX_SPEC_FILES = 200;
const BOUND_MODULE = "ChocoPiTlcBound";
const BOUND_OPERATOR = "ChocoPiTlcStateBound";
const FAIRNESS_NOTE =
  "Liveness results depend on the fairness assumptions (WF_/SF_ conjuncts) in the spec: without fairness, a property can fail only because the model may stop taking steps, and with too much fairness it can hold only because the model is forced to act.";

class UsageError extends Error {}

type Options = {
  spec: string;
  config: string;
  checker: Checker;
  jar: string | undefined;
  toolsDir: string;
  maxStates: number;
  timeoutMs: number;
  workers: number;
  heapMb: number;
  out: string | undefined;
  noDeadlock: boolean;
};

function positiveInt(
  name: string,
  value: string | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value))
    throw new UsageError(`--${name} must be a positive integer, not "${value}"`);
  const n = Number(value);
  if (n < 1 || n > max) throw new UsageError(`--${name} must be between 1 and ${max}`);
  return n;
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

function readChecker(value: string | undefined): Checker {
  if (value === undefined) return "tlc";
  const checker = CHECKERS.find((name) => name === value);
  if (!checker) throw new UsageError(`--checker must be ${CHECKERS.join(" or ")}, not "${value}"`);
  return checker;
}

function readOptions(argv: string[]): Options {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      spec: { type: "string" },
      config: { type: "string" },
      checker: { type: "string" },
      jar: { type: "string" },
      "tools-dir": { type: "string" },
      "max-states": { type: "string" },
      "timeout-ms": { type: "string" },
      workers: { type: "string" },
      "heap-mb": { type: "string" },
      out: { type: "string" },
      "no-deadlock": { type: "boolean" },
    },
  });
  if (positionals.length !== 1 || positionals[0] !== "check")
    throw new UsageError("usage: tlc.ts check --spec <file.tla> --config <file.cfg> [options]");
  if (!values.spec) throw new UsageError("--spec is required");
  if (!values.config) throw new UsageError("--config is required");
  return {
    spec: path.resolve(values.spec),
    config: path.resolve(values.config),
    checker: readChecker(values.checker),
    jar: values.jar ? path.resolve(values.jar) : nonEmptyEnv(process.env.CHOCO_PI_TLA2TOOLS),
    toolsDir: path.resolve(values["tools-dir"] ?? defaultToolsDir(process.env)),
    maxStates: positiveInt("max-states", values["max-states"], DEFAULT_MAX_STATES, 2_000_000_000),
    timeoutMs: positiveInt("timeout-ms", values["timeout-ms"], DEFAULT_TIMEOUT_MS, 86_400_000),
    workers: positiveInt("workers", values.workers, 1, 256),
    heapMb: positiveInt("heap-mb", values["heap-mb"], DEFAULT_HEAP_MB, 1_048_576),
    out: values.out ? path.resolve(values.out) : undefined,
    noDeadlock: values["no-deadlock"] ?? false,
  };
}

type RunOutcome =
  | { kind: "complete"; stats: TlcStats }
  | { kind: "violation"; broke: TlcBreak; trace: TlcTrace; stats: TlcStats }
  | { kind: "timeout"; stats: TlcStats }
  | { kind: "error"; message: string; stats: TlcStats };

const NO_STATS: TlcStats = { generated: undefined, distinct: undefined, depth: undefined };

const tail = (text: string) => text.trim().split("\n").slice(-20).join("\n");

type RunExtras = { version: string | undefined; warnings: { code: number; text: string }[] };

type ClassifiedRun = RunOutcome & RunExtras;

type Judgement =
  | { kind: "complete" }
  | { kind: "violation"; broke: TlcBreak; trace: TlcTrace }
  | { kind: "failures"; message: string }
  | { kind: "problem"; message: string };

function problem(message: string): Judgement {
  return { kind: "problem", message };
}

function processStartFailure(result: ProcessResult): string | undefined {
  if (result.spawnError) return `cannot start Java: ${result.spawnError}`;
  if (result.overflow) return `TLC printed more than ${MAX_OUTPUT_BYTES} bytes; stopped it`;
  return undefined;
}

function expectedExitCodes(broke: TlcBreak): readonly number[] {
  if (broke.kind === "deadlock") return [11];
  if (broke.kind === "temporal") return [13];
  return [12, 13];
}

function judgeCleanExit(parts: readonly TlcPart[], broke: TlcBreak | undefined): Judgement {
  if (broke) return problem("TLC exited 0 but reported a violation");
  if (!hasMessage(parts, EC.TLC_SUCCESS))
    return problem("TLC exited 0 without reporting that model checking completed");
  const incomplete = completeRunProblem(parts);
  if (incomplete) return problem(incomplete);
  return { kind: "complete" };
}

function judgeViolationExit(
  exitCode: number | null,
  parts: readonly TlcPart[],
  broke: TlcBreak | undefined,
): Judgement {
  if (hasMessage(parts, EC.TLC_SUCCESS))
    return problem(`TLC exited ${exitCode} but also reported that model checking completed`);
  if (!broke || exitCode === null || !expectedExitCodes(broke).includes(exitCode))
    return problem(`TLC exited ${exitCode} with no violation this wrapper recognises`);
  let trace: TlcTrace;
  try {
    trace = readTrace(parts);
  } catch (error) {
    return problem(error instanceof Error ? error.message : String(error));
  }
  if (trace.steps.length === 0)
    return problem("TLC reported a violation without a counterexample trace");
  if (broke.kind === "temporal" && !trace.loop)
    return problem("TLC reported a liveness violation without a loop");
  return { kind: "violation", broke, trace };
}

function judgeRun(
  result: ProcessResult,
  parts: readonly TlcPart[],
  malformed: string | undefined,
): Judgement {
  if (result.signal) return problem(`TLC was stopped by ${result.signal}`);
  if (malformed) return problem(malformed);
  const stderr = unexpectedStderr(result.stderr);
  if (stderr.length) return problem(`TLC wrote to stderr: ${stderr.slice(0, 5).join(" | ")}`);
  const failures = readFailures(parts);
  if (failures.length) return { kind: "failures", message: failures.join("\n") };
  if (!hasMessage(parts, EC.TLC_FINISHED))
    return problem(`TLC exited ${result.exitCode} without reporting that it finished`);
  const ending = endingProblem(parts);
  if (ending) return problem(ending);
  let broke: TlcBreak | undefined;
  try {
    broke = readBreak(parts);
  } catch (error) {
    return problem(error instanceof Error ? error.message : String(error));
  }
  return result.exitCode === 0
    ? judgeCleanExit(parts, broke)
    : judgeViolationExit(result.exitCode, parts, broke);
}

function failureMessage(message: string, parts: readonly TlcPart[]): string {
  if (!hasMessage(parts, EC.TLC_PARSING_FAILED)) return message;
  const lines = parts.flatMap((part) => (part.kind === "line" ? [part.text] : []));
  return `${message}\n${tail(lines.join("\n"))}`;
}

function classifyRun(result: ProcessResult): ClassifiedRun {
  const startFailure = processStartFailure(result);
  if (startFailure) {
    return {
      version: undefined,
      warnings: [],
      kind: "error",
      message: startFailure,
      stats: NO_STATS,
    };
  }
  const { parts, malformed } = readMessages(result.stdout);
  const stats = readStats(parts);
  const extra: RunExtras = { version: readVersion(parts), warnings: readWarnings(parts) };
  if (result.timedOut) return { ...extra, kind: "timeout", stats };
  const judgement = judgeRun(result, parts, malformed);
  if (judgement.kind === "complete") return { ...extra, kind: "complete", stats };
  if (judgement.kind === "violation") {
    return { ...extra, kind: "violation", broke: judgement.broke, trace: judgement.trace, stats };
  }
  if (judgement.kind === "failures")
    return { ...extra, kind: "error", message: failureMessage(judgement.message, parts), stats };
  return {
    ...extra,
    kind: "error",
    message: `${judgement.message}\n${tail(result.stdout + result.stderr)}`.trim(),
    stats,
  };
}

type Group = { invariants: string[]; properties: string[]; deadlock: boolean };

type Workspace = { dir: string; specDir: string; module: string };

const MODULE_NAME = /^\w*[A-Za-z]\w*$/;

async function prepareWorkspace(specFile: string): Promise<Workspace> {
  const module = path.basename(specFile, ".tla");
  if (path.extname(specFile) !== ".tla" || !MODULE_NAME.test(module))
    throw new UsageError(
      `--spec must name a .tla file whose name is a TLA+ module name: ${specFile}`,
    );
  if (module === BOUND_MODULE)
    throw new UsageError(`the spec module may not be called ${BOUND_MODULE}`);
  const info = await stat(specFile);
  if (!info.isFile()) throw new UsageError(`--spec is not a file: ${specFile}`);
  const source = path.dirname(specFile);
  const siblings = (await readdir(source, { withFileTypes: true })).filter(
    (e) => e.isFile() && e.name.endsWith(".tla"),
  );
  if (siblings.length > MAX_SPEC_FILES)
    throw new UsageError(
      `the spec directory holds more than ${MAX_SPEC_FILES} .tla files; give the model its own directory`,
    );
  if (siblings.some((e) => e.name === `${BOUND_MODULE}.tla`))
    throw new UsageError(`the spec directory may not contain ${BOUND_MODULE}.tla`);
  const dir = await mkdtemp(path.join(tmpdir(), "choco-pi-tlc-"));
  const specDir = path.join(dir, "spec");
  await mkdir(specDir);
  await mkdir(path.join(dir, "tmp"));
  for (const entry of siblings)
    await copyFile(path.join(source, entry.name), path.join(specDir, entry.name));
  return { dir, specDir, module };
}

function boundModule(module: string, maxStates: number): string {
  return [
    `---- MODULE ${BOUND_MODULE} ----`,
    `EXTENDS ${module}`,
    `LOCAL ChocoPiTlc == INSTANCE TLC`,
    `${BOUND_OPERATOR} == ChocoPiTlc!TLCGet("distinct") < ${maxStates}`,
    "====",
    "",
  ].join("\n");
}

const SANY_FAILURE =
  /\*\*\*Parse Error\*\*\*|Semantic errors:|Fatal errors|\*\*\* Errors:|Could not parse|Lexical error|Cannot find source file/;

type Artifact = { name: string; text: string };

type CheckRun = {
  options: Options;
  deadline: number;
  result: CheckResult;
  notes: Set<string>;
  artifacts: Artifact[];
  workspace: Workspace | undefined;
  timedOut: boolean;
  cut: boolean;
};

type Engine = { command: string; sany: string[] | undefined; launcher: string[] };

type OpenEngine = (workspace: Workspace) => Engine;

type TlcSession = {
  engine: Engine;
  workspace: Workspace;
  readable: (text: string) => string;
};

type RunStats = { generated: number; distinct: number; depth: number; seen: boolean };

type Schedule = {
  config: ModelConfig;
  invariants: Map<string, RuleResult>;
  properties: Map<string, RuleResult>;
  deadlockOn: boolean;
  deadlockDecided: boolean;
  groups: Group[];
  stats: RunStats;
  runs: number;
  completeRuns: number;
};

type LoopStep = "continue" | "stop";

type Violation = {
  run: CheckRun;
  schedule: Schedule;
  group: Group;
  trace: TlcTrace;
  steps: NonNullable<RuleResult["trace"]>;
  reachedBound: boolean;
};

function emptyCheckResult(options: Options): CheckResult {
  return {
    schema: 1,
    spec: options.spec,
    config: options.config,
    tool: { tlcVersion: null, jarSha256: null, java: null },
    bounds: { maxStates: options.maxStates, timeoutMs: options.timeoutMs },
    status: "error",
    stats: { generated: null, distinct: null, depth: null },
    invariants: [],
    properties: [],
    deadlock: { checked: false, found: false },
    errors: [],
    notes: [],
  };
}

async function loadModelConfig(options: Options): Promise<ModelConfig> {
  try {
    return readModelConfig(await readFile(options.config, "utf8"));
  } catch (error) {
    if (error instanceof ConfigError) throw new UsageError(`${options.config}: ${error.message}`);
    throw error;
  }
}

function uncheckedRules(names: readonly string[]): Map<string, RuleResult> {
  return new Map<string, RuleResult>(names.map((name) => [name, { name, status: "not_checked" }]));
}

function noteDeadlockSetting(run: CheckRun, config: ModelConfig): void {
  if (run.options.noDeadlock) {
    run.notes.add("Deadlock checking was turned off with --no-deadlock.");
    return;
  }
  if (config.checkDeadlock === false)
    run.notes.add("Deadlock checking was turned off by CHECK_DEADLOCK FALSE in the config.");
}

function createSchedule(run: CheckRun, config: ModelConfig): Schedule {
  const invariants = uncheckedRules(config.invariants);
  const properties = uncheckedRules(config.properties);
  run.result.invariants = [...invariants.values()];
  run.result.properties = [...properties.values()];
  if (properties.size) run.notes.add(FAIRNESS_NOTE);
  const deadlockOn = !run.options.noDeadlock && config.checkDeadlock !== false;
  noteDeadlockSetting(run, config);
  return {
    config,
    invariants,
    properties,
    deadlockOn,
    deadlockDecided: !deadlockOn,
    groups: [],
    stats: { generated: 0, distinct: 0, depth: 0, seen: false },
    runs: 0,
    completeRuns: 0,
  };
}

async function resolveJava(run: CheckRun): Promise<{ java: string; jarPath: string }> {
  const jar = await resolveJar(run.options, run.notes);
  run.result.tool.jarSha256 = jar.sha256;
  const java = javaCommand(process.env);
  const probe = await probeJava(java, process.env, run.deadline);
  if ("error" in probe) throw new UsageError(probe.error);
  run.result.tool.java = probe.version;
  if (probe.major < MIN_JAVA_MAJOR) throw new UsageError(javaTooOld(probe.major));
  return { java, jarPath: jar.path };
}

async function javaEngine(run: CheckRun): Promise<OpenEngine> {
  const { java, jarPath } = await resolveJava(run);
  return (workspace) => {
    const jvm = [`-Djava.io.tmpdir=${path.join(workspace.dir, "tmp")}`, "-cp", jarPath];
    return {
      command: java,
      sany: [...jvm, "tla2sany.SANY"],
      launcher: [
        "-XX:+UseParallelGC",
        `-XX:ParallelGCThreads=${GC_THREADS}`,
        `-Xmx${run.options.heapMb}m`,
        ...jvm,
      ],
    };
  };
}

async function tlaTsEngine(run: CheckRun): Promise<OpenEngine> {
  const cli = await resolveTlaTsCli(run.options.spec);
  return () => ({
    command: process.execPath,
    sany: undefined,
    launcher: tlaTsLauncher(cli, run.options.heapMb),
  });
}

async function openSession(run: CheckRun): Promise<TlcSession> {
  const openEngine =
    run.options.checker === "tla-ts" ? await tlaTsEngine(run) : await javaEngine(run);
  const workspace = await prepareWorkspace(run.options.spec);
  run.workspace = workspace;
  await writeFile(
    path.join(workspace.specDir, `${BOUND_MODULE}.tla`),
    boundModule(workspace.module, run.options.maxStates),
  );
  const realSpecDir = await realpath(workspace.specDir);
  const specParent = path.dirname(run.options.spec);
  const readable = (text: string) =>
    text.replaceAll(realSpecDir, specParent).replaceAll(workspace.specDir, specParent);
  return { engine: openEngine(workspace), workspace, readable };
}

function runEngine(run: CheckRun, session: TlcSession, args: string[]): Promise<ProcessResult> {
  return runProcess(session.engine.command, args, {
    cwd: session.workspace.specDir,
    env: process.env,
    deadline: run.deadline,
    maxBytes: MAX_OUTPUT_BYTES,
  });
}

function sanyRejected(sany: ProcessResult, sanyText: string, module: string): boolean {
  return (
    Boolean(sany.spawnError) ||
    sany.overflow ||
    sany.exitCode !== 0 ||
    SANY_FAILURE.test(sanyText) ||
    !sanyText.includes(`Semantic processing of module ${module}`)
  );
}

async function parseSpec(run: CheckRun, session: TlcSession): Promise<"parsed" | "rejected"> {
  const { module } = session.workspace;
  if (!session.engine.sany) return "parsed";
  const sany = await runEngine(run, session, [...session.engine.sany, `${module}.tla`]);
  const sanyText = session.readable(`${sany.stdout}${sany.stderr}`);
  run.artifacts.push({ name: "sany.out", text: sanyText });
  if (sany.timedOut) {
    run.timedOut = true;
    return "parsed";
  }
  if (!sanyRejected(sany, sanyText, module)) return "parsed";
  run.result.errors.push(
    `SANY could not parse ${run.options.spec}:\n${sany.spawnError ?? tail(sanyText)}`,
  );
  return "rejected";
}

function pendingGroup(schedule: Schedule, scheduled: Group): Group {
  return {
    invariants: scheduled.invariants.filter(
      (name) => schedule.invariants.get(name)?.status === "not_checked",
    ),
    properties: scheduled.properties.filter(
      (name) => schedule.properties.get(name)?.status === "not_checked",
    ),
    deadlock: scheduled.deadlock && !schedule.deadlockDecided,
  };
}

function checksNothing(group: Group): boolean {
  return !group.invariants.length && !group.properties.length && !group.deadlock;
}

function tlcArgs(run: CheckRun, session: TlcSession, group: Group, runNumber: number): string[] {
  const { dir } = session.workspace;
  return [
    ...session.engine.launcher,
    "tlc2.TLC",
    "-tool",
    "-workers",
    String(run.options.workers),
    "-fp",
    "0",
    "-lncheck",
    "final",
    ...(group.deadlock ? [] : ["-deadlock"]),
    "-metadir",
    path.join(dir, `meta-${runNumber}`),
    "-config",
    path.join(dir, `run-${runNumber}.cfg`),
    BOUND_MODULE,
  ];
}

function isReportableWarning(warning: { code: number }, config: ModelConfig): boolean {
  return warning.code !== 2401 && (warning.code !== 2284 || config.constrained);
}

function recordStats(stats: RunStats, observed: TlcStats): void {
  for (const key of ["generated", "distinct", "depth"] as const) {
    const value = observed[key];
    if (value === undefined) continue;
    stats[key] = Math.max(stats[key], value);
    stats.seen = true;
  }
}

async function runGroup(
  run: CheckRun,
  session: TlcSession,
  schedule: Schedule,
  group: Group,
): Promise<ClassifiedRun> {
  schedule.runs++;
  const runNumber = schedule.runs;
  const cfgName = `run-${runNumber}.cfg`;
  const cfgText = runConfig(schedule.config, group.invariants, group.properties, BOUND_OPERATOR);
  await writeFile(path.join(session.workspace.dir, cfgName), cfgText);
  const output = await runEngine(run, session, tlcArgs(run, session, group, runNumber));
  run.artifacts.push(
    { name: cfgName, text: cfgText },
    { name: `run-${runNumber}.out`, text: `${output.stdout}${output.stderr}` },
  );
  const outcome = classifyRun(output);
  run.result.tool.tlcVersion ??= outcome.version ?? null;
  for (const warning of outcome.warnings) {
    if (isReportableWarning(warning, schedule.config))
      run.notes.add(`TLC warning: ${warning.text}`);
  }
  recordStats(schedule.stats, outcome.stats);
  return outcome;
}

function settleCompleteRun(
  run: CheckRun,
  schedule: Schedule,
  group: Group,
  reachedBound: boolean,
): void {
  schedule.groups.shift();
  if (reachedBound) {
    run.cut = true;
    return;
  }
  schedule.completeRuns++;
  for (const name of group.invariants) setStatus(schedule.invariants, name, "holds");
  for (const name of group.properties) setStatus(schedule.properties, name, "holds");
  if (!group.deadlock) return;
  schedule.deadlockDecided = true;
  run.result.deadlock = { checked: true, found: false };
}

function settleDeadlock(violation: Violation): LoopStep {
  const { run, schedule, group, steps } = violation;
  if (!group.deadlock) {
    run.result.errors.push("TLC reported a deadlock in a run that did not check for deadlock");
    return "stop";
  }
  schedule.deadlockDecided = true;
  run.result.deadlock = { checked: true, found: true, trace: steps };
  return "continue";
}

function discardBoundedLiveness(violation: Violation): void {
  const { run, schedule, group } = violation;
  run.cut = true;
  schedule.groups.splice(0, 1, {
    invariants: group.invariants,
    properties: [],
    deadlock: group.deadlock,
  });
  run.notes.add(
    "A liveness violation found in a run that reached the state bound was discarded: cutting the state space can create false liveness counterexamples.",
  );
  for (const name of group.properties) setStatus(schedule.properties, name, "not_checked", true);
}

function splitPropertyGroup(schedule: Schedule, group: Group): void {
  schedule.groups.splice(
    0,
    1,
    { invariants: group.invariants, properties: [], deadlock: group.deadlock },
    ...group.properties.map((name) => ({ invariants: [], properties: [name], deadlock: false })),
  );
}

function settleTemporal(violation: Violation): LoopStep {
  const { run, schedule, group, steps, trace } = violation;
  if (violation.reachedBound) {
    discardBoundedLiveness(violation);
    return "continue";
  }
  const [onlyProperty] = group.properties;
  if (group.properties.length === 1 && onlyProperty !== undefined) {
    setStatus(schedule.properties, onlyProperty, "violated", false, steps, trace);
    return "continue";
  }
  if (group.properties.length === 0) {
    run.result.errors.push("TLC reported a liveness violation in a run that checked no property");
    return "stop";
  }
  splitPropertyGroup(schedule, group);
  return "continue";
}

function settleNamedRule(
  violation: Violation,
  name: string,
  kind: "invariant" | "property",
): LoopStep {
  const { run, schedule, group, steps, trace } = violation;
  if (kind === "invariant" && group.invariants.includes(name)) {
    setStatus(schedule.invariants, name, "violated", false, steps);
    return "continue";
  }
  if (group.properties.includes(name)) {
    setStatus(schedule.properties, name, "violated", false, steps, trace);
    return "continue";
  }
  run.result.errors.push(`TLC reported a violation of ${name}, which this run did not check`);
  return "stop";
}

function settleViolation(violation: Violation, broke: TlcBreak): LoopStep {
  if (broke.kind === "deadlock") return settleDeadlock(violation);
  if (broke.kind === "temporal") return settleTemporal(violation);
  return settleNamedRule(violation, broke.name, broke.kind);
}

function settleOutcome(
  run: CheckRun,
  session: TlcSession,
  schedule: Schedule,
  group: Group,
  outcome: ClassifiedRun,
): LoopStep {
  const reachedBound = (outcome.stats.distinct ?? run.options.maxStates) >= run.options.maxStates;
  if (outcome.kind === "timeout") {
    run.timedOut = true;
    return "stop";
  }
  if (outcome.kind === "error") {
    run.result.errors.push(session.readable(outcome.message));
    return "stop";
  }
  if (outcome.kind === "complete") {
    settleCompleteRun(run, schedule, group, reachedBound);
    return "continue";
  }
  const steps = outcome.trace.steps.map((step) => ({
    index: step.index,
    action: step.action,
    state: step.state,
  }));
  return settleViolation(
    { run, schedule, group, trace: outcome.trace, steps, reachedBound },
    outcome.broke,
  );
}

async function runSchedule(run: CheckRun, session: TlcSession, schedule: Schedule): Promise<void> {
  const { config } = schedule;
  const maxRuns = 2 * (config.invariants.length + config.properties.length) + 3;
  while (schedule.groups.length) {
    const scheduled = schedule.groups[0];
    if (!scheduled) break;
    const group = pendingGroup(schedule, scheduled);
    if (schedule.runs > 0 && checksNothing(group)) {
      schedule.groups.shift();
      continue;
    }
    if (schedule.runs >= maxRuns) {
      run.result.errors.push(`stopped after ${schedule.runs} TLC runs without settling every rule`);
      break;
    }
    const outcome = await runGroup(run, session, schedule, group);
    if (settleOutcome(run, session, schedule, group, outcome) === "stop") break;
  }
}

function noteCoverageLimits(run: CheckRun, schedule: Schedule): void {
  const { options, notes } = run;
  if (run.cut)
    notes.add(
      `TLC reached the bound of ${options.maxStates} distinct states; rules marked not_checked were not checked on the whole model. Shrink the constants or raise --max-states.`,
    );
  if (run.timedOut)
    notes.add(
      `The check stopped at the ${options.timeoutMs} ms time limit; rules marked not_checked were not decided.`,
    );
  if (schedule.deadlockOn && !schedule.deadlockDecided)
    notes.add(
      "Deadlock checking was on but did not finish, so the absence of deadlock is not shown.",
    );
  if (options.workers > 1)
    notes.add(
      "With more than one worker, TLC's counterexamples are not guaranteed to be the shortest.",
    );
}

function decideStatus(run: CheckRun, schedule: Schedule): void {
  const { result } = run;
  const ruleStates = [...schedule.invariants.values(), ...schedule.properties.values()];
  const anyViolated = ruleStates.some((r) => r.status === "violated") || result.deadlock.found;
  const anyOpen =
    ruleStates.some((r) => r.status === "not_checked") ||
    !schedule.deadlockDecided ||
    run.cut ||
    run.timedOut;
  if (result.errors.length) {
    result.status = "error";
    return;
  }
  if (anyViolated) {
    result.status = "violated";
    return;
  }
  if (anyOpen) {
    result.status = "inconclusive";
    return;
  }
  if (schedule.completeRuns === 0) {
    result.errors.push("no TLC run completed the state space");
    return;
  }
  result.status = "pass";
  run.notes.add("A pass covers this model within the bounds above, not the code it describes.");
}

async function checkModel(run: CheckRun): Promise<void> {
  const config = await loadModelConfig(run.options);
  const schedule = createSchedule(run, config);
  const session = await openSession(run);
  if ((await parseSpec(run, session)) === "rejected") return;
  if (!run.timedOut) {
    schedule.groups.push({
      invariants: [...config.invariants],
      properties: [...config.properties],
      deadlock: schedule.deadlockOn,
    });
  }
  await runSchedule(run, session, schedule);
  const { stats } = schedule;
  if (stats.seen)
    run.result.stats = { generated: stats.generated, distinct: stats.distinct, depth: stats.depth };
  noteCoverageLimits(run, schedule);
  decideStatus(run, schedule);
}

async function finishCheckRun(run: CheckRun): Promise<void> {
  const { result, options } = run;
  if (result.errors.length) result.status = "error";
  result.notes = [...run.notes];
  if (run.workspace) await rm(run.workspace.dir, { recursive: true, force: true });
  if (!options.out) return;
  try {
    await writeArtifacts(options.out, run.artifacts, result);
  } catch (error) {
    result.status = "error";
    result.errors.push(
      `cannot write --out: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function check(options: Options): Promise<CheckResult> {
  const run: CheckRun = {
    options,
    deadline: Date.now() + options.timeoutMs,
    result: emptyCheckResult(options),
    notes: new Set<string>(),
    artifacts: [],
    workspace: undefined,
    timedOut: false,
    cut: false,
  };
  try {
    await checkModel(run);
  } catch (error) {
    run.result.errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    await finishCheckRun(run);
  }
  return run.result;
}

function setStatus(
  rules: Map<string, RuleResult>,
  name: string,
  status: RuleResult["status"],
  force = false,
  trace?: RuleResult["trace"],
  tlcTrace?: TlcTrace,
): void {
  const rule = rules.get(name);
  if (!rule || (!force && rule.status !== "not_checked")) return;
  rule.status = status;
  if (trace) rule.trace = trace;
  if (tlcTrace?.loop) rule.loop = tlcTrace.loop;
}

async function resolveJar(
  options: Options,
  notes: Set<string>,
): Promise<{ path: string; sha256: string }> {
  const explicit = options.jar;
  const jar = explicit ?? path.join(options.toolsDir, JAR_NAME);
  let sha256: string;
  try {
    sha256 = await sha256File(jar);
  } catch {
    throw new UsageError(
      explicit
        ? `cannot read the TLA+ tools jar ${jar}`
        : `no TLA+ tools jar at ${jar}; run node ${SETUP_SCRIPT}${options.toolsDir === defaultToolsDir(process.env) ? "" : ` --dir ${options.toolsDir}`} first`,
    );
  }
  if (sha256 !== TLA_TOOLS_SHA256) {
    if (!explicit)
      throw new UsageError(
        `${jar} is not the pinned tla2tools.jar (SHA-256 ${sha256}); delete it and run node ${SETUP_SCRIPT}${options.toolsDir === defaultToolsDir(process.env) ? "" : ` --dir ${options.toolsDir}`}`,
      );
    notes.add(
      `The jar ${jar} is not the pinned release; its output format may differ from what this wrapper was tested on.`,
    );
  }
  return { path: jar, sha256 };
}

async function writeArtifacts(
  out: string,
  artifacts: Artifact[],
  result: CheckResult,
): Promise<void> {
  await mkdir(out, { recursive: true });
  if ((await readdir(out)).length) throw new Error(`${out} is not empty`);
  for (const artifact of artifacts)
    await writeFile(path.join(out, artifact.name), artifact.text, { flag: "wx" });
  await writeFile(path.join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`, {
    flag: "wx",
  });
}

function usageResult(message: string): CheckResult {
  return {
    schema: 1,
    spec: "",
    config: "",
    tool: { tlcVersion: null, jarSha256: null, java: null },
    bounds: { maxStates: DEFAULT_MAX_STATES, timeoutMs: DEFAULT_TIMEOUT_MS },
    status: "error",
    stats: { generated: null, distinct: null, depth: null },
    invariants: [],
    properties: [],
    deadlock: { checked: false, found: false },
    errors: [message],
    notes: [],
  };
}

async function main(): Promise<number> {
  let result: CheckResult;
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    void killActive();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    result = await check(readOptions(process.argv.slice(2)));
  } catch (error) {
    result = usageResult(error instanceof Error ? error.message : String(error));
  }
  if (interrupted) {
    result.status = "error";
    result.errors.push("interrupted");
  }
  if (!checkResult.check(result)) {
    const problems = checkResult.errors(result).map((e) => `${e.path} ${e.message}`);
    result = usageResult(
      `internal error: the result does not match its schema: ${problems.join("; ")}`,
    );
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return EXIT[result.status];
}

process.exitCode = await main();
