#!/usr/bin/env node
import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import {
  isNumber,
  isObject,
  isString,
  type RuntimeValue,
} from "../extensions/lib/runtime-values.ts";
import {
  CheckoutLease,
  type LeaseMetadata,
  type Liveness,
  type RefusalReason,
} from "./lib/checkout-lease.ts";

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

type Action = "acquire" | "status" | "release";

type LiveSession = {
  sessionId: string;
  pid: number;
  updatedAt: string;
};

type OwnerSource = "flag" | "session-env" | "session-bridge" | "pid";

const REFUSAL_MESSAGES = {
  held: "checkout mutation lease is already held",
  lost: "checkout mutation lease was acquired concurrently",
  changing: "checkout mutation lease is changing, retry",
  foreign: "cannot release a lease owned by another session",
} as const satisfies Record<RefusalReason, string>;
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
const lease = new CheckoutLease({
  baseDir,
  key,
  checkout,
  caller: owner,
  livenessOf: (metadata) => ownerLiveness(metadata, liveSessions),
});

function print(payload: Record<string, RuntimeValue>): void {
  console.log(JSON.stringify(payload, null, 2));
}

if (action === "status") {
  const { status, leaseDir, metadata } = await lease.status();
  print({
    status,
    checkout,
    leaseDir,
    owner: metadata?.owner,
    acquiredAt: metadata?.acquiredAt,
    ownerLiveness: metadata ? ownerLiveness(metadata, liveSessions) : undefined,
    caller: owner,
    callerSource: ownerSource,
  });
} else if (action === "acquire") {
  const result = await lease.acquire(() => resolveHostPid(owner, ownerSource, liveSessions));
  if (result.status === "refused") {
    fail(REFUSAL_MESSAGES[result.reason], {
      checkout,
      leaseDir: result.leaseDir,
      owner: nonEmpty(result.metadata?.owner) ?? "unknown",
      acquiredAt: result.metadata?.acquiredAt,
      ...(result.reason === "held" && {
        ownerLiveness: result.metadata ? ownerLiveness(result.metadata, liveSessions) : "unknown",
        caller: owner,
      }),
    });
  }
  print({
    status: result.status,
    checkout,
    leaseDir: result.leaseDir,
    owner,
    ownerSource,
    reclaimedFrom: result.status === "acquired" ? result.reclaimedFrom : undefined,
  });
} else {
  const result = await lease.release();
  if (result.status === "refused") {
    fail(REFUSAL_MESSAGES[result.reason], {
      checkout,
      leaseDir: result.leaseDir,
      owner: nonEmpty(result.metadata?.owner) ?? "unknown",
      caller: owner,
      callerSource: ownerSource,
    });
  }
  print(
    result.status === "available"
      ? { status: result.status, checkout, leaseDir: result.leaseDir }
      : { status: result.status, checkout, leaseDir: result.leaseDir, owner, ownerSource },
  );
}
