import { execFile } from "node:child_process";
import { pbkdf2Sync, createDecipheriv } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { isBrowserCookieAccessAllowed } from "./gemini-web-config.ts";
import { parseJsonValue } from "@choco-pi/shared/json";

export type CookieMap = Record<string, string>;

interface BrowserConfig {
  name: string;
  baseDir: string;
  usesLocalAppData?: boolean;
  keychainService?: string;
  keychainAccount?: string;
  secretToolApp?: string;
}

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
interface JsonObject {
  [key: string]: JsonValue | undefined;
}
type DatabaseValue = JsonValue | bigint | Uint8Array;
interface SqliteRow {
  [column: string]: DatabaseValue | undefined;
}
type SqliteFailure = "unavailable" | "query";

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function isStringValue(value: DatabaseValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]" && Object(value) !== value;
}

function isNumberValue(value: DatabaseValue | undefined): value is number {
  return Object.prototype.toString.call(value) === "[object Number]" && Object(value) !== value;
}

function parseJson(text: string): JsonValue {
  return parseJsonValue(text);
}

function parseJsonRows(value: JsonValue): SqliteRow[] | null {
  if (!Array.isArray(value) || !value.every(isJsonObject)) return null;
  return value;
}

interface BrowserCookieEntry {
  name: string;
  value: string;
  path: string;
}

interface BrowserCookieResult {
  cookies: CookieMap;
  warnings: string[];
  cookieHeader?: string;
}

interface EmitWarningOptions {
  type?: string;
  code?: string;
  ctor?: Function;
  detail?: string;
}

type EmitWarningArgument = string | Function | EmitWarningOptions | undefined;

interface WarningForwarder {
  forward(warning: string | Error, ...args: EmitWarningArgument[]): void;
}

const MACOS_BROWSER_CONFIGS: BrowserConfig[] = [
  {
    name: "Helium",
    baseDir: "Library/Application Support/net.imput.helium",
    keychainService: "Helium Storage Key",
    keychainAccount: "Helium",
  },
  {
    name: "Chrome",
    baseDir: "Library/Application Support/Google/Chrome",
    keychainService: "Chrome Safe Storage",
    keychainAccount: "Chrome",
  },
  {
    name: "Brave",
    baseDir: "Library/Application Support/BraveSoftware/Brave-Browser",
    keychainService: "Brave Safe Storage",
    keychainAccount: "Brave",
  },
  {
    name: "Arc",
    baseDir: "Library/Application Support/Arc/User Data",
    keychainService: "Arc Safe Storage",
    keychainAccount: "Arc",
  },
];

const LINUX_BROWSER_CONFIGS: BrowserConfig[] = [
  { name: "Chromium", baseDir: ".config/chromium", secretToolApp: "chromium" },
  { name: "Chrome", baseDir: ".config/google-chrome", secretToolApp: "chrome" },
];

const WINDOWS_BROWSER_CONFIGS: BrowserConfig[] = [
  { name: "Chrome", baseDir: "Google/Chrome/User Data", usesLocalAppData: true },
  { name: "Edge", baseDir: "Microsoft/Edge/User Data", usesLocalAppData: true },
];

const browserPasswordCache = new Map<string, Promise<string | null>>();
let lastCookieDiagnostic: string | null = null;
let sqliteModule: typeof import("node:sqlite") | null = null;
let sqliteImportAttempted = false;

export function getLastBrowserCookieDiagnostic(): string | null {
  return lastCookieDiagnostic;
}

interface CookieLookupOptions {
  hosts: string[];
  profile?: string;
  requiredCookies?: string[];
  cookieNames?: Iterable<string>;
  requiredLabel?: string;
  requestUrl?: URL;
}

interface CookieRequest {
  platform: NodeJS.Platform;
  home: string;
  hosts: string[];
  requestedProfile: string | undefined;
  requiredCookies: string[] | undefined;
  cookieNames: string[] | undefined;
  requiredLabel: string | undefined;
  requestUrl: URL | undefined;
}

