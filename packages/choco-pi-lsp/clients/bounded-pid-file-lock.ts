import { finite, hasErrorCode, type LspBoundaryValue } from "./runtime-guards.ts";
import { compile, obj, str } from "@earendil-works/pi-schema";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

const QuarantineLockOwnerSchema = obj(
  { pid: finite(), createdAt: finite(), token: str() },
  { open: true },
);
const isQuarantineLockOwner = compile(QuarantineLockOwnerSchema).check;

const waitArray = new Int32Array(new SharedArrayBuffer(4));

function ownerPidIsLive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasErrorCode(error) && error.code === "EPERM";
  }
}

interface QuarantinePidFileLockOptions extends BoundedPidFileLockOptions {
  staleMs: number;
}

type QuarantineLockOwner = {
  pid: number;
  createdAt: number;
  token: string;
};

function quarantinePath(lockPath: string, token: string): string {
  return `${lockPath}.quarantine-${process.pid}-${token}`;
}

async function restoreQuarantinedLock(lockPath: string, quarantined: string): Promise<void> {
  try {
    await fsp.rename(quarantined, lockPath);
  } catch {}
}

async function releaseQuarantineLock(lockPath: string, token: string): Promise<void> {
  const quarantined = quarantinePath(lockPath, `release-${token}`);
  let renamed = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fsp.rename(lockPath, quarantined);
      renamed = true;
      break;
    } catch (error) {
      if (!hasErrorCode(error) || error.code !== "ENOENT" || attempt === 2) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  if (!renamed) return;
  try {
    const owner: LspBoundaryValue = JSON.parse(
      await fsp.readFile(path.join(quarantined, "owner.json"), "utf8"),
    );
    if (isQuarantineLockOwner(owner) && owner.token === token) {
      await fsp.rm(quarantined, { recursive: true, force: true });
    } else {
      await restoreQuarantinedLock(lockPath, quarantined);
    }
  } catch {
    await restoreQuarantinedLock(lockPath, quarantined);
  }
}

function quarantineOwnerIsStale(owner: QuarantineLockOwner, staleMs: number): boolean {
  return (
    Number.isInteger(owner.pid) &&
    owner.pid > 0 &&
    Number.isFinite(owner.createdAt) &&
    (!ownerPidIsLive(owner.pid) || Date.now() - owner.createdAt > staleMs)
  );
}

async function reclaimQuarantineLock(lockPath: string, staleMs: number): Promise<boolean> {
  const quarantined = quarantinePath(lockPath, `reclaim-${Date.now()}-${randomUUID()}`);
  try {
    await fsp.rename(lockPath, quarantined);
  } catch {
    return false;
  }
  let stale = false;
  try {
    const owner: LspBoundaryValue = JSON.parse(
      await fsp.readFile(path.join(quarantined, "owner.json"), "utf8"),
    );
    stale = isQuarantineLockOwner(owner) ? quarantineOwnerIsStale(owner, staleMs) : false;
  } catch {
    try {
      stale = Date.now() - (await fsp.stat(quarantined)).mtimeMs > staleMs;
    } catch {
      stale = false;
    }
  }
  if (stale) {
    await fsp.rm(quarantined, { recursive: true, force: true });
    return true;
  }
  await restoreQuarantinedLock(lockPath, quarantined);
  return false;
}

async function tryAcquireQuarantineLock(
  lockPath: string,
  staleMs: number,
): Promise<(() => Promise<void>) | null> {
  const owner: QuarantineLockOwner = {
    pid: process.pid,
    createdAt: Date.now(),
    token: `${process.pid}-${Date.now()}-${randomUUID()}`,
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fsp.mkdir(lockPath);
      try {
        await fsp.writeFile(path.join(lockPath, "owner.json"), JSON.stringify(owner), "utf8");
      } catch (error) {
        await fsp.rm(lockPath, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      return () => releaseQuarantineLock(lockPath, owner.token);
    } catch (error) {
      if (!hasErrorCode(error) || error.code !== "EEXIST") throw error;
    }
    let stale: boolean;
    try {
      const existing: LspBoundaryValue = JSON.parse(
        await fsp.readFile(path.join(lockPath, "owner.json"), "utf8"),
      );
      stale = isQuarantineLockOwner(existing) ? quarantineOwnerIsStale(existing, staleMs) : false;
    } catch {
      try {
        stale = Date.now() - (await fsp.stat(lockPath)).mtimeMs > staleMs;
      } catch {
        stale = true;
      }
    }
    if (!stale || !(await reclaimQuarantineLock(lockPath, staleMs))) return null;
  }
  return null;
}

export async function acquireQuarantinePidFileLock(
  lockPath: string,
  options: QuarantinePidFileLockOptions & { onContention?: "throw" },
): Promise<() => Promise<void>>;
export async function acquireQuarantinePidFileLock(
  lockPath: string,
  options: QuarantinePidFileLockOptions & {
    onContention: "skip-log";
    logContention: () => void;
  },
): Promise<(() => Promise<void>) | null>;
export async function acquireQuarantinePidFileLock(
  lockPath: string,
  options: QuarantinePidFileLockOptions &
    ({ onContention?: "throw" } | { onContention: "skip-log"; logContention: () => void }),
): Promise<(() => Promise<void>) | null> {
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    const release = await tryAcquireQuarantineLock(lockPath, options.staleMs);
    if (release) return release;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (options.onContention === "skip-log") {
        options.logContention();
        return null;
      }
      throw new Error(options.timeoutMessage);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(options.retryMs, remaining)));
  }
}

