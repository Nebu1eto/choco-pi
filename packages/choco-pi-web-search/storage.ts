import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import {
  arr,
  compile,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtractedContent } from "./extract.ts";
import type { SearchResult } from "./search-types.ts";
import type { SummaryMeta } from "./summary-review.ts";
import {
  searchProviderFamilies,
  type SearchAttemptDiagnostic,
  type SearchBilling,
  type SearchErrorKind,
  type SearchReference,
} from "./index.ts";
import { SearchErrorKindSchema } from "./src/schema.ts";
import { getWebSearchConfigDir } from "./utils.ts";

const CACHE_TTL_MS = 60 * 60 * 1000;
const FETCH_CACHE_DIR = "web-search-cache";
const FETCH_CACHE_VERSION = 1;
const CACHE_KEY_PATTERN = /^[A-Za-z0-9_-]+\.json$/;
const CACHE_TMP_PATTERN = /^[A-Za-z0-9_-]+\.json\.\d+\.\d+(?:\.[a-f0-9]{32})?\.tmp$/;
const CACHE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_METADATA_TEXT = 8192;
const DEFAULT_CACHE_LIMITS = { maxEntries: 128, maxBytes: 128 * 1024 * 1024 };
const O_DIRECTORY = process.platform === "win32" ? 0 : (constants.O_DIRECTORY ?? 0);
const O_NOFOLLOW = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);

interface FetchCacheLimits {
  maxEntries: number;
  maxBytes: number;
}

interface CacheFile {
  name: string;
  size: number;
  mtimeMs: number;
  dev: number;
  ino: number;
}

interface OpenedRegularFile {
  fd: number;
  info: Stats;
}

export interface QueryResultData {
  query: string;
  answer: string;
  results: SearchResult[];
  error: string | null;
  provider?: string;
  backend?: string;
  adapterId?: string;
  transport?: string;
  billing?: SearchBilling;
  warnings?: string[];
  attempts?: readonly SearchAttemptDiagnostic[];
  providerErrors?: Array<{ provider: string; error: string; kind?: SearchErrorKind }>;
  references?: SearchReference[];
}

interface FetchCacheRef {
  version: typeof FETCH_CACHE_VERSION;
  key: string;
  storedAt: number;
}

interface StoredFetchUrlMetadata {
  url: string;
  title: string;
  error: string | null;
  contentLength: number;
  mimeType?: string;
  status?: number;
}

export interface StoredSearchData {
  id: string;
  type: "search" | "fetch" | "research";
  timestamp: number;
  queries?: QueryResultData[];
  summary?: string;
  summaryMeta?: SummaryMeta;
  urls?: ExtractedContent[];
  artifact?: unknown;
  fetchCache?: FetchCacheRef;
  urlMetadata?: StoredFetchUrlMetadata[];
  fetchCacheError?: string;
}

const storedResults = new Map<string, StoredSearchData>();

export type ResultsResetReason =
  | "session_start"
  | "session_tree"
  | "shutdown"
  | "delete"
  | "unknown";
export type DiskLookupStatus = "hit" | "miss" | "expired";

let lastResetReason: ResultsResetReason = "unknown";
let cacheGeneration = 0;

function recordReset(reason: ResultsResetReason, dropped: number): void {
  cacheGeneration++;
  lastResetReason = reason;
  if (dropped > 0) {
    console.error(`[pi-web-access] stored results reset by ${reason}; dropped ${dropped} id(s)`);
  }
}

export function getLastResetReason(): ResultsResetReason {
  return lastResetReason;
}

export function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function getFetchCacheDir(): string {
  return join(getWebSearchConfigDir(), FETCH_CACHE_DIR);
}

function fetchCachePath(key: string): string | null {
  if (!CACHE_KEY_PATTERN.test(key)) return null;
  return join(getFetchCacheDir(), key);
}

function cacheKeyForId(id: string): string {
  if (!CACHE_ID_PATTERN.test(id)) {
    throw new Error(`Invalid fetched content cache id: ${id}`);
  }
  return `${id}.json`;
}

