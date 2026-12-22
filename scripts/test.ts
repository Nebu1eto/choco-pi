import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  glob,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { getPriority, homedir, setPriority, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codeModeHostCacheRelativePath } from "@choco-pi/code-mode/tools/code-mode/host-assets";

export const DEFAULT_TESTS = [
  "tests/*.test.ts",
  "packages/*/tests/*.test.ts",
  "packages/choco-pi-computer-use/e2e/*.test.ts",
  "packages/choco-pi-computer-use/e2e/safety/*.test.ts",
];
export const FORMAL_TESTS = ["tests/formal/*.test.ts"];
export const FORMAL_FLAG = "--formal";
export const FORMAL_NOTICE = `The formal validation tests (${FORMAL_TESTS.join(", ")}) were not run; \`pnpm test ${FORMAL_FLAG}\` includes them.`;
export const VITEST_PACKAGE = "packages/choco-pi-provider-synthetic";
export const VITEST_TESTS = ["extensions", "src"].map(
  (directory) => `${VITEST_PACKAGE}/${directory}/**/*.test.ts`,
);
export const SYNTHETIC_LIVE_ENV = "SYNTHETIC_LIVE";
export const SYNTHETIC_LIVE_NOTICE = `The checks against the live Synthetic service (${VITEST_PACKAGE}/extensions/provider/models.test.ts) were not run; \`${SYNTHETIC_LIVE_ENV}=1 pnpm test\` includes them.`;

export const TEST_NICENESS = 10;
export const NICENESS_ENV = "CHOCO_PI_TEST_NICE";

export const PROFILE_ROOT_ENV = "CHOCO_PI_TEST_PROFILE_ROOT";
export const PROFILE_ISOLATION_MODULE = "tests/helpers/test-profile-isolation.ts";
export const SHARED_HOST_CACHE_DIR = "shared-host-cache";

export const LIVE_STATE_VARIABLES = [
  "PILENS_DATA_DIR",
  "PI_SESSION_ID",
  "PI_ROOT_SESSION_ID",
  "PI_SCRATCH_DIR",
  "PI_PREVIOUS_SCRATCH_DIR",
  "PI_SESSION_FILE",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_CHILD_AGENT",
  "PI_SUBAGENT_PARENT_PID",
  "PI_SUBAGENT_RUN_ID",
  "CHOCO_PI_STANDALONE",
  "CHOCO_PI_LAUNCHER",
  "PI_ACP_PI_COMMAND",
  "CHOCO_PI_HOOKS_PI_BIN",
  "CHOCO_PI_LEASE_DIR",
  "CHOCO_PI_SESSION_BRIDGE_LIVE_DIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

const LIVE_STATE_VARIABLE_NAMES: ReadonlySet<string> = new Set(LIVE_STATE_VARIABLES);

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value;
}

export function callerAgentDir(env: Readonly<NodeJS.ProcessEnv>): string {
  const agentDir = env.PI_CODING_AGENT_DIR;
  if (agentDir !== undefined && agentDir !== "") return path.resolve(expandHome(agentDir));
  const home = env.CHOCO_PI_HOME;
  if (home !== undefined && home !== "") return path.resolve(expandHome(home), "agent");
  return path.join(homedir(), ".pi", "agent");
}

export function hostCacheRelativePath(): string {
  return codeModeHostCacheRelativePath(process.platform, process.arch);
}

function isMissingPathError(error: Error): boolean {
  return "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

export async function shareHostCache(
  sourceAgentDir: string,
  profileRoot: string,
): Promise<boolean> {
  const relative = hostCacheRelativePath();
  const source = path.join(sourceAgentDir, relative);
  let mode: number;
  try {
    const info = await stat(source);
    if (!info.isFile()) return false;
    mode = info.mode & 0o777;
  } catch (error) {
    if (error instanceof Error && isMissingPathError(error)) return false;
    throw error;
  }
  const target = path.join(profileRoot, SHARED_HOST_CACHE_DIR, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target, constants.COPYFILE_EXCL);
  await chmod(target, mode);
  return true;
}

export async function linkSharedHostCache(profileRoot: string, agentDir: string): Promise<void> {
  const relative = hostCacheRelativePath();
  const shared = path.join(profileRoot, SHARED_HOST_CACHE_DIR, relative);
  try {
    await access(shared);
  } catch (error) {
    if (error instanceof Error && isMissingPathError(error)) return;
    throw error;
  }
  const link = path.join(agentDir, relative);
  await mkdir(path.dirname(link), { recursive: true });
  await symlink(shared, link);
}

export type ProfileHomeEnv = {
  HOME: string;
  USERPROFILE: string;
  CHOCO_PI_HOME: string;
  PI_CODING_AGENT_DIR: string;
  CHOCO_PI_LSP_HOME: string;
};

export function profileHomeEnv(home: string): ProfileHomeEnv {
  const userHome = path.join(home, "user");
  return {
    HOME: userHome,
    USERPROFILE: userHome,
    CHOCO_PI_HOME: home,
    PI_CODING_AGENT_DIR: path.join(home, "agent"),
    CHOCO_PI_LSP_HOME: path.join(home, "lsp"),
  };
}

export async function createProfileHome(home: string): Promise<ProfileHomeEnv> {
  const env = profileHomeEnv(home);
  await mkdir(env.HOME, { recursive: true });
  await writeFile(
    path.join(env.HOME, ".gitconfig"),
    "[user]\n\tname = choco-pi tests\n\temail = tests@example.invalid\n",
  );
  return env;
}

function withoutLiveState(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !LIVE_STATE_VARIABLE_NAMES.has(name)),
  );
}

