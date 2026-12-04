import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const LINUX_SOCKET_PATH_MAX_BYTES = 107;
const BSD_SOCKET_PATH_MAX_BYTES = 103;
const SHORT_HASH_LENGTH = 12;
const PRIVATE_DIRECTORY_MODE = 0o700;
const GROUP_AND_OTHER_PERMISSION_BITS = 0o077;
const SHARED_TMP_ROOT = "/tmp";

export interface WarmSocketEndpoint {
  path: string;
  privateDirectory?: string;
}

export function workspaceHash(cwd: string): string {
  const root = path.resolve(cwd).toLowerCase();
  return crypto.createHash("sha256").update(root).digest("hex").slice(0, 16);
}

function socketPathMaxBytes(): number {
  return process.platform === "linux" ? LINUX_SOCKET_PATH_MAX_BYTES : BSD_SOCKET_PATH_MAX_BYTES;
}

function currentUid(): number | undefined {
  return process.getuid?.();
}

export function diagnosticsIpcEndpoint(
  cwd: string,
  pid: number,
  tmpDirectory: string = os.tmpdir(),
): WarmSocketEndpoint {
  const hash = workspaceHash(cwd);
  if (process.platform === "win32") {
    return { path: `\\\\.\\pipe\\choco-pi-lsp-mcp-${hash}-diagnostics-${pid}` };
  }
  const name = `cpl-${hash.slice(0, SHORT_HASH_LENGTH)}-${pid.toString(36)}.sock`;
  const inTmpDirectory = path.join(tmpDirectory, name);
  if (Buffer.byteLength(inTmpDirectory) <= socketPathMaxBytes()) return { path: inTmpDirectory };
  const privateDirectory = path.join(SHARED_TMP_ROOT, `cpl-${currentUid() ?? "user"}`);
  return { path: path.join(privateDirectory, name), privateDirectory };
}

export function diagnosticsIpcPathForCwd(cwd: string, pid: number): string {
  return diagnosticsIpcEndpoint(cwd, pid).path;
}

async function lstatOrUndefined(target: string) {
  try {
    return await fs.lstat(target);
  } catch {
    return undefined;
  }
}

export async function preparePrivateSocketDirectory(directory: string): Promise<boolean> {
  try {
    await fs.mkdir(directory, { mode: PRIVATE_DIRECTORY_MODE, recursive: true });
  } catch {
    return false;
  }
  const stats = await lstatOrUndefined(directory);
  return (
    stats !== undefined &&
    stats.isDirectory() &&
    stats.uid === currentUid() &&
    (stats.mode & GROUP_AND_OTHER_PERMISSION_BITS) === 0
  );
}

export async function isOwnSocket(endpoint: string): Promise<boolean> {
  if (process.platform === "win32") return true;
  const stats = await lstatOrUndefined(endpoint);
  return stats !== undefined && stats.isSocket() && stats.uid === currentUid();
}