function truncateMetadataText(value: string | undefined): string {
  if (!value) return "";
  return value.length > MAX_METADATA_TEXT ? `${value.slice(0, MAX_METADATA_TEXT)}...` : value;
}

function metadataForUrls(urls: ExtractedContent[]): StoredFetchUrlMetadata[] {
  return urls.map((url) => {
    const metadata: StoredFetchUrlMetadata = {
      url: truncateMetadataText(url.url),
      title: truncateMetadataText(url.title),
      error: url.error ? truncateMetadataText(url.error) : null,
      contentLength: url.content.length,
    };
    if (url.mimeType) metadata.mimeType = truncateMetadataText(url.mimeType);
    if (url.status !== undefined) metadata.status = url.status;
    return metadata;
  });
}

const SearchBillingSchema = oneOf(["subscription", "api", "free", "unknown"] as const);
const OpenObjectSchema = obj({}, { open: true });
const FetchCacheRefSchema = obj(
  {
    version: lit(FETCH_CACHE_VERSION),
    key: str({ pattern: CACHE_KEY_PATTERN.source }),
    storedAt: num(),
  },
  { open: true },
);
const StoredFetchUrlMetadataSchema = obj(
  {
    url: str(),
    title: str(),
    error: nullable(str()),
    contentLength: num({ minimum: 0 }),
    mimeType: opt(str()),
    status: opt(num()),
  },
  { open: true },
);
const InlineFetchedUrlSchema = obj(
  {
    url: str(),
    title: str(),
    content: str(),
    error: nullable(str()),
    thumbnail: opt(obj({ data: str(), mimeType: str() }, { open: true })),
    mimeType: opt(str()),
    status: opt(num()),
  },
  { open: true },
);
const isString = compile(str()).check;
const isFetchCacheRef = compile(FetchCacheRefSchema).check;
const isStoredFetchUrlMetadataList = compile(arr(StoredFetchUrlMetadataSchema)).check;
const isInlineFetchedUrlList = compile(arr(InlineFetchedUrlSchema)).check;

interface InodeIdentity {
  dev: number;
  ino: number;
}

function isSameInode(current: InodeIdentity, expected: InodeIdentity): boolean {
  return current.dev === expected.dev && current.ino === expected.ino;
}

function cacheFileFromStats(name: string, info: Stats): CacheFile {
  return { name, size: info.size, mtimeMs: info.mtimeMs, dev: info.dev, ino: info.ino };
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {}
}

function isInlineFetchData(
  data: StoredSearchData,
): data is StoredSearchData & { urls: ExtractedContent[] } {
  return data.type === "fetch" && Array.isArray(data.urls) && isInlineFetchedUrlList(data.urls);
}

function cacheLimits(limits?: Partial<FetchCacheLimits>): FetchCacheLimits {
  const resolved = {
    maxEntries: limits?.maxEntries ?? DEFAULT_CACHE_LIMITS.maxEntries,
    maxBytes: limits?.maxBytes ?? DEFAULT_CACHE_LIMITS.maxBytes,
  };
  if (
    !Number.isFinite(resolved.maxEntries) ||
    !Number.isInteger(resolved.maxEntries) ||
    resolved.maxEntries <= 0 ||
    !Number.isFinite(resolved.maxBytes) ||
    !Number.isInteger(resolved.maxBytes) ||
    resolved.maxBytes <= 0
  ) {
    throw new Error("Fetched content cache limits must be finite positive integers");
  }
  return resolved;
}

