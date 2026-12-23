import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { compile, lit, nullable, num, obj, str, type Static } from "@earendil-works/pi-schema";
import { lock } from "proper-lockfile";
import { identifyProcess, isProcessAlive } from "./process-identity.ts";
import { errorCode } from "./value-guards.ts";

const SessionHolderSchema = obj({
  schema: lit(1),
  pid: num(),
  started: nullable(str()),
  host: nullable(str()),
});
/** A process that has a session file open, and the host that started it. */
export type SessionHolder = Static<typeof SessionHolderSchema>;
const isSessionHolder = compile(SessionHolderSchema).check;

/** Names the session, the process claiming it, and which other holders it may not share the session with. */
export type SessionClaim = {
  readonly directory: string;
  readonly sessionFile: string;
  readonly host: string | null;
  readonly pid?: number;
  readonly excludes: (holder: SessionHolder) => boolean;
};

/** The claim's outcome: held until `release`, or refused because of `holder`. */
export type SessionClaimResult =
  | { readonly kind: "claimed"; release(): Promise<void> }
  | { readonly kind: "held"; readonly holder: SessionHolder };

const MUTEX_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 70, minTimeout: 20, maxTimeout: 250 },
  onCompromised: () => undefined,
};

async function readHolder(file: string): Promise<SessionHolder | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return isSessionHolder(parsed) ? parsed : undefined;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function liveHolders(directory: string): Promise<SessionHolder[]> {
  const holders: SessionHolder[] = [];
  for (const name of await readdir(directory)) {
    const file = path.join(directory, name);
    const holder = await readHolder(file);
    if (holder !== undefined && (await isProcessAlive(holder))) holders.push(holder);
    else await rm(file, { force: true });
  }
  return holders;
}

async function sessionKey(sessionFile: string): Promise<string> {
  const inFolder = async (): Promise<string> => {
    const folder = path.dirname(path.resolve(sessionFile));
    return path.join(await realpath(folder).catch(() => folder), path.basename(sessionFile));
  };
  const file = await realpath(sessionFile).catch(inFolder);
  return createHash("sha256").update(file).digest("hex");
}

async function listHolderFiles(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function isRecorded(directory: string, holder: SessionHolder): Promise<boolean> {
  for (const name of await listHolderFiles(directory)) {
    const one = await readHolder(path.join(directory, name));
    if (one?.pid === holder.pid && one.started === holder.started && one.host === holder.host) {
      return true;
    }
  }
  return false;
}

async function exclusively<T>(directory: string, work: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const release = await lock(directory, MUTEX_OPTIONS);
  try {
    return await work();
  } finally {
    await releaseMutex(release);
  }
}

async function releaseMutex(release: () => Promise<void>): Promise<void> {
  try {
    await release();
  } catch (error) {
    if (errorCode(error) !== "ERELEASED") throw error;
  }
}

async function writeOwnHolder(temp: string, own: string, holder: SessionHolder): Promise<void> {
  for (let isRetry = false; ; isRetry = true) {
    await mkdir(path.dirname(own), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(holder), { mode: 0o600 });
    try {
      await rename(temp, own);
      return;
    } catch (error) {
      if (isRetry || errorCode(error) !== "ENOENT") throw error;
    }
  }
}

async function removeOwnHolder(own: string): Promise<void> {
  await rm(own, { force: true });
  try {
    await rmdir(path.dirname(own));
  } catch (error) {
    if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "ENOENT") throw error;
  }
}

/**
 * Claims a session file for a process. Several processes may hold one session unless `excludes` refuses a live holder;
 * holders whose process ended are dropped, also after a crash. A process that claims a session it already holds keeps
 * its first claim: releasing the second changes nothing. Each claim records itself before it reads the others, so two
 * processes that exclude each other never both hold the session, even when a crash broke the mutex; then both may be
 * refused. Each claim has its own file name, so removing a dead holder never removes the claim of a process that reuses
 * its id.
 */
export async function claimSession(claim: SessionClaim): Promise<SessionClaimResult> {
  const pid = claim.pid ?? process.pid;
  const key = await sessionKey(claim.sessionFile);
  const holders = path.join(claim.directory, key);
  const own = path.join(holders, `${pid}-${randomUUID()}.json`);
  const temp = path.join(claim.directory, `.${key}.${pid}.tmp`);
  const { started } = await identifyProcess(pid);
  const holder: SessionHolder = { schema: 1, pid, started, host: claim.host };
  const { refused, isHeldAlready } = await exclusively(claim.directory, async () => {
    const heldBefore = await isRecorded(holders, holder);
    if (!heldBefore) await writeOwnHolder(temp, own, holder);
    let keepsHolder = heldBefore;
    try {
      const live = await liveHolders(holders);
      const other = live.find((one) => one.pid !== pid && claim.excludes(one));
      keepsHolder ||= other === undefined;
      return { refused: other, isHeldAlready: heldBefore };
    } finally {
      if (!keepsHolder) await removeOwnHolder(own);
    }
  });
  if (refused !== undefined) return { kind: "held", holder: refused };
  if (isHeldAlready) return { kind: "claimed", release: () => Promise.resolve() };
  return {
    kind: "claimed",
    release: () => exclusively(claim.directory, () => removeOwnHolder(own)),
  };
}
