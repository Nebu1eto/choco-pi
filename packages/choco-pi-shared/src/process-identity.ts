import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { errorCode } from "./value-guards.ts";

const runFile = promisify(execFile);

/** One run of a process: its id and when it started, or `null` when the start time could not be read. */
export type ProcessIdentity = { readonly pid: number; readonly started: string | null };

type ProcessState = { readonly started: string | null; readonly hasEnded: boolean };

const UNKNOWN_STATE: ProcessState = { started: null, hasEnded: false };
const PS_STATE = /^(?<state>\S+)\s+(?<started>.+)$/u;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

async function linuxState(pid: number): Promise<ProcessState> {
  const [stat, boot] = await Promise.all([
    readFile(`/proc/${pid}/stat`, "utf8"),
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
  ]);
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = fields[19];
  return {
    started: ticks === undefined ? null : `${boot.trim()} ${ticks}`,
    hasEnded: fields[0] === "Z" || fields[0] === "X",
  };
}

async function psState(pid: number): Promise<ProcessState> {
  const { stdout } = await runFile("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  const fields = PS_STATE.exec(stdout.trim())?.groups;
  if (fields === undefined) return UNKNOWN_STATE;
  return { started: fields.started ?? null, hasEnded: fields.state?.startsWith("Z") ?? false };
}

async function processState(pid: number): Promise<ProcessState> {
  try {
    return process.platform === "linux" ? await linuxState(pid) : await psState(pid);
  } catch {
    return UNKNOWN_STATE;
  }
}

/** Reads the identity to record for `pid`. Never throws: `started` is `null` when the start time cannot be read. */
export async function identifyProcess(pid: number): Promise<ProcessIdentity> {
  return { pid, started: (await processState(pid)).started };
}

/**
 * Whether the recorded process still runs. A missing process, a zombie, and another process that reuses the id count as
 * ended. While some process has the id, a start time that is unknown in the record or unreadable now counts as alive.
 */
export async function isProcessAlive(identity: ProcessIdentity): Promise<boolean> {
  if (!isRunning(identity.pid)) return false;
  const { started, hasEnded } = await processState(identity.pid);
  if (hasEnded) return false;
  return identity.started === null || started === null || started === identity.started;
}
