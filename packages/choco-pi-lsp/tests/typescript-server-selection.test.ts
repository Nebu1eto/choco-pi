import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  detectMuslLibc,
  type LibcDiagnosticReport,
  type LinuxLibcProbes,
  resolveTsrsPlatformPackageName,
  resolveTypeScriptProtocolLaunch,
} from "../clients/lsp/typescript-launch.ts";

const TSRS_VERSION = "7.1.0-beta.tsrs9";
const EXE_NAME = process.platform === "win32" ? "tsrs.exe" : "tsrs";
const GLIBC_REPORT: LibcDiagnosticReport = {
  header: { glibcVersionRuntime: "2.39" },
  sharedObjects: ["/lib/libc.so.6"],
};
const MUSL_REPORT: LibcDiagnosticReport = {
  header: {},
  sharedObjects: ["/lib/ld-musl-x86_64.so.1"],
};

interface LibcProbeScenario {
  lddScript?: string;
  report?: LibcDiagnosticReport;
  lddVersionOutput: string;
}

interface ScriptedLibcProbes {
  probes: LinuxLibcProbes;
  calls: string[];
}

function scriptedLibcProbes(scenario: LibcProbeScenario): ScriptedLibcProbes {
  const calls: string[] = [];
  const probes: LinuxLibcProbes = {
    readLddScript: () => {
      calls.push("ldd-script");
      return Promise.resolve(scenario.lddScript);
    },
    readDiagnosticReport: () => {
      calls.push("report");
      return scenario.report;
    },
    readLddVersionOutput: () => {
      calls.push("ldd-version");
      return Promise.resolve(scenario.lddVersionOutput);
    },
  };
  return { probes, calls };
}

async function makeFixtureRoot(t: test.TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "choco-pi-ts-server-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeFileWithDirs(file: string, content: string, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, { mode });
}

async function writeTsrsPackage(packageDir: string): Promise<void> {
  await writeFileWithDirs(
    path.join(packageDir, "package.json"),
    JSON.stringify({ name: "tsrs", version: TSRS_VERSION }),
  );
  await writeFileWithDirs(path.join(packageDir, "bin", "tsrs"), "#!/usr/bin/env node\n");
}

async function writePlatformPackage(nodeModulesDir: string): Promise<void> {
  const platformDir = path.join(nodeModulesDir, await resolveTsrsPlatformPackageName());
  await writeFileWithDirs(
    path.join(platformDir, "package.json"),
    JSON.stringify({ version: TSRS_VERSION }),
  );
  await writeFileWithDirs(path.join(platformDir, EXE_NAME), "", 0o755);
}

async function installFlatTsrs(projectDir: string, options: { binary: boolean }): Promise<void> {
  const nodeModulesDir = path.join(projectDir, "node_modules");
  await writeTsrsPackage(path.join(nodeModulesDir, "tsrs"));
  if (options.binary) await writePlatformPackage(nodeModulesDir);
}

async function installPnpmTsrs(projectDir: string): Promise<void> {
  const storeNodeModules = path.join(
    projectDir,
    "node_modules",
    ".pnpm",
    `tsrs@${TSRS_VERSION}`,
    "node_modules",
  );
  await writeTsrsPackage(path.join(storeNodeModules, "tsrs"));
  await writePlatformPackage(storeNodeModules);
  await symlink(
    path.join(storeNodeModules, "tsrs"),
    path.join(projectDir, "node_modules", "tsrs"),
    "junction",
  );
}

async function installTypeScript(projectDir: string, version: string): Promise<string> {
  const nodeModulesDir = path.join(projectDir, "node_modules");
  await writeFileWithDirs(
    path.join(nodeModulesDir, "typescript", "package.json"),
    JSON.stringify({ name: "typescript", version }),
  );
  const tsc = path.join(nodeModulesDir, ".bin", "tsc");
  await writeFileWithDirs(tsc, "");
  return tsc;
}

test("project-local tsrs wins over a co-installed TypeScript 7 and launches through node", async (t) => {
  const root = await makeFixtureRoot(t);
  await installTypeScript(root, "7.0.2");
  await installFlatTsrs(root, { binary: true });

  const launch = await resolveTypeScriptProtocolLaunch(root, {});

  assert.deepEqual(launch, {
    backend: "tsrs",
    command: process.execPath,
    args: [path.join(root, "node_modules", "tsrs", "bin", "tsrs"), "--lsp", "--stdio"],
    cwd: root,
    version: TSRS_VERSION,
  });
});