export function isolatedProfileEnv(
  env: Readonly<NodeJS.ProcessEnv>,
  profileRoot: string,
): NodeJS.ProcessEnv {
  return {
    ...withoutLiveState(env),
    [PROFILE_ROOT_ENV]: profileRoot,
    ...profileHomeEnv(path.join(profileRoot, "shared")),
    PATH: [path.dirname(process.execPath), env.PATH ?? ""]
      .filter((entry) => entry !== "")
      .join(path.delimiter),
  };
}

export function isolatedProfileArgs(root: string, args: readonly string[]): string[] {
  return [
    "--import",
    pathToFileURL(path.join(root, PROFILE_ISOLATION_MODULE)).href,
    "--test-isolation=process",
    ...args,
  ];
}

export function testNiceness(current: number, requested: string | undefined): number | undefined {
  const target = requested === undefined || requested === "" ? TEST_NICENESS : Number(requested);
  if (!Number.isInteger(target) || target < 0 || target > 19) {
    throw new Error(`${NICENESS_ENV} must be an integer from 0 to 19, got ${requested}`);
  }
  return target > current ? target : undefined;
}

export type TestCommand = {
  args: string[];
  formal: boolean;
};

export type TestLanes = {
  node: string[] | undefined;
  vitest: string[] | undefined;
  notices: string[];
};

const TEST_ISOLATION_OPTIONS = ["--test-isolation", "--experimental-test-isolation"];

const OPTIONS_WITH_SEPARATE_VALUE: ReadonlySet<string> = new Set([
  ...TEST_ISOLATION_OPTIONS,
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--experimental-loader",
  "--import",
  "--loader",
  "--require",
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-global-setup",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
  "--watch-kill-signal",
  "--watch-path",
  "-C",
  "-r",
]);

function requestedIsolationModes(args: readonly string[]): string[] {
  return args.flatMap((arg, index) =>
    TEST_ISOLATION_OPTIONS.flatMap((option) => {
      if (arg === option) return [args[index + 1] ?? ""];
      return arg.startsWith(`${option}=`) ? [arg.slice(option.length + 1)] : [];
    }),
  );
}

export function assertProcessIsolation(args: readonly string[]): void {
  const unsupported = requestedIsolationModes(args).find((mode) => mode !== "process");
  if (unsupported === undefined) return;
  throw new Error(
    `test isolation mode "${unsupported}" is not supported: every test file needs its own process to get its own temporary profile`,
  );
}

function nodeOptionArgs(env: Readonly<NodeJS.ProcessEnv>): string[] {
  return (env.NODE_OPTIONS ?? "").split(/\s+/).filter((arg) => arg !== "");
}

function partitionTestArgs(args: readonly string[]) {
  const flags: string[] = [];
  const patterns: string[] = [];
  let valueExpected = false;
  for (const arg of args) {
    if (valueExpected) flags.push(arg);
    else if (arg === "--") continue;
    else if (arg.startsWith("-")) flags.push(arg);
    else patterns.push(arg);
    valueExpected = !valueExpected && OPTIONS_WITH_SEPARATE_VALUE.has(arg);
  }
  return { flags, patterns };
}

export function testCommand(args: readonly string[]): TestCommand {
  assertProcessIsolation(args);
  const formal = args.includes(FORMAL_FLAG);
  const { flags, patterns } = partitionTestArgs(args.filter((arg) => arg !== FORMAL_FLAG));
  const defaults = formal ? [...DEFAULT_TESTS, ...FORMAL_TESTS] : DEFAULT_TESTS;
  return { formal, args: ["--test", ...flags, ...(patterns.length > 0 ? patterns : defaults)] };
}

function isVitestPath(file: string): boolean {
  return ["extensions", "src"].some((directory) => {
    const owned = path.join(VITEST_PACKAGE, directory);
    return file === owned || file.startsWith(owned + path.sep);
  });
}

