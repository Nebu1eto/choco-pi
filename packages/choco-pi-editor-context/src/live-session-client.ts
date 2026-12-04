import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { compile, lit, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { type BoundaryValue, errorCode } from "./runtime-values.ts";

export const BRIDGE_VERSION = 1 as const;
export const BRIDGE_DIRECTORY = join(getAgentDir(), "choco-pi", "session-bridge");
export const LIVE_DIRECTORY = join(BRIDGE_DIRECTORY, "live");
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_STALE_MS = 6_000;

const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] satisfies readonly ThinkingLevel[];

export type LiveSessionState = {
  version: typeof BRIDGE_VERSION;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  pid: number;
  ownerId: string;
  status: "busy" | "idle";
  model?: string;
  effort?: ThinkingLevel;
  updatedAt: string;
};

export type LiveSessionClient = {
  bridgeDirectory: string;
  liveDirectory: string;
  liveStatePath(sessionId: string, ownerId: string): string;
  readLiveState(sessionId: string): Promise<LiveSessionState | undefined>;
  listLiveStates(): Promise<LiveSessionState[]>;
  publishLiveState(state: LiveSessionState): Promise<void>;
  removeOwnedLiveState(sessionId: string, ownerId: string): Promise<void>;
};

export function assertSessionId(value: string): void {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(value)) {
    throw new Error("Session ID contains unsupported characters.");
  }
}

function assertOwnerId(value: string): void {
  if (!/^[A-Za-z0-9-]{1,128}$/.test(value)) {
    throw new Error("Live owner ID contains unsupported characters.");
  }
}

export async function writeJsonAtomic(path: string, value: BoundaryValue): Promise<void> {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, path);
}

export async function readJson(path: string): Promise<BoundaryValue | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    const value: BoundaryValue = parsed;
    return value;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

const SESSION_ID_PATTERN = "^[A-Za-z0-9._-]{1,128}$";
const OWNER_ID_PATTERN = "^[A-Za-z0-9-]{1,128}$";

const LiveStateRecordSchema = obj(
  {
    version: lit(BRIDGE_VERSION),
    sessionId: str({ pattern: SESSION_ID_PATTERN }),
    sessionFile: str(),
    cwd: str(),
    pid: num(),
    ownerId: str({ pattern: OWNER_ID_PATTERN }),
    status: oneOf(["busy", "idle"]),
    updatedAt: str(),
    model: opt(str()),
    effort: opt(oneOf(THINKING_LEVELS)),
  },
  { open: true },
);
const isLiveStateRecord = compile(LiveStateRecordSchema).check;

export function parseLiveState(value: BoundaryValue): LiveSessionState | undefined {
  if (!isLiveStateRecord(value)) return undefined;
  if (!isAbsolute(value.sessionFile) || !isAbsolute(value.cwd)) return undefined;
  if (!Number.isSafeInteger(value.pid) || value.pid <= 0) return undefined;
  if (!Number.isFinite(Date.parse(value.updatedAt))) return undefined;
  return {
    version: BRIDGE_VERSION,
    sessionId: value.sessionId,
    sessionFile: value.sessionFile,
    cwd: value.cwd,
    pid: value.pid,
    ownerId: value.ownerId,
    status: value.status,
    model: value.model,
    effort: value.effort,
    updatedAt: value.updatedAt,
  };
}

export function isFresh(state: LiveSessionState | undefined): state is LiveSessionState {
  if (!state) return false;
  const updatedAt = Date.parse(state.updatedAt);
  return Number.isFinite(updatedAt) && Date.now() - updatedAt <= HEARTBEAT_STALE_MS;
}

function liveStatePathIn(liveDirectory: string, sessionId: string, ownerId: string): string {
  assertSessionId(sessionId);
  assertOwnerId(ownerId);
  return join(liveDirectory, `${sessionId}.${ownerId}.json`);
}

