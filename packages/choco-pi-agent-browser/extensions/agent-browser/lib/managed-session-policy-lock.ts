import { createHash, randomUUID } from "node:crypto";
import { type Stats } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { compile, int, lit, obj, str } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { errorCode } from "@choco-pi/shared/value-guards";

import { hasRuntimeType } from "./parsing.ts";

import {
  canonicalizeAgentBrowserNamespace,
  getAgentBrowserSessionIdentityKey,
} from "./argv-grammar.ts";
import { processStartIdentitiesMatch, readProcessStartIdentity } from "./process-identity.ts";

const POLICY_LOCK_WAIT_MS = 1_000;
const POLICY_LOCK_RETRY_MS = 10;
const POLICY_LOCK_MAX_BYTES = 4_096;
const LOCK_OWNER_FILE = "owner.json";
const LOCK_TICKET_FILE = "ticket.json";

interface PolicyLockOwner {
  pid: number;
  startIdentity: string;
  token: string;
  version: 3;
}

interface LegacyPolicyLockOwner {
  pid: number;
  startIdentity: string;
  token: string;
  version: 2;
}

interface PolicyLockTicket {
  ticket: number;
  token: string;
  version: 3;
}

interface PolicyLockClaim {
  owner: PolicyLockOwner;
  path: string;
  ticket: number | null;
}

export interface ManagedSessionPolicyLock {
  release: () => Promise<void>;
}

function getCoordinationDirectory(platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    const uid = hasRuntimeType(process.getuid, "function") ? process.getuid() : undefined;
    return platform === "android"
      ? join(tmpdir(), `pi-agent-browser-policy${uid === undefined ? "" : `-${uid}`}`)
      : `/tmp/pi-agent-browser-policy${uid === undefined ? "" : `-${uid}`}`;
  }
  const user = process.env.USERNAME ?? process.env.USER ?? "unknown";
  const suffix = createHash("sha256").update(user).digest("hex").slice(0, 12);
  return join(tmpdir(), `pi-agent-browser-policy-${suffix}`);
}

