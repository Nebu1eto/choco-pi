import { isRuntimeFunction } from "../../tools/runtime-values.ts";
import { errorMessage } from "@choco-pi/shared/value-guards";
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { safeSpawnAsync } from "../safe-spawn.ts";
import { httpsGet } from "./download.ts";
import { TOOLS_DIR } from "./install-lock.ts";
import { GITHUB_BIN_DIR, debugLog } from "./installer-env.ts";
import type { ArchiveSpec, ToolDefinition } from "./tool-catalog.ts";

function isArchiveUrlResolver(
  value: ArchiveSpec["url"],
): value is (platform: string, arch: string) => string | undefined {
  return isRuntimeFunction(value);
}

export function resolveArchiveUrl(
  spec: ArchiveSpec,
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  return isArchiveUrlResolver(spec.url) ? spec.url(platform, arch) : spec.url;
}

interface ArchiveInstall {
  tool: ToolDefinition;
  spec: ArchiveSpec;
  archiveBuffer: Buffer;
  archiveName: string;
  extractDir: string;
  tmpArchive: string;
}

function isWindowsHost(): boolean {
  return process.platform === "win32";
}

export async function installArchiveTool(tool: ToolDefinition): Promise<string | undefined> {
  const spec = tool.archive;
  if (!spec) return undefined;

  const url = resolveArchiveUrl(spec);
  if (!url) {
    logSessionStart(
      `archive-install ${tool.id}: no archive for ${process.platform}/${process.arch} — unsupported, skipping`,
    );
    return undefined;
  }

  const archiveBuffer = await downloadArchive(tool, url);
  if (!archiveBuffer) return undefined;

  const archiveName = `${tool.id}.download.${spec.kind === "zip" ? "zip" : "tgz"}`;
  const install: ArchiveInstall = {
    tool,
    spec,
    archiveBuffer,
    archiveName,
    extractDir: path.join(TOOLS_DIR, tool.id),
    tmpArchive: path.join(TOOLS_DIR, archiveName),
  };
  try {
    return await extractAndInstall(install);
  } catch (err) {
    await fs.rm(install.tmpArchive, { force: true }).catch(() => {});
    logSessionStart(`archive-install ${tool.id}: install failed: ${errorMessage(err)}`);
    return undefined;
  }
}

async function downloadArchive(tool: ToolDefinition, url: string): Promise<Buffer | undefined> {
  logSessionStart(`archive-install ${tool.id}: downloading ${url}`);
  try {
    return await httpsGet(url);
  } catch (err) {
    logSessionStart(`archive-install ${tool.id}: download failed: ${errorMessage(err)}`);
    return undefined;
  }
}

async function extractAndInstall(install: ArchiveInstall): Promise<string | undefined> {
  const extracted = await extractArchive(install);
  if (!extracted) return undefined;
  if (!install.spec.launcher) return installTreeBundle(install);
  return installLauncherShim(install, install.spec.launcher);
}

async function extractArchive(install: ArchiveInstall): Promise<boolean> {
  const { tool, spec, extractDir, tmpArchive } = install;
  await fs.mkdir(TOOLS_DIR, { recursive: true });
  await fs.rm(extractDir, { recursive: true, force: true });
  await fs.mkdir(extractDir, { recursive: true });
  await fs.writeFile(tmpArchive, install.archiveBuffer);

  const stripComponents = spec.stripComponents ?? 1;
  const tarArgs = [
    spec.kind === "tgz" ? "-xzf" : "-xf",
    install.archiveName,
    "-C",
    tool.id,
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
  await fs.rm(tmpArchive, { force: true });
  if (extractResult.status !== 0) {
    const stderr = extractResult.error?.message ?? extractResult.stderr;
    logSessionStart(`archive-install ${tool.id}: extraction failed: ${stderr}`);
    return false;
  }
  return true;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function installTreeBundle(install: ArchiveInstall): Promise<string | undefined> {
  const { tool, spec, extractDir } = install;
  const marker = spec.treeMarker
    ? path.join(extractDir, ...spec.treeMarker.split("/"))
    : extractDir;
  if (!(await pathExists(marker))) {
    logSessionStart(
      `archive-install ${tool.id}: tree marker not found at ${marker} after extraction`,
    );
    return undefined;
  }
  logSessionStart(
    `archive-install ${tool.id}: installed tree bundle → ${extractDir} (extracted ${install.archiveBuffer.length} bytes)`,
  );
  debugLog(`[archive] installed ${tool.name} bundle → ${extractDir}`);
  return extractDir;
}

async function installLauncherShim(
  install: ArchiveInstall,
  launcher: string,
): Promise<string | undefined> {
  const { tool } = install;
  const innerLauncher = path.join(install.extractDir, ...launcher.split("/"));
  const resolvedInner = isWindowsHost() ? `${innerLauncher}.bat` : innerLauncher;
  if (!(await pathExists(resolvedInner))) {
    logSessionStart(
      `archive-install ${tool.id}: launcher not found at ${resolvedInner} after extraction`,
    );
    return undefined;
  }
  if (!isWindowsHost()) await fs.chmod(resolvedInner, 0o750).catch(() => {});

  await fs.mkdir(GITHUB_BIN_DIR, { recursive: true });
  const binaryName = tool.binaryName ?? tool.id;
  const shimPath = path.join(GITHUB_BIN_DIR, isWindowsHost() ? `${binaryName}.bat` : binaryName);
  await writeLauncherShim(shimPath, resolvedInner);
  logSessionStart(
    `archive-install ${tool.id}: installed → ${shimPath} (extracted ${install.archiveBuffer.length} bytes)`,
  );
  debugLog(`[archive] installed ${tool.name} → ${shimPath}`);
  return shimPath;
}

async function writeLauncherShim(shimPath: string, resolvedInner: string): Promise<void> {
  if (isWindowsHost()) {
    await writeFileAtomicAsync(shimPath, `@echo off\r\ncall "${resolvedInner}" %*\r\n`, {
      bestEffort: false,
    });
    return;
  }
  await writeFileAtomicAsync(shimPath, `#!/bin/sh\nexec "${resolvedInner}" "$@"\n`, {
    bestEffort: false,
    mode: 0o750,
  });
}