function enforceDirectoryMode(fd: number): void {
  try {
    fchmodSync(fd, 0o700);
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
}

function enforceFileMode(fd: number): void {
  try {
    fchmodSync(fd, 0o600);
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
}

function errorCode(cause: unknown): string | undefined {
  return cause instanceof Error && "code" in cause && isString(cause.code) ? cause.code : undefined;
}

function safeFetchCacheDir(create: true): string;
function safeFetchCacheDir(create: false): string | null;
function safeFetchCacheDir(create: boolean): string | null {
  const dir = getFetchCacheDir();
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const before = lstatCacheDir(dir, create);
  if (!before) return null;
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw new Error("Fetched content cache path is not a safe directory");
  }
  if (process.platform !== "win32") secureCacheDirHandle(dir, before);
  const after = lstatSync(dir);
  if (after.isSymbolicLink() || !after.isDirectory() || !isSameInode(after, before)) {
    throw new Error("Fetched content cache directory changed while securing it");
  }
  return dir;
}

function lstatCacheDir(dir: string, create: boolean): Stats | null {
  try {
    return lstatSync(dir);
  } catch (cause) {
    if (!create && errorCode(cause) === "ENOENT") return null;
    throw cause;
  }
}

function secureCacheDirHandle(dir: string, before: Stats): void {
  const fd = openSync(dir, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || !isSameInode(opened, before)) {
      throw new Error("Fetched content cache directory changed while opening");
    }
    enforceDirectoryMode(fd);
  } catch (cause) {
    closeQuietly(fd);
    throw cause;
  }
  closeSync(fd);
}

function openRegularFile(path: string): OpenedRegularFile {
  const before = lstatSync(path);
  if (before.isSymbolicLink() || !before.isFile())
    throw new Error("Fetched content cache entry is not a regular file");
  const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !isSameInode(info, before)) {
      throw new Error("Fetched content cache entry changed while opening");
    }
    return { fd, info };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

type CacheUnlinkResult = "removed" | "missing" | "changed" | "error";

function unlinkCacheFile(dir: string, file: CacheFile): CacheUnlinkResult {
  try {
    const root = lstatSync(dir);
    if (root.isSymbolicLink() || !root.isDirectory()) return "changed";
    const path = join(dir, file.name);
    let current: Stats;
    try {
      current = lstatSync(path);
    } catch (err) {
      return errorCode(err) === "ENOENT" ? "missing" : "error";
    }
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      current.dev !== file.dev ||
      current.ino !== file.ino
    )
      return "changed";
    try {
      unlinkSync(path);
      return "removed";
    } catch (err) {
      return errorCode(err) === "ENOENT" ? "missing" : "error";
    }
  } catch {
    return "error";
  }
}

interface CacheReservation {
  key: string;
  bytes: number;
}

interface CacheUsage {
  entries: number;
  bytes: number;
}

type CacheListing =
  | { status: "listed"; dir: string; entries: string[] }
  | { status: "absent" }
  | { status: "failed" };

function pruneFetchCache(
  now: number,
  limits: FetchCacheLimits,
  preferredKey?: string,
  reservation?: CacheReservation,
): boolean {
  const listing = listCacheDirectory();
  if (listing.status !== "listed") return listing.status === "absent";
  const files = collectLiveCacheFiles(listing.dir, listing.entries, now);
  if (!files) return false;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  return evictOldestCacheFiles(listing.dir, files, limits, preferredKey, reservation);
}

function listCacheDirectory(): CacheListing {
  let dir: string | null;
  try {
    dir = safeFetchCacheDir(false);
  } catch {
    return { status: "failed" };
  }
  if (!dir) return { status: "absent" };
  try {
    return { status: "listed", dir, entries: readdirSync(dir) };
  } catch {
    return { status: "failed" };
  }
}

function isUnlinked(result: CacheUnlinkResult): boolean {
  return result === "removed" || result === "missing";
}

function collectLiveCacheFiles(dir: string, entries: string[], now: number): CacheFile[] | null {
  const files: CacheFile[] = [];
  for (const entry of entries) {
    if (!CACHE_KEY_PATTERN.test(entry) && !CACHE_TMP_PATTERN.test(entry)) continue;
    const file = statCacheEntry(dir, entry);
    if (!file) continue;
    if (now - file.mtimeMs >= CACHE_TTL_MS) {
      if (!isUnlinked(unlinkCacheFile(dir, file))) return null;
      continue;
    }
    if (CACHE_KEY_PATTERN.test(entry)) files.push(file);
  }
  return files;
}

