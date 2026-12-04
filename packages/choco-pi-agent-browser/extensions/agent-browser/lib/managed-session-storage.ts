import { parseJsonValue } from "@choco-pi/shared/json";
import { hasRuntimeType, isRecord } from "./parsing.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, win32 } from "node:path";

import { errorCode } from "@choco-pi/shared/value-guards";

import { canonicalizeAgentBrowserNamespace } from "./argv-grammar.ts";

export { isManagedSessionRestoreKey } from "./managed-session-capabilities.ts";

const MANAGED_SESSION_NAME_PREFIX = "piab-r2-";
const MANAGED_SESSION_FRESH_SUFFIX_PATTERN = /-fresh-[a-f\d]{10}$/i;
const MANAGED_SESSION_RESTORE_KEY_HASH_LENGTH = 32;
const PROJECT_GENERATION_MARKER_NAME = "pi-agent-browser-project-generation-v1.json";
const PROJECT_GENERATION_MARKER_MAX_BYTES = 1_024;

type ProjectGenerationCacheEntry = {
  gitDirectory: string;
  gitFilesystemIdentity: string;
  identity: string;
  marker: string;
  worktreeDirectory: string;
  worktreeFilesystemIdentity: string;
};
const projectGenerationCache = new Map<string, ProjectGenerationCacheEntry>();

function isAbsoluteHome(path: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? win32.isAbsolute(path) : isAbsolute(path);
}

function currentUid(): number | undefined {
  return hasRuntimeType(process.getuid, "function") ? process.getuid() : undefined;
}

