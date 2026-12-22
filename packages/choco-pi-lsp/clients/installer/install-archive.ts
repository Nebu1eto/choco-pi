import { errorMessage } from "@choco-pi/shared/value-guards";
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { pathExists } from "../path-exists.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { safeSpawnAsync } from "../safe-spawn.ts";
import { TOOLS_DIR } from "./install-lock.ts";
import { GITHUB_BIN_DIR, debugLog } from "./installer-env.ts";
import { assertReplacementRuns, recordInstalledRelease } from "./staged-install.ts";
import type { ArchiveSpec, ToolDefinition } from "./tool-catalog.ts";
import { downloadLockedAsset, resolveLockedInstall } from "./tools-lock.ts";

interface ArchiveInstall {
  tool: ToolDefinition;
  spec: ArchiveSpec;
  archiveBuffer: Buffer;
  archiveName: string;
  stagingName: string;
}

function isWindowsHost(): boolean {
  return process.platform === "win32";
}

export async function installArchiveTool(tool: ToolDefinition): Promise<string | undefined> {
  const spec = tool.archive;
  if (!spec) return undefined;

  const locked = await resolveLockedInstall(tool);
  if (!locked) {
    logSessionStart(
      `archive-install ${tool.id}: no archive for ${process.platform}/${process.arch} — unsupported, skipping`,
    );
    return undefined;
  }

  const install: ArchiveInstall = {
    tool,
    spec,
    archiveBuffer: await downloadLockedAsset(tool, locked.main),
    archiveName: `${tool.id}.download.${spec.kind === "zip" ? "zip" : "tgz"}`,
    stagingName: `.staging-${tool.id}`,
  };
  try {
    const installedPath = await extractAndInstall(install);
    if (installedPath) await recordInstalledRelease(tool.id, locked);
    return installedPath;
  } finally {
    await removeQuietly(path.join(TOOLS_DIR, install.archiveName));
    await removeQuietly(path.join(TOOLS_DIR, install.stagingName));
  }
}

async function removeQuietly(target: string): Promise<void> {
  await fs.rm(target, { recursive: true, force: true }).catch(() => {});
}

async function extractAndInstall(install: ArchiveInstall): Promise<string | undefined> {
  const { tool, spec } = install;
  if (!(await extractArchive(install))) return undefined;

  const stagingDir = path.join(TOOLS_DIR, install.stagingName);
  const required = requiredRelativePath(spec);
  if (!(await pathExists(path.join(stagingDir, required)))) {
    logSessionStart(`archive-install ${tool.id}: "${required}" not found after extraction`);
    return undefined;
  }
  if (spec.launcher && !isWindowsHost()) await fs.chmod(path.join(stagingDir, required), 0o750);

  const extractDir = path.join(TOOLS_DIR, tool.id);
  const probe = spec.launcher ? required : treeBinaryRelativePath(tool, required);
  await assertReplacementRuns(tool, path.join(extractDir, probe), path.join(stagingDir, probe));
  await swapDirectory(stagingDir, extractDir, path.join(TOOLS_DIR, `.previous-${tool.id}`));
  const installedPath = spec.launcher
    ? await installLauncherShim(tool, path.join(extractDir, required))
    : extractDir;
  logSessionStart(
    `archive-install ${tool.id}: installed ${spec.version} → ${installedPath} (extracted ${install.archiveBuffer.length} bytes)`,
  );
  debugLog(`[archive] installed ${tool.name} → ${installedPath}`);
  return installedPath;
}

function requiredRelativePath(spec: ArchiveSpec): string {
  const relative = path.normalize(spec.launcher ?? spec.treeMarker ?? ".");
  return spec.launcher && isWindowsHost() ? `${relative}.bat` : relative;
}

function treeBinaryRelativePath(tool: ToolDefinition, marker: string): string {
  return path.join(marker, `${tool.binaryName ?? tool.id}${isWindowsHost() ? ".exe" : ""}`);
}

async function extractArchive(install: ArchiveInstall): Promise<boolean> {
  const { tool, spec, archiveName, stagingName } = install;
  const stagingDir = path.join(TOOLS_DIR, stagingName);
  await fs.rm(stagingDir, { recursive: true, force: true });
  await fs.mkdir(stagingDir, { recursive: true });
  await fs.writeFile(path.join(TOOLS_DIR, archiveName), install.archiveBuffer);

  const stripComponents = spec.stripComponents ?? 1;
  const tarArgs = [
    spec.kind === "tgz" ? "-xzf" : "-xf",
    archiveName,
    "-C",
    stagingName,
    ...(stripComponents > 0 ? [`--strip-components=${stripComponents}`] : []),
  ];
  const tarBin = isWindowsHost()
    ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\tar.exe`
    : "tar";
  const extractResult = await safeSpawnAsync(tarBin, tarArgs, {
    cwd: TOOLS_DIR,
    timeout: 120_000,
    ignoreAmbientSignal: true,
    lifetimeCoupled: true,
  });
  if (extractResult.status === 0) return true;
  const stderr = extractResult.error?.message ?? extractResult.stderr;
  logSessionStart(`archive-install ${tool.id}: extraction failed: ${stderr}`);
  return false;
}

async function swapDirectory(source: string, target: string, previous: string): Promise<void> {
  const hadTarget = await pathExists(target);
  if (hadTarget) {
    await fs.rm(previous, { recursive: true, force: true });
    await fs.rename(target, previous);
  }
  try {
    await fs.rename(source, target);
  } catch (err) {
    if (hadTarget) await fs.rename(previous, target);
    throw new Error(`could not place ${target}: ${errorMessage(err)}`, { cause: err });
  }
  await removeQuietly(previous);
}

async function installLauncherShim(tool: ToolDefinition, launcher: string): Promise<string> {
  await fs.mkdir(GITHUB_BIN_DIR, { recursive: true });
  const binaryName = tool.binaryName ?? tool.id;
  const shimPath = path.join(GITHUB_BIN_DIR, isWindowsHost() ? `${binaryName}.bat` : binaryName);
  const shim = isWindowsHost()
    ? `@echo off\r\ncall "${launcher}" %*\r\n`
    : `#!/bin/sh\nexec "${launcher}" "$@"\n`;
  await writeFileAtomicAsync(shimPath, shim, {
    bestEffort: false,
    ...(!isWindowsHost() && { mode: 0o750 }),
  });
  return shimPath;
}
