#!/usr/bin/env node
import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import {
  isRuntimeRecord,
  isNumber,
  isObject,
  isString,
  type RuntimeValue,
} from "../extensions/lib/runtime-values.ts";

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  readdir,
  realpath,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

type Action = "acquire" | "status" | "release";

type LeaseMetadata = {
  owner: string;
  checkout: string;
  pid: number;
  acquiredAt: string;
  hostPid?: number;
};

type LiveSession = {
  sessionId: string;
  pid: number;
  updatedAt: string;
};

type OwnerSource = "flag" | "session-env" | "session-bridge" | "pid";

type Liveness = "live" | "dead" | "unknown";

const HEARTBEAT_STALE_MS = 60_000;
const MAX_ANCESTOR_DEPTH = 16;

const execFileAsync = promisify(execFile);

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function fail(message: string, details: Record<string, RuntimeValue> = {}): never {
  console.error(JSON.stringify({ status: "error", message, ...details }, null, 2));
  process.exit(2);
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

function isAction(value: string | undefined): value is Action {
  return value === "acquire" || value === "status" || value === "release";
}

function isLeaseMetadata(value: RuntimeValue): value is LeaseMetadata {
  return (
    isRuntimeRecord(value) &&
    isString(value.owner) &&
    isString(value.checkout) &&
    isNumber(value.pid) &&
    isString(value.acquiredAt) &&
    (value.hostPid === undefined ||
      (Number.isInteger(value.hostPid) && isNumber(value.hostPid) && value.hostPid > 0))
  );
}

function liveSessionDir(): string {
  const override = process.env.CHOCO_PI_SESSION_BRIDGE_LIVE_DIR;
  if (override) return path.resolve(override);
  const agentDir =
    nonEmpty(process.env.PI_CODING_AGENT_DIR) ?? path.join(homedir(), ".pi", "agent");
  return path.join(path.resolve(agentDir), "choco-pi", "session-bridge", "live");
}

async function readLiveSessions(): Promise<LiveSession[]> {
  const directory = liveSessionDir();
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch {
    return [];
  }
  const sessions = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(".json"))
      .map(async (entry): Promise<LiveSession | null> => {
        try {
          const record = jsonObjectOf(
            parseJsonValue(await readFile(path.join(directory, entry), "utf8")),
          );
          if (!record || !isString(record.sessionId) || !isNumber(record.pid)) {
            return null;
          }
          return {
            sessionId: record.sessionId,
            pid: record.pid,
            updatedAt: isString(record.updatedAt) ? record.updatedAt : "",
          };
        } catch {
          return null;
        }
      }),
  );
  return sessions.filter((session): session is LiveSession => session !== null);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return Boolean(error && isObject(error) && "code" in error && error.code === "EPERM");
  }
}

function isHeartbeatFresh(updatedAt: string): boolean {
  const timestamp = Date.parse(updatedAt);
  return Number.isFinite(timestamp) && Date.now() - timestamp <= HEARTBEAT_STALE_MS;
}

function isSessionLive(session: LiveSession): boolean {
  return isProcessAlive(session.pid) && isHeartbeatFresh(session.updatedAt);
}

async function ancestorPids(): Promise<number[]> {
  const pids: number[] = [];
  let current = process.pid;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && current > 1; depth += 1) {
    pids.push(current);
    try {
      const result = await execFileAsync("ps", ["-o", "ppid=", "-p", String(current)], {
        encoding: "utf8",
      });
      const parent = Number.parseInt(result.stdout.trim(), 10);
      if (!Number.isInteger(parent) || parent <= 1 || pids.includes(parent)) break;
      current = parent;
    } catch {
      break;
    }
  }
  return pids;
}

async function resolveOwner(
  sessions: LiveSession[],
): Promise<{ owner: string; source: OwnerSource }> {
  const flag = option("--owner", "");
  if (flag) return { owner: flag, source: "flag" };
  const fromEnvironment = process.env.PI_SESSION_ID;
  if (fromEnvironment) return { owner: fromEnvironment, source: "session-env" };
  const ancestors = await ancestorPids();
  for (const pid of ancestors) {
    const session = sessions.find((candidate) => candidate.pid === pid && isSessionLive(candidate));
    if (session) return { owner: `session:${session.sessionId}`, source: "session-bridge" };
  }
  return { owner: `pid:${process.pid}`, source: "pid" };
}

function ownerSessionId(leaseOwner: string): string {
  return leaseOwner.startsWith("session:") ? leaseOwner.slice(8) : leaseOwner;
}

async function resolveHostPid(
  leaseOwner: string,
  source: OwnerSource,
  sessions: LiveSession[],
): Promise<number | undefined> {
  if (leaseOwner.startsWith("pid:")) return undefined;
  const sessionId = ownerSessionId(leaseOwner);
  const registered = sessions.find(
    (candidate) => candidate.sessionId === sessionId && isSessionLive(candidate),
  );
  if (registered) return registered.pid;
  if (source !== "session-env") return undefined;
  for (const pid of await ancestorPids()) {
    const host = sessions.find((candidate) => candidate.pid === pid && isSessionLive(candidate));
    if (host) return host.pid;
  }
  return undefined;
}

