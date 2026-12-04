import { createHash, randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import { parseJsonValue } from "@choco-pi/shared/json";
import { errorCode } from "@choco-pi/shared/value-guards";

import {
  createManagedSessionRestoreKey,
  directoryContainsSymlink,
  ensureManagedSessionRestoreStorageIsSecure,
  hasManagedSessionRestoreProjectIdentity,
  ensureOwnerOnlyDirectory,
  getManagedRestoreSessionsDirectory,
  isManagedSessionRestoreKey,
  resolveManagedSessionRestoreCheckoutRoot,
  resolveManagedSessionRestoreHome,
} from "./managed-session-storage.ts";
import { hasRuntimeType } from "./parsing.ts";

const OWNED_RESTORE_SNAPSHOT_FAMILIES_TO_KEEP = 2;
const OWNED_RESTORE_SNAPSHOT_MAX_RECORDS = 256;
const OWNED_RESTORE_SNAPSHOT_RECORD_MAX_BYTES = 16 * 1_024;
const OWNED_RESTORE_SNAPSHOT_MANIFEST_PREFIX = ".pi-agent-browser-owned-snapshots-v2";
const OWNED_RESTORE_SNAPSHOT_LINEAGE_DIRECTORY = ".checkout-lineage-v1";
const OWNED_RESTORE_SNAPSHOT_TEMP_MAX_AGE_MS = 30_000;
const OWNED_RESTORE_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

async function pathExistsOrIsUnreadable(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error: unknown) {
    return errorCode(error) !== "ENOENT";
  }
}

async function validateOwnedSnapshotPath(options: {
  home: string;
  namespace?: string;
  path: string;
  restoreKey: string;
}): Promise<string | undefined> {
  if (!isAbsolute(options.path)) return undefined;
  let path: string;
  try {
    path = await realpath(options.path);
  } catch {
    return undefined;
  }
  const directory = getManagedRestoreSessionsDirectory(options.home, options.namespace);
  const name = basename(path);
  if (dirname(path) !== directory || !name.startsWith(`${options.restoreKey}-`)) return undefined;
  if (!/\.json(?:\.enc)?$/.test(name)) return undefined;
  try {
    const entry = await lstat(path);
    return !entry.isSymbolicLink() && entry.isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}

function getManifestDirectory(directory: string, restoreKey: string): string {
  return join(directory, `${OWNED_RESTORE_SNAPSHOT_MANIFEST_PREFIX}-${restoreKey}`);
}

async function ensureManifestDirectory(path: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== "win32")
    return (
      (await ensureOwnerOnlyDirectory(path, platform)) && !(await directoryContainsSymlink(path))
    );
  try {
    await mkdir(path, { recursive: true });
    const entry = await lstat(path);
    return (
      !entry.isSymbolicLink() && entry.isDirectory() && !(await directoryContainsSymlink(path))
    );
  } catch {
    return false;
  }
}

async function getCheckoutLineageHash(
  cwd: string,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const checkoutRoot = await resolveManagedSessionRestoreCheckoutRoot(cwd, platform);
  if (!checkoutRoot) return undefined;
  const normalizedRoot = platform === "win32" ? checkoutRoot.toLowerCase() : checkoutRoot;
  return createHash("sha256")
    .update(`managed-snapshot-lineage-v1:${platform}:${normalizedRoot}`)
    .digest("hex");
}

async function isOwnerOnlyLineageDirectory(
  entry: Stats,
  lineageDirectory: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (
    entry.isSymbolicLink() ||
    !entry.isDirectory() ||
    (await directoryContainsSymlink(lineageDirectory))
  )
    return false;
  if (platform === "win32") return true;
  const uid = hasRuntimeType(process.getuid, "function") ? process.getuid() : undefined;
  return uid !== undefined && entry.uid === uid && (entry.mode & 0o077) === 0;
}