test("tsrs hoisted to a pnpm workspace root is selected for a nested package root", async (t) => {
  const workspace = await makeFixtureRoot(t);
  await installPnpmTsrs(workspace);
  const packageRoot = path.join(workspace, "packages", "app");
  await writeFileWithDirs(path.join(packageRoot, "tsconfig.json"), "{}");

  const launch = await resolveTypeScriptProtocolLaunch(packageRoot, {});

  assert.equal(launch?.backend, "tsrs");
  assert.deepEqual(launch?.args, [
    path.join(workspace, "node_modules", "tsrs", "bin", "tsrs"),
    "--lsp",
    "--stdio",
  ]);
  assert.equal(launch?.cwd, packageRoot);
});

test("a root without tsrs keeps native TypeScript 7 or the classic fallback", async (t) => {
  const fixture = await makeFixtureRoot(t);
  const nativeRoot = path.join(fixture, "native");
  const tsc = await installTypeScript(nativeRoot, "7.0.2");
  const classicRoot = path.join(fixture, "classic");
  await installTypeScript(classicRoot, "5.9.3");

  assert.deepEqual(await resolveTypeScriptProtocolLaunch(nativeRoot, {}), {
    backend: "tsc",
    command: tsc,
    args: ["--lsp", "--stdio"],
    cwd: nativeRoot,
    version: "7.0.2",
  });
  assert.equal(await resolveTypeScriptProtocolLaunch(classicRoot, {}), undefined);
});

test("a nearest tsrs launcher without its platform binary falls through without searching farther up", async (t) => {
  const outer = await makeFixtureRoot(t);
  await installPnpmTsrs(outer);
  const inner = path.join(outer, "project");
  const tsc = await installTypeScript(inner, "7.0.2");
  await installFlatTsrs(inner, { binary: false });

  const launch = await resolveTypeScriptProtocolLaunch(inner, {});

  assert.equal(launch?.backend, "tsc");
  assert.equal(launch?.command, tsc);
});

test("a TSRS_BINARY override naming a directory falls through to native TypeScript 7", async (t) => {
  const root = await makeFixtureRoot(t);
  const tsc = await installTypeScript(root, "7.0.2");
  await installFlatTsrs(root, { binary: true });

  const launch = await resolveTypeScriptProtocolLaunch(root, { TSRS_BINARY: root });

  assert.equal(launch?.backend, "tsc");
  assert.equal(launch?.command, tsc);
});

test("a glibc runtime in the Node diagnostic report decides gnu before the ldd --version probe", async () => {
  const { probes, calls } = scriptedLibcProbes({
    report: GLIBC_REPORT,
    lddVersionOutput: "musl libc (x86_64)",
  });

  assert.equal(await detectMuslLibc(probes), false);
  assert.deepEqual(calls, ["ldd-script", "report"]);
});

test("musl shared objects in the Node diagnostic report decide musl when no ldd exists", async () => {
  const { probes } = scriptedLibcProbes({ report: MUSL_REPORT, lddVersionOutput: "" });

  assert.equal(await detectMuslLibc(probes), true);
});

test("the /usr/bin/ldd script decides libc before the diagnostic report", async () => {
  const { probes, calls } = scriptedLibcProbes({
    lddScript: '#!/bin/sh\nexec /lib/ld-musl-x86_64.so.1 --list "$@"\n',
    report: GLIBC_REPORT,
    lddVersionOutput: "",
  });

  assert.equal(await detectMuslLibc(probes), true);
  assert.deepEqual(calls, ["ldd-script"]);
});

test("ldd --version reporting musl decides when the diagnostic report has no libc evidence", async () => {
  const { probes, calls } = scriptedLibcProbes({
    report: { header: {}, sharedObjects: [] },
    lddVersionOutput: "musl libc (x86_64)\nVersion 1.2.5",
  });

  assert.equal(await detectMuslLibc(probes), true);
  assert.deepEqual(calls, ["ldd-script", "report", "ldd-version"]);
});