function statCacheEntry(dir: string, entry: string): CacheFile | null {
  let opened: OpenedRegularFile;
  try {
    opened = openRegularFile(join(dir, entry));
  } catch {
    return null;
  }
  try {
    enforceFileMode(opened.fd);
  } catch {
    closeSync(opened.fd);
    return null;
  }
  closeSync(opened.fd);
  return cacheFileFromStats(entry, opened.info);
}

function projectedCacheUsage(files: CacheFile[], reservation?: CacheReservation): CacheUsage {
  const storedBytes = files.reduce((total, file) => total + file.size, 0);
  if (!reservation) return { entries: files.length, bytes: storedBytes };
  const replaced = files.find((file) => file.name === reservation.key);
  return {
    entries: files.length + (replaced ? 0 : 1),
    bytes: storedBytes + reservation.bytes - (replaced?.size ?? 0),
  };
}

function isWithinCacheLimits(usage: CacheUsage, limits: FetchCacheLimits): boolean {
  return usage.entries <= limits.maxEntries && usage.bytes <= limits.maxBytes;
}

function evictOldestCacheFiles(
  dir: string,
  files: CacheFile[],
  limits: FetchCacheLimits,
  preferredKey?: string,
  reservation?: CacheReservation,
): boolean {
  const attempted = new Set<string>();
  let usage = projectedCacheUsage(files, reservation);
  while (!isWithinCacheLimits(usage, limits)) {
    const index = files.findIndex(
      (file) => file.name !== preferredKey && !attempted.has(file.name),
    );
    if (index < 0) break;
    const file = files[index];
    attempted.add(file.name);
    if (isUnlinked(unlinkCacheFile(dir, file))) files.splice(index, 1);
    usage = projectedCacheUsage(files, reservation);
  }
  return isWithinCacheLimits(usage, limits);
}

function writeFetchCache(data: StoredSearchData & { urls: ExtractedContent[] }): FetchCacheRef {
  const limits = DEFAULT_CACHE_LIMITS;
  const serialized = JSON.stringify(data);
  const size = Buffer.byteLength(serialized);
  if (size > limits.maxBytes)
    throw new Error(`Fetched content cache entry exceeds ${limits.maxBytes} bytes`);

  const dir = safeFetchCacheDir(true);
  const key = cacheKeyForId(data.id);
  if (!pruneFetchCache(Date.now(), limits, key, { key, bytes: size })) {
    throw new Error("Fetched content cache could not reserve space for a new entry");
  }
  const finalPath = join(dir, key);
  const tmpName = `${key}.${process.pid}.${Date.now()}.${randomBytes(16).toString("hex")}.tmp`;
  const tmpPath = join(dir, tmpName);
  let fd: number | null = null;
  let tmpFile: CacheFile | null = null;
  let renamed = false;
  try {
    fd = openSync(
      tmpPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW,
      0o600,
    );
    const tmpInfo = fstatSync(fd);
    tmpFile = cacheFileFromStats(tmpName, tmpInfo);
    enforceFileMode(fd);
    writeFileSync(fd, serialized, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    safeFetchCacheDir(false);
    renameSync(tmpPath, finalPath);
    renamed = true;
    const written = lstatSync(finalPath);
    if (!written.isFile() || !isSameInode(written, tmpFile)) {
      throw new Error("Fetched content cache entry changed after writing");
    }
    if (!pruneFetchCache(Date.now(), limits, key)) {
      throw new Error("Fetched content cache could not meet its limits after writing");
    }
  } catch (err) {
    if (fd !== null)
      try {
        closeSync(fd);
      } catch {}
    if (tmpFile) unlinkCacheFile(dir, { ...tmpFile, name: renamed ? key : tmpName });
    throw err;
  }
  return { version: FETCH_CACHE_VERSION, key, storedAt: Date.now() };
}

function cacheWriteError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return `Failed to write fetched content cache: ${message}`;
}

