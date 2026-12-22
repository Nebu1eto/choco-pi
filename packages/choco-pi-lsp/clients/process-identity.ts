import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { pathExists } from "./path-exists.ts";

export const isWindows = process.platform === "win32";

const PROCESS_QUERY_TIMEOUT_MS = isWindows ? 5000 : 2000;

const PROCESS_QUERY_MAX_BYTES = 16 * 1024 * 1024;

export interface ProcessEvidence {
  startIdentity: string;
  commandLine: string;
}

export function realIsPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ESRCH") return false;
    return true;
  }
}

export function windowsExe(name: string): string {
  return path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", name);
}

async function posixPsPath(): Promise<string> {
  if (await pathExists("/bin/ps")) return "/bin/ps";
  if (await pathExists("/usr/bin/ps")) return "/usr/bin/ps";
  return "/bin/ps";
}

function queryOutput(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        env,
        windowsHide: true,
        timeout: PROCESS_QUERY_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: PROCESS_QUERY_MAX_BYTES,
      },
      (error, stdout) => {
        const incomplete =
          error !== null && (error.killed === true || !Number.isInteger(error.code));
        resolve(incomplete ? "" : stdout);
      },
    );
  });
}

export function parsePsEvidence(out: string): Map<number, ProcessEvidence> {
  const evidence = new Map<number, ProcessEvidence>();
  for (const line of out.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d [\d:]{8} \d{4})\s+(.*)$/.exec(
      line,
    );
    const startedAt = Date.parse(`${match?.[2] ?? ""} UTC`);
    if (!match || !Number.isFinite(startedAt)) continue;
    evidence.set(Number(match[1]), {
      startIdentity: `ps-v1:${startedAt}`,
      commandLine: match[3] ?? "",
    });
  }
  return evidence;
}

export function parseWindowsEvidence(out: string): Map<number, ProcessEvidence> {
  const evidence = new Map<number, ProcessEvidence>();
  for (const line of out.split(/\r?\n/)) {
    const match = /^(\d+)\t(\d+)\t(.*)$/.exec(line);
    if (!match) continue;
    evidence.set(Number(match[1]), {
      startIdentity: `cim-v1:${match[2] ?? ""}`,
      commandLine: match[3] ?? "",
    });
  }
  return evidence;
}

export function parseLinuxStartTicks(stat: string): string | undefined {
  const startTicks = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/)[19];
  return startTicks && /^\d+$/.test(startTicks) ? startTicks : undefined;
}

async function readLinuxEvidence(pids: number[]): Promise<Map<number, ProcessEvidence>> {
  const evidence = new Map<number, ProcessEvidence>();
  const bootId = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!bootId) return evidence;
  await mapBounded(pids, FS_FAN_OUT_LIMIT, async (pid) => {
    try {
      const [stat, commandLine] = await Promise.all([
        fs.readFile(`/proc/${pid}/stat`, "utf8"),
        fs.readFile(`/proc/${pid}/cmdline`, "utf8"),
      ]);
      const startTicks = parseLinuxStartTicks(stat);
      if (!startTicks) return;
      evidence.set(pid, {
        startIdentity: `proc-v1:${bootId}:${startTicks}`,
        commandLine: commandLine.replaceAll("\0", " ").trim(),
      });
    } catch {}
  });
  return evidence;
}

async function readWindowsEvidence(pids: number[]): Promise<Map<number, ProcessEvidence>> {
  const filter = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
  const script =
    `Get-CimInstance Win32_Process -Filter "${filter}" ` +
    `| Where-Object { $_.CreationDate } ` +
    `| ForEach-Object { "$($_.ProcessId)\t$($_.CreationDate.ToUniversalTime().Ticks)\t$($_.CommandLine)" }`;
  return parseWindowsEvidence(
    await queryOutput(windowsExe("WindowsPowerShell\\v1.0\\powershell.exe"), [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]),
  );
}

export async function readProcessEvidence(
  pids: readonly number[],
): Promise<Map<number, ProcessEvidence>> {
  const live = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && realIsPidAlive(pid));
  if (live.length === 0) return new Map();
  try {
    if (isWindows) return await readWindowsEvidence(live);
    if (process.platform === "linux" || process.platform === "android") {
      return await readLinuxEvidence(live);
    }
    return parsePsEvidence(
      await queryOutput(
        await posixPsPath(),
        ["-ww", "-p", live.join(","), "-o", "pid=", "-o", "lstart=", "-o", "args="],
        { ...process.env, TZ: "UTC", LC_ALL: "C" },
      ),
    );
  } catch {
    return new Map();
  }
}

export async function readProcessStartIdentity(pid: number): Promise<string | undefined> {
  return (await readProcessEvidence([pid])).get(pid)?.startIdentity;
}

function identityFormat(identity: string): string {
  return identity.slice(0, identity.indexOf(":"));
}

export function provesDifferentProcess(
  recorded: string | undefined,
  current: string | undefined,
): boolean {
  if (!recorded || !current) return false;
  return identityFormat(recorded) === identityFormat(current) && recorded !== current;
}