async function manifestHasLineage(
  directory: string,
  lineage: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const lineageDirectory = join(directory, OWNED_RESTORE_SNAPSHOT_LINEAGE_DIRECTORY);
  try {
    const directoryEntry = await lstat(lineageDirectory);
    if (!(await isOwnerOnlyLineageDirectory(directoryEntry, lineageDirectory, platform)))
      return false;
    const entry = await lstat(join(lineageDirectory, lineage));
    if (entry.isSymbolicLink() || !entry.isFile() || entry.size !== 0) return false;
    return platform === "win32" || (entry.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

async function ensureManifestLineage(
  directory: string,
  lineage: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const lineageDirectory = join(directory, OWNED_RESTORE_SNAPSHOT_LINEAGE_DIRECTORY);
  if (!(await ensureManifestDirectory(lineageDirectory, platform))) return false;
  const path = join(lineageDirectory, lineage);
  try {
    await writeFile(path, "", { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (platform !== "win32") await chmod(path, 0o600);
  } catch (error: unknown) {
    if (errorCode(error) !== "EEXIST") return false;
  }
  return manifestHasLineage(directory, lineage, platform);
}

async function removeManifestLineages(directory: string, platform: NodeJS.Platform): Promise<void> {
  const lineageDirectory = join(directory, OWNED_RESTORE_SNAPSHOT_LINEAGE_DIRECTORY);
  try {
    if (!(await ensureManifestDirectory(lineageDirectory, platform))) return;
    for (const entry of await readdir(lineageDirectory, { withFileTypes: true })) {
      if (entry.isFile() && /^[a-f\d]{64}$/.test(entry.name))
        await unlink(join(lineageDirectory, entry.name));
    }
    await rmdir(lineageDirectory);
  } catch {}
}

function getRecordPath(directory: string, snapshotPath: string): string {
  const digest = createHash("sha256").update(snapshotPath).digest("hex");
  return join(directory, `${digest}.json`);
}

async function unlinkQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {}
}

type ExistingRecordState = "current" | "rejected" | "replace";

async function inspectExistingRecord(
  path: string,
  snapshotPath: string,
  platform: NodeJS.Platform,
): Promise<ExistingRecordState> {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink() || !entry.isFile()) return "rejected";
    if (
      entry.size <= OWNED_RESTORE_SNAPSHOT_RECORD_MAX_BYTES &&
      parseJsonValue(await readFile(path, "utf8")) === snapshotPath
    )
      return platform !== "win32" && (entry.mode & 0o077) !== 0 ? "rejected" : "current";
    await unlink(path);
    return "replace";
  } catch (error: unknown) {
    if (errorCode(error) !== "ENOENT" && !(error instanceof SyntaxError)) return "rejected";
    await unlinkQuietly(path);
    return "replace";
  }
}

async function isCurrentRecordFile(
  path: string,
  snapshotPath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const entry = await lstat(path);
    return (
      !entry.isSymbolicLink() &&
      entry.isFile() &&
      entry.size <= OWNED_RESTORE_SNAPSHOT_RECORD_MAX_BYTES &&
      (platform === "win32" || (entry.mode & 0o077) === 0) &&
      parseJsonValue(await readFile(path, "utf8")) === snapshotPath
    );
  } catch {
    return false;
  }
}

async function replaceRecordFile(
  directory: string,
  path: string,
  snapshotPath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const temporaryPath = join(directory, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temporaryPath, JSON.stringify(snapshotPath), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporaryPath, path);
    if (platform !== "win32") await chmod(path, 0o600);
    return true;
  } catch {
    return await isCurrentRecordFile(path, snapshotPath, platform);
  } finally {
    await unlinkQuietly(temporaryPath);
  }
}

async function writeRecord(
  directory: string,
  snapshotPath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (Buffer.byteLength(JSON.stringify(snapshotPath)) > OWNED_RESTORE_SNAPSHOT_RECORD_MAX_BYTES)
    return false;
  const path = getRecordPath(directory, snapshotPath);
  const existing = await inspectExistingRecord(path, snapshotPath, platform);
  if (existing !== "replace") return existing === "current";
  return replaceRecordFile(directory, path, snapshotPath, platform);
}

interface RecordReadOptions {
  home: string;
  namespace?: string;
  path: string;
  platform: NodeJS.Platform;
  restoreKey: string;
}

async function readRecordedSnapshotPath(options: RecordReadOptions): Promise<string | undefined> {
  const entry = await lstat(options.path);
  if (
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    entry.size > OWNED_RESTORE_SNAPSHOT_RECORD_MAX_BYTES
  )
    return undefined;
  if (options.platform !== "win32" && (entry.mode & 0o077) !== 0) return undefined;
  const parsed = parseJsonValue(await readFile(options.path, "utf8"));
  return hasRuntimeType(parsed, "string") && isAbsolute(parsed) ? parsed : undefined;
}

async function readRecord(options: RecordReadOptions): Promise<string | undefined> {
  try {
    const recordedPath = await readRecordedSnapshotPath(options);
    if (!recordedPath) return undefined;
    const snapshotPath = await validateOwnedSnapshotPath({
      home: options.home,
      namespace: options.namespace,
      path: recordedPath,
      restoreKey: options.restoreKey,
    });
    return snapshotPath && getRecordPath(dirname(options.path), snapshotPath) === options.path
      ? snapshotPath
      : undefined;
  } catch {
    return undefined;
  }
}

interface OwnedSnapshot {
  mtimeMs: number;
  path: string;
  recordPath: string;
}

type SnapshotRemoval = "removed" | "vanished" | "kept";

