import fs from "node:fs/promises";
import path from "node:path";
import { arr, compile, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { createGunzip } from "node:zlib";
import { logSessionStart } from "../sessionstart-logger.ts";
import { githubApiAuthHeaders, httpsGet, runCommand } from "./download.ts";
import { deriveHashiCorpReleaseAsset, pickReleaseAsset } from "./github-assets.ts";
import { GITHUB_BIN_DIR, debugLog } from "./installer-env.ts";
import type { ToolDefinition } from "./tool-catalog.ts";
import { getArchiveBinaryCandidates, getGitHubInstalledBinaryName } from "./tool-resolution.ts";

const GitHubReleaseSchema = obj(
  {
    tag_name: opt(str()),
    assets: arr(obj({ name: str(), browser_download_url: str() }, { open: true })),
  },
  { open: true },
);
const isGitHubRelease = compile(GitHubReleaseSchema).check;

type GitHubRelease = Static<typeof GitHubReleaseSchema>;
type GitHubSpec = NonNullable<ToolDefinition["github"]>;
type ReleaseAsset = GitHubRelease["assets"][number];

interface AssetInstallTarget {
  tool: ToolDefinition;
  spec: GitHubSpec;
  assetName: string;
  assetBuffer: Buffer;
  destPath: string;
  binaryName: string;
  platform: NodeJS.Platform;
}

export async function installGitHubTool(tool: ToolDefinition): Promise<string | undefined> {
  const spec = tool.github;
  if (!spec) return undefined;

  const platform = process.platform;
  const arch = process.arch;
  const assetSubstring = spec.assetMatch(platform, arch);
  if (!assetSubstring) {
    logSessionStart(`github-install ${tool.id}: unsupported platform=${platform} arch=${arch}`);
    return undefined;
  }

  const release = await fetchLatestRelease(tool, spec);
  if (!release) return undefined;

  const asset =
    pickReleaseAsset(release.assets, assetSubstring) ??
    deriveHashiCorpReleaseAsset(tool, release.tag_name, assetSubstring);
  if (!asset) {
    logSessionStart(`github-install ${tool.id}: no asset matched "${assetSubstring}"`);
    return undefined;
  }

  const assetBuffer = await downloadReleaseAsset(tool, asset);
  if (!assetBuffer) return undefined;

  await fs.mkdir(GITHUB_BIN_DIR, { recursive: true });

  const binaryName = tool.binaryName ?? tool.id;
  const finalBinaryName = getGitHubInstalledBinaryName(binaryName, platform, asset.name);
  const destPath = path.join(GITHUB_BIN_DIR, finalBinaryName);

  const installed = await installAssetBinary({
    tool,
    spec,
    assetName: asset.name,
    assetBuffer,
    destPath,
    binaryName,
    platform,
  });
  if (!installed) return undefined;

  const extrasInstalled = await installExtraAssets(
    tool,
    release,
    spec.extraAssets?.(platform, arch) ?? [],
  );
  if (!extrasInstalled) return undefined;

  debugLog(`[github] installed ${tool.name} → ${destPath}`);
  logSessionStart(`github-install ${tool.id}: installed → ${destPath}`);
  return destPath;
}

async function fetchLatestRelease(
  tool: ToolDefinition,
  spec: GitHubSpec,
): Promise<GitHubRelease | undefined> {
  logSessionStart(`github-install ${tool.id}: fetching release metadata from ${spec.repo}`);
  let releaseJson: unknown;
  try {
    const body = await httpsGet(
      `https://api.github.com/repos/${spec.repo}/releases/latest`,
      5,
      githubApiAuthHeaders(),
    );
    releaseJson = JSON.parse(body.toString("utf8"));
  } catch (err) {
    logSessionStart(`github-install ${tool.id}: release fetch failed: ${errorMessage(err)}`);
    return undefined;
  }
  if (!isGitHubRelease(releaseJson)) {
    logSessionStart(`github-install ${tool.id}: release metadata had an unexpected shape`);
    return undefined;
  }
  return releaseJson;
}

async function downloadReleaseAsset(
  tool: ToolDefinition,
  asset: ReleaseAsset,
): Promise<Buffer | undefined> {
  logSessionStart(`github-install ${tool.id}: downloading ${asset.name}`);
  debugLog(`[github] downloading ${asset.name} from ${asset.browser_download_url}`);

  const downloadStart = Date.now();
  try {
    const assetBuffer = await httpsGet(asset.browser_download_url);
    logSessionStart(
      `github-install ${tool.id}: downloaded ${asset.name} (${assetBuffer.length} bytes, ${Date.now() - downloadStart}ms)`,
    );
    return assetBuffer;
  } catch (err) {
    logSessionStart(`github-install ${tool.id}: download failed: ${errorMessage(err)}`);
    return undefined;
  }
}

async function installAssetBinary(target: AssetInstallTarget): Promise<boolean> {
  try {
    return await writeAssetBinary(target);
  } catch (err) {
    logSessionStart(`github-install ${target.tool.id}: install failed: ${errorMessage(err)}`);
    return false;
  }
}

async function writeAssetBinary(target: AssetInstallTarget): Promise<boolean> {
  const { assetName, assetBuffer, destPath } = target;
  if (assetName.endsWith(".gz") && !assetName.endsWith(".tar.gz")) {
    await writeFileAtomicAsync(destPath, await gunzipBuffer(assetBuffer), {
      bestEffort: false,
      mode: 0o750,
    });
    return true;
  }
  if (assetName.endsWith(".tar.gz") || assetName.endsWith(".tar.xz")) {
    return extractArchiveBinary(target, "tar", (archivePath, extractDir) =>
      runCommand("tar", ["xf", archivePath, "-C", extractDir], GITHUB_BIN_DIR),
    );
  }
  if (assetName.endsWith(".zip")) {
    return extractArchiveBinary(target, "zip", (archivePath, extractDir) =>
      extractZip(target.platform, archivePath, extractDir),
    );
  }
  await writeFileAtomicAsync(destPath, assetBuffer, {
    bestEffort: false,
    mode: 0o750,
  });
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

function extractZip(
  platform: NodeJS.Platform,
  archivePath: string,
  extractDir: string,
): Promise<boolean> {
  if (platform === "win32") {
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

async function extractArchiveBinary(
  target: AssetInstallTarget,
  archiveLabel: "tar" | "zip",
  extract: (archivePath: string, extractDir: string) => Promise<boolean>,
): Promise<boolean> {
  const { tool, spec, assetName, platform } = target;
  const tmpArchive = path.join(GITHUB_BIN_DIR, `_tmp_${assetName}`);
  await fs.writeFile(tmpArchive, target.assetBuffer);
  const tmpDir = path.join(GITHUB_BIN_DIR, `_tmp_extract_${tool.id}`);
  await fs.mkdir(tmpDir, { recursive: true });

  const extracted = await extract(tmpArchive, tmpDir);
  await fs.rm(tmpArchive, { force: true });

  if (!extracted) {
    await fs.rm(tmpDir, { recursive: true, force: true });
    logSessionStart(
      `github-install ${tool.id}: ${archiveLabel} extraction failed for ${assetName}`,
    );
    return false;
  }

  const archiveBinaryName = spec.binaryInArchive ?? target.binaryName;
  const candidates = getArchiveBinaryCandidates(archiveBinaryName, platform, assetName);
  const srcBinary = await findFirstFileRecursive(tmpDir, candidates);
  if (!srcBinary) {
    await fs.rm(tmpDir, { recursive: true, force: true });
    logSessionStart(
      `github-install ${tool.id}: binary candidates ${JSON.stringify(
        candidates,
      )} not found in ${archiveLabel} ${assetName}`,
    );
    return false;
  }
  await fs.rename(srcBinary, target.destPath);
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (platform !== "win32") await fs.chmod(target.destPath, 0o750);
  return true;
}

async function installExtraAssets(
  tool: ToolDefinition,
  release: GitHubRelease,
  extraNames: readonly string[],
): Promise<boolean> {
  for (const extraName of extraNames) {
    const extraAsset = release.assets.find((a) => a.name === extraName);
    if (!extraAsset) {
      logSessionStart(`github-install ${tool.id}: required extra asset "${extraName}" not found`);
      return false;
    }
    const installed = await installExtraAsset(tool, extraName, extraAsset);
    if (!installed) return false;
  }
  return true;
}

async function installExtraAsset(
  tool: ToolDefinition,
  extraName: string,
  extraAsset: ReleaseAsset,
): Promise<boolean> {
  try {
    const extraBuffer = await httpsGet(extraAsset.browser_download_url);
    await writeFileAtomicAsync(path.join(GITHUB_BIN_DIR, extraName), extraBuffer, {
      bestEffort: false,
      mode: 0o750,
    });
    logSessionStart(
      `github-install ${tool.id}: installed extra asset ${extraName} (${extraBuffer.length} bytes)`,
    );
    return true;
  } catch (err) {
    logSessionStart(
      `github-install ${tool.id}: extra asset ${extraName} download failed: ${errorMessage(err)}`,
    );
    return false;
  }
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
