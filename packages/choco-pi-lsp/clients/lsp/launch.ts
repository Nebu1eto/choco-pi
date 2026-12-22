import {
  type ChildProcess,
  execFile,
  spawn as nodeSpawn,
  type SpawnOptions,
} from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FS_FAN_OUT_LIMIT, mapBounded } from "../bounded-map.ts";
import { isFunction, type LspBoundaryValue } from "../runtime-guards.ts";
import { getGlobalPiLensDir } from "../file-utils.ts";
import { isFullyQualified } from "../path-utils.ts";
import { pathExists } from "../path-exists.ts";
import { findGlobalBinary } from "../package-manager.ts";
import {
  isProjectExecutionAllowed,
  noteTrustRefusal,
  projectTrustDenialReason,
} from "../project-trust.ts";
import { classifySpawnFailure, SpawnFailureError } from "../safe-spawn.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { getRubyVersionDirNamesAsync } from "./ruby-drive-dirs.ts";
import { nodeBinDirectory, nodeExecutable } from "@choco-pi/shared/node-runtime";

const execFileAsync = promisify(execFile);

export interface LSPProcess {
  process: ChildProcess;
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  pid: number;
  command: string;
  args: string[];
}

const isWindows = process.platform === "win32";

function computeNeedsShell(resolvedCommand: string): boolean {
  return (
    isWindows &&
    (resolvedCommand.includes(" ") ||
      /\.(cmd|bat)$/i.test(resolvedCommand) ||
      !/\.(exe|cmd|bat)$/i.test(resolvedCommand))
  );
}

const DEFAULT_STARTUP_FAILURE_WINDOW_MS = 50;
const WINDOWS_NAV_STARTUP_FAILURE_WINDOW_MS = 500;
const CHOCO_PI_LSP_BIN_DIR = path.join(getGlobalPiLensDir(), "bin");
const CHOCO_PI_LSP_TOOLS_BIN_DIR = path.join(getGlobalPiLensDir(), "tools", "node_modules", ".bin");

function compactLogValue(value: string, max = 280): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > max ? `${normalized.slice(0, max)}...` : normalized;
}

function delimiterForPlatform(platform: NodeJS.Platform): string {
  return platform === "win32" ? ";" : ":";
}

function splitPathEntries(value: string | undefined, delimiter: string): string[] {
  if (!value) return [];
  return value
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  const normalized = path.normalize(entry);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function combinePathValuesForPlatform(
  values: Array<string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  const delimiter = delimiterForPlatform(platform);

  for (const value of values) {
    for (const entry of splitPathEntries(value, delimiter)) {
      const key = normalizePathEntry(entry, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(entry);
    }
  }

  return unique.join(delimiter);
}

function resolvePathValue(env: NodeJS.ProcessEnv): string {
  return combinePathValuesForPlatform([env.PATH, env.Path, env.path]);
}

async function readWindowsRegistryPath(): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[System.Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path','User')",
      ],
      { timeout: 3000, encoding: "utf8" },
    );
    return stdout.trim();
  } catch {
    return "";
  }
}

let _liveWindowsPath: Promise<string> | null = null;
function getLiveWindowsPath(): Promise<string> {
  _liveWindowsPath ??= readWindowsRegistryPath();
  return _liveWindowsPath;
}

