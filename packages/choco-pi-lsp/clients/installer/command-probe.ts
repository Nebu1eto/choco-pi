import { errorCode } from "@choco-pi/shared/value-guards";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { nonEmpty } from "../dispatch/utils/falsy-fallback.ts";
import { pathExists } from "../path-exists.ts";
import { isProjectExecutionAllowed } from "../project-trust.ts";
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

async function versionProbeTarget(
  binPath: string,
): Promise<{ execPath: string; useShell: boolean }> {
  const isWindows = installerPlatform() === "win32";
  const hasKnownWindowsExt = /\.(cmd|exe|ps1)$/i.test(binPath);
  const execPath = isWindows && !hasKnownWindowsExt ? `${binPath}.cmd` : binPath;
  if (!isWindows || !/\.ps1$/i.test(execPath)) {
    return { execPath, useShell: isWindows && /\.(cmd|bat)$/i.test(execPath) };
  }
  const cmdSibling = `${execPath.slice(0, -4)}.cmd`;
  return (await pathExists(cmdSibling))
    ? { execPath: cmdSibling, useShell: true }
    : { execPath, useShell: false };
}

export async function verifyToolBinary(
  binPath: string,
  onVersionOutput?: (output: string) => void,
  onTransient?: () => void,
  timeoutMs = 10000,
): Promise<boolean> {
  if (!isProjectExecutionAllowed()) return false;

  const { execPath, useShell } = await versionProbeTarget(binPath);
  if (!isProjectExecutionAllowed()) return false;

  return new Promise((resolve) => {
    const spawnCmd = useShell ? `"${execPath}" --version` : execPath;
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(spawnCmd, useShell ? [] : ["--version"], {
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
        shell: useShell,
      });
    } catch (err) {
      logSessionStart(
        `auto-install verify: spawn threw for ${binPath} (${err instanceof Error ? err.message : String(err)})`,
      );
      onTransient?.();
      resolve(false);
      return;
    }

    let stdout = "";
    let stderr = "";

    proc.stdout?.on("data", (data) => (stdout += data));
    proc.stderr?.on("data", (data) => (stderr += data));

    proc.on("exit", (code, signal) => {
      if (code === 0) {
        debugLog(`Verified: ${binPath} (version: ${stdout.trim()})`);
        onVersionOutput?.(stdout);
        resolve(true);
      } else if (isLspTransportRequiredError(`${stdout}\n${stderr}`)) {
        debugLog(`Verified (stdio LSP, transport-required): ${binPath}`);
        resolve(true);
      } else {
        if (code === null || signal) onTransient?.();
        logSessionStart(
          `auto-install verify: failed for ${binPath} (exit=${code}${signal ? `, signal=${signal}` : ""})`,
        );
        resolve(false);
      }
    });

    proc.on("error", (err) => {
      const errno = errorCode(err);
      if (errno === "EAGAIN" || errno === "EBUSY" || errno === "ETIMEDOUT") {
        onTransient?.();
      }
      logSessionStart(`auto-install verify: error for ${binPath}: ${err.message}`);
      resolve(false);
    });
  });
}
