import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { compile, lit, nullable, num, obj, str, type Static } from "@earendil-works/pi-schema";
import { lock } from "proper-lockfile";
import { errorCode } from "./value-guards.ts";

const runFile = promisify(execFile);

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
};

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

async function linuxStartTime(pid: number): Promise<string | null> {
  try {
    const [stat, boot] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    ]);
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return ticks === undefined ? null : `${boot.trim()} ${ticks}`;
  } catch {
    return null;
  }
}

async function startTime(pid: number): Promise<string | null> {
  if (process.platform === "linux") return linuxStartTime(pid);
  try {
    const { stdout } = await runFile("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function isAlive(holder: SessionHolder): Promise<boolean> {
  if (!isRunning(holder.pid)) return false;
  if (holder.started === null) return true;
  const started = await startTime(holder.pid);
  return started === null || started === holder.started;
}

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
    if (holder !== undefined && (await isAlive(holder))) holders.push(holder);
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

async function exclusively<T>(directory: string, work: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const release = await lock(directory, MUTEX_OPTIONS);
  try {
    return await work();
  } finally {
    await release();
  }
}

/**
 * Claims a session file for a process. Several processes may hold one session unless `excludes` refuses a live holder;
 * holders whose process ended are dropped, also after a crash. A process that claims a session it already holds keeps
 * its first claim: releasing the second changes nothing.
 */
export async function claimSession(claim: SessionClaim): Promise<SessionClaimResult> {
  const pid = claim.pid ?? process.pid;
  const holders = path.join(claim.directory, await sessionKey(claim.sessionFile));
  const own = path.join(holders, `${pid}.json`);
  const holder: SessionHolder = {
    schema: 1,
    pid,
    started: await startTime(pid),
    host: claim.host,
  };
  const { refused, isHeldAlready } = await exclusively(claim.directory, async () => {
    await mkdir(holders, { recursive: true, mode: 0o700 });
    const live = await liveHolders(holders);
    const other = live.find((one) => one.pid !== pid && claim.excludes(one));
    if (other === undefined) await writeFile(own, JSON.stringify(holder), { mode: 0o600 });
    return { refused: other, isHeldAlready: live.some((one) => one.pid === pid) };
  });
  if (refused !== undefined) return { kind: "held", holder: refused };
  if (isHeldAlready) return { kind: "claimed", release: () => Promise.resolve() };
  return {
    kind: "claimed",
    release: () =>
      exclusively(claim.directory, async () => {
        await rm(own, { force: true });
        if ((await readdir(holders)).length === 0) await rm(holders, { recursive: true });
      }),
  };
}