function createFetchSessionData(
  data: StoredSearchData & { urls: ExtractedContent[] },
  ref: FetchCacheRef | null,
  cacheError?: string,
): StoredSearchData {
  const sessionData: StoredSearchData = {
    id: data.id,
    type: "fetch",
    timestamp: data.timestamp,
    urlMetadata: metadataForUrls(data.urls),
  };
  if (ref) sessionData.fetchCache = ref;
  if (cacheError) sessionData.fetchCacheError = truncateMetadataText(cacheError);
  return sessionData;
}

function fetchUrlMetadata(data: StoredSearchData): StoredFetchUrlMetadata[] {
  if (data.urlMetadata) return data.urlMetadata;
  return isInlineFetchData(data) ? metadataForUrls(data.urls) : [];
}

function unavailableFetchData(data: StoredSearchData, reason: string): StoredSearchData {
  return {
    ...data,
    urls: fetchUrlMetadata(data).map((meta) => {
      const url: ExtractedContent = {
        url: meta.url,
        title: meta.title,
        content: "",
        error: reason,
      };
      if (meta.mimeType) url.mimeType = meta.mimeType;
      if (meta.status !== undefined) url.status = meta.status;
      return url;
    }),
  };
}

const CACHE_MISSING_OR_EXPIRED = "Cached fetched content is missing or expired";

type InlineFetchData = StoredSearchData & { urls: ExtractedContent[] };

function readCachedFetchData(data: StoredSearchData, now = Date.now()): StoredSearchData {
  if (data.type !== "fetch") return data;
  if (now - data.timestamp >= CACHE_TTL_MS) {
    return unavailableFetchData(data, CACHE_MISSING_OR_EXPIRED);
  }
  if (isInlineFetchData(data)) return data;
  if (!data.fetchCache) {
    return unavailableFetchData(
      data,
      data.fetchCacheError ?? "Cached fetched content is unavailable",
    );
  }
  return readFetchCacheEntry(data, data.fetchCache);
}

function readFetchCacheEntry(data: StoredSearchData, ref: FetchCacheRef): StoredSearchData {
  const path = fetchCachePath(ref.key);
  if (!path) return unavailableFetchData(data, CACHE_MISSING_OR_EXPIRED);
  try {
    if (!safeFetchCacheDir(false)) return unavailableFetchData(data, CACHE_MISSING_OR_EXPIRED);
    const parsed: unknown = JSON.parse(readCacheFileText(path));
    if (!isCachedFetchEntry(parsed, data.id)) {
      return unavailableFetchData(data, "Cached fetched content is invalid");
    }
    return { ...parsed, fetchCache: ref, urlMetadata: data.urlMetadata };
  } catch (cause) {
    return unavailableFetchData(data, cacheReadFailureReason(cause));
  }
}

function readCacheFileText(path: string): string {
  const opened = openRegularFile(path);
  try {
    enforceFileMode(opened.fd);
    return readFileSync(opened.fd, "utf8");
  } finally {
    closeQuietly(opened.fd);
  }
}

function isCachedFetchEntry<Value>(value: Value, id: string): value is Value & InlineFetchData {
  return (
    isValidStoredData(value) &&
    value.type === "fetch" &&
    value.id === id &&
    isInlineFetchData(value)
  );
}

function cacheReadFailureReason(cause: unknown): string {
  if (errorCode(cause) === "ENOENT") return CACHE_MISSING_OR_EXPIRED;
  const message = cause instanceof Error ? cause.message : String(cause);
  return `Cached fetched content could not be read: ${message}`;
}

export function pruneExpiredFetchCache(
  now = Date.now(),
  requestedLimits?: Partial<FetchCacheLimits>,
): void {
  const limits = cacheLimits(requestedLimits);
  try {
    pruneFetchCache(now, limits);
  } catch {}
}

export function storeResult(id: string, data: StoredSearchData): void {
  storedResults.set(id, data);
}