type PreparedCookieLookup =
  | { ok: true; request: CookieRequest; configs: BrowserConfig[] }
  | { ok: false; diagnostic: string };

interface CookieScan {
  warnings: Set<string>;
  sawCookieDatabase: boolean;
  sawRequiredCookies: boolean;
  sawAnyHostCookie: boolean;
  backendFailure: SqliteFailure | undefined;
  sawUnsafeProfilePath: boolean;
  sawWindowsAppBoundCookie: boolean;
}

interface CookieDecryption {
  platform: NodeJS.Platform;
  key: Buffer;
  stripHash: boolean;
  requestUrl: URL | undefined;
}

interface DecodedCookies {
  entries: BrowserCookieEntry[];
  cookies: CookieMap;
}

const BROWSER_CONFIGS_BY_PLATFORM = new Map<NodeJS.Platform, BrowserConfig[]>([
  ["darwin", MACOS_BROWSER_CONFIGS],
  ["linux", LINUX_BROWSER_CONFIGS],
  ["win32", WINDOWS_BROWSER_CONFIGS],
]);

export async function getBrowserCookiesForHosts(
  options: CookieLookupOptions,
): Promise<BrowserCookieResult | null> {
  lastCookieDiagnostic = null;
  const prepared = prepareCookieLookup(options);
  if (!prepared.ok) {
    lastCookieDiagnostic = prepared.diagnostic;
    return null;
  }
  const { request, configs } = prepared;
  const scan = createCookieScan();
  for (const config of configs) {
    const result = await scanBrowserProfiles(request, config, scan);
    if (result) return result;
  }
  lastCookieDiagnostic = describeCookieScanFailure(request, scan);
  return null;
}

function prepareCookieLookup(options: CookieLookupOptions): PreparedCookieLookup {
  if (!isBrowserCookieAccessAllowed()) {
    return {
      ok: false,
      diagnostic:
        "Browser cookie access is disabled; enable allowBrowserCookies to use browser cookies.",
    };
  }
  const platform = process.platform;
  const configs = BROWSER_CONFIGS_BY_PLATFORM.get(platform) ?? [];
  if (configs.length === 0) {
    return { ok: false, diagnostic: "Chromium cookie extraction is unsupported on this platform." };
  }
  const rawProfile = isStringValue(options.profile) ? options.profile.trim() : "";
  const requestedProfile = normalizeProfileName(options.profile);
  if (rawProfile && !requestedProfile) {
    return {
      ok: false,
      diagnostic: "Configured Chromium profile must be a profile directory name, not a path.",
    };
  }
  const requiredCookies = normalizeCookieNames(options.requiredCookies);
  const cookieNames = normalizeCookieNames(
    options.cookieNames ? [...options.cookieNames] : undefined,
  );
  const hosts = normalizeHosts(options.hosts);
  if (hosts.length === 0) return { ok: false, diagnostic: "No valid cookie hosts were requested." };
  const request: CookieRequest = {
    platform,
    home: cookieHomeDirectory(platform),
    hosts,
    requestedProfile,
    requiredCookies,
    cookieNames,
    requiredLabel: options.requiredLabel,
    requestUrl: options.requestUrl,
  };
  return { ok: true, request, configs };
}

function cookieHomeDirectory(platform: NodeJS.Platform): string {
  const userProfile = process.env.USERPROFILE;
  return platform === "win32" && userProfile ? userProfile : homedir();
}

function createCookieScan(): CookieScan {
  return {
    warnings: new Set(),
    sawCookieDatabase: false,
    sawRequiredCookies: false,
    sawAnyHostCookie: false,
    backendFailure: undefined,
    sawUnsafeProfilePath: false,
    sawWindowsAppBoundCookie: false,
  };
}

async function scanBrowserProfiles(
  request: CookieRequest,
  config: BrowserConfig,
  scan: CookieScan,
): Promise<BrowserCookieResult | null> {
  const profiles = request.requestedProfile
    ? [request.requestedProfile]
    : listBrowserProfiles(request.home, config);
  for (const profile of profiles) {
    const cookiesPath = locateCookieDatabase(request, config, profile, scan);
    if (!cookiesPath) continue;
    const result = await readProfileCookies(request, config, cookiesPath, scan);
    if (result) return result;
  }
  return null;
}