async function removeUnchangedSnapshot(snapshot: OwnedSnapshot): Promise<SnapshotRemoval> {
  try {
    const current = await lstat(snapshot.path);
    if (current.isSymbolicLink() || !current.isFile() || current.mtimeMs !== snapshot.mtimeMs)
      return "kept";
    await unlink(snapshot.path);
    await unlinkQuietly(snapshot.recordPath);
    return "removed";
  } catch (error: unknown) {
    if (errorCode(error) !== "ENOENT") return "kept";
    await unlinkQuietly(snapshot.recordPath);
    return "vanished";
  }
}

interface ExpiredRestoreKeyPruneOptions {
  directory: string;
  home: string;
  namespace?: string;
  lineage: string;
  platform: NodeJS.Platform;
  protectedRestoreKey: string;
  staleBefore: number;
}

function otherRestoreKeyOf(entry: Dirent, protectedRestoreKey: string): string | undefined {
  const prefix = `${OWNED_RESTORE_SNAPSHOT_MANIFEST_PREFIX}-`;
  if (!entry.isDirectory() || !entry.name.startsWith(prefix)) return undefined;
  const restoreKey = entry.name.slice(prefix.length);
  if (!isManagedSessionRestoreKey(restoreKey) || restoreKey === protectedRestoreKey)
    return undefined;
  return restoreKey;
}

async function removeEmptyManifest(
  manifestDirectory: string,
  platform: NodeJS.Platform,
): Promise<void> {
  try {
    const remainingRecords = (await readdir(manifestDirectory)).filter((name) =>
      /^[a-f\d]{64}\.json$/.test(name),
    );
    if (remainingRecords.length === 0) await removeManifestLineages(manifestDirectory, platform);
    if ((await readdir(manifestDirectory)).length === 0) await rmdir(manifestDirectory);
  } catch {}
}

async function removeStaleSnapshots(
  snapshots: readonly OwnedSnapshot[],
  staleBefore: number,
): Promise<number> {
  let removed = 0;
  for (const snapshot of snapshots) {
    if (snapshot.mtimeMs >= staleBefore) continue;
    if ((await removeUnchangedSnapshot(snapshot)) === "removed") removed += 1;
  }
  return removed;
}

async function pruneExpiredRestoreKeyEntry(
  entry: Dirent,
  options: ExpiredRestoreKeyPruneOptions,
): Promise<number> {
  const restoreKey = otherRestoreKeyOf(entry, options.protectedRestoreKey);
  if (!restoreKey) return 0;
  const manifestDirectory = join(options.directory, entry.name);
  if (!(await ensureManifestDirectory(manifestDirectory, options.platform))) return 0;
  if (!(await manifestHasLineage(manifestDirectory, options.lineage, options.platform))) return 0;
  let snapshots: OwnedSnapshot[];
  try {
    snapshots = await scanOwnedSnapshots({
      home: options.home,
      manifestDirectory,
      namespace: options.namespace,
      platform: options.platform,
      restoreKey,
    });
  } catch {
    return 0;
  }
  const removed = await removeStaleSnapshots(snapshots, options.staleBefore);
  await removeEmptyManifest(manifestDirectory, options.platform);
  return removed;
}

async function pruneExpiredOtherRestoreKeys(
  options: ExpiredRestoreKeyPruneOptions,
): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(options.directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) removed += await pruneExpiredRestoreKeyEntry(entry, options);
  return removed;
}

interface OwnedSnapshotScanOptions {
  home: string;
  manifestDirectory: string;
  namespace?: string;
  platform: NodeJS.Platform;
  restoreKey: string;
}

async function removeStaleTemporarySnapshot(temporaryPath: string): Promise<void> {
  try {
    if (Date.now() - (await lstat(temporaryPath)).mtimeMs > OWNED_RESTORE_SNAPSHOT_TEMP_MAX_AGE_MS)
      await unlink(temporaryPath);
  } catch {}
}

async function readOwnedSnapshot(
  options: OwnedSnapshotScanOptions,
  recordPath: string,
): Promise<OwnedSnapshot | undefined> {
  const path = await readRecord({ ...options, path: recordPath });
  if (!path) {
    await unlinkQuietly(recordPath);
    return undefined;
  }
  try {
    return { mtimeMs: (await lstat(path)).mtimeMs, path, recordPath };
  } catch {
    await unlinkQuietly(recordPath);
    return undefined;
  }
}

async function scanOwnedSnapshots(options: OwnedSnapshotScanOptions): Promise<OwnedSnapshot[]> {
  const snapshots: OwnedSnapshot[] = [];
  for (const entry of await readdir(options.manifestDirectory, { withFileTypes: true })) {
    const entryPath = join(options.manifestDirectory, entry.name);
    if (entry.isFile() && entry.name.startsWith(".tmp-")) {
      await removeStaleTemporarySnapshot(entryPath);
      continue;
    }
    if (!entry.isFile() || !/^[a-f\d]{64}\.json$/.test(entry.name)) continue;
    const snapshot = await readOwnedSnapshot(options, entryPath);
    if (snapshot) snapshots.push(snapshot);
  }
  return snapshots.sort(
    (left, right) => right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path),
  );
}

