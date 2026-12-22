import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { getPriority, homedir, setPriority, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codeModeHostCacheRelativePath } from "@choco-pi/code-mode/tools/code-mode/host-assets";

export const DEFAULT_TESTS = ["tests/*.test.ts", "packages/*/tests/*.test.ts"];
export const FORMAL_TESTS = ["tests/formal/*.test.ts"];
export const FORMAL_FLAG = "--formal";
export const FORMAL_NOTICE = `The formal validation tests (${FORMAL_TESTS.join(", ")}) were not run; \`pnpm test ${FORMAL_FLAG}\` includes them.`;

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
  CHOCO_PI_HOME: string;
  PI_CODING_AGENT_DIR: string;
  CHOCO_PI_LSP_HOME: string;
};

export function profileHomeEnv(home: string): ProfileHomeEnv {
  return {
    CHOCO_PI_HOME: home,
    PI_CODING_AGENT_DIR: path.join(home, "agent"),
    CHOCO_PI_LSP_HOME: path.join(home, "lsp"),
  };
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

export async function runTests(root: string, args: readonly string[]): Promise<number> {
  assertProcessIsolation(nodeOptionArgs(process.env));
  const command = testCommand(args);
  const sourceAgentDir = callerAgentDir(process.env);
  const profileRoot = await mkdtemp(path.join(tmpdir(), "choco-pi-test-profiles-"));
  try {
    await shareHostCache(sourceAgentDir, profileRoot);
    return await runTestProcess(root, command, profileRoot);
  } finally {
    await rm(profileRoot, { recursive: true, force: true });
  }
}

async function runTestProcess(
  root: string,
  command: TestCommand,
  profileRoot: string,
): Promise<number> {
  const child = spawn(process.execPath, isolatedProfileArgs(root, command.args), {
    cwd: root,
    stdio: "inherit",
    env: isolatedProfileEnv(process.env, profileRoot),
  });
  const forward = (signal: NodeJS.Signals) => {
    child.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode) => {
        resolve(exitCode ?? 1);
      });
    });
    if (!command.formal) process.stdout.write(`${FORMAL_NOTICE}\n`);
    return code;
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
