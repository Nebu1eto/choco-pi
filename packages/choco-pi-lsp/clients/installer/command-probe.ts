import { errorCode } from "@choco-pi/shared/value-guards";
import { stat } from "node:fs/promises";
import path from "node:path";
import { nonEmpty } from "../dispatch/utils/falsy-fallback.ts";
import { pathExists } from "../path-exists.ts";
import { isProjectExecutionAllowed } from "../project-trust.ts";
import { safeSpawnAsync, type SpawnResult } from "../safe-spawn.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { debugLog, installerPlatform } from "./installer-env.ts";

const pathWalkMemo = new Map<string, boolean>();

function fnv1aHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

export function resetPathWalkMemo(): void {
  pathWalkMemo.clear();
}

export function isCommandAvailable(command: string, _args?: string[]): Promise<boolean> {
  return isCommandOnPath(command);
}

async function isNonEmptyFile(candidate: string): Promise<boolean> {
  try {
    const candidateStat = await stat(candidate);
    return candidateStat.isFile() && candidateStat.size > 0;
  } catch {
    return false;
  }
}

async function isCommandOnPath(command: string): Promise<boolean> {
  const isWindows = installerPlatform() === "win32";
  const pathEnv =
    nonEmpty(process.env.PATH) ?? nonEmpty(process.env.Path) ?? process.env.path ?? "";
  const dirs = pathEnv.split(path.delimiter);

  const names = isWindows
    ? [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`]
    : [command];

  for (const dir of dirs) {
    if (!dir) continue;
    const found = await Promise.all(names.map((name) => isNonEmptyFile(path.join(dir, name))));
    if (found.includes(true)) return true;
  }

  return false;
}

export async function isSpawnableCommand(command: string): Promise<boolean> {
  if (/[\\/]/.test(command)) {
    return isNonEmptyFile(command);
  }
  const memoKey = `${command}:${fnv1aHash(process.env.PATH ?? "")}`;
  if (pathWalkMemo.has(memoKey)) return pathWalkMemo.get(memoKey) ?? false;
  const isSpawnable = await isCommandAvailable(command);
  pathWalkMemo.set(memoKey, isSpawnable);
  return isSpawnable;
}

export function isLspTransportRequiredError(output: string): boolean {
  return /Connection (?:input|output) stream is not set|Use arguments of createConnection/i.test(
    output,
  );
}

export function parsePinnedVersion(packageName: string): string | undefined {
  const at = packageName.lastIndexOf("@");
  if (at <= 0) return undefined;
  return packageName.slice(at + 1) || undefined;
}

export function extractVersionToken(output: string): string | undefined {
  return /\d+\.\d+\.\d+(?:[-+][\w.]+)?/.exec(output)?.[0];
}

export const lastManagedInstallVersion = new Map<string, string>();

async function versionProbeTarget(binPath: string): Promise<string> {
  const isWindows = installerPlatform() === "win32";
  const hasKnownWindowsExt = /\.(cmd|exe|ps1)$/i.test(binPath);
  const execPath = isWindows && !hasKnownWindowsExt ? `${binPath}.cmd` : binPath;
  if (!isWindows || !/\.ps1$/i.test(execPath)) return execPath;
  const cmdSibling = `${execPath.slice(0, -4)}.cmd`;
  return (await pathExists(cmdSibling)) ? cmdSibling : execPath;
}

const PERMANENT_SPAWN_ERRORS = new Set(["EACCES", "EMFILE", "ENFILE", "ENOENT"]);

function isTemporaryProbeFailure(result: SpawnResult): boolean {
  if (result.failure !== "spawn") return result.status === null;
  const code = errorCode(result.error);
  return code !== undefined && !PERMANENT_SPAWN_ERRORS.has(code);
}

export function runVersionProbe(command: string, timeoutMs: number): Promise<SpawnResult> {
  return safeSpawnAsync(command, ["--version"], {
    timeout: timeoutMs,
    ignoreAmbientSignal: true,
    stdin: "ignore",
  });
}

export async function verifyToolBinary(
  binPath: string,
  onVersionOutput?: (output: string) => void,
  onTransient?: () => void,
  timeoutMs = 10000,
): Promise<boolean> {
  if (!isProjectExecutionAllowed()) return false;

  const execPath = await versionProbeTarget(binPath);
  if (!isProjectExecutionAllowed()) return false;

  const result = await runVersionProbe(execPath, timeoutMs);
  if (result.status === 0) {
    debugLog(`Verified: ${binPath} (version: ${result.stdout.trim()})`);
    onVersionOutput?.(result.stdout);
    return true;
  }
  if (isLspTransportRequiredError(`${result.stdout}\n${result.stderr}`)) {
    debugLog(`Verified (stdio LSP, transport-required): ${binPath}`);
    return true;
  }
  if (isTemporaryProbeFailure(result)) onTransient?.();
  logSessionStart(
    `auto-install verify: failed for ${binPath} (${result.error?.message ?? `exit=${result.status}`})`,
  );
  return false;
}