async function buildAugmentedPath(basePath?: string): Promise<string> {
  const candidates: string[] = [];
  const nodeDir = nodeBinDirectory();
  if (nodeDir) {
    candidates.push(nodeDir);
  }

  if (isWindows) {
    const home = os.homedir();
    const driveRoot = path.parse(home).root;
    candidates.push(path.join(home, ".cargo", "bin"));
    candidates.push(path.join(home, "go", "bin"));
    candidates.push(path.join(home, ".dotnet", "tools"));
    candidates.push(CHOCO_PI_LSP_BIN_DIR);
    candidates.push(CHOCO_PI_LSP_TOOLS_BIN_DIR);
    candidates.push(path.join(driveRoot, "Program Files", "Go", "bin"));
    candidates.push(path.join(driveRoot, "Go", "bin"));
    for (const entry of await getRubyVersionDirNamesAsync(driveRoot)) {
      candidates.push(path.join(driveRoot, entry, "bin"));
    }
  }

  const effectiveBase = isWindows
    ? combinePathValuesForPlatform([basePath, await getLiveWindowsPath()])
    : basePath;

  const existing = new Set<string>();
  for (const entry of splitPathEntries(effectiveBase, path.delimiter)) {
    if (!entry) continue;
    existing.add(normalizePathEntry(entry, process.platform));
  }

  const present = await mapBounded(candidates, FS_FAN_OUT_LIMIT, (candidate) =>
    candidate ? pathExists(candidate) : Promise.resolve(false),
  );
  const toAppend: string[] = [];
  for (const [index, candidate] of candidates.entries()) {
    if (!present[index]) continue;
    const normalized = normalizePathEntry(candidate, process.platform);
    if (existing.has(normalized)) continue;
    toAppend.push(candidate);
    existing.add(normalized);
  }

  if (toAppend.length === 0) return basePath ?? "";
  if (!basePath) return toAppend.join(path.delimiter);
  return `${basePath}${path.delimiter}${toAppend.join(path.delimiter)}`;
}

export async function isCmdShimValid(cmdPath: string): Promise<boolean> {
  try {
    const content = await readFile(cmdPath, "utf-8");
    const match = /"%~dp0[/\\]\.\.[/\\]((?:[\w./@-]|\\)+\.(?:mjs|cjs|js))"/i.exec(content);
    if (!match) return true;
    const relPath = match[1].replace(/[/\\]/g, path.sep);
    const target = path.resolve(path.dirname(cmdPath), "..", relPath);
    return await pathExists(target);
  } catch {
    return true;
  }
}

async function bypassPs1OnWindows(
  ps1Path: string,
  args: string[],
): Promise<{ command: string; args: string[]; needsShell: boolean } | undefined> {
  const cmdPath = `${ps1Path.slice(0, -4)}.cmd`;
  if (await pathExists(cmdPath)) {
    return { command: cmdPath, args, needsShell: true };
  }

  try {
    const content = await readFile(ps1Path, "utf-8");
    const match = /"\$basedir[/\\]\.\.[/\\]((?:[\w./@-]|\\)+\.(?:mjs|cjs|js))"/i.exec(content);
    if (match) {
      const relPath = match[1].replace(/[/\\]/g, path.sep);
      const jsPath = path.resolve(path.dirname(ps1Path), "..", relPath);
      if (await pathExists(jsPath)) {
        return {
          command: nodeExecutable(),
          args: [jsPath, ...args],
          needsShell: false,
        };
      }
    }
  } catch {}

  return undefined;
}

