import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { PI_CLI_RELATIVE } from "./contract.ts";

const runFile = promisify(execFile);

export const NODE_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
export type NodePlatform = (typeof NODE_PLATFORMS)[number];

export const PNPM_PLATFORMS = NODE_PLATFORMS;
export type PnpmPlatform = NodePlatform;

export const BUN_PLATFORMS = [
  "darwin-aarch64",
  "darwin-x64",
  "linux-x64",
  "linux-aarch64",
] as const;
export type BunPlatform = (typeof BUN_PLATFORMS)[number];

export type RuntimePins = {
  installerProtocol: number;
  nodeVersion: string;
  nodeSha256: ReadonlyMap<NodePlatform, string>;
  pnpmVersion: string;
  pnpmIntegrity: ReadonlyMap<PnpmPlatform, string>;
  bunVersion: string;
  bunMinimumVersion: string;
  bunSha256: ReadonlyMap<BunPlatform, string>;
};

export type DigestAlgorithm = "sha256" | "sha512";
export type ExpectedDigest = { algorithm: DigestAlgorithm; digest: Buffer };

export class ChecksumMismatchError extends Error {
  constructor(archive: string, expected: ExpectedDigest, actual: Buffer) {
    super(
      `checksum mismatch for ${archive}: expected ${expected.algorithm} ${expected.digest.toString("hex")}, got ${actual.toString("hex")}; nothing was extracted`,
    );
    this.name = "ChecksumMismatchError";
  }
}

export const PINS_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "runtime-pins.txt",
);

function isNodePlatform(value: string): value is NodePlatform {
  return NODE_PLATFORMS.some((platform) => platform === value);
}

function isBunPlatform(value: string): value is BunPlatform {
  return BUN_PLATFORMS.some((platform) => platform === value);
}

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

export const INSTALLER_PROTOCOL = 3;

export function readPin(text: string, key: string): string | null {
  for (const line of text.split("\n")) {
    const [name, value] = line.trim().split(/\s+/);
    if (name === key && value !== undefined) return value;
  }
  return null;
}

type PinValues = ReadonlyMap<string, string>;
type PlatformPinSpec<Platform extends string> = {
  prefix: string;
  label: string;
  isPlatform: (value: string) => value is Platform;
  platforms: readonly Platform[];
  validate: (key: string, value: string) => void;
};

function pinLines(text: string): PinValues {
  const values = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(\S+)\s+(\S+)$/.exec(line);
    if (match === null) throw new Error(`malformed runtime pin line: ${line}`);
    if (values.has(match[1])) throw new Error(`duplicate runtime pin: ${match[1]}`);
    values.set(match[1], match[2]);
  }
  return values;
}

function requiredPin(values: PinValues, key: string): string {
  const value = values.get(key);
  if (value === undefined) throw new Error(`missing runtime pin: ${key}`);
  return value;
}

function platformPins<Platform extends string>(
  values: PinValues,
  spec: PlatformPinSpec<Platform>,
): Map<Platform, string> {
  const pins = new Map<Platform, string>();
  for (const [key, value] of values) {
    if (!key.startsWith(spec.prefix)) continue;
    const platform = key.slice(spec.prefix.length);
    if (!spec.isPlatform(platform))
      throw new Error(`unsupported ${spec.label} platform pin: ${key}`);
    spec.validate(key, value);
    pins.set(platform, value);
  }
  for (const platform of spec.platforms) {
    if (!pins.has(platform)) throw new Error(`missing runtime pin: ${spec.prefix}${platform}`);
  }
  return pins;
}

function requireSha256(key: string, value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`${key} is not a sha256 hex digest`);
}

function installerProtocolPin(values: PinValues): number {
  const protocolText = values.get("installer_protocol") ?? "1";
  if (!/^[1-9]\d{0,8}$/.test(protocolText))
    throw new Error(`installer_protocol is not a positive integer: ${protocolText}`);
  return Number.parseInt(protocolText, 10);
}

function nodeVersionPin(values: PinValues): string {
  const nodeVersion = requiredPin(values, "node_version");
  if (!/^24\.\d+\.\d+$/.test(nodeVersion))
    throw new Error(`node_version must be 24.x.y: ${nodeVersion}`);
  return nodeVersion;
}

function pnpmVersionPin(values: PinValues): string {
  const pnpmVersion = requiredPin(values, "pnpm_version");
  if (!/^\d+\.\d+\.\d+$/.test(pnpmVersion))
    throw new Error(`pnpm_version is not exact: ${pnpmVersion}`);
  return pnpmVersion;
}