function locateCookieDatabase(
  request: CookieRequest,
  config: BrowserConfig,
  profile: string,
  scan: CookieScan,
): string | null {
  const profilePath = resolveProfilePath(request.home, config, profile);
  if (profilePath === "outside-root") {
    scan.sawUnsafeProfilePath = true;
    return null;
  }
  if (!profilePath) return null;
  const cookiesPath = cookieDatabasePath(profilePath, config);
  if (!cookiesPath) return null;
  scan.sawCookieDatabase = true;
  return cookiesPath;
}

async function readProfileCookies(
  request: CookieRequest,
  config: BrowserConfig,
  cookiesPath: string,
  scan: CookieScan,
): Promise<BrowserCookieResult | null> {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-chrome-cookies-"));
  try {
    const tempDb = join(tempDir, "Cookies");
    await copyFile(cookiesPath, tempDb);
    await copySidecar(cookiesPath, tempDb, "-wal");
    await copySidecar(cookiesPath, tempDb, "-shm");
    return await readCopiedCookieDatabase(request, config, tempDb, scan);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function readCopiedCookieDatabase(
  request: CookieRequest,
  config: BrowserConfig,
  tempDb: string,
  scan: CookieScan,
): Promise<BrowserCookieResult | null> {
  if (!(await hasRequiredCookies(request, tempDb, scan))) return null;
  const key = await readCookieEncryptionKey(request, config);
  if (!key) {
    scan.warnings.add(missingEncryptionKeyWarning(request.platform, config));
    return null;
  }
  const metaVersion = await readMetaVersion(tempDb);
  if (metaVersion.failure) scan.backendFailure = metaVersion.failure;
  if (metaVersion.value === null) return null;
  const rowsResult = await queryCookieRows(
    tempDb,
    request.hosts,
    request.cookieNames ?? null,
    Boolean(request.requestUrl),
  );
  if (rowsResult.status === "failure") {
    scan.backendFailure = rowsResult.failure;
    return null;
  }
  const decryption: CookieDecryption = {
    platform: request.platform,
    key,
    stripHash: metaVersion.value >= 24,
    requestUrl: request.requestUrl,
  };
  return buildCookieResult(request, decodeCookieRows(rowsResult.rows, decryption, scan), scan);
}

async function hasRequiredCookies(
  request: CookieRequest,
  tempDb: string,
  scan: CookieScan,
): Promise<boolean> {
  if (!request.requiredCookies?.length) return true;
  const preflight = await hasCookieNames(tempDb, request.hosts, request.requiredCookies);
  if (preflight.failure) scan.backendFailure = preflight.failure;
  if (!preflight.present) return false;
  scan.sawRequiredCookies = true;
  return true;
}

async function readCookieEncryptionKey(
  request: CookieRequest,
  config: BrowserConfig,
): Promise<Buffer | null> {
  if (request.platform === "win32") return readWindowsEncryptionKey(config, request.home);
  const password = await readBrowserPassword(config, request.platform);
  if (!password) return null;
  const iterations = request.platform === "darwin" ? 1003 : 1;
  return pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
}

function missingEncryptionKeyWarning(platform: NodeJS.Platform, config: BrowserConfig): string {
  return platform === "win32"
    ? `Could not read ${config.name} Windows cookie encryption key`
    : `Could not read ${config.name} cookie encryption password`;
}

function decodeCookieRows(
  rows: SqliteRow[],
  decryption: CookieDecryption,
  scan: CookieScan,
): DecodedCookies {
  const entries: BrowserCookieEntry[] = [];
  const cookies: CookieMap = {};
  for (const row of rows) {
    const entry = decodeCookieRow(row, decryption, scan);
    if (!entry) continue;
    entries.push(entry);
    if (!cookies[entry.name]) cookies[entry.name] = entry.value;
  }
  return { entries, cookies };
}

function decodeCookieRow(
  row: SqliteRow,
  decryption: CookieDecryption,
  scan: CookieScan,
): BrowserCookieEntry | null {
  const name = isStringValue(row.name) ? row.name : "";
  if (!name) return null;
  const value = plainCookieValue(row) ?? decryptCookieRow(row, decryption, scan);
  if (!value) return null;
  const path = isStringValue(row.path) && row.path.startsWith("/") ? row.path : "/";
  const { requestUrl } = decryption;
  if (requestUrl && !pathMatches(requestUrl.pathname || "/", path)) return null;
  return { name, value, path };
}

function plainCookieValue(row: SqliteRow): string | null {
  return isStringValue(row.value) && row.value.length > 0 ? row.value : null;
}

function decryptCookieRow(
  row: SqliteRow,
  decryption: CookieDecryption,
  scan: CookieScan,
): string | null {
  const encryptedHex = row.encrypted_value_hex;
  if (!isStringValue(encryptedHex) || !/^[0-9a-f]*$/i.test(encryptedHex)) return null;
  const encrypted = Buffer.from(encryptedHex, "hex");
  const { key, stripHash } = decryption;
  if (decryption.platform !== "win32") return decryptCookieValue(encrypted, key, stripHash);
  if (encrypted.subarray(0, 3).toString("utf8") === "v20") scan.sawWindowsAppBoundCookie = true;
  return decryptWindowsCookieValue(encrypted, key, stripHash);
}

function buildCookieResult(
  request: CookieRequest,
  { entries, cookies }: DecodedCookies,
  scan: CookieScan,
): BrowserCookieResult | null {
  if (entries.length > 0) scan.sawAnyHostCookie = true;
  const requiredCookies = request.requiredCookies;
  if (requiredCookies?.length && !requiredCookies.every((name) => Boolean(cookies[name]))) {
    return null;
  }
  if (entries.length === 0) return null;
  const result: BrowserCookieResult = { cookies, warnings: [...scan.warnings] };
  if (request.requestUrl) result.cookieHeader = buildCookieHeader(entries);
  return result;
}

function describeCookieScanFailure(request: CookieRequest, scan: CookieScan): string {
  if (scan.backendFailure === "unavailable") {
    return "SQLite backend unavailable: install sqlite3 or use a runtime with SQLite support.";
  }
  if (scan.backendFailure === "query") {
    return "SQLite query failed while reading the copied Chromium cookie database.";
  }
  if (scan.sawUnsafeProfilePath) {
    return "Configured Chromium profile must resolve inside the browser profile root.";
  }
  if (!scan.sawCookieDatabase) {
    return request.requestedProfile
      ? `Chromium profile '${request.requestedProfile}' does not contain a cookie database.`
      : "No detected Chromium profile contains a cookie database.";
  }
  if (request.requiredCookies?.length && !scan.sawRequiredCookies) {
    return `No detected Chromium profile contains the required ${request.requiredLabel ?? "browser"} cookies.`;
  }
  if (scan.sawWindowsAppBoundCookie) {
    return "Windows Chromium v20 app-bound cookies are not supported.";
  }
  if (!scan.sawAnyHostCookie) {
    return request.requestUrl
      ? "No detected Chromium profile contains cookies for the requested URL."
      : "No detected Chromium profile contains cookies for the requested host.";
  }
  const [firstWarning] = scan.warnings;
  return firstWarning ?? "Required browser cookies were not available or could not be decrypted.";
}

function normalizeProfileName(value: string | undefined): string | undefined {
  const stringValue =
    Object.prototype.toString.call(value) === "[object String]" && Object(value) !== value
      ? String(value)
      : null;
  if (stringValue === null) return undefined;
  const normalized = stringValue.trim();
  if (!normalized) return undefined;
  if (
    isAbsolute(normalized) ||
    normalized === "." ||
    normalized === ".." ||
    normalized.includes("/") ||
    normalized.includes("\\")
  ) {
    return undefined;
  }
  return normalized;
}

function resolveProfilePath(home: string, config: BrowserConfig, profile: string): string | null {
  const basePath = browserBasePath(home, config);
  const profilePath = join(basePath, profile);
  if (!cookieDatabasePath(profilePath, config)) return null;
  try {
    const baseRealPath = realpathSync(basePath);
    const profileRealPath = realpathSync(profilePath);
    if (profileRealPath !== baseRealPath && !profileRealPath.startsWith(`${baseRealPath}${sep}`))
      return "outside-root";
    return profileRealPath;
  } catch {
    return null;
  }
}

function cookieDatabasePath(profilePath: string, config: BrowserConfig): string | null {
  const networkCookies = join(profilePath, "Network", "Cookies");
  if (config.usesLocalAppData && existsSync(networkCookies)) return networkCookies;
  const legacyCookies = join(profilePath, "Cookies");
  return existsSync(legacyCookies) ? legacyCookies : null;
}

function browserBasePath(home: string, config: BrowserConfig): string {
  return config.usesLocalAppData
    ? join(localAppDataPath(home), config.baseDir)
    : join(home, config.baseDir);
}

function localAppDataPath(home: string): string {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) return localAppData;
  return join(home, "AppData", "Local");
}

function normalizeCookieNames(names: string[] | undefined): string[] | undefined {
  if (!names?.length) return undefined;
  const normalized = names
    .flatMap((name) =>
      Object.prototype.toString.call(name) === "[object String]" && Object(name) !== name
        ? [name.trim()]
        : [],
    )
    .filter(Boolean);
  return normalized.length > 0 ? [...new Set(normalized)] : undefined;
}

function normalizeHosts(hosts: string[]): string[] {
  return [
    ...new Set(
      hosts
        .map((host) =>
          host
            .trim()
            .toLowerCase()
            .replace(/^\[|\]$/g, "")
            .replace(/\.$/, ""),
        )
        .filter(Boolean),
    ),
  ];
}

function listBrowserProfiles(home: string, config: BrowserConfig): string[] {
  const basePath = browserBasePath(home, config);
  if (!existsSync(basePath)) return ["Default"];
  const profiles = new Set<string>();
  try {
    for (const entry of readdirSync(basePath, { withFileTypes: true })) {
      if (entry.isDirectory() && cookieDatabasePath(join(basePath, entry.name), config))
        profiles.add(entry.name);
    }
  } catch {}
  if (profiles.size === 0) return ["Default"];
  return [...profiles].sort(compareProfileNames);
}

function compareProfileNames(a: string, b: string): number {
  const key = (name: string): [number, number] => {
    if (name === "Default") return [0, 0];
    const profile = /^Profile\s+(\d+)$/i.exec(name);
    if (profile) return [1, Number(profile[1])];
    const person = /^Person\s+(\d+)$/i.exec(name);
    if (person) return [2, Number(person[1])];
    return [3, Number.MAX_SAFE_INTEGER];
  };
  const [ap, ai] = key(a);
  const [bp, bi] = key(b);
  return (
    ap - bp || ai - bi || a.localeCompare(b, undefined, { sensitivity: "base", numeric: true })
  );
}

function decryptCookieValue(encrypted: Uint8Array, key: Buffer, stripHash: boolean): string | null {
  const buf = Buffer.from(encrypted);
  if (buf.length < 3 || !/^v\d\d$/.test(buf.subarray(0, 3).toString("utf8"))) return null;
  const ciphertext = buf.subarray(3);
  if (!ciphertext.length) return "";
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    decipher.setAutoPadding(false);
    const unpadded = removePkcs7Padding(
      Buffer.concat([decipher.update(ciphertext), decipher.final()]),
    );
    const bytes = stripHash && unpadded.length >= 32 ? unpadded.subarray(32) : unpadded;
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    let i = 0;
    while (i < decoded.length && decoded.charCodeAt(i) < 0x20) i++;
    return decoded.slice(i);
  } catch {
    return null;
  }
}