interface PosixDirectoryTrustContext {
  platform: NodeJS.Platform;
  uid: number;
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function isAndroidSystemAncestor(
  path: string,
  entry: Stats,
  context: PosixDirectoryTrustContext,
): boolean {
  return (
    context.platform === "android" &&
    (path === "/data" || path === "/data/data") &&
    entry.uid === 1000 &&
    (entry.mode & 0o002) === 0
  );
}

function isAndroidAppDirectory(entry: Stats, context: PosixDirectoryTrustContext): boolean {
  return (
    context.platform === "android" &&
    entry.uid === context.uid &&
    entry.gid === context.uid &&
    (entry.mode & 0o002) === 0
  );
}

function isTrustedPosixAncestor(
  path: string,
  entry: Stats,
  context: PosixDirectoryTrustContext,
): boolean {
  if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
  const androidSystemAncestor = isAndroidSystemAncestor(path, entry, context);
  if (!androidSystemAncestor && entry.uid !== 0 && entry.uid !== context.uid) return false;
  const writableByOthers = (entry.mode & 0o022) !== 0;
  const rootOwnedStickyDirectory = entry.uid === 0 && (entry.mode & 0o1000) !== 0;
  if (!writableByOthers || rootOwnedStickyDirectory || androidSystemAncestor) return true;
  return isAndroidAppDirectory(entry, context);
}

function isTrustedPosixDirectory(
  path: string,
  requireCurrentOwner: boolean,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const uid = currentUid();
  if (uid === undefined) return false;
  const context: PosixDirectoryTrustContext = { platform, uid };
  const root = parse(path).root;
  let cursor = root;
  for (const component of path.slice(root.length).split("/").filter(Boolean)) {
    cursor = join(cursor, component);
    const entry = lstatIfPresent(cursor);
    if (!entry || !isTrustedPosixAncestor(cursor, entry, context)) return false;
  }
  const leaf = lstatIfPresent(path);
  if (!leaf) return false;
  return !requireCurrentOwner || leaf.uid === uid;
}

export function resolveManagedSessionRestoreHome(
  parentEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const configuredHome = platform === "win32" ? parentEnv.USERPROFILE : parentEnv.HOME;
  const candidate = configuredHome ?? homedir();
  if (!candidate || candidate.trim() !== candidate || !isAbsoluteHome(candidate, platform))
    return undefined;
  if (platform === "win32") return candidate;
  try {
    const canonical = realpathSync(candidate);
    return isTrustedPosixDirectory(canonical, true, platform) ? canonical : undefined;
  } catch {
    return undefined;
  }
}

export function ensureOwnerOnlyDirectory(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error: unknown) {
      if (errorCode(error) !== "EEXIST") return false;
    }
    const entry = lstatSync(path);
    if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
    if (platform === "win32") return true;
    const uid = currentUid();
    return uid !== undefined && entry.uid === uid && (entry.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

export function directoryContainsSymlink(path: string): boolean {
  try {
    return readdirSync(path, { withFileTypes: true }).some((entry) => entry.isSymbolicLink());
  } catch {
    return true;
  }
}

interface GitCheckout {
  gitDirectory: string;
  worktreeDirectory: string;
}

type GitCheckoutProbe = { kind: "settled"; checkout: GitCheckout | undefined } | { kind: "absent" };

function isTrustedGitFile(entry: Stats): boolean {
  const uid = currentUid();
  return uid !== undefined && entry.uid === uid && (entry.mode & 0o022) === 0;
}

function readGitCheckoutAt(directory: string, platform: NodeJS.Platform): GitCheckout | undefined {
  const dotGit = join(directory, ".git");
  const entry = lstatSync(dotGit);
  if (entry.isDirectory() && !entry.isSymbolicLink())
    return { gitDirectory: realpathSync(dotGit), worktreeDirectory: realpathSync(directory) };
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > PROJECT_GENERATION_MARKER_MAX_BYTES)
    return undefined;
  if (platform !== "win32" && !isTrustedGitFile(entry)) return undefined;
  const match = /^gitdir:\s*(.+)\s*$/i.exec(readFileSync(dotGit, "utf8"));
  if (!match?.[1]) return undefined;
  return {
    gitDirectory: realpathSync(resolve(directory, match[1])),
    worktreeDirectory: realpathSync(directory),
  };
}

function probeGitCheckout(directory: string, platform: NodeJS.Platform): GitCheckoutProbe {
  try {
    return { kind: "settled", checkout: readGitCheckoutAt(directory, platform) };
  } catch (error: unknown) {
    return errorCode(error) === "ENOENT"
      ? { kind: "absent" }
      : { kind: "settled", checkout: undefined };
  }
}

function resolveGitCheckout(cwd: string, platform: NodeJS.Platform): GitCheckout | undefined {
  let directory = cwd;
  while (true) {
    const probe = probeGitCheckout(directory, platform);
    if (probe.kind === "settled") return probe.checkout;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function readProjectGenerationMarker(path: string, platform: NodeJS.Platform): string | undefined {
  try {
    const entry = lstatSync(path);
    if (
      entry.isSymbolicLink() ||
      !entry.isFile() ||
      entry.size > PROJECT_GENERATION_MARKER_MAX_BYTES
    )
      return undefined;
    if (platform !== "win32") {
      const uid = currentUid();
      if (uid === undefined || entry.uid !== uid || (entry.mode & 0o177) !== 0) return undefined;
    }
    const parsed = parseJsonValue(readFileSync(path, "utf8"));
    return isRecord(parsed) &&
      parsed.version === 1 &&
      hasRuntimeType(parsed.id, "string") &&
      /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(parsed.id)
      ? parsed.id
      : undefined;
  } catch {
    return undefined;
  }
}

function formatDirectoryFilesystemIdentity(
  entry: BigIntStats,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "android") return `${entry.dev}:${entry.ino}`;
  if (entry.birthtimeNs > 0n) return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
  return undefined;
}

function getDirectoryFilesystemIdentity(
  path: string,
  platform: NodeJS.Platform,
): string | undefined {
  try {
    const entry = statSync(path, { bigint: true });
    if (!entry.isDirectory() || entry.dev <= 0n || entry.ino <= 0n) return undefined;
    return formatDirectoryFilesystemIdentity(entry, platform);
  } catch {
    return undefined;
  }
}

function resolveManagedSessionRestoreProjectCheckout(
  cwd: string,
  platform: NodeJS.Platform,
):
  | {
      canonicalCwd: string;
      gitDirectory: string;
      worktreeDirectory: string;
    }
  | undefined {
  let canonicalCwd: string;
  try {
    canonicalCwd = realpathSync(cwd);
  } catch {
    return undefined;
  }
  if (platform !== "win32" && !isTrustedPosixDirectory(canonicalCwd, false, platform))
    return undefined;
  const checkout = resolveGitCheckout(canonicalCwd, platform);
  if (!checkout) return undefined;
  if (
    platform !== "win32" &&
    (!isTrustedPosixDirectory(checkout.worktreeDirectory, true, platform) ||
      !isTrustedPosixDirectory(checkout.gitDirectory, true, platform))
  )
    return undefined;
  return { canonicalCwd, ...checkout };
}

export function resolveManagedSessionRestoreCheckoutRoot(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return resolveManagedSessionRestoreProjectCheckout(cwd, platform)?.worktreeDirectory;
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function writeMarkerExclusively(markerPath: string, content: string): boolean {
  try {
    writeFileSync(markerPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return true;
  } catch (error: unknown) {
    return errorCode(error) === "EEXIST";
  }
}

function linkMarkerCandidate(candidatePath: string, markerPath: string): boolean {
  try {
    linkSync(candidatePath, markerPath);
    return true;
  } catch (error: unknown) {
    return errorCode(error) === "EEXIST";
  }
}

function linkMarkerExclusively(markerPath: string, content: string): boolean {
  const candidatePath = `${markerPath}.candidate-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(candidatePath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return linkMarkerCandidate(candidatePath, markerPath);
  } finally {
    unlinkQuietly(candidatePath);
  }
}

function ensureProjectGenerationMarker(
  markerPath: string,
  platform: NodeJS.Platform,
  marker: string | undefined,
): string | undefined {
  if (marker) return marker;
  const content = JSON.stringify({ id: randomUUID(), version: 1 });
  const created =
    platform === "android"
      ? writeMarkerExclusively(markerPath, content)
      : linkMarkerExclusively(markerPath, content);
  return created ? readProjectGenerationMarker(markerPath, platform) : undefined;
}

type ProjectGenerationEvidence = Omit<ProjectGenerationCacheEntry, "identity" | "marker"> & {
  marker: string | undefined;
};

function cachedProjectGenerationIdentity(
  canonicalCwd: string,
  evidence: ProjectGenerationEvidence,
): string | undefined {
  const cached = projectGenerationCache.get(canonicalCwd);
  if (
    cached &&
    cached.gitDirectory === evidence.gitDirectory &&
    cached.worktreeDirectory === evidence.worktreeDirectory &&
    cached.gitFilesystemIdentity === evidence.gitFilesystemIdentity &&
    cached.worktreeFilesystemIdentity === evidence.worktreeFilesystemIdentity &&
    cached.marker === evidence.marker
  )
    return cached.identity;
  return undefined;
}

function resolveProjectGenerationIdentity(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const checkout = resolveManagedSessionRestoreProjectCheckout(cwd, platform);
  if (!checkout) return undefined;
  const { canonicalCwd } = checkout;
  const gitFilesystemIdentity = getDirectoryFilesystemIdentity(checkout.gitDirectory, platform);
  const worktreeFilesystemIdentity = getDirectoryFilesystemIdentity(
    checkout.worktreeDirectory,
    platform,
  );
  if (!gitFilesystemIdentity || !worktreeFilesystemIdentity) return undefined;
  const markerPath = join(checkout.gitDirectory, PROJECT_GENERATION_MARKER_NAME);
  const evidence: ProjectGenerationEvidence = {
    gitDirectory: checkout.gitDirectory,
    gitFilesystemIdentity,
    marker: readProjectGenerationMarker(markerPath, platform),
    worktreeDirectory: checkout.worktreeDirectory,
    worktreeFilesystemIdentity,
  };
  const cachedIdentity = cachedProjectGenerationIdentity(canonicalCwd, evidence);
  if (cachedIdentity) return cachedIdentity;
  projectGenerationCache.delete(canonicalCwd);
  try {
    const marker = ensureProjectGenerationMarker(markerPath, platform, evidence.marker);
    if (!marker) return undefined;
    const identity = `${platform}:${worktreeFilesystemIdentity}:${gitFilesystemIdentity}:${marker}`;
    projectGenerationCache.set(canonicalCwd, { ...evidence, identity, marker });
    return identity;
  } catch {
    return undefined;
  }
}

export function hasManagedSessionRestoreProjectIdentity(cwd: string): boolean {
  return resolveProjectGenerationIdentity(cwd) !== undefined;
}

export function getManagedSessionRestoreScope(sessionName: string): string {
  return sessionName.replace(MANAGED_SESSION_FRESH_SUFFIX_PATTERN, "");
}

export function createManagedSessionRestoreKey(
  cwd: string,
  restoreScope = "",
  platform: NodeJS.Platform = process.platform,
): string {
  let canonicalCwd = resolve(cwd);
  try {
    canonicalCwd = realpathSync(canonicalCwd);
  } catch {}
  const identity = resolveProjectGenerationIdentity(canonicalCwd, platform);
  const material = identity ?? `unavailable:${canonicalCwd}`;
  const digest = createHash("sha256")
    .update(`restore-v3:${material}:scope:${restoreScope}`)
    .digest("hex")
    .slice(0, MANAGED_SESSION_RESTORE_KEY_HASH_LENGTH);
  return `${MANAGED_SESSION_NAME_PREFIX}${digest}`;
}

function hasValidEncryptionKey(parentEnv: NodeJS.ProcessEnv): boolean {
  const value = parentEnv.AGENT_BROWSER_ENCRYPTION_KEY;
  return hasRuntimeType(value, "string") && /^[a-f\d]{64}$/i.test(value);
}

export function getManagedRestoreSessionsDirectory(home: string, namespace?: string): string {
  const canonicalNamespace = canonicalizeAgentBrowserNamespace(namespace);
  return canonicalNamespace
    ? join(home, ".agent-browser", "namespaces", canonicalNamespace, "state", "sessions")
    : join(home, ".agent-browser", "sessions");
}

export function ensureManagedSessionRestoreStorageIsSecure(
  parentEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  namespace?: string,
): boolean {
  const encryptionKey = parentEnv.AGENT_BROWSER_ENCRYPTION_KEY;
  if (encryptionKey !== undefined && !hasValidEncryptionKey(parentEnv)) return false;
  if (platform === "win32") return hasValidEncryptionKey(parentEnv);
  const home = resolveManagedSessionRestoreHome(parentEnv, platform);
  if (!home) return false;
  const root = join(home, ".agent-browser");
  if (!ensureOwnerOnlyDirectory(root, platform)) return false;
  const canonicalNamespace = canonicalizeAgentBrowserNamespace(namespace);
  const stateComponents = canonicalNamespace
    ? ["namespaces", canonicalNamespace, "state", "sessions"]
    : ["sessions"];
  let path = root;
  for (const component of stateComponents) {
    path = join(path, component);
    if (!ensureOwnerOnlyDirectory(path, platform)) return false;
  }
  if (directoryContainsSymlink(path)) return false;
  const temporaryDirectory = join(path, ".tmp");
  return (
    ensureOwnerOnlyDirectory(temporaryDirectory, platform) &&
    !directoryContainsSymlink(temporaryDirectory)
  );
}

export function getManagedSessionRestoreProtectedStorageEnv(
  restoreEnabled: boolean,
  parentEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!restoreEnabled) return {};
  const home = resolveManagedSessionRestoreHome(parentEnv, platform);
  if (!home) return {};
  return {
    AGENT_BROWSER_ENCRYPTION_KEY: parentEnv.AGENT_BROWSER_ENCRYPTION_KEY,
    ...(platform === "win32" ? { USERPROFILE: home } : { HOME: home }),
  };
}