async function findBinaryOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(isWindows ? "where" : "which", [command], {
      encoding: "utf-8",
      env,
    }));
  } catch {
    return undefined;
  }
  const result = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const candidate of result) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function trySpawn(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  needsShell: boolean,
): ChildProcess {
  let proc: ChildProcess;

  if (needsShell) {
    const escapeCmdArg = (s: string): string => {
      const escaped = s.replace(/([&|<>^()!])/g, "^$1");
      return /[\s"]/.test(escaped) ? `"${escaped.replace(/"/g, '""')}"` : escaped;
    };
    const shellCommand = `"${command}" ${args.map(escapeCmdArg).join(" ")}`;
    proc = nodeSpawn(shellCommand, [], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
      shell: true,
    });
  } else {
    proc = nodeSpawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: isWindows,
    });
  }

  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    throw new Error(`Failed to spawn LSP server: ${command}`);
  }

  if (proc.exitCode !== null || proc.killed) {
    throw new Error(
      `LSP server ${command} exited immediately (code: ${proc.exitCode}). ` +
        `The binary may be missing or corrupted.`,
    );
  }

  return proc;
}

function unrefLspProcessHandles(proc: ChildProcess): void {
  try {
    proc.unref();
  } catch {}
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
    try {
      const unref: LspBoundaryValue = stream && "unref" in stream ? stream.unref : undefined;
      if (isFunction(unref)) unref.call(stream);
    } catch {}
  }
}

interface ProcessLogContext {
  command: string;
  args: string[];
  cwd: string;
  pid?: number;
}

function processIdentity(logContext: ProcessLogContext): string {
  return (
    " command=" +
    logContext.command +
    " args=" +
    JSON.stringify(logContext.args) +
    " cwd=" +
    logContext.cwd +
    " pid=" +
    (logContext.pid ?? 0)
  );
}

function stderrSuffix(stderrPreview: string): string {
  return stderrPreview ? " stderr=" + compactLogValue(stderrPreview) : "";
}

function closeDescription(code: number | null, signal: NodeJS.Signals | null): string | undefined {
  if (code !== 0 && code !== null)
    return "closed code=" + code + (signal ? " signal=" + signal : "");
  return signal ? "closed signal=" + signal : undefined;
}

function _attachErrorHandler(
  proc: ChildProcess,
  context: string,
  logContext?: ProcessLogContext,
  rejectOnImmediateError?: (err: Error) => void,
): void {
  let stderrPreview = "";
  let closeLogged = false;
  const onStderr = (chunk: Buffer | string): void => {
    if (stderrPreview.length >= 4000) return;
    stderrPreview += chunk.toString();
  };
  proc.stderr?.on("data", onStderr);

  proc.on("error", (err) => {
    if (!logContext) return;
    logSessionStart(
      "lsp process " +
        context +
        ": spawn-error" +
        processIdentity(logContext) +
        " error=" +
        err.message +
        stderrSuffix(stderrPreview),
    );
    if (rejectOnImmediateError) {
      void classifySpawnFailure(err, {
        command: logContext.command,
        cwd: logContext.cwd,
      }).then(rejectOnImmediateError);
    }
  });

  proc.on("close", (code, signal) => {
    if (closeLogged) return;
    closeLogged = true;
    proc.stderr?.off("data", onStderr);
    const description = closeDescription(code, signal);
    if (!description || !logContext) return;
    logSessionStart(
      "lsp process " +
        context +
        ": " +
        description +
        processIdentity(logContext) +
        stderrSuffix(stderrPreview),
    );
  });
}

interface SpawnTarget {
  spawnCommand: string;
  args: string[];
  needsShell: boolean;
}

function isBareCommand(command: string): boolean {
  return !isFullyQualified(command) && !command.includes(path.sep) && !command.includes("/");
}

async function resolveLaunchEnv(
  options: SpawnOptions,
): Promise<{ cwd: string; env: NodeJS.ProcessEnv }> {
  const cwd = String(options.cwd ?? process.cwd());
  const mergedEnv = { ...process.env, ...options.env };
  const augmentedPath = await buildAugmentedPath(resolvePathValue(mergedEnv));
  const env: NodeJS.ProcessEnv = { ...mergedEnv, PATH: augmentedPath };
  if (isWindows) env.Path = augmentedPath;
  return { cwd, env };
}

async function resolveLaunchCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const isRelativePath =
    !isFullyQualified(command) && (command.includes(path.sep) || command.includes("/"));
  const explicitCommand = isRelativePath ? path.resolve(cwd, command) : command;
  if (!isBareCommand(command)) return explicitCommand;
  return (await findBinaryOnPath(command, env)) ?? explicitCommand;
}

async function assertWindowsCmdShimUsable(
  spawnCommand: string,
  command: string,
  cwd: string,
): Promise<void> {
  if (!isWindows || !/\.(cmd|bat)$/i.test(spawnCommand) || (await isCmdShimValid(spawnCommand))) {
    return;
  }
  logSessionStart(`lsp cmd-shim-invalid: ${spawnCommand} target missing — skipping candidate`);
  const cause = Object.assign(new Error(`LSP .cmd shim target not found: ${spawnCommand}`), {
    code: "ENOENT",
  });
  throw await classifySpawnFailure(cause, { command, cwd });
}

async function applyWindowsPs1Bypass(target: SpawnTarget): Promise<SpawnTarget> {
  if (!isWindows || !/\.ps1$/i.test(target.spawnCommand)) return target;
  const bypass = await bypassPs1OnWindows(target.spawnCommand, target.args);
  if (!bypass) {
    logSessionStart(
      `lsp ps1-bypass: no .cmd or JS entry found for ${target.spawnCommand}, spawn may hang`,
    );
    return target;
  }
  logSessionStart(
    `lsp ps1-bypass: ${target.spawnCommand} → ${bypass.command} shell=${bypass.needsShell}`,
  );
  return { spawnCommand: bypass.command, args: bypass.args, needsShell: bypass.needsShell };
}

async function resolveSpawnTarget(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<SpawnTarget> {
  const resolvedCommand = await resolveLaunchCommand(command, cwd, env);
  let target: SpawnTarget = {
    spawnCommand: resolvedCommand,
    args,
    needsShell: computeNeedsShell(resolvedCommand),
  };
  if (isBareCommand(command)) {
    const globalBinPath = await findGlobalBinary(command);
    if (globalBinPath) {
      target = { spawnCommand: globalBinPath, args, needsShell: computeNeedsShell(globalBinPath) };
    }
  }
  await assertWindowsCmdShimUsable(target.spawnCommand, command, cwd);
  return applyWindowsPs1Bypass(target);
}

async function spawnWithGlobalFallback(
  command: string,
  target: SpawnTarget,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ChildProcess> {
  try {
    return trySpawn(target.spawnCommand, target.args, cwd, env, target.needsShell);
  } catch (err) {
    const globalBinPath = isBareCommand(command) ? await findGlobalBinary(command) : undefined;
    if (!globalBinPath || globalBinPath === target.spawnCommand) {
      throw await classifySpawnFailure(err, { command, cwd });
    }
    return trySpawn(globalBinPath, target.args, cwd, env, computeNeedsShell(globalBinPath));
  }
}

function formatStartupStderr(stderr: string): string {
  const normalized = compactLogValue(stderr);
  if (!normalized) return "";
  return ` stderr=${normalized}`;
}

function startupFailureWindowFor(requestedMs: number | undefined, needsShell: boolean): number {
  if (requestedMs) return requestedMs;
  if (isWindows && needsShell) return WINDOWS_NAV_STARTUP_FAILURE_WINDOW_MS;
  return DEFAULT_STARTUP_FAILURE_WINDOW_MS;
}

function immediateExitError(command: string, code: number, startupStderr: string): Error {
  const isWindowsCmd = isWindows && command.endsWith(".cmd");
  const errorMsg =
    isWindowsCmd && code === 1
      ? `npm .cmd shim failed (underlying binary not installed). Run 'npm install' in this project or use a global installation.`
      : `The binary may be missing or corrupted.`;
  return new Error(
    `LSP server ${command} exited immediately with code ${code}. ${errorMsg}${formatStartupStderr(startupStderr)}`,
  );
}

async function awaitStartupWindow(
  proc: ChildProcess,
  launch: { command: string; cwd: string; windowMs: number },
): Promise<void> {
  const { command, cwd } = launch;
  let startupStderr = "";
  const onStartupStderr = (chunk: Buffer | string): void => {
    if (startupStderr.length >= 4000) return;
    startupStderr += chunk.toString();
  };
  proc.stderr?.on("data", onStartupStderr);
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      proc.on("error", (err: Error) => {
        if (settled) return;
        settled = true;
        void classifySpawnFailure(err, { command, cwd }).then((failure) => {
          const detail = formatStartupStderr(startupStderr);
          reject(
            detail
              ? new SpawnFailureError(failure.kind, `${failure.message}${detail}`, failure.cause)
              : failure,
          );
        });
      });
      proc.on("exit", (code: number | null) => {
        if (settled || code === null) return;
        settled = true;
        reject(immediateExitError(command, code, startupStderr));
      });
      setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve();
      }, launch.windowMs);
    });
  } finally {
    proc.stderr?.off("data", onStartupStderr);
  }
}

function assertLaunchTrusted(command: string): void {
  if (isProjectExecutionAllowed()) return;
  noteTrustRefusal(`lsp launch: ${command}`);
  throw new Error(`LSP server ${command} not started: ${projectTrustDenialReason()}`);
}

export async function launchLSP(
  command: string,
  args: string[] = [],
  options: SpawnOptions & {
    startupFailureWindowMs?: number;
  } = {},
): Promise<LSPProcess> {
  assertLaunchTrusted(command);
  const { cwd, env } = await resolveLaunchEnv(options);
  const target = await resolveSpawnTarget(command, args, cwd, env);
  assertLaunchTrusted(command);

  const { spawnCommand, needsShell } = target;
  const proc = await spawnWithGlobalFallback(command, target, cwd, env);
  const { stdin, stdout, stderr } = proc;
  if (!stdin || !stdout || !stderr) {
    throw new Error(`Failed to spawn LSP server: ${command}`);
  }
  if (proc.exitCode !== null || proc.killed) {
    throw new Error(
      `LSP server ${command} exited immediately (code: ${proc.exitCode}). ` +
        `The binary may be missing or corrupted.`,
    );
  }

  logSessionStart(
    `lsp launch: command=${command} resolved=${spawnCommand} args=${JSON.stringify(target.args)} cwd=${cwd} shell=${needsShell ? "true" : "false"} pid=${proc.pid ?? 0}`,
  );
  await awaitStartupWindow(proc, {
    command,
    cwd,
    windowMs: startupFailureWindowFor(options.startupFailureWindowMs, needsShell),
  });

  _attachErrorHandler(proc, command, {
    command: spawnCommand,
    args: target.args,
    cwd,
    pid: proc.pid ?? 0,
  });
  unrefLspProcessHandles(proc);

  return {
    process: proc,
    stdin,
    stdout,
    stderr,
    pid: proc.pid ?? 0,
    command: spawnCommand,
    args: target.args,
  };
}

export async function launchViaNode(
  scriptPath: string,
  args: string[] = [],
  options: SpawnOptions = {},
): Promise<LSPProcess> {
  return launchLSP(nodeExecutable(), [scriptPath, ...args], options);
}

export async function launchViaPython(
  moduleName: string,
  args: string[] = [],
  options: SpawnOptions = {},
): Promise<LSPProcess> {
  const pythonCmd = process.platform === "win32" ? "py" : "python3";
  return launchLSP(pythonCmd, ["-m", moduleName, ...args], options);
}

export async function stopLSP(handle: LSPProcess): Promise<void> {
  if (handle.process.exitCode !== null || handle.process.signalCode !== null) {
    return;
  }

  return new Promise((resolve) => {
    let settled = false;
    let forceTimeout: ReturnType<typeof setTimeout> | undefined;
    let giveUpTimeout: ReturnType<typeof setTimeout> | undefined;

    const done = () => {
      if (settled) return;
      settled = true;
      if (forceTimeout) clearTimeout(forceTimeout);
      if (giveUpTimeout) clearTimeout(giveUpTimeout);
      handle.process.off("exit", done);
      handle.process.off("error", done);
      resolve();
    };

    handle.process.once("exit", done);
    handle.process.once("error", done);

    const killWindowsTree = (): boolean => {
      if (!isWindows || handle.pid <= 0) return false;
      if (handle.process.exitCode !== null || handle.process.signalCode !== null) return false;
      try {
        const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
        const killer = nodeSpawn(taskkill, ["/F", "/T", "/PID", String(handle.pid)], {
          shell: false,
          windowsHide: true,
        });
        killer.once("error", done);
        return true;
      } catch {
        return false;
      }
    };

    try {
      if (!killWindowsTree()) {
        handle.process.kill("SIGTERM");
      }
    } catch {
      done();
      return;
    }

    forceTimeout = setTimeout(() => {
      if (settled) return;
      try {
        if (!killWindowsTree()) {
          handle.process.kill("SIGKILL");
        }
      } catch {
        done();
        return;
      }
      giveUpTimeout = setTimeout(done, 500);
    }, 5000);
  });
}
