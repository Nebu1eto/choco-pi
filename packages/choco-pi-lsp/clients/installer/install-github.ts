import fs from "node:fs/promises";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { logSessionStart } from "../sessionstart-logger.ts";
import { runCommand } from "./download.ts";
import { GITHUB_BIN_DIR, debugLog } from "./installer-env.ts";
import { commitStagedFiles, withStagedFiles } from "./staged-install.ts";
import type { ToolDefinition } from "./tool-catalog.ts";
import { getArchiveBinaryCandidates, getGitHubInstalledBinaryName } from "./tool-resolution.ts";
import { downloadLockedAsset, resolveLockedInstall } from "./tools-lock.ts";

interface StagedAsset {
  tool: ToolDefinition;
  assetName: string;
  assetBuffer: Buffer;
  stagingDir: string;
  stagedPath: string;
}

export async function installGitHubTool(tool: ToolDefinition): Promise<string | undefined> {
  if (!tool.github) return undefined;

  const locked = await resolveLockedInstall(tool);
  if (!locked) {
    logSessionStart(
      `github-install ${tool.id}: unsupported platform=${process.platform} arch=${process.arch}`,
    );
    return undefined;
  }

  const assetBuffer = await downloadLockedAsset(tool, locked.main);
  const extras: Array<{ name: string; data: Buffer }> = [];
  for (const extra of locked.extras) {
    extras.push({ name: extra.name, data: await downloadLockedAsset(tool, extra) });
  }

  const main = getGitHubInstalledBinaryName(
    tool.binaryName ?? tool.id,
    process.platform,
    locked.main.name,
  );
  return withStagedFiles(tool.id, async (stagingDir) => {
    const staged = await stageAssetBinary({
      tool,
      assetName: locked.main.name,
      assetBuffer,
      stagingDir,
      stagedPath: path.join(stagingDir, main),
    });
    if (!staged) return undefined;
    for (const { name, data } of extras) {
      await fs.writeFile(path.join(stagingDir, name), data, { mode: 0o750 });
    }
    const support = [...extras.map(({ name }) => name), ...archiveCompanions(tool)];
    const destPath = await commitStagedFiles(tool, locked, stagingDir, { main, support });
    debugLog(`[github] installed ${tool.name} → ${destPath}`);
    logSessionStart(`github-install ${tool.id}: installed ${locked.version} → ${destPath}`);
    return destPath;
  });
}

function archiveCompanions(tool: ToolDefinition): readonly string[] {
  return tool.github?.archiveCompanions?.(process.platform) ?? [];
}

async function stageAssetBinary(target: StagedAsset): Promise<boolean> {
  const { assetName, assetBuffer, stagedPath } = target;
  if (assetName.endsWith(".tar.gz") || assetName.endsWith(".tar.xz")) {
    return stageArchiveBinary(target, "tar", (archivePath, extractDir) =>
      runCommand("tar", ["xf", archivePath, "-C", extractDir], GITHUB_BIN_DIR),
    );
  }
  if (assetName.endsWith(".zip")) {
    return stageArchiveBinary(target, "zip", extractZip);
  }
  const binary = assetName.endsWith(".gz") ? await gunzipBuffer(assetBuffer) : assetBuffer;
  await fs.writeFile(stagedPath, binary, { mode: 0o750 });
  return true;
}

function gunzipBuffer(compressed: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    gunzip.on("data", (chunk: Buffer) => chunks.push(chunk));
    gunzip.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
    gunzip.on("error", reject);
    gunzip.end(compressed);
  });
}

function extractZip(archivePath: string, extractDir: string): Promise<boolean> {
  if (process.platform === "win32") {
    return runCommand(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Expand-Archive -LiteralPath '${archivePath}' -DestinationPath '${extractDir}' -Force`,
      ],
      GITHUB_BIN_DIR,
    );
  }
  return runCommand("unzip", ["-q", "-o", archivePath, "-d", extractDir], GITHUB_BIN_DIR);
}

async function stageArchiveBinary(
  target: StagedAsset,
  archiveLabel: "tar" | "zip",
  extract: (archivePath: string, extractDir: string) => Promise<boolean>,
): Promise<boolean> {
  const { tool, assetName, stagingDir, stagedPath } = target;
  const downloadDir = path.join(stagingDir, "download");
  const extractDir = path.join(stagingDir, "extract");
  await Promise.all([fs.mkdir(downloadDir), fs.mkdir(extractDir)]);
  const archivePath = path.join(downloadDir, assetName);
  await fs.writeFile(archivePath, target.assetBuffer);

  if (!(await extract(archivePath, extractDir))) {
    logSessionStart(
      `github-install ${tool.id}: ${archiveLabel} extraction failed for ${assetName}`,
    );
    return false;
  }

  const binaryName = tool.github?.binaryInArchive ?? tool.binaryName ?? tool.id;
  const candidates = getArchiveBinaryCandidates(binaryName, process.platform, assetName);
  const srcBinary = await findFirstFileRecursive(extractDir, candidates);
  if (!srcBinary) {
    logSessionStart(
      `github-install ${tool.id}: binary candidates ${JSON.stringify(
        candidates,
      )} not found in ${archiveLabel} ${assetName}`,
    );
    return false;
  }
  for (const name of archiveCompanions(tool)) {
    const companion = await findFirstFileRecursive(extractDir, [name]);
    if (!companion) {
      logSessionStart(
        `github-install ${tool.id}: ${name} not found in ${archiveLabel} ${assetName}`,
      );
      return false;
    }
    await fs.rename(companion, path.join(stagingDir, name));
  }
  await fs.rename(srcBinary, stagedPath);
  if (process.platform !== "win32") await fs.chmod(stagedPath, 0o750);
  return true;
}

async function findFirstFileRecursive(dir: string, names: string[]): Promise<string | undefined> {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findFirstFileRecursive(full, names);
      if (found) return found;
    } else if (wanted.has(entry.name.toLowerCase())) {
      return full;
    }
  }
  return undefined;
}
