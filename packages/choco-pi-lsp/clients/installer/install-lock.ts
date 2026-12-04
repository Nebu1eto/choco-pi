import { compile, obj, opt, unknown, type Static } from "@earendil-works/pi-schema";
import { errorCode, isFiniteNumber } from "@choco-pi/shared/value-guards";
import { unlinkSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { getGlobalPiLensDir } from "../file-utils.ts";

export const _installerRequire = createRequire(import.meta.url);

export const TOOLS_DIR = path.join(getGlobalPiLensDir(), "tools");
const INSTALL_LOCK_PATH = path.join(TOOLS_DIR, ".install.lock");
const activeInstallLocks = new Set<string>();
let installLockExitCleanupRegistered = false;

function releaseInstallLocksAtExit(): void {
  installLockExitCleanupRegistered = false;
  for (const lockPath of activeInstallLocks) {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

export function getManagedToolsDir(): string {
  return TOOLS_DIR;
}

const LockOwnerSchema = obj({ pid: opt(unknown()), createdAt: opt(unknown()) }, { open: true });
const isLockOwnerRecord = compile(LockOwnerSchema).check;

type LockOwnerRecord = Static<typeof LockOwnerSchema>;

interface HeldLockInspection {
  owner: string;
  cleared: boolean;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function lockMaxAgeMs(): number {
  return (Number(process.env.CHOCO_PI_LSP_INSTALL_TIMEOUT_MS) || 120_000) + 60_000;
}

function releaseActiveLock(): () => Promise<void> {
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    activeInstallLocks.delete(INSTALL_LOCK_PATH);
    if (activeInstallLocks.size === 0 && installLockExitCleanupRegistered) {
      installLockExitCleanupRegistered = false;
      process.off("exit", releaseInstallLocksAtExit);
    }
    await fs.rm(INSTALL_LOCK_PATH, { force: true });
  };
}

async function tryCreateLock(): Promise<(() => Promise<void>) | undefined> {
  try {
    const handle = await fs.open(INSTALL_LOCK_PATH, "wx");
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    await handle.close();
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    return undefined;
  }
  activeInstallLocks.add(INSTALL_LOCK_PATH);
  if (!installLockExitCleanupRegistered) {
    installLockExitCleanupRegistered = true;
    process.once("exit", releaseInstallLocksAtExit);
  }
  return releaseActiveLock();
}

async function readLockOwner(): Promise<LockOwnerRecord> {
  const parsed: unknown = JSON.parse(await fs.readFile(INSTALL_LOCK_PATH, "utf8"));
  if (!isLockOwnerRecord(parsed)) throw new Error("install lock owner is not an object");
  return parsed;
}

function isStaleOwner(owner: LockOwnerRecord): boolean {
  const { pid, createdAt } = owner;
  const expired = isFiniteNumber(createdAt) && Date.now() - createdAt > lockMaxAgeMs();
  if (expired) return true;
  return isFiniteNumber(pid) && Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid);
}

async function inspectReadableLock(): Promise<HeldLockInspection> {
  const owner = await readLockOwner();
  const ownerLabel = `pid=${String(owner.pid)} createdAt=${String(owner.createdAt)}`;
  if (!isStaleOwner(owner)) return { owner: ownerLabel, cleared: false };
  await fs.rm(INSTALL_LOCK_PATH, { force: true });
  return { owner: ownerLabel, cleared: true };
}

async function clearLockIfOldByMtime(): Promise<boolean> {
  try {
    const stat = await fs.stat(INSTALL_LOCK_PATH);
    if (Date.now() - stat.mtimeMs <= lockMaxAgeMs()) return false;
    await fs.rm(INSTALL_LOCK_PATH, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function inspectHeldLock(): Promise<HeldLockInspection> {
  try {
    return await inspectReadableLock();
  } catch {
    return { owner: "unreadable owner", cleared: await clearLockIfOldByMtime() };
  }
}

export async function acquireInstallLock(): Promise<{
  release?: () => Promise<void>;
  reason?: string;
}> {
  await fs.mkdir(TOOLS_DIR, { recursive: true });
  const timeoutMs = Number(process.env.CHOCO_PI_LSP_INSTALL_LOCK_TIMEOUT_MS) || 150_000;
  const deadline = Date.now() + timeoutMs;
  let lastOwner = "unknown owner";

  while (Date.now() < deadline) {
    const release = await tryCreateLock();
    if (release) return { release };
    const inspection = await inspectHeldLock();
    lastOwner = inspection.owner;
    if (inspection.cleared) continue;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    reason: `timed out after ${timeoutMs}ms waiting for shared tools install lock (${lastOwner})`,
  };
}