function decryptWindowsCookieValue(
  encrypted: Uint8Array,
  key: Buffer,
  stripHash: boolean,
): string | null {
  const buf = Buffer.from(encrypted);
  if (buf.subarray(0, 3).toString("utf8") !== "v10" || buf.length < 3 + 12 + 16) return null;
  try {
    const nonce = buf.subarray(3, 15);
    const ciphertext = buf.subarray(15, -16);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(buf.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return new TextDecoder("utf-8", { fatal: true }).decode(
      stripHash && plaintext.length >= 32 ? plaintext.subarray(32) : plaintext,
    );
  } catch {
    return null;
  }
}

function removePkcs7Padding(buf: Buffer): Buffer {
  if (!buf.length) return buf;
  const padding = buf[buf.length - 1];
  return !padding || padding > 16 ? buf : buf.subarray(0, buf.length - padding);
}

interface PasswordLookup {
  password: string | null;
  cacheable: boolean;
}

function readUncachedBrowserPassword(
  config: BrowserConfig,
  currentPlatform: typeof process.platform,
): Promise<PasswordLookup> {
  if (currentPlatform === "linux") return readLinuxPassword(config.secretToolApp);
  if (currentPlatform !== "darwin" || !config.keychainAccount || !config.keychainService) {
    return Promise.resolve({ password: null, cacheable: false });
  }
  return readKeychainPassword(config.keychainAccount, config.keychainService).then((password) => ({
    password,
    cacheable: Boolean(password),
  }));
}

function readBrowserPassword(
  config: BrowserConfig,
  currentPlatform: typeof process.platform,
): Promise<string | null> {
  const cacheKey = `${currentPlatform}:${config.name}`;
  const cached = browserPasswordCache.get(cacheKey);
  if (cached) return cached;
  const passwordPromise = readUncachedBrowserPassword(config, currentPlatform).then(
    ({ password, cacheable }) => {
      if (!cacheable) browserPasswordCache.delete(cacheKey);
      return password;
    },
    (cause: unknown) => {
      browserPasswordCache.delete(cacheKey);
      throw cause;
    },
  );
  browserPasswordCache.set(cacheKey, passwordPromise);
  return passwordPromise;
}

async function readWindowsEncryptionKey(
  config: BrowserConfig,
  home: string,
): Promise<Buffer | null> {
  try {
    const localState = parseJson(
      readFileSync(join(browserBasePath(home, config), "Local State"), "utf8"),
    );
    if (!isJsonObject(localState)) return null;
    const osCrypt = localState.os_crypt;
    if (!isJsonObject(osCrypt)) return null;
    const encodedKey = osCrypt.encrypted_key;
    if (!isStringValue(encodedKey)) return null;
    const protectedKey = Buffer.from(encodedKey, "base64");
    if (protectedKey.subarray(0, 5).toString("utf8") !== "DPAPI") return null;
    const decrypted = await unprotectWindowsData(protectedKey.subarray(5));
    return decrypted?.length === 32 ? decrypted : null;
  } catch {
    return null;
  }
}

function unprotectWindowsData(protectedData: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const script =
      "$data=[Convert]::FromBase64String($args[0]);$clear=[Security.Cryptography.ProtectedData]::Unprotect($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($clear))";
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script, protectedData.toString("base64")],
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        try {
          resolve(Buffer.from(stdout.trim(), "base64"));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function readKeychainPassword(account: string, service: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "security",
      ["find-generic-password", "-w", "-a", account, "-s", service],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(stdout.trim() || null);
      },
    );
  });
}