function bunVersionPins(values: PinValues) {
  const bunVersion = requiredPin(values, "bun_version");
  const bunMinimumVersion = requiredPin(values, "bun_minimum_version");
  for (const [key, value] of [
    ["bun_version", bunVersion],
    ["bun_minimum_version", bunMinimumVersion],
  ]) {
    if (!EXACT_VERSION.test(value)) throw new Error(`${key} is not exact: ${value}`);
  }
  if (compareVersions(bunVersion, bunMinimumVersion) < 0)
    throw new Error("bun_version is older than bun_minimum_version");
  return { bunVersion, bunMinimumVersion };
}

export function parseRuntimePins(text: string): RuntimePins {
  const values = pinLines(text);
  const installerProtocol = installerProtocolPin(values);
  const nodeVersion = nodeVersionPin(values);
  const nodeSha256 = platformPins(values, {
    prefix: "node_sha256_",
    label: "Node",
    isPlatform: isNodePlatform,
    platforms: NODE_PLATFORMS,
    validate: requireSha256,
  });
  const pnpmVersion = pnpmVersionPin(values);
  const pnpmIntegrity = platformPins(values, {
    prefix: "pnpm_integrity_",
    label: "pnpm",
    isPlatform: isNodePlatform,
    platforms: PNPM_PLATFORMS,
    validate: (_key, value) => {
      parseIntegrity(value);
    },
  });
  const { bunVersion, bunMinimumVersion } = bunVersionPins(values);
  const bunSha256 = platformPins(values, {
    prefix: "bun_sha256_",
    label: "Bun",
    isPlatform: isBunPlatform,
    platforms: BUN_PLATFORMS,
    validate: requireSha256,
  });
  return {
    installerProtocol,
    nodeVersion,
    nodeSha256,
    pnpmVersion,
    pnpmIntegrity,
    bunVersion,
    bunMinimumVersion,
    bunSha256,
  };
}

export async function readRuntimePins(file = PINS_FILE): Promise<RuntimePins> {
  return parseRuntimePins(await readFile(file, "utf8"));
}

export function parseIntegrity(integrity: string): ExpectedDigest {
  const match = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(integrity);
  if (match === null) throw new Error(`unsupported integrity value: ${integrity}`);
  const digest = Buffer.from(match[1], "base64");
  if (digest.length !== 64) throw new Error(`sha512 integrity has the wrong length: ${integrity}`);
  return { algorithm: "sha512", digest };
}

export function sha256Expected(hex: string): ExpectedDigest {
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error(`not a sha256 hex digest: ${hex}`);
  return { algorithm: "sha256", digest: Buffer.from(hex, "hex") };
}

export async function fileDigest(file: string, algorithm: DigestAlgorithm): Promise<Buffer> {
  const hash = createHash(algorithm);
  await pipeline(createReadStream(file), hash);
  return hash.digest();
}

export async function verifyArchive(archive: string, expected: ExpectedDigest): Promise<void> {
  const actual = await fileDigest(archive, expected.algorithm);
  if (!actual.equals(expected.digest)) throw new ChecksumMismatchError(archive, expected, actual);
}

export type ArchiveFormat = { kind: "tar.gz" } | { kind: "zip"; unzip: string };

