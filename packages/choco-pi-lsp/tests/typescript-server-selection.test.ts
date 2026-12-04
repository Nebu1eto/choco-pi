import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  resolveTsrsPlatformPackageName,
  resolveTypeScriptProtocolLaunch,
} from "../clients/lsp/typescript-launch.ts";

const TSRS_VERSION = "7.1.0-beta.tsrs9";
const EXE_NAME = process.platform === "win32" ? "tsrs.exe" : "tsrs";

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