function readLinuxPassword(
  secretToolApp: string | undefined,
): Promise<{ password: string; cacheable: boolean }> {
  if (!secretToolApp) return Promise.resolve({ password: "peanuts", cacheable: true });
  return new Promise((resolve) => {
    execFile(
      "secret-tool",
      ["lookup", "application", secretToolApp],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) {
          resolve({ password: "peanuts", cacheable: false });
          return;
        }
        const password = stdout.trim();
        resolve(
          password ? { password, cacheable: true } : { password: "peanuts", cacheable: false },
        );
      },
    );
  });
}

async function importSqlite(): Promise<typeof import("node:sqlite") | null> {
  if (process.env.PI_WEB_ACCESS_DISABLE_NODE_SQLITE === "1") return null;
  if (sqliteImportAttempted) return sqliteModule;
  sqliteImportAttempted = true;
  const orig = process.emitWarning.bind(process);
  const original: WarningForwarder = { forward: orig };
  const emitWarning = (warning: string | Error, ...args: EmitWarningArgument[]): void => {
    const msg = warning instanceof Error ? warning.message : warning;
    if (msg.includes("SQLite is an experimental feature")) return;
    original.forward(warning, ...args);
  };
  // SAFETY: emitWarning accepts every documented emitWarning overload and preserves its arguments unchanged.
  process.emitWarning = emitWarning;
  try {
    sqliteModule = await import("node:sqlite");
  } catch {
    sqliteModule = null;
  } finally {
    process.emitWarning = orig;
  }
  return sqliteModule;
}