async function resolveOwnedRestoreKey(
  cwd: string,
  restoreKey: string | null | undefined,
): Promise<string | undefined> {
  if (restoreKey === undefined)
    return (await hasManagedSessionRestoreProjectIdentity(cwd))
      ? createManagedSessionRestoreKey(cwd)
      : undefined;
  return isManagedSessionRestoreKey(restoreKey) ? restoreKey : undefined;
}

interface OwnedManifestScope {
  home: string;
  manifestDirectory: string;
  namespace?: string;
  platform: NodeJS.Platform;
  restoreKey: string;
}

async function recordOwnedStatePath(
  statePath: string | undefined,
  scope: OwnedManifestScope,
): Promise<boolean> {
  if (!statePath) return true;
  const ownedPath = await validateOwnedSnapshotPath({
    home: scope.home,
    namespace: scope.namespace,
    path: statePath,
    restoreKey: scope.restoreKey,
  });
  return !ownedPath || writeRecord(scope.manifestDirectory, ownedPath, scope.platform);
}

function isPruneCandidate(snapshot: OwnedSnapshot, index: number, staleBefore: number): boolean {
  return (
    index >= OWNED_RESTORE_SNAPSHOT_MAX_RECORDS ||
    (index >= OWNED_RESTORE_SNAPSHOT_FAMILIES_TO_KEEP && snapshot.mtimeMs < staleBefore)
  );
}

async function removePruneCandidates(
  candidates: readonly OwnedSnapshot[],
): Promise<{ changed: boolean; removed: number }> {
  let removed = 0;
  let changed = false;
  for (const snapshot of candidates) {
    const removal = await removeUnchangedSnapshot(snapshot);
    if (removal === "removed") removed += 1;
    if (removal !== "kept") changed = true;
  }
  return { changed, removed };
}

async function pruneOwnedManifestSnapshots(
  scope: OwnedManifestScope,
  staleBefore: number,
): Promise<number> {
  let removed = 0;
  for (let pass = 0; pass <= OWNED_RESTORE_SNAPSHOT_MAX_RECORDS; pass += 1) {
    const candidates = (await scanOwnedSnapshots(scope)).filter((snapshot, index) =>
      isPruneCandidate(snapshot, index, staleBefore),
    );
    if (candidates.length === 0) break;
    const outcome = await removePruneCandidates(candidates);
    removed += outcome.removed;
    if (!outcome.changed) break;
  }
  return removed;
}

export async function pruneOwnedManagedSessionRestoreSnapshots(options: {
  cwd: string;
  namespace?: string;
  parentEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  restoreKey?: string | null;
  statePath?: string;
}): Promise<number> {
  const parentEnv = options.parentEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const restoreKey = await resolveOwnedRestoreKey(options.cwd, options.restoreKey);
  if (!restoreKey) return 0;
  const home = await resolveManagedSessionRestoreHome(parentEnv, platform);
  if (!home) return 0;
  const directory = getManagedRestoreSessionsDirectory(home, options.namespace);
  const manifestDirectory = getManifestDirectory(directory, restoreKey);
  const hasCurrentManifest = await pathExistsOrIsUnreadable(manifestDirectory);
  if (!(await ensureManagedSessionRestoreStorageIsSecure(parentEnv, platform, options.namespace)))
    return 0;
  const tracksManifest = Boolean(options.statePath) || hasCurrentManifest;
  if (tracksManifest && !(await ensureManifestDirectory(manifestDirectory, platform))) return 0;
  const lineage = await getCheckoutLineageHash(options.cwd, platform);
  if (
    tracksManifest &&
    (!lineage || !(await ensureManifestLineage(manifestDirectory, lineage, platform)))
  )
    return 0;
  const scope: OwnedManifestScope = {
    home,
    manifestDirectory,
    namespace: options.namespace,
    platform,
    restoreKey,
  };
  if (!(await recordOwnedStatePath(options.statePath, scope))) return 0;
  const staleBefore = Date.now() - OWNED_RESTORE_SNAPSHOT_MAX_AGE_MS;
  const removed = tracksManifest ? await pruneOwnedManifestSnapshots(scope, staleBefore) : 0;
  if (!lineage) return removed;
  return (
    removed +
    (await pruneExpiredOtherRestoreKeys({
      directory,
      home,
      lineage,
      namespace: options.namespace,
      platform,
      protectedRestoreKey: restoreKey,
      staleBefore,
    }))
  );
}