async function ensureCoordinationDirectory(
  path: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error: unknown) {
      if (errorCode(error) !== "EEXIST") return false;
    }
    const entry = await lstat(path);
    if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
    if (platform !== "win32") {
      const uid = hasRuntimeType(process.getuid, "function") ? process.getuid() : undefined;
      if (uid === undefined || entry.uid !== uid || (entry.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getPolicyLockDigest(sessionName: string, namespace?: string): string {
  const identity = getAgentBrowserSessionIdentityKey(
    sessionName,
    canonicalizeAgentBrowserNamespace(namespace),
  );
  return createHash("sha256").update(identity).digest("hex");
}

export function getManagedSessionPolicyLockPath(sessionName: string, namespace?: string): string {
  return join(
    getCoordinationDirectory(),
    `.pi-agent-browser-policy-${getPolicyLockDigest(sessionName, namespace)}.lock-v3`,
  );
}

export function getLegacyManagedSessionPolicyLockPath(
  sessionName: string,
  namespace?: string,
): string {
  return join(
    getCoordinationDirectory(),
    `.pi-agent-browser-policy-${getPolicyLockDigest(sessionName, namespace)}.lock-v2`,
  );
}

const lockPositiveInteger = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const lockText = str({ minLength: 1 });
const isPolicyLockOwner = compile(
  obj(
    { pid: lockPositiveInteger, startIdentity: lockText, token: lockText, version: lit(3) },
    { open: true },
  ),
).check;
const isLegacyPolicyLockOwner = compile(
  obj(
    { pid: lockPositiveInteger, startIdentity: lockText, token: lockText, version: lit(2) },
    { open: true },
  ),
).check;
const isPolicyLockTicket = compile(
  obj({ ticket: lockPositiveInteger, token: str(), version: lit(3) }, { open: true }),
).check;

function isBridgeOwner(value: RuntimeValue): value is PolicyLockOwner | LegacyPolicyLockOwner {
  return isPolicyLockOwner(value) || isLegacyPolicyLockOwner(value);
}

function parseLockFile<Value>(
  content: string,
  isExpected: (value: RuntimeValue) => value is Value,
): Value | undefined {
  if (Buffer.byteLength(content) > POLICY_LOCK_MAX_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    return isExpected(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseOwner(content: string): PolicyLockOwner | undefined {
  return parseLockFile(content, isPolicyLockOwner);
}

function parseLegacyBridgeOwner(
  content: string,
): PolicyLockOwner | LegacyPolicyLockOwner | undefined {
  return parseLockFile(content, isBridgeOwner);
}

function parseTicket(content: string, token: string): number | undefined {
  const parsed = parseLockFile(content, isPolicyLockTicket);
  return parsed?.token === token ? parsed.ticket : undefined;
}

function isPlainFile(entry: Stats): boolean {
  return entry.isFile() && !entry.isSymbolicLink();
}

function hasPrivateMode(entry: Stats, forbiddenModeBits: number): boolean {
  const uid = hasRuntimeType(process.getuid, "function") ? process.getuid() : undefined;
  return uid !== undefined && entry.uid === uid && (entry.mode & forbiddenModeBits) === 0;
}

async function readTrustedOwnerFile(path: string): Promise<string | undefined> {
  const directory = await lstat(path);
  const ownerPath = join(path, LOCK_OWNER_FILE);
  const ownerEntry = await lstat(ownerPath);
  if (!directory.isDirectory() || directory.isSymbolicLink() || !isPlainFile(ownerEntry))
    return undefined;
  if (ownerEntry.size > POLICY_LOCK_MAX_BYTES) return undefined;
  if (
    process.platform !== "win32" &&
    !(hasPrivateMode(directory, 0o077) && hasPrivateMode(ownerEntry, 0o177))
  )
    return undefined;
  return readFile(ownerPath, "utf8");
}

async function readClaimTicketFile(
  path: string,
  owner: PolicyLockOwner,
): Promise<PolicyLockClaim | undefined> {
  const ticketPath = join(path, LOCK_TICKET_FILE);
  const ticketEntry = await lstat(ticketPath);
  if (!isPlainFile(ticketEntry) || ticketEntry.size > POLICY_LOCK_MAX_BYTES) return undefined;
  if (process.platform !== "win32" && !hasPrivateMode(ticketEntry, 0o177)) return undefined;
  const ticket = parseTicket(await readFile(ticketPath, "utf8"), owner.token);
  return ticket === undefined ? undefined : { owner, path, ticket };
}

async function readClaimTicket(
  path: string,
  owner: PolicyLockOwner,
): Promise<PolicyLockClaim | undefined> {
  try {
    return await readClaimTicketFile(path, owner);
  } catch (error: unknown) {
    return errorCode(error) === "ENOENT" ? { owner, path, ticket: null } : undefined;
  }
}

async function readClaim(path: string): Promise<PolicyLockClaim | undefined> {
  try {
    const content = await readTrustedOwnerFile(path);
    const owner = content === undefined ? undefined : parseOwner(content);
    if (!owner) return undefined;
    return await readClaimTicket(path, owner);
  } catch {
    return undefined;
  }
}

async function readLegacyBridgeOwner(
  path: string,
): Promise<PolicyLockOwner | LegacyPolicyLockOwner | undefined> {
  try {
    const content = await readTrustedOwnerFile(path);
    return content === undefined ? undefined : parseLegacyBridgeOwner(content);
  } catch {
    return undefined;
  }
}

async function claimPathVanished(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error: unknown) {
    return errorCode(error) === "ENOENT";
  }
}

async function readClaims(basePath: string): Promise<PolicyLockClaim[] | undefined> {
  const directory = dirname(basePath);
  const prefix = `${basename(basePath)}.claim-`;
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return undefined;
  }
  const claims: PolicyLockClaim[] = [];
  for (const name of names.filter((candidate) => candidate.startsWith(prefix))) {
    const path = join(directory, name);
    const claim = await readClaim(path);
    if (!claim) {
      if (await claimPathVanished(path)) continue;
      return undefined;
    }
    if (name !== `${prefix}${claim.owner.token}`) return undefined;
    claims.push(claim);
  }
  return claims;
}

async function ownerAlive(
  owner: PolicyLockOwner | LegacyPolicyLockOwner,
): Promise<boolean | undefined> {
  try {
    process.kill(owner.pid, 0);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH") return false;
    if (code !== "EPERM") return undefined;
  }
  const current = await readProcessStartIdentity(owner.pid);
  return current === undefined
    ? undefined
    : processStartIdentitiesMatch(owner.startIdentity, current);
}

async function removeClaimOwnedBy(path: string, token: string): Promise<boolean> {
  const current = await readClaim(path);
  if (current?.owner.token !== token) return false;
  const movedPath = join(dirname(path), `.pi-agent-browser-policy-remove-${token}-${randomUUID()}`);
  try {
    await rename(path, movedPath);
  } catch (error: unknown) {
    return errorCode(error) === "ENOENT";
  }
  const moved = await readClaim(movedPath);
  if (moved?.owner.token !== token) {
    try {
      await rename(movedPath, path);
    } catch {}
    return false;
  }
  await rm(movedPath, { force: true, recursive: true });
  return true;
}

async function removeLegacyBridgeOwnedBy(path: string, token: string): Promise<boolean> {
  const current = await readLegacyBridgeOwner(path);
  if (current?.version !== 3 || current.token !== token) return false;
  const movedPath = join(
    dirname(path),
    `.pi-agent-browser-policy-bridge-remove-${token}-${randomUUID()}`,
  );
  try {
    await rename(path, movedPath);
  } catch (error: unknown) {
    return errorCode(error) === "ENOENT";
  }
  const moved = await readLegacyBridgeOwner(movedPath);
  if (moved?.version !== 3 || moved.token !== token) {
    try {
      await rename(movedPath, path);
    } catch {}
    return false;
  }
  await rm(movedPath, { force: true, recursive: true });
  return true;
}

async function cleanDeadPolicyArtifacts(directory: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return;
  }
  for (const name of names.filter(
    (candidate) =>
      candidate.startsWith(".pi-agent-browser-policy-remove-") ||
      candidate.startsWith(".pi-agent-browser-policy-bridge-remove-") ||
      candidate.includes(".lock-v2.bridge-candidate-") ||
      candidate.includes(".lock-v2.candidate-") ||
      candidate.includes(".lock-v3.candidate-"),
  )) {
    const path = join(directory, name);
    const owner = await readLegacyBridgeOwner(path);
    if (owner && (await ownerAlive(owner)) === false)
      await rm(path, { force: true, recursive: true }).catch(() => undefined);
  }
}

async function hasLegacyV2Contender(path: string): Promise<boolean | undefined> {
  try {
    const prefix = `${basename(path)}.candidate-`;
    return (await readdir(dirname(path))).some((name) => name.startsWith(prefix));
  } catch {
    return undefined;
  }
}

interface LegacyPolicyBridgeOptions {
  deadline: number;
  owner: PolicyLockOwner;
  signal?: AbortSignal;
  sessionName: string;
  namespace?: string;
}

type LegacyPolicyBridgeStep =
  | { kind: "settled"; lock: ManagedSessionPolicyLock | undefined }
  | { kind: "contended" }
  | { kind: "retry" }
  | { kind: "wait" };

const LEGACY_BRIDGE_UNAVAILABLE: LegacyPolicyBridgeStep = { kind: "settled", lock: undefined };
const LEGACY_BRIDGE_CONTENTION_CODES = new Set(["EACCES", "EEXIST", "ENOTEMPTY", "EPERM"]);

async function installLegacyPolicyBridge(
  options: LegacyPolicyBridgeOptions,
  path: string,
  candidatePath: string,
): Promise<LegacyPolicyBridgeStep> {
  try {
    await rename(candidatePath, path);
    const installed = await readLegacyBridgeOwner(path);
    if (installed?.version !== 3 || installed.token !== options.owner.token)
      return LEGACY_BRIDGE_UNAVAILABLE;
    const lock: ManagedSessionPolicyLock = {
      release: async () => {
        await removeLegacyBridgeOwnedBy(path, options.owner.token);
      },
    };
    return { kind: "settled", lock };
  } catch (error: unknown) {
    return LEGACY_BRIDGE_CONTENTION_CODES.has(errorCode(error) ?? "")
      ? { kind: "contended" }
      : LEGACY_BRIDGE_UNAVAILABLE;
  }
}

async function stepLegacyPolicyBridge(
  options: LegacyPolicyBridgeOptions,
  path: string,
  candidatePath: string,
): Promise<LegacyPolicyBridgeStep> {
  const legacyContender = await hasLegacyV2Contender(path);
  if (legacyContender === undefined) return LEGACY_BRIDGE_UNAVAILABLE;
  if (legacyContender) return { kind: "wait" };
  const installation = await installLegacyPolicyBridge(options, path, candidatePath);
  if (installation.kind !== "contended") return installation;
  const observed = await readLegacyBridgeOwner(path);
  if (!observed) return LEGACY_BRIDGE_UNAVAILABLE;
  if (
    observed.version === 3 &&
    (await ownerAlive(observed)) === false &&
    (await removeLegacyBridgeOwnedBy(path, observed.token))
  )
    return { kind: "retry" };
  return { kind: "wait" };
}

async function waitForLegacyPolicyBridge(
  options: LegacyPolicyBridgeOptions,
  path: string,
  candidatePath: string,
): Promise<ManagedSessionPolicyLock | undefined> {
  while (!options.signal?.aborted) {
    const step = await stepLegacyPolicyBridge(options, path, candidatePath);
    if (step.kind === "settled") return step.lock;
    if (step.kind === "retry") continue;
    if (Date.now() >= options.deadline) return undefined;
    await waitForRetry(options.signal);
  }
  return undefined;
}

async function acquireLegacyPolicyBridge(
  options: LegacyPolicyBridgeOptions,
): Promise<ManagedSessionPolicyLock | undefined> {
  const path = getLegacyManagedSessionPolicyLockPath(options.sessionName, options.namespace);
  const candidatePath = `${path}.bridge-candidate-${options.owner.token}`;
  try {
    await mkdir(candidatePath, { mode: 0o700 });
    await writeFile(join(candidatePath, LOCK_OWNER_FILE), JSON.stringify(options.owner), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return await waitForLegacyPolicyBridge(options, path, candidatePath);
  } catch {
    return undefined;
  } finally {
    await rm(candidatePath, { force: true, recursive: true }).catch(() => undefined);
  }
}

function claimPrecedes(left: PolicyLockClaim, right: PolicyLockClaim): boolean {
  if (left.ticket === null) return true;
  if (right.ticket === null) return false;
  return (
    left.ticket < right.ticket ||
    (left.ticket === right.ticket && left.owner.token < right.owner.token)
  );
}

function waitForRetry(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, POLICY_LOCK_RETRY_MS);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

interface ManagedSessionPolicyLockOptions {
  namespace?: string;
  sessionName: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface PolicyLockAttempt {
  basePath: string;
  candidatePath: string;
  claimPath: string;
  claimPublished: boolean;
  directory: string;
  legacyBridge: ManagedSessionPolicyLock | undefined;
  lockAcquired: boolean;
  owner: PolicyLockOwner;
  token: string;
}

type PolicyLockTurn = "blocked" | "lost" | "ready";

async function publishPolicyLockClaim(attempt: PolicyLockAttempt): Promise<void> {
  await mkdir(attempt.candidatePath, { mode: 0o700 });
  await writeFile(join(attempt.candidatePath, LOCK_OWNER_FILE), JSON.stringify(attempt.owner), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await rename(attempt.candidatePath, attempt.claimPath);
  attempt.claimPublished = true;
}

async function assignPolicyLockTicket(attempt: PolicyLockAttempt): Promise<number | undefined> {
  const initialClaims = await readClaims(attempt.basePath);
  if (!initialClaims) return undefined;
  const maxTicket = initialClaims.reduce(
    (max, claim) => (claim.ticket === null ? max : Math.max(max, claim.ticket)),
    0,
  );
  if (!Number.isSafeInteger(maxTicket + 1)) return undefined;
  const ticket = {
    ticket: maxTicket + 1,
    token: attempt.token,
    version: 3,
  } satisfies PolicyLockTicket;
  const ticketCandidatePath = join(attempt.claimPath, `.ticket-${attempt.token}.tmp`);
  await writeFile(ticketCandidatePath, JSON.stringify(ticket), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await rename(ticketCandidatePath, join(attempt.claimPath, LOCK_TICKET_FILE));
  return ticket.ticket;
}

async function isBlockedByEarlierClaim(
  claims: PolicyLockClaim[],
  ownClaim: PolicyLockClaim,
  token: string,
): Promise<boolean> {
  for (const claim of claims) {
    if (claim.owner.token === token || !claimPrecedes(claim, ownClaim)) continue;
    if ((await ownerAlive(claim.owner)) !== false) return true;
    await removeClaimOwnedBy(claim.path, claim.owner.token);
  }
  return false;
}

async function checkPolicyLockTurn(
  attempt: PolicyLockAttempt,
  ticket: number,
): Promise<PolicyLockTurn> {
  const claims = await readClaims(attempt.basePath);
  if (!claims) return "lost";
  const ownClaim = claims.find((claim) => claim.owner.token === attempt.token);
  if (!ownClaim || ownClaim.ticket !== ticket) return "lost";
  return (await isBlockedByEarlierClaim(claims, ownClaim, attempt.token)) ? "blocked" : "ready";
}

async function acquireBridgedPolicyLock(
  attempt: PolicyLockAttempt,
  deadline: number,
  options: ManagedSessionPolicyLockOptions,
): Promise<ManagedSessionPolicyLock | undefined> {
  await cleanDeadPolicyArtifacts(attempt.directory);
  const legacyBridge = await acquireLegacyPolicyBridge({
    deadline,
    owner: attempt.owner,
    signal: options.signal,
    sessionName: options.sessionName,
    namespace: options.namespace,
  });
  attempt.legacyBridge = legacyBridge;
  if (!legacyBridge) return undefined;
  attempt.lockAcquired = true;
  const { claimPath, token } = attempt;
  return {
    release: async () => {
      await legacyBridge.release();
      await removeClaimOwnedBy(claimPath, token);
    },
  };
}

async function runPolicyLockAttempt(
  attempt: PolicyLockAttempt,
  options: ManagedSessionPolicyLockOptions,
): Promise<ManagedSessionPolicyLock | undefined> {
  await publishPolicyLockClaim(attempt);
  const ticket = await assignPolicyLockTicket(attempt);
  if (ticket === undefined) return undefined;
  const deadline = Date.now() + (options.timeoutMs ?? POLICY_LOCK_WAIT_MS);
  while (!options.signal?.aborted) {
    const turn = await checkPolicyLockTurn(attempt, ticket);
    if (turn === "lost") return undefined;
    if (turn === "ready") return acquireBridgedPolicyLock(attempt, deadline, options);
    if (Date.now() >= deadline) return undefined;
    await waitForRetry(options.signal);
  }
  return undefined;
}

async function releaseUnacquiredPolicyLockAttempt(attempt: PolicyLockAttempt): Promise<void> {
  await rm(attempt.candidatePath, { force: true, recursive: true }).catch(() => undefined);
  if (!attempt.lockAcquired) await attempt.legacyBridge?.release();
  if (attempt.claimPublished && !attempt.lockAcquired)
    await removeClaimOwnedBy(attempt.claimPath, attempt.token);
}

export async function acquireManagedSessionPolicyLock(
  options: ManagedSessionPolicyLockOptions,
): Promise<ManagedSessionPolicyLock | undefined> {
  if (options.signal?.aborted) return undefined;
  const platform = process.platform;
  const directory = getCoordinationDirectory(platform);
  if (!(await ensureCoordinationDirectory(directory, platform))) return undefined;
  const basePath = getManagedSessionPolicyLockPath(options.sessionName, options.namespace);
  const token = randomUUID();
  const startIdentity = await readProcessStartIdentity(process.pid);
  if (!startIdentity) return undefined;
  const attempt: PolicyLockAttempt = {
    basePath,
    candidatePath: `${basePath}.candidate-${token}`,
    claimPath: `${basePath}.claim-${token}`,
    claimPublished: false,
    directory,
    legacyBridge: undefined,
    lockAcquired: false,
    owner: { pid: process.pid, startIdentity, token, version: 3 },
    token,
  };
  try {
    return await runPolicyLockAttempt(attempt, options);
  } catch {
    return undefined;
  } finally {
    await releaseUnacquiredPolicyLockAttempt(attempt);
  }
}