export async function extractVerifiedArchive(
  archive: string,
  expected: ExpectedDigest,
  destination: string,
  format: ArchiveFormat = { kind: "tar.gz" },
): Promise<void> {
  await verifyArchive(archive, expected);
  const staging = `${destination}.staging-${randomUUID()}`;
  await mkdir(staging, { recursive: true });
  try {
    if (format.kind === "zip") {
      await runFile(format.unzip, ["-q", archive, "-d", staging], { maxBuffer: 1024 * 1024 });
    } else {
      await runFile("tar", ["-xzf", archive, "-C", staging], { maxBuffer: 1024 * 1024 });
    }
    const entries = await readdir(staging);
    if (entries.length !== 1) {
      throw new Error(
        `${archive} must contain exactly one top-level directory, found ${entries.length}`,
      );
    }
    await rm(destination, { recursive: true, force: true });
    await rename(path.join(staging, entries[0]), destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function download(url: string, destination: string): Promise<void> {
  const parsed = new URL(url);
  await mkdir(path.dirname(destination), { recursive: true });
  if (parsed.protocol === "file:") {
    await copyFile(fileURLToPath(parsed), destination);
    return;
  }
  if (parsed.protocol !== "https:") throw new Error(`refusing a non-https download: ${url}`);
  const response = await fetch(parsed, { redirect: "follow" });
  if (!response.ok || response.body === null) {
    throw new Error(`download failed: ${url} (HTTP ${response.status})`);
  }
  await writeFile(destination, Buffer.from(await response.arrayBuffer()), { flag: "wx" });
}

export function pnpmVersionQualifies(versionOutput: string, pinned: string): boolean {
  return versionOutput.trim() === pinned;
}

export type PnpmCommand = {
  command: string;
  source: "system" | "private";
};

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function probeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...environment,
    COREPACK_ENABLE_NETWORK: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    pnpm_config_pm_on_fail: "ignore",
    pnpm_config_manage_package_manager_versions: "false",
    npm_config_manage_package_manager_versions: "false",
  };
}

export async function probePnpmVersion(
  binary: string,
  probeDirectory: string,
): Promise<string | null> {
  try {
    const { stdout } = await runFile(binary, ["--version"], {
      cwd: probeDirectory,
      env: probeEnvironment(process.env),
      timeout: 15_000,
      maxBuffer: 64 * 1024,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function findSystemPnpm(
  searchPath: string,
  pinned: string,
  probeDirectory: string,
): Promise<string | null> {
  const seen = new Set<string>();
  for (const directory of searchPath.split(path.delimiter)) {
    if (directory === "" || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, "pnpm");
    if (seen.has(candidate) || !(await isExecutable(candidate))) continue;
    seen.add(candidate);
    const version = await probePnpmVersion(candidate, probeDirectory);
    if (version !== null && pnpmVersionQualifies(version, pinned)) return candidate;
  }
  return null;
}

export const PRIVATE_PNPM_BINARY = "pnpm";

async function isNativePnpmLayout(pnpmDirectory: string): Promise<boolean> {
  try {
    const entries = await readdir(pnpmDirectory);
    if (entries.length !== 1 || entries[0] !== PRIVATE_PNPM_BINARY) return false;
    return (await lstat(path.join(pnpmDirectory, PRIVATE_PNPM_BINARY))).isFile();
  } catch {
    return false;
  }
}

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

export function compareVersions(left: string, right: string): number {
  const parts = (value: string) =>
    (value.trim().split(/[-+]/)[0] ?? "").split(".").map((part) => Number.parseInt(part, 10));
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < 3; index++) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return Number.NaN;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function bunVersionQualifies(version: string, minimum: string): boolean {
  return /^\d+\.\d+\.\d+/.test(version.trim()) && compareVersions(version, minimum) >= 0;
}

async function isMuslLinux(): Promise<boolean> {
  try {
    return (await readdir("/lib")).some((entry) => entry.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

type BunCpu = "aarch64" | "x64";

const BUN_CPU_NAMES: ReadonlyMap<string, BunCpu> = new Map([
  ["arm64", "aarch64"],
  ["x64", "x64"],
] as const);

export async function currentBunPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Promise<BunPlatform | null> {
  const cpu = BUN_CPU_NAMES.get(arch);
  if (cpu === undefined) return null;
  if (platform === "darwin") return `darwin-${cpu}`;
  if (platform === "linux" && !(await isMuslLinux())) return `linux-${cpu}`;
  return null;
}

export type BunCommand = { path: string; version: string };

export async function currentPnpmPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Promise<PnpmPlatform | null> {
  if (arch !== "arm64" && arch !== "x64") return null;
  if (platform === "darwin") return `darwin-${arch}`;
  if (platform === "linux" && !(await isMuslLinux())) return `linux-${arch}`;
  return null;
}

export type Provisioned = { path: string; created: readonly string[] };

export type OnCreated = (directory: string) => Promise<void>;

export async function probeBun(
  candidate: string,
  probeDirectory: string,
): Promise<BunCommand | null> {
  try {
    const { stdout } = await runFile(
      candidate,
      [
        "--no-env-file",
        "-e",
        'process.stdout.write((process.versions.bun ?? "") + "\\n" + process.execPath)',
      ],
      { cwd: probeDirectory, timeout: 15_000, maxBuffer: 64 * 1024 },
    );
    const lines = stdout.split("\n");
    if (lines.length !== 2) return null;
    const [version = "", executable = ""] = lines;
    if (!/^\d+\.\d+\.\d+/.test(version) || !path.isAbsolute(executable)) return null;
    return { path: executable, version };
  } catch {
    return null;
  }
}

export async function findSystemBun(
  searchPath: string,
  minimum: string,
  probeDirectory: string,
): Promise<BunCommand | null> {
  const seen = new Set<string>();
  for (const directory of searchPath.split(path.delimiter)) {
    if (directory === "" || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, "bun");
    if (seen.has(candidate) || !(await isExecutable(candidate))) continue;
    seen.add(candidate);
    const probed = await probeBun(candidate, probeDirectory);
    if (probed !== null && bunVersionQualifies(probed.version, minimum)) return probed;
  }
  return null;
}

export async function findOnPath(command: string, searchPath: string): Promise<string | null> {
  for (const directory of searchPath.split(path.delimiter)) {
    if (directory === "" || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, command);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

export const DEFAULT_BUN_MIRROR = "https://github.com/oven-sh/bun/releases/download";
export const PRIVATE_BUN_ENTRY = path.join("bin", "bun");

export const UNZIP_GUIDANCE =
  "unzip is required to unpack Bun but was not found on PATH. Install it with your system's package manager (for example apt-get install unzip, dnf install unzip), then retry; choco-pi does not elevate privileges.";

export type BunProvisionOptions = {
  mirror: string;
  searchPath: string;
  platform?: BunPlatform | null;
  onCreated?: OnCreated;
};

export async function provisionPrivateBun(
  runtimeDirectory: string,
  pins: RuntimePins,
  options: BunProvisionOptions,
): Promise<Provisioned> {
  const bunDirectory = path.join(runtimeDirectory, "bun");
  const binary = path.join(bunDirectory, PRIVATE_BUN_ENTRY);
  await mkdir(runtimeDirectory, { recursive: true });
  if (
    (await isExecutable(binary)) &&
    (await probeBun(binary, runtimeDirectory))?.version === pins.bunVersion
  )
    return { path: binary, created: [] };
  const platform = options.platform === undefined ? await currentBunPlatform() : options.platform;
  if (platform === null) {
    throw new Error(
      `no pinned Bun build for ${process.platform} ${process.arch} (glibc Linux and macOS only); install Bun ${pins.bunMinimumVersion}+ yourself or keep runtime node`,
    );
  }
  const expected = pins.bunSha256.get(platform);
  if (expected === undefined) throw new Error(`missing runtime pin: bun_sha256_${platform}`);
  const unzip = await findOnPath("unzip", options.searchPath);
  if (unzip === null) throw new Error(UNZIP_GUIDANCE);
  const base = options.mirror.replace(/\/+$/, "");
  const url = `${base}/bun-v${pins.bunVersion}/bun-${platform}.zip`;
  const id = randomUUID();
  const archive = path.join(runtimeDirectory, `.bun-${pins.bunVersion}-${id}.zip`);
  const unpacked = path.join(runtimeDirectory, `.bun-unpacked-${id}`);
  const staged = path.join(runtimeDirectory, `.bun-staged-${id}`);
  try {
    await download(url, archive);
    await extractVerifiedArchive(archive, sha256Expected(expected), unpacked, {
      kind: "zip",
      unzip,
    });
    await mkdir(path.join(staged, "bin"), { recursive: true });
    await rename(path.join(unpacked, "bun"), path.join(staged, PRIVATE_BUN_ENTRY));
    await chmod(path.join(staged, PRIVATE_BUN_ENTRY), 0o755);
    await rm(bunDirectory, { recursive: true, force: true });
    await rename(staged, bunDirectory);
    await options.onCreated?.(bunDirectory);
  } finally {
    await rm(archive, { force: true });
    await rm(unpacked, { recursive: true, force: true });
    await rm(staged, { recursive: true, force: true });
  }
  const installed = await probeBun(binary, runtimeDirectory);
  if (installed?.version !== pins.bunVersion) {
    throw new Error(
      `${url} did not install a working Bun ${pins.bunVersion} (got ${installed?.version ?? "nothing runnable"})`,
    );
  }
  return { path: binary, created: [bunDirectory] };
}

export type PnpmProvisionOptions = {
  registry: string;
  platform?: PnpmPlatform | null;
  onCreated?: OnCreated;
};

export function pnpmTarballUrl(registry: string, platform: PnpmPlatform, version: string): string {
  const name = `exe.${platform}`;
  return `${registry.replace(/\/+$/, "")}/@pnpm/${name}/-/${name}-${version}.tgz`;
}

function runnableLabel(version: string | null): string {
  return version === null ? "nothing runnable" : JSON.stringify(version);
}

async function hasQualifyingPrivatePnpm(
  pnpmDirectory: string,
  binary: string,
  runtimeDirectory: string,
  pins: RuntimePins,
): Promise<boolean> {
  if (!(await isNativePnpmLayout(pnpmDirectory))) return false;
  if (!(await isExecutable(binary))) return false;
  const version = await probePnpmVersion(binary, runtimeDirectory);
  return pnpmVersionQualifies(version ?? "", pins.pnpmVersion);
}

async function pinnedPnpmTarget(
  pins: RuntimePins,
  options: PnpmProvisionOptions,
): Promise<{ platform: PnpmPlatform; integrity: string }> {
  const platform = options.platform === undefined ? await currentPnpmPlatform() : options.platform;
  if (platform === null) {
    throw new Error(
      `no pinned pnpm build for ${process.platform} ${process.arch} (glibc Linux and macOS only); put pnpm ${pins.pnpmVersion} on PATH yourself and retry`,
    );
  }
  const integrity = pins.pnpmIntegrity.get(platform);
  if (integrity === undefined) throw new Error(`missing runtime pin: pnpm_integrity_${platform}`);
  return { platform, integrity };
}

type PnpmStaging = {
  url: string;
  integrity: string;
  archive: string;
  unpacked: string;
  staged: string;
};

async function stagePnpmBinary(
  staging: PnpmStaging,
  runtimeDirectory: string,
  pnpmDirectory: string,
  pins: RuntimePins,
): Promise<void> {
  const { url, archive, unpacked, staged } = staging;
  await download(url, archive);
  await verifyArchive(archive, parseIntegrity(staging.integrity));
  await mkdir(unpacked);
  await runFile("tar", ["-xzf", archive, "-C", unpacked, "package/pnpm"], {
    maxBuffer: 1024 * 1024,
  });
  const extracted = path.join(unpacked, "package", PRIVATE_PNPM_BINARY);
  if (!(await lstat(extracted)).isFile())
    throw new Error(`${url}: package/pnpm is not a regular file`);
  await mkdir(staged);
  const stagedBinary = path.join(staged, PRIVATE_PNPM_BINARY);
  await rename(extracted, stagedBinary);
  await chmod(stagedBinary, 0o755);
  const version = await probePnpmVersion(stagedBinary, runtimeDirectory);
  if (version === null || !pnpmVersionQualifies(version, pins.pnpmVersion)) {
    throw new Error(
      `${url} did not contain a working pnpm ${pins.pnpmVersion} (got ${runnableLabel(version)}); ${pnpmDirectory} is unchanged`,
    );
  }
}

export async function provisionPrivatePnpm(
  runtimeDirectory: string,
  pins: RuntimePins,
  options: PnpmProvisionOptions,
): Promise<Provisioned> {
  const pnpmDirectory = path.join(runtimeDirectory, "pnpm");
  const binary = path.join(pnpmDirectory, PRIVATE_PNPM_BINARY);
  await mkdir(runtimeDirectory, { recursive: true });
  if (await hasQualifyingPrivatePnpm(pnpmDirectory, binary, runtimeDirectory, pins))
    return { path: binary, created: [] };
  const { platform, integrity } = await pinnedPnpmTarget(pins, options);
  const id = randomUUID();
  const staging: PnpmStaging = {
    url: pnpmTarballUrl(options.registry, platform, pins.pnpmVersion),
    integrity,
    archive: path.join(runtimeDirectory, `.pnpm-${pins.pnpmVersion}-${id}.tgz`),
    unpacked: path.join(runtimeDirectory, `.pnpm-unpacked-${id}`),
    staged: path.join(runtimeDirectory, `.pnpm-staged-${id}`),
  };
  try {
    await stagePnpmBinary(staging, runtimeDirectory, pnpmDirectory, pins);
    await rm(pnpmDirectory, { recursive: true, force: true });
    await rename(staging.staged, pnpmDirectory);
    await options.onCreated?.(pnpmDirectory);
  } finally {
    await rm(staging.archive, { force: true });
    await rm(staging.unpacked, { recursive: true, force: true });
    await rm(staging.staged, { recursive: true, force: true });
  }
  const installed = await probePnpmVersion(binary, runtimeDirectory);
  if (installed === null || !pnpmVersionQualifies(installed, pins.pnpmVersion)) {
    throw new Error(
      `${binary} does not run as pnpm ${pins.pnpmVersion} (got ${runnableLabel(installed)})`,
    );
  }
  return { path: binary, created: [pnpmDirectory] };
}

export async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

const PI_LOADER_DIRECTORY = path.join(path.dirname(PI_CLI_RELATIVE), "chunks");

export async function provisionCompileCache(app: string): Promise<void> {
  const loaderDirectory = await realpath(path.join(app, PI_LOADER_DIRECTORY));
  const relative = path.relative(await realpath(app), loaderDirectory);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error(`${loaderDirectory} is outside ${app}`);
  await mkdir(path.join(loaderDirectory, "node_modules"), { recursive: true });
}

export async function samePath(left: string, right: string): Promise<boolean> {
  try {
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return false;
  }
}