type QueryResult =
  | { status: "success"; rows: SqliteRow[] }
  | { status: "failure"; failure: SqliteFailure };

async function runSqliteQuery(dbPath: string, sql: string): Promise<QueryResult> {
  const sqlite = await importSqlite();
  let queryFailed = false;
  if (sqlite) {
    try {
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare(sql).all();
        // SAFETY: node:sqlite returns row objects whose values are SQLite scalar values.
        return { status: "success", rows: rows };
      } finally {
        db.close();
      }
    } catch {
      queryFailed = true;
    }
  }

  const cli = await runSqliteCli(dbPath, sql);
  if (cli.status === "success") return cli;
  if (cli.failure === "query") queryFailed = true;
  const python = await runPythonSqlite(dbPath, sql);
  if (python.status === "success") return python;
  if (python.failure === "query") queryFailed = true;
  return { status: "failure", failure: queryFailed ? "query" : "unavailable" };
}

function runSqliteCli(dbPath: string, sql: string): Promise<QueryResult> {
  return new Promise((resolve) => {
    execFile(
      "sqlite3",
      ["-readonly", "-json", dbPath, sql],
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ status: "failure", failure: err.code === "ENOENT" ? "unavailable" : "query" });
          return;
        }
        try {
          const rows = parseJsonRows(parseJson(stdout || "[]"));
          resolve(rows ? { status: "success", rows } : { status: "failure", failure: "query" });
        } catch {
          resolve({ status: "failure", failure: "query" });
        }
      },
    );
  });
}

