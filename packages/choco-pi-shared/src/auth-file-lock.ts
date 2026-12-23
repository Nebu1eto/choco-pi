import { open, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import { errorCode } from "./value-guards.ts";

const STALE_MS = 30_000;
const WAIT_LIMIT_MS = 30_000;
const FIRST_RETRY_MS = 10;
const MAX_RETRY_MS = 1_000;

/**
 * Runs `work` while holding the lock Pi takes for every change of `auth.json`, so neither side overwrites the other.
 * Creates a missing file as `{}` with mode 600; its folder must exist. Waits up to 30 seconds for another holder and
 * then throws without running `work`. `work` must call `assertLockHeld` right before it writes: it throws when the
 * lock was lost in the meantime. Do not hold the lock across anything slower than reading and writing the file.
 */
export async function withAuthFileLock<T>(
  authFile: string,
  work: (assertLockHeld: () => void) => Promise<T>,
): Promise<T> {
  await (await open(authFile, "a", 0o600)).close();
  let lockLost: Error | undefined;
  const release = await acquireAuthFileLock(authFile, (error) => {
    lockLost = error;
  });
  const assertLockHeld = () => {
    if (lockLost !== undefined) {
      throw new Error(`${authFile}: lock lost before write`, { cause: lockLost });
    }
  };
  try {
    if ((await stat(authFile)).size === 0) {
      assertLockHeld();
      await writeFile(authFile, "{}");
    }
    return await work(assertLockHeld);
  } finally {
    await release().catch(() => undefined);
  }
}

async function acquireAuthFileLock(
  authFile: string,
  onCompromised: (error: Error) => void,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await lock(authFile, { stale: STALE_MS, retries: 0, onCompromised });
    } catch (error) {
      if (errorCode(error) !== "ELOCKED") throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`${authFile} is locked by another process; try again`, { cause: error });
      }
      await delay(Math.min(FIRST_RETRY_MS * 2 ** attempt, MAX_RETRY_MS, remaining));
    }
  }
}
