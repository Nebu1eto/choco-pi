import { isObjectValue } from "../boundary.ts";
import { withNpmConfigProxyAliases, type ProxyEnvironment } from "@choco-pi/shared/proxy-env";
import { spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { isJsonObject, type BoundaryValue } from "../../adapter/runtime-values.ts";
import { isString } from "../../value-guards.ts";
import { codeModeHostBinaryName, hostAssetUrl, resolveCodeModeHostAsset } from "./host-assets.ts";

interface ProxyModule {
  getProxyForUrl: (url: string) => BoundaryValue;
}

type ProxyResolver = ProxyModule["getProxyForUrl"];

function isProxyModule<T>(value: T): value is T & ProxyModule {
  return isJsonObject(value) && value.getProxyForUrl instanceof Function;
}

export async function loadProxyResolver(): Promise<ProxyResolver> {
  const proxyModule: unknown = await dynamicImport("proxy-from-env");
  if (!isProxyModule(proxyModule)) {
    throw new Error("proxy-from-env returned an invalid module");
  }
  return proxyModule.getProxyForUrl;
}

export function resolveDownloadProxy(
  getProxyForUrl: ProxyResolver,
  url: string,
  env: Readonly<ProxyEnvironment>,
): string | undefined {
  const originalEnv = process.env;
  process.env = withNpmConfigProxyAliases(env);
  try {
    const proxy = getProxyForUrl(url);
    return isString(proxy) && proxy.length > 0 ? proxy : undefined;
  } finally {
    process.env = originalEnv;
  }
}

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_DOWNLOAD_REDIRECTS = 10;
const INSTALL_LOCK_POLL_MS = 200;
const INSTALL_LOCK_TIMEOUT_MS = 125_000;
const INSTALL_LOCK_STALE_MS = 180_000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const dynamicImport = (specifier: string) => import(specifier);

export interface InstallCodeModeHostOptions {
  destination: string;
  platform: string;
  arch: string;
  signal?: AbortSignal | undefined;
}

export interface AssetDownloadOptions {
  env: Readonly<ProxyEnvironment>;
  signal: AbortSignal;
  getProxyForUrl: ProxyResolver;
}

function proxyAgent(url: URL, proxy: string | undefined): HttpAgent {
  const proxyEnv = proxy === undefined ? {} : { HTTP_PROXY: proxy, HTTPS_PROXY: proxy };
  return url.protocol === "https:" ? new HttpsAgent({ proxyEnv }) : new HttpAgent({ proxyEnv });
}

function requestAsset(url: URL, agent: HttpAgent, signal: AbortSignal): Promise<IncomingMessage> {
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolveResponse, reject) => {
    const request = send(url, { agent, signal }, resolveResponse);
    request.once("error", reject);
    request.end();
  });
}

function assetUrl(location: string, base?: URL): URL {
  const url = new URL(location, base);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`unsupported download protocol ${url.protocol}`);
  }
  return url;
}

async function fetchAssetHop(
  url: URL,
  options: AssetDownloadOptions,
): Promise<{ redirect: URL } | { bytes: Buffer }> {
  const proxy = resolveDownloadProxy(options.getProxyForUrl, url.href, options.env);
  const agent = proxyAgent(url, proxy);
  try {
    const response = await requestAsset(url, agent, options.signal);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (REDIRECT_STATUSES.has(status) && location !== undefined) {
      response.resume();
      return { redirect: assetUrl(location, url) };
    }
    if (status < 200 || status >= 300) {
      response.resume();
      throw new Error(`download failed: ${status} ${response.statusMessage ?? ""}`.trimEnd());
    }
    return { bytes: await buffer(response) };
  } finally {
    agent.destroy();
  }
}