async function liveStateFiles(
  liveDirectory: string,
  include: (file: string) => boolean,
): Promise<string[] | undefined> {
  try {
    return (await readdir(liveDirectory)).filter(include);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function freshStatesIn(
  liveDirectory: string,
  files: readonly string[],
): Promise<LiveSessionState[]> {
  return (
    await Promise.all(
      files.map(async (file) => parseLiveState(await readJson(join(liveDirectory, file)))),
    )
  ).filter(isFresh);
}

async function readLiveStateIn(
  liveDirectory: string,
  sessionId: string,
): Promise<LiveSessionState | undefined> {
  assertSessionId(sessionId);
  const files = await liveStateFiles(
    liveDirectory,
    (file) =>
      file === `${sessionId}.json` || (file.startsWith(`${sessionId}.`) && file.endsWith(".json")),
  );
  if (files === undefined) return undefined;
  const states = (await freshStatesIn(liveDirectory, files)).sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );
  return states[0];
}

function newestStatePerSession(states: readonly LiveSessionState[]): LiveSessionState[] {
  const newestBySession = new Map<string, LiveSessionState>();
  for (const state of states) {
    const current = newestBySession.get(state.sessionId);
    if (!current || Date.parse(state.updatedAt) > Date.parse(current.updatedAt)) {
      newestBySession.set(state.sessionId, state);
    }
  }
  return [...newestBySession.values()];
}

async function listLiveStatesIn(liveDirectory: string): Promise<LiveSessionState[]> {
  const files = await liveStateFiles(liveDirectory, (file) => file.endsWith(".json"));
  if (files === undefined) return [];
  return newestStatePerSession(await freshStatesIn(liveDirectory, files));
}

async function removeOwnedLiveStateIn(
  liveDirectory: string,
  sessionId: string,
  ownerId: string,
): Promise<void> {
  try {
    await unlink(liveStatePathIn(liveDirectory, sessionId, ownerId));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export function createLiveSessionClient(
  options: {
    bridgeDirectory?: string;
  } = {},
): LiveSessionClient {
  const bridgeDirectory = options.bridgeDirectory ?? BRIDGE_DIRECTORY;
  const liveDirectory = join(bridgeDirectory, "live");
  let liveDirectoryReady: Promise<void> | undefined;

  async function publishLiveState(state: LiveSessionState): Promise<void> {
    liveDirectoryReady ??= mkdir(liveDirectory, { recursive: true, mode: 0o700 })
      .then(() => undefined)
      .catch((cause: unknown) => {
        liveDirectoryReady = undefined;
        throw cause;
      });
    await liveDirectoryReady;
    await writeJsonAtomic(liveStatePathIn(liveDirectory, state.sessionId, state.ownerId), state);
  }

  return {
    bridgeDirectory,
    liveDirectory,
    liveStatePath: (sessionId, ownerId) => liveStatePathIn(liveDirectory, sessionId, ownerId),
    readLiveState: (sessionId) => readLiveStateIn(liveDirectory, sessionId),
    listLiveStates: () => listLiveStatesIn(liveDirectory),
    publishLiveState,
    removeOwnedLiveState: (sessionId, ownerId) =>
      removeOwnedLiveStateIn(liveDirectory, sessionId, ownerId),
  };
}

const defaultLiveSessionClient = createLiveSessionClient();

export const liveStatePath = defaultLiveSessionClient.liveStatePath.bind(defaultLiveSessionClient);
export const readLiveState = defaultLiveSessionClient.readLiveState.bind(defaultLiveSessionClient);
export const listLiveStates =
  defaultLiveSessionClient.listLiveStates.bind(defaultLiveSessionClient);
export const publishLiveState =
  defaultLiveSessionClient.publishLiveState.bind(defaultLiveSessionClient);
export const removeOwnedLiveState =
  defaultLiveSessionClient.removeOwnedLiveState.bind(defaultLiveSessionClient);

async function canonicalCwd(cwd: string): Promise<string | undefined> {
  const resolved = normalize(resolve(cwd));
  try {
    const canonical = normalize(resolve(await realpath(resolved)));
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  } catch {
    return undefined;
  }
}

export async function canonicalCwdMatches(left: string, right: string): Promise<boolean> {
  const [canonicalLeft, canonicalRight] = await Promise.all([
    canonicalCwd(left),
    canonicalCwd(right),
  ]);
  return (
    canonicalLeft !== undefined && canonicalRight !== undefined && canonicalLeft === canonicalRight
  );
}