interface BoundedPidFileLockOptions {
  waitMs: number;
  retryMs: number;
  timeoutMessage: string;
}

function clearedDeadOwnerLock(lockPath: string): boolean {
  try {
    const [pidText] = fs.readFileSync(lockPath, "utf8").split(":", 1);
    if (ownerPidIsLive(Number.parseInt(pidText ?? "", 10))) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch (lockError) {
    return hasErrorCode(lockError) && lockError.code === "ENOENT";
  }
}

function giveUpOnContention(
  options: BoundedPidFileLockOptions &
    ({ onContention?: "throw" } | { onContention: "skip-log"; logContention: () => void }),
): null {
  if (options.onContention === "skip-log") {
    options.logContention();
    return null;
  }
  throw new Error(options.timeoutMessage);
}

export function acquireBoundedPidFileLock(
  lockPath: string,
  options: BoundedPidFileLockOptions & { onContention?: "throw" },
): () => void;
export function acquireBoundedPidFileLock(
  lockPath: string,
  options: BoundedPidFileLockOptions & {
    onContention: "skip-log";
    logContention: () => void;
  },
): (() => void) | null;
export function acquireBoundedPidFileLock(
  lockPath: string,
  options: BoundedPidFileLockOptions &
    ({ onContention?: "throw" } | { onContention: "skip-log"; logContention: () => void }),
): (() => void) | null {
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, token, "utf8");
      fs.closeSync(fd);
      return () => {
        try {
          if (fs.readFileSync(lockPath, "utf8") === token) {
            fs.unlinkSync(lockPath);
          }
        } catch {}
      };
    } catch (error) {
      if (!hasErrorCode(error) || error.code !== "EEXIST") throw error;
      if (clearedDeadOwnerLock(lockPath)) continue;
      if (Date.now() >= deadline) return giveUpOnContention(options);
      Atomics.wait(waitArray, 0, 0, options.retryMs);
    }
  }
}

async function clearedDeadOwnerLockAsync(lockPath: string): Promise<boolean> {
  try {
    const [pidText] = (await fsp.readFile(lockPath, "utf8")).split(":", 1);
    if (ownerPidIsLive(Number.parseInt(pidText ?? "", 10))) return false;
    await fsp.unlink(lockPath);
    return true;
  } catch (lockError) {
    return hasErrorCode(lockError) && lockError.code === "ENOENT";
  }
}

async function createTokenLockFile(lockPath: string, token: string): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await fsp.open(lockPath, "wx");
  } catch (error) {
    if (hasErrorCode(error) && error.code === "EEXIST") return false;
    throw error;
  }
  try {
    await handle.writeFile(token, "utf8");
  } finally {
    await handle.close();
  }
  return true;
}

function tokenLockRelease(lockPath: string, token: string): () => Promise<void> {
  return async () => {
    try {
      if ((await fsp.readFile(lockPath, "utf8")) === token) {
        await fsp.unlink(lockPath);
      }
    } catch {}
  };
}

export async function acquireBoundedPidFileLockAsync(
  lockPath: string,
  options: BoundedPidFileLockOptions & { onContention?: "throw" },
): Promise<() => Promise<void>>;
export async function acquireBoundedPidFileLockAsync(
  lockPath: string,
  options: BoundedPidFileLockOptions & {
    onContention: "skip-log";
    logContention: () => void;
  },
): Promise<(() => Promise<void>) | null>;
export async function acquireBoundedPidFileLockAsync(
  lockPath: string,
  options: BoundedPidFileLockOptions &
    ({ onContention?: "throw" } | { onContention: "skip-log"; logContention: () => void }),
): Promise<(() => Promise<void>) | null> {
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    if (await createTokenLockFile(lockPath, token)) return tokenLockRelease(lockPath, token);
    if (await clearedDeadOwnerLockAsync(lockPath)) continue;
    if (Date.now() >= deadline) return giveUpOnContention(options);
    await new Promise((resolve) => setTimeout(resolve, options.retryMs));
  }
}