function runPythonSqlite(dbPath: string, sql: string): Promise<QueryResult> {
  const script =
    "import json,sqlite3,sys\ntry:\n c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)\n c.row_factory=sqlite3.Row\n print(json.dumps([dict(r) for r in c.execute(sys.argv[2]).fetchall()]))\nexcept Exception:\n sys.exit(1)";
  return new Promise((resolve) => {
    execFile(
      "python3",
      ["-c", script, dbPath, sql],
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ status: "failure", failure: err.code === "ENOENT" ? "unavailable" : "query" });
          return;
        }
        try {
          const rows = parseJsonRows(parseJson(stdout || "[]"));
          resolve(rows ? { status: "success", rows } : { status: "failure", failure: "query" });
        } catch {
          resolve({ status: "failure", failure: "query" });
        }
      },
    );
  });
}

async function readMetaVersion(
  dbPath: string,
): Promise<{ value: number | null; failure?: SqliteFailure }> {
  const result = await runSqliteQuery(dbPath, "SELECT value FROM meta WHERE key = 'version'");
  if (result.status === "failure") {
    return result.failure === "unavailable"
      ? { value: null, failure: result.failure }
      : { value: 0 };
  }
  const value = result.rows[0]?.value;
  if (isNumberValue(value)) return { value: Math.floor(value) };
  if (isStringValue(value)) return { value: parseInt(value, 10) || 0 };
  return { value: 0 };
}