export function storeFetchedContentResult(
  id: string,
  data: StoredSearchData & { type: "fetch"; urls: ExtractedContent[] },
): StoredSearchData {
  let ref: FetchCacheRef | null = null;
  let cacheError: string | undefined;
  try {
    ref = writeFetchCache(data);
  } catch (err) {
    cacheError = cacheWriteError(err);
  }
  storedResults.set(
    id,
    ref
      ? { ...data, fetchCache: ref, urlMetadata: metadataForUrls(data.urls) }
      : { ...data, fetchCacheError: cacheError },
  );
  return createFetchSessionData(data, ref, cacheError);
}

export function getResult(id: string): StoredSearchData | null {
  const data = storedResults.get(id);
  if (!data) return null;
  const loaded = readCachedFetchData(data);
  if (loaded !== data) storedResults.set(id, loaded);
  return loaded;
}

type DiskLookup =
  | { status: "hit"; data: StoredSearchData & { urls: ExtractedContent[] } }
  | { status: "miss" | "expired" };

async function readFetchCacheFromDisk(id: string, now: number): Promise<DiskLookup> {
  if (!CACHE_ID_PATTERN.test(id)) return { status: "miss" };
  const dir = getFetchCacheDir();
  const path = join(dir, cacheKeyForId(id));
  let handle: FileHandle | null = null;
  try {
    const before = await lstatCacheEntry(dir, path);
    if (!before) return { status: "miss" };
    handle = await open(path, constants.O_RDONLY | O_NOFOLLOW);
    return await lookupOpenedCacheEntry(handle, before, id, now);
  } catch {
    return { status: "miss" };
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

async function lstatCacheEntry(dir: string, path: string): Promise<Stats | null> {
  const dirInfo = await lstat(dir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null;
  const before = await lstat(path);
  if (before.isSymbolicLink() || !before.isFile()) return null;
  return before;
}

async function lookupOpenedCacheEntry(
  handle: FileHandle,
  before: Stats,
  id: string,
  now: number,
): Promise<DiskLookup> {
  const info = await handle.stat();
  if (!info.isFile() || !isSameInode(info, before)) return { status: "miss" };
  if (now - info.mtimeMs >= CACHE_TTL_MS) return { status: "expired" };
  const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
  if (!isCachedFetchEntry(parsed, id)) return { status: "miss" };
  if (now - parsed.timestamp >= CACHE_TTL_MS) return { status: "expired" };
  return {
    status: "hit",
    data: {
      ...parsed,
      fetchCache: { version: FETCH_CACHE_VERSION, key: cacheKeyForId(id), storedAt: info.mtimeMs },
      urlMetadata: metadataForUrls(parsed.urls),
    },
  };
}

export type StoredResultLookup =
  | { data: StoredSearchData; source: "memory" }
  | { data: StoredSearchData; source: "disk"; cached: boolean; message: string }
  | { data: null; reset: ResultsResetReason; disk: DiskLookupStatus; message: string };

export async function resolveStoredResult(id: string): Promise<StoredResultLookup> {
  const reset = lastResetReason;
  const memory = getResult(id);
  if (memory) return { data: memory, source: "memory" };
  const generation = cacheGeneration;
  const disk = await readFetchCacheFromDisk(id, Date.now());
  if (generation !== cacheGeneration) {
    if (disk.status === "hit") {
      return {
        data: disk.data,
        source: "disk",
        cached: false,
        message: `disk: hit (not cached: reset by ${lastResetReason} during read)`,
      };
    }
    return {
      data: null,
      reset: lastResetReason,
      disk: disk.status,
      message: `not in memory (reset by ${lastResetReason}); disk: ${disk.status}`,
    };
  }
  const raced = getResult(id);
  if (raced) return { data: raced, source: "memory" };
  if (disk.status === "hit") {
    storedResults.set(id, disk.data);
    return { data: disk.data, source: "disk", cached: true, message: "disk: hit" };
  }
  return {
    data: null,
    reset,
    disk: disk.status,
    message: `not in memory (reset by ${reset}); disk: ${disk.status}`,
  };
}

export function getAllResults(): StoredSearchData[] {
  return Array.from(storedResults.values());
}

export function deleteResult(id: string): boolean {
  const ref = storedResults.get(id)?.fetchCache;
  if (ref) removeCachedFetchFile(ref);
  const deleted = storedResults.delete(id);
  recordReset("delete", deleted ? 1 : 0);
  return deleted;
}

function removeCachedFetchFile(ref: FetchCacheRef): void {
  try {
    const dir = safeFetchCacheDir(false);
    const path = fetchCachePath(ref.key);
    if (!dir || !path) return;
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) return;
    unlinkCacheFile(dir, cacheFileFromStats(ref.key, info));
  } catch {}
}

export function clearResults(reason: ResultsResetReason = "unknown"): void {
  const dropped = storedResults.size;
  storedResults.clear();
  recordReset(reason, dropped);
}

const QueryResultDataSchema = obj(
  {
    query: str(),
    answer: str(),
    results: arr(obj({ title: str(), url: str(), snippet: str() }, { open: true })),
    error: nullable(str()),
    provider: opt(str()),
    backend: opt(str()),
    adapterId: opt(str()),
    transport: opt(str()),
    billing: opt(SearchBillingSchema),
    warnings: opt(arr(str())),
    attempts: opt(
      arr(
        obj(
          {
            adapterId: str(),
            family: oneOf(searchProviderFamilies),
            transport: str(),
            outcome: oneOf([
              "success",
              "unavailable",
              "disabled",
              "incompatible",
              "error",
            ] as const),
            errorKind: opt(SearchErrorKindSchema),
            reason: opt(str()),
          },
          { open: true },
        ),
      ),
    ),
    providerErrors: opt(
      arr(obj({ provider: str(), error: str(), kind: opt(SearchErrorKindSchema) }, { open: true })),
    ),
    references: opt(
      arr(obj({ id: str(), kind: str(), adapterId: str(), transport: str() }, { open: true })),
    ),
  },
  { open: true },
);
const StoredDataHeaderSchema = obj(
  {
    id: str({ minLength: 1 }),
    type: oneOf(["search", "fetch", "research"] as const),
    timestamp: num(),
  },
  { open: true },
);
const isStoredDataHeader = compile(StoredDataHeaderSchema).check;
type StoredDataHeader = Static<typeof StoredDataHeaderSchema>;

function isFetchStoredData(data: StoredDataHeader): boolean {
  if ("urls" in data && Array.isArray(data.urls)) return isInlineFetchedUrlList(data.urls);
  if (!("urlMetadata" in data) || !isStoredFetchUrlMetadataList(data.urlMetadata)) return false;
  if ("fetchCache" in data) return isFetchCacheRef(data.fetchCache);
  return !("fetchCacheError" in data) || isString(data.fetchCacheError);
}

const STORED_DATA_BODY_CHECKS = {
  search: compile(obj({ queries: arr(QueryResultDataSchema), summary: opt(str()) }, { open: true }))
    .check,
  fetch: isFetchStoredData,
  research: compile(obj({ artifact: OpenObjectSchema }, { open: true })).check,
} satisfies Record<StoredDataHeader["type"], (data: StoredDataHeader) => boolean>;

function isValidStoredData<Value>(data: Value): data is Value & StoredSearchData {
  return isStoredDataHeader(data) && STORED_DATA_BODY_CHECKS[data.type](data);
}

export function restoreFromSession(
  ctx: ExtensionContext,
  reason: ResultsResetReason = "unknown",
): void {
  const previousIds = new Set(storedResults.keys());
  try {
    restoreBranchResults(ctx);
  } finally {
    let dropped = 0;
    for (const id of previousIds) if (!storedResults.has(id)) dropped++;
    recordReset(reason, dropped);
  }
}

function restoreBranchResults(ctx: ExtensionContext): void {
  storedResults.clear();
  const now = Date.now();
  pruneExpiredFetchCache(now);

  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "custom" && entry.customType === "web-search-results") {
      const data = entry.data;
      if (isValidStoredData(data) && now - data.timestamp < CACHE_TTL_MS) {
        storedResults.set(data.id, data);
      }
    }
  }
}
