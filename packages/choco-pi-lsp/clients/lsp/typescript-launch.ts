import { access, constants, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { arr, compile, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { isAtOrAboveHomeDir } from "../path-utils.ts";
import { safeSpawnAsync } from "../safe-spawn.ts";

const PackageVersionSchema = obj({ version: str() }, { open: true });
const isPackageVersion = compile(PackageVersionSchema).check;
const TsrsManifestSchema = obj({ name: str(), version: str() }, { open: true });
const isTsrsManifest = compile(TsrsManifestSchema).check;
const FsErrorSchema = obj({ code: opt(str()) }, { open: true });
const isFsError = compile(FsErrorSchema).check;
const LibcDiagnosticReportSchema = obj(
  {
    header: opt(obj({ glibcVersionRuntime: opt(str()) }, { open: true })),
    sharedObjects: opt(arr(str())),
  },
  { open: true },
);
const isLibcDiagnosticReport = compile(LibcDiagnosticReportSchema).check;

export type LibcDiagnosticReport = Static<typeof LibcDiagnosticReportSchema>;

const MUSL_PROBE_TIMEOUT_MS = 5000;

export type TypeScriptProtocolBackend = "tsrs" | "tsc";

export interface TypeScriptProtocolLaunch {
  backend: TypeScriptProtocolBackend;
  command: string;
  args: string[];
  cwd: string;
  version: string;
}

interface NativeTypeScriptLsp {
  command: string;
  version: string;
}

interface ProjectTsrs {
  launcher: string;
  version: string;
}

let tsrsPlatformPackageName: Promise<string> | undefined;

export interface LinuxLibcProbes {
  readLddScript(): Promise<string | undefined>;
  readDiagnosticReport(): LibcDiagnosticReport | undefined;
  readLddVersionOutput(): Promise<string>;
}

async function readLddScript(): Promise<string | undefined> {
  try {
    return await readFile("/usr/bin/ldd", "utf8");
  } catch {
    return undefined;
  }
}

function readNodeDiagnosticReport(): LibcDiagnosticReport | undefined {
  const report = process.report;
  const previousExcludeNetwork = "excludeNetwork" in report ? report.excludeNetwork : false;
  try {
    Object.assign(report, { excludeNetwork: true });
    const diagnosticReport = report.getReport();
    return isLibcDiagnosticReport(diagnosticReport) ? diagnosticReport : undefined;
  } catch {
    return undefined;
  } finally {
    Object.assign(report, { excludeNetwork: previousExcludeNetwork });
  }
}

async function readLddVersionOutput(): Promise<string> {
  const probe = await safeSpawnAsync("ldd", ["--version"], { timeout: MUSL_PROBE_TIMEOUT_MS });
  return `${probe.stdout}${probe.stderr}`;
}

const hostLibcProbes: LinuxLibcProbes = {
  readLddScript,
  readDiagnosticReport: readNodeDiagnosticReport,
  readLddVersionOutput,
};

function isMuslSharedObject(file: string): boolean {
  return file.includes("libc.musl-") || file.includes("ld-musl-");
}

function muslFromDiagnosticReport(report: LibcDiagnosticReport | undefined): boolean | undefined {
  if (report === undefined) return undefined;
  const glibcVersion = report.header?.glibcVersionRuntime;
  if (glibcVersion !== undefined && glibcVersion !== "") return false;
  if (report.sharedObjects?.some(isMuslSharedObject) === true) return true;
  return undefined;
}

export async function detectMuslLibc(probes: LinuxLibcProbes = hostLibcProbes): Promise<boolean> {
  const lddScript = await probes.readLddScript();
  if (lddScript !== undefined) return lddScript.includes("musl");
  const reportVerdict = muslFromDiagnosticReport(probes.readDiagnosticReport());
  if (reportVerdict !== undefined) return reportVerdict;
  return (await probes.readLddVersionOutput()).includes("musl");
}

async function linuxLibcSuffix(): Promise<string> {
  return (await detectMuslLibc()) ? "-musl" : "-gnu";
}

async function computeTsrsPlatformPackageName(): Promise<string> {
  const libcSuffix = process.platform === "linux" ? await linuxLibcSuffix() : "";
  return `@tsrs/${process.platform}-${process.arch}${libcSuffix}`;
}

export function resolveTsrsPlatformPackageName(): Promise<string> {
  tsrsPlatformPackageName ??= computeTsrsPlatformPackageName();
  return tsrsPlatformPackageName;
}

async function isRegularFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  if (!(await isRegularFile(candidate))) return false;
  if (process.platform === "win32") return /\.(?:exe|cmd)$/i.test(candidate);
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function nodeModulesLookupDirs(fromDir: string): string[] {
  const dirs: string[] = [];
  let currentDir = path.resolve(fromDir);
  while (true) {
    if (path.basename(currentDir) !== "node_modules") {
      dirs.push(path.join(currentDir, "node_modules"));
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) return dirs;
    currentDir = parent;
  }
}

async function resolveTsrsBinary(
  packageDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const override = env.TSRS_BINARY;
  if (override) {
    const overridePath = path.resolve(cwd, override);
    return (await isExecutableFile(overridePath)) ? overridePath : undefined;
  }
  let realPackageDir: string;
  try {
    realPackageDir = await realpath(packageDir);
  } catch {
    return undefined;
  }
  const platformPackageName = await resolveTsrsPlatformPackageName();
  const exeName = process.platform === "win32" ? "tsrs.exe" : "tsrs";
  for (const nodeModulesDir of nodeModulesLookupDirs(path.join(realPackageDir, "lib"))) {
    const manifestPath = path.join(nodeModulesDir, platformPackageName, "package.json");
    if (!(await isRegularFile(manifestPath))) continue;
    let platformPackageDir: string;
    try {
      platformPackageDir = path.dirname(await realpath(manifestPath));
    } catch {
      return undefined;
    }
    const binary = path.join(platformPackageDir, exeName);
    return (await isExecutableFile(binary)) ? binary : undefined;
  }
  return undefined;
}

async function acceptTsrsPackage(
  packageDir: string,
  manifestText: string,
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<ProjectTsrs | undefined> {
  let version: string;
  try {
    const manifest: unknown = JSON.parse(manifestText);
    if (!isTsrsManifest(manifest) || manifest.name !== "tsrs") return undefined;
    version = manifest.version;
  } catch {
    return undefined;
  }
  const launcher = path.join(packageDir, "bin", "tsrs");
  if (!(await isRegularFile(launcher))) return undefined;
  const binary = await resolveTsrsBinary(packageDir, root, env);
  if (!binary) return undefined;
  return { launcher, version };
}

async function findProjectTsrs(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<ProjectTsrs | undefined> {
  let currentDir = path.resolve(root);

  while (!isAtOrAboveHomeDir(currentDir)) {
    const packageDir = path.join(currentDir, "node_modules", "tsrs");
    let manifestText: string;
    try {
      manifestText = await readFile(path.join(packageDir, "package.json"), "utf8");
    } catch (error) {
      if (!isFsError(error) || error.code !== "ENOENT") return undefined;
      const parent = path.dirname(currentDir);
      if (parent === currentDir) return undefined;
      currentDir = parent;
      continue;
    }
    return acceptTsrsPackage(packageDir, manifestText, root, env);
  }
  return undefined;
}

type TypeScriptPackageLookup =
  | { kind: "found"; text: string }
  | { kind: "absent" }
  | { kind: "stop" };

async function isDirectoryPath(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function readTypeScriptPackageJson(currentDir: string): Promise<TypeScriptPackageLookup> {
  const typescriptDir = path.join(currentDir, "node_modules", "typescript");
  try {
    return {
      kind: "found",
      text: await readFile(path.join(typescriptDir, "package.json"), "utf8"),
    };
  } catch (error) {
    if (!isFsError(error) || error.code !== "ENOENT") return { kind: "stop" };
    if (await isDirectoryPath(typescriptDir)) return { kind: "stop" };
    return { kind: "absent" };
  }
}

function nativeTypeScriptVersion(packageJsonText: string): string | undefined {
  let version: string;
  try {
    const parsed: unknown = JSON.parse(packageJsonText);
    if (!isPackageVersion(parsed)) return undefined;
    version = parsed.version;
  } catch {
    return undefined;
  }
  const majorText = version.split(".", 1)[0] ?? "";
  const major = /^\d+$/.test(majorText) ? Number(majorText) : Number.NaN;
  if (!Number.isFinite(major) || major < 7) return undefined;
  return version;
}

async function firstAccessibleTsc(currentDir: string): Promise<string | undefined> {
  const localTsc = path.join(currentDir, "node_modules", ".bin", "tsc");
  const candidates =
    process.platform === "win32" ? [`${localTsc}.cmd`, `${localTsc}.exe`, localTsc] : [localTsc];
  for (const command of candidates) {
    try {
      await access(command);
      return command;
    } catch {}
  }
  return undefined;
}

async function findNativeTypeScriptLsp(root: string): Promise<NativeTypeScriptLsp | undefined> {
  let currentDir = path.resolve(root);

  while (!isAtOrAboveHomeDir(currentDir)) {
    const lookup = await readTypeScriptPackageJson(currentDir);
    if (lookup.kind === "stop") return undefined;
    if (lookup.kind === "absent") {
      const parent = path.dirname(currentDir);
      if (parent === currentDir) return undefined;
      currentDir = parent;
      continue;
    }
    const version = nativeTypeScriptVersion(lookup.text);
    if (version === undefined) return undefined;
    const command = await firstAccessibleTsc(currentDir);
    return command ? { command, version } : undefined;
  }
  return undefined;
}

export async function resolveTypeScriptProtocolLaunch(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<TypeScriptProtocolLaunch | undefined> {
  const tsrs = await findProjectTsrs(root, env);
  if (tsrs) {
    return {
      backend: "tsrs",
      command: process.execPath,
      args: [tsrs.launcher, "--lsp", "--stdio"],
      cwd: root,
      version: tsrs.version,
    };
  }
  const nativeLsp = await findNativeTypeScriptLsp(root);
  if (!nativeLsp) return undefined;
  return {
    backend: "tsc",
    command: nativeLsp.command,
    args: ["--lsp", "--stdio"],
    cwd: root,
    version: nativeLsp.version,
  };
}