async function hasCookieNames(
  dbPath: string,
  hosts: string[],
  names: string[],
): Promise<{ present: boolean; failure?: SqliteFailure }> {
  const result = await runSqliteQuery(
    dbPath,
    `SELECT DISTINCT name FROM cookies WHERE ${buildCookieWhere(hosts, names)}`,
  );
  if (result.status === "failure") return { present: false, failure: result.failure };
  const present = new Set(result.rows.map((row) => (isStringValue(row.name) ? row.name : "")));
  return { present: names.every((name) => present.has(name)) };
}

async function queryCookieRows(
  dbPath: string,
  hosts: string[],
  names: Iterable<string> | null,
  filterExpired: boolean,
): Promise<QueryResult> {
  const columns = await readCookieColumns(dbPath);
  if (columns.status === "failure") return columns;
  const pathExpr = columns.columns.has("path") ? "path" : "'/' AS path";
  const expiresExpr = columns.columns.has("expires_utc") ? "expires_utc" : "0 AS expires_utc";
  const expiryFilter =
    filterExpired && columns.columns.has("expires_utc")
      ? ` AND (expires_utc = 0 OR expires_utc > ${chromeExpiryNowMicros()})`
      : "";
  const partitionFilter = filterExpired ? unpartitionedCookieFilter(columns.columns) : "";
  return runSqliteQuery(
    dbPath,
    `SELECT name, value, host_key, ${pathExpr}, ${expiresExpr}, hex(encrypted_value) AS encrypted_value_hex FROM cookies WHERE ${buildCookieWhere(hosts, names ?? undefined)}${expiryFilter}${partitionFilter} ORDER BY length(path) DESC, expires_utc ASC`,
  );
}

async function readCookieColumns(
  dbPath: string,
): Promise<
  { status: "success"; columns: Set<string> } | { status: "failure"; failure: SqliteFailure }
> {
  const result = await runSqliteQuery(dbPath, "PRAGMA table_info(cookies)");
  if (result.status === "failure") return result;
  return {
    status: "success",
    columns: new Set(result.rows.map((row) => (isStringValue(row.name) ? row.name : ""))),
  };
}

function chromeExpiryNowMicros(): number {
  return (Date.now() + 11644473600000) * 1000;
}

function unpartitionedCookieFilter(columns: Set<string>): string {
  const clauses: string[] = [];
  if (columns.has("top_frame_site_key"))
    clauses.push("(top_frame_site_key IS NULL OR top_frame_site_key = '')");
  if (columns.has("partition_key")) clauses.push("(partition_key IS NULL OR partition_key = '')");
  if (columns.has("is_partitioned")) clauses.push("(is_partitioned IS NULL OR is_partitioned = 0)");
  return clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "";
}

function buildCookieHeader(entries: BrowserCookieEntry[]): string {
  return entries
    .sort((a, b) => b.path.length - a.path.length)
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath[cookiePath.length] === "/";
}

function buildCookieWhere(hosts: string[], cookieNames?: Iterable<string>): string {
  const hostClauses: string[] = [];
  for (const host of hosts) {
    const escapedHost = escapeSqlString(host);
    hostClauses.push(`host_key = '${escapedHost}'`);
    for (const candidate of domainCookieHosts(host)) {
      hostClauses.push(`host_key = '.${escapeSqlString(candidate)}'`);
    }
  }
  let where = `(${[...new Set(hostClauses)].join(" OR ")})`;
  const names = cookieNames ? [...cookieNames].filter(Boolean) : [];
  if (names.length)
    where += ` AND name IN (${names.map((name) => `'${escapeSqlString(name)}'`).join(", ")})`;
  return where;
}

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}

function domainCookieHosts(host: string): string[] {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 1) return [];
  const candidates = new Set<string>();
  for (let i = 0; i <= parts.length - 2; i++) candidates.add(parts.slice(i).join("."));
  return [...candidates];
}

async function copySidecar(srcDb: string, targetDb: string, suffix: string): Promise<void> {
  try {
    await copyFile(`${srcDb}${suffix}`, `${targetDb}${suffix}`);
  } catch {}
}