async function splitPattern(root: string, pattern: string) {
  const relative = path.relative(root, path.resolve(root, pattern));
  if (isVitestPath(relative) && !/[*?[{]/.test(relative)) return { node: [], vitest: [relative] };
  const files: string[] = [];
  const matches = glob(relative, { cwd: root, exclude: ["**/node_modules/**"] });
  for await (const file of matches) files.push(file);
  const vitest = files.filter(isVitestPath);
  if (vitest.length === 0) return { node: [pattern], vitest: [] };
  return { node: files.filter((file) => !isVitestPath(file)), vitest };
}

function vitestNamePattern(pattern: string): string {
  const literal = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
  if (!literal) return pattern;
  const [, source = "", flags = ""] = literal;
  const modifiers = flags.replace(/[^ims]/g, "");
  return modifiers === "" ? source : `(?${modifiers}:${source})`;
}

type FlagValue = { name: string; value: string };

function flagValues(flags: readonly string[]): FlagValue[] {
  const parsed: FlagValue[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index] ?? "";
    const separator = flag.indexOf("=");
    if (separator !== -1) {
      parsed.push({ name: flag.slice(0, separator), value: flag.slice(separator + 1) });
    } else if (OPTIONS_WITH_SEPARATE_VALUE.has(flag)) {
      index += 1;
      parsed.push({ name: flag, value: flags[index] ?? "" });
    } else parsed.push({ name: flag, value: "" });
  }
  return parsed;
}

export function vitestArgs(flags: readonly string[], files: readonly string[]): string[] {
  const names: string[] = [];
  const translated: string[] = [];
  const ignored: string[] = [];
  for (const { name, value } of flagValues(flags)) {
    if (name === "--test-name-pattern") names.push(vitestNamePattern(value));
    else if (name === "--test-timeout") translated.push(`--testTimeout=${value}`);
    else if (name === "--test-shard") translated.push(`--shard=${value}`);
    else if (!TEST_ISOLATION_OPTIONS.includes(name)) ignored.push(name);
  }
  if (ignored.length > 0)
    process.stderr.write(`Vitest has no equivalent for ${ignored.join(", ")}; ignored there.\n`);
  if (names.length > 0) translated.push(`--testNamePattern=${names.join("|")}`);
  return ["run", ...translated, ...files];
}

export async function testLanes(
  root: string,
  args: readonly string[],
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<TestLanes> {
  const command = testCommand(args);
  const { flags, patterns } = partitionTestArgs(args.filter((arg) => arg !== FORMAL_FLAG));
  if (patterns.length === 0) {
    const notices = command.formal ? [] : [FORMAL_NOTICE];
    if (env[SYNTHETIC_LIVE_ENV] !== "1") notices.push(SYNTHETIC_LIVE_NOTICE);
    return { node: command.args, vitest: vitestArgs(flags, []), notices };
  }
  const split = await Promise.all(patterns.map((pattern) => splitPattern(root, pattern)));
  const node = split.flatMap((entry) => entry.node);
  const vitest = [...new Set(split.flatMap((entry) => entry.vitest))].map((file) =>
    path.join(root, file),
  );
  return {
    node: node.length > 0 ? ["--test", ...flags, ...node] : undefined,
    vitest: vitest.length > 0 ? vitestArgs(flags, vitest) : undefined,
    notices: [],
  };
}

export async function runTests(root: string, args: readonly string[]): Promise<number> {
  assertProcessIsolation(nodeOptionArgs(process.env));
  const lanes = await testLanes(root, args, process.env);
  const sourceAgentDir = callerAgentDir(process.env);
  const profileRoot = await mkdtemp(path.join(tmpdir(), "choco-pi-test-profiles-"));
  try {
    await shareHostCache(sourceAgentDir, profileRoot);
    const env = isolatedProfileEnv(process.env, profileRoot);
    await createProfileHome(path.join(profileRoot, "shared"));
    const code = await runLanes(root, lanes, env);
    for (const notice of lanes.notices) process.stdout.write(`${notice}\n`);
    return code;
  } finally {
    await rm(profileRoot, { recursive: true, force: true });
  }
}

type LaneProcess = { name: string; args: string[]; cwd: string };

function laneProcesses(root: string, lanes: TestLanes): LaneProcess[] {
  const processes: LaneProcess[] = [];
  if (lanes.node)
    processes.push({ name: "node:test", args: isolatedProfileArgs(root, lanes.node), cwd: root });
  if (lanes.vitest) {
    const cwd = path.join(root, VITEST_PACKAGE);
    const entry = path.join(cwd, "node_modules/vitest/vitest.mjs");
    processes.push({ name: `Vitest (${VITEST_PACKAGE})`, args: [entry, ...lanes.vitest], cwd });
  }
  return processes;
}

function exitCode(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      resolve(code ?? 1);
    });
  });
}

async function runLanes(root: string, lanes: TestLanes, env: NodeJS.ProcessEnv): Promise<number> {
  let child: ChildProcess | undefined;
  let interrupted = false;
  const forward = (signal: NodeJS.Signals) => {
    interrupted = true;
    child?.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  const results: { name: string; code: number }[] = [];
  try {
    for (const lane of laneProcesses(root, lanes)) {
      if (interrupted) return 1;
      child = spawn(process.execPath, lane.args, { cwd: lane.cwd, stdio: "inherit", env });
      results.push({ name: lane.name, code: await exitCode(child) });
    }
    if (results.length > 1) {
      for (const { name, code } of results)
        process.stdout.write(`${name}: ${code === 0 ? "passed" : `failed (exit code ${code})`}\n`);
    }
    return interrupted ? 1 : (results.find(({ code }) => code !== 0)?.code ?? 0);
  } finally {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const niceness = testNiceness(getPriority(), process.env[NICENESS_ENV]);
  if (niceness !== undefined) setPriority(niceness);
  process.exitCode = await runTests(root, process.argv.slice(2));
}