function ownerLiveness(metadata: LeaseMetadata, sessions: LiveSession[]): Liveness {
  const leaseOwner = metadata.owner;
  if (leaseOwner.startsWith("pid:")) {
    return isProcessAlive(Number.parseInt(leaseOwner.slice(4), 10)) ? "live" : "dead";
  }
  const sessionId = ownerSessionId(leaseOwner);
  const session = sessions.find((candidate) => candidate.sessionId === sessionId);
  if (session) return isSessionLive(session) ? "live" : "dead";
  if (metadata.hostPid !== undefined) return isProcessAlive(metadata.hostPid) ? "live" : "dead";
  if (!leaseOwner.startsWith("session:")) return "unknown";
  return sessions.some(isSessionLive) ? "dead" : "unknown";
}

const actionValue = process.argv[2];
if (!isAction(actionValue)) {
  fail("usage: checkout-mutation-lease.ts <acquire|status|release> [--cwd path] [--owner id]");
}
const action: Action = actionValue;

const cwd = path.resolve(option("--cwd", process.cwd()));
const liveSessions = await readLiveSessions();
const { owner, source: ownerSource } = await resolveOwner(liveSessions);
let gitRoot: string;
try {
  const result = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
  });
  gitRoot = result.stdout.trim();
} catch {
  fail("current directory is not inside a Git worktree");
}

const checkout = await realpath(gitRoot);
const key = createHash("sha256").update(checkout).digest("hex").slice(0, 24);
const baseDir = path.resolve(
  nonEmpty(process.env.CHOCO_PI_LEASE_DIR) ??
    path.join(tmpdir(), "choco-pi-checkout-mutation-leases"),
);
const leaseDir = path.join(baseDir, key);
const metadataPath = path.join(leaseDir, "owner.json");

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function leaseStatus(metadata: LeaseMetadata | null, leaseExists: boolean): string {
  if (metadata) return "held";
  return leaseExists ? "invalid" : "available";
}

async function readMetadata(): Promise<LeaseMetadata | null> {
  try {
    const value: unknown = JSON.parse(await readFile(metadataPath, "utf8"));
    return isLeaseMetadata(value) ? value : null;
  } catch {
    return null;
  }
}

if (action === "status") {
  const metadata = await readMetadata();
  const leaseExists = await exists(leaseDir);
  console.log(
    JSON.stringify(
      {
        status: leaseStatus(metadata, leaseExists),
        checkout,
        leaseDir,
        owner: metadata?.owner,
        acquiredAt: metadata?.acquiredAt,
        ownerLiveness: metadata ? ownerLiveness(metadata, liveSessions) : undefined,
        caller: owner,
        callerSource: ownerSource,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (action === "acquire") {
  await mkdir(baseDir, { recursive: true });
  let reclaimedFrom: string | undefined;
  if (await exists(leaseDir)) {
    const metadata = await readMetadata();
    if (metadata?.owner === owner && metadata.checkout === checkout) {
      console.log(
        JSON.stringify({ status: "held", checkout, leaseDir, owner, ownerSource }, null, 2),
      );
      process.exit(0);
    }
    const liveness: Liveness = metadata ? ownerLiveness(metadata, liveSessions) : "unknown";
    if (liveness !== "dead") {
      fail("checkout mutation lease is already held", {
        checkout,
        leaseDir,
        owner: nonEmpty(metadata?.owner) ?? "unknown",
        acquiredAt: metadata?.acquiredAt,
        ownerLiveness: liveness,
        caller: owner,
      });
    }
    reclaimedFrom = nonEmpty(metadata?.owner) ?? "unknown";
    await unlink(metadataPath).catch(() => undefined);
    await rmdir(leaseDir).catch(() => undefined);
  }

  const hostPid = await resolveHostPid(owner, ownerSource, liveSessions);
  try {
    await mkdir(leaseDir);
  } catch (error: unknown) {
    if (error && isObject(error) && "code" in error && error.code === "EEXIST") {
      const metadata = await readMetadata();
      fail("checkout mutation lease was acquired concurrently", {
        checkout,
        leaseDir,
        owner: nonEmpty(metadata?.owner) ?? "unknown",
        acquiredAt: metadata?.acquiredAt,
      });
    }
    throw error;
  }

  try {
    const metadata: LeaseMetadata = {
      owner,
      checkout,
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
    if (hostPid !== undefined) metadata.hostPid = hostPid;
    await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      JSON.stringify(
        { status: "acquired", checkout, leaseDir, owner, ownerSource, reclaimedFrom },
        null,
        2,
      ),
    );
  } catch (error: unknown) {
    await rmdir(leaseDir);
    throw error;
  }
  process.exit(0);
}

if (!(await exists(leaseDir))) {
  console.log(JSON.stringify({ status: "available", checkout, leaseDir }, null, 2));
  process.exit(0);
}

const metadata = await readMetadata();
if (!metadata || metadata.owner !== owner || metadata.checkout !== checkout) {
  fail("cannot release a lease owned by another session", {
    checkout,
    leaseDir,
    owner: nonEmpty(metadata?.owner) ?? "unknown",
    caller: owner,
    callerSource: ownerSource,
  });
}

await unlink(metadataPath);
await rmdir(leaseDir);
console.log(
  JSON.stringify({ status: "released", checkout, leaseDir, owner, ownerSource }, null, 2),
);