export async function downloadAsset(
  location: string,
  options: AssetDownloadOptions,
): Promise<Buffer> {
  let url = assetUrl(location);
  for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop += 1) {
    const result = await fetchAssetHop(url, options);
    if ("bytes" in result) return result.bytes;
    url = result.redirect;
  }
  throw new Error(`too many redirects downloading ${location}`);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function downloadVerifiedAsset(
  assetName: string,
  expectedSha256: string,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const url = hostAssetUrl(assetName);
  let bytes: Buffer;
  try {
    const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    bytes = await downloadAsset(url, {
      env: process.env,
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
      getProxyForUrl: await loadProxyResolver(),
    });
  } catch (error) {
    throw new Error(
      `failed to download ${url}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
    throw new Error(`checksum mismatch for ${assetName}`);
  }
  return bytes;
}

function extractArchive(archive: string, into: string, signal: AbortSignal | undefined) {
  return new Promise<void>((resolveExtraction, reject) => {
    const spawnOptions: SpawnOptions = { stdio: "inherit" };
    if (signal) spawnOptions.signal = signal;
    const child = spawn("tar", ["-xzf", archive, "-C", into], spawnOptions);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolveExtraction();
      else reject(new Error("failed to extract code-mode host archive"));
    });
  });
}

async function findExtractedHost(extracted: string): Promise<string> {
  const entries = await readdir(extracted, { recursive: true, withFileTypes: true });
  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.startsWith("codex-code-mode-host"))
    .map((entry) => join(entry.parentPath, entry.name));
  const [candidate] = candidates;
  if (candidates.length !== 1 || candidate === undefined)
    throw new Error(`expected one code-mode host binary, found ${candidates.length}`);
  return candidate;
}

async function stageArchiveHost(
  bytes: Buffer,
  assetName: string,
  temporary: string,
  staged: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const archive = join(temporary, basename(assetName));
  await writeFile(archive, bytes);
  const extracted = join(temporary, "extracted");
  await mkdir(extracted);
  await extractArchive(archive, extracted, signal);
  signal?.throwIfAborted();
  await copyFile(await findExtractedHost(extracted), staged);
  await chmod(staged, 0o755);
}

export async function installCodeModeHost(options: InstallCodeModeHostOptions): Promise<void> {
  const { destination: destinationInput, platform, arch, signal } = options;
  const [assetName, expectedSha256] = resolveCodeModeHostAsset(platform, arch);
  const binaryName = codeModeHostBinaryName(platform);
  const destination = resolve(destinationInput);
  if (basename(destination) !== binaryName) {
    throw new Error(`Code-mode host destination must end with ${binaryName}`);
  }
  if (await pathExists(destination)) return;
  await mkdir(resolve(destination, ".."), { recursive: true });
  const lockPath = `${destination}.lock`;
  if (!(await acquireInstallLock(lockPath, destination, signal))) return;

  const staged = `${destination}.${process.pid}.tmp`;
  let temporary: string | undefined;
  try {
    temporary = await mkdtemp(join(tmpdir(), "pi-codex-code-mode-"));
    const bytes = await downloadVerifiedAsset(assetName, expectedSha256, signal);
    if (platform === "win32") await writeFile(staged, bytes);
    else await stageArchiveHost(bytes, assetName, temporary, staged, signal);
    await rename(staged, destination);
  } finally {
    await rm(staged, { force: true });
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true });
    await rm(lockPath, { recursive: true, force: true });
  }
}

function hasErrorCode(error: BoundaryValue, code: string): boolean {
  return Boolean(error) && isObjectValue(error) && "code" in error && error.code === code;
}

async function tryCreateInstallLock(lockPath: string): Promise<boolean> {
  try {
    await mkdir(lockPath);
    return true;
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
    return false;
  }
}

async function clearStaleInstallLock(lockPath: string): Promise<boolean> {
  try {
    const stale = Date.now() - (await stat(lockPath)).mtimeMs > INSTALL_LOCK_STALE_MS;
    if (stale) await rm(lockPath, { recursive: true, force: true });
    return stale;
  } catch (statError) {
    if (!hasErrorCode(statError, "ENOENT")) throw statError;
    return false;
  }
}

async function acquireInstallLock(
  lockPath: string,
  destination: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const deadline = Date.now() + INSTALL_LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (await pathExists(destination)) return false;
    if (await tryCreateInstallLock(lockPath)) return true;
    if (await clearStaleInstallLock(lockPath)) continue;
    await delay(INSTALL_LOCK_POLL_MS, undefined, signal ? { signal } : undefined);
  }
  if (await pathExists(destination)) return false;
  throw new Error(`timed out waiting for code-mode host install lock: ${lockPath}`);
}
