import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile, lit, map, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { logSessionStart } from "../sessionstart-logger.ts";
import { httpsGet } from "./download.ts";
import { deriveHashiCorpReleaseAsset, pickReleaseAsset } from "./github-assets.ts";
import type { ArchiveSpec, MavenJarSpec, ToolDefinition } from "./tool-catalog.ts";

export const TOOLS_LOCK_PATH = fileURLToPath(new URL("./tools.lock.json", import.meta.url));
const UPDATE_SCRIPT = "packages/choco-pi-lsp/scripts/update-tools-lock.ts";
const MAVEN_CENTRAL_BASE = "https://repo1.maven.org/maven2";

const LockedToolSchema = obj({
  version: str({ minLength: 1 }),
  assets: map(str({ pattern: "^sha256:[0-9a-f]{64}$" })),
  unpublished: opt(map(str())),
});
const ToolsLockSchema = obj({ schema_version: lit(1), tools: map(LockedToolSchema) });
const isToolsLock = compile(ToolsLockSchema).check;

export type LockedTool = Static<typeof LockedToolSchema>;
export type ToolsLock = Static<typeof ToolsLockSchema>;

export interface AssetQuery {
  match: string;
  url?: string;
}

export interface AssetLocation {
  name: string;
  url: string;
}

export interface LockedAsset extends AssetLocation {
  sha256: string;
}

export interface LockedInstall {
  version: string;
  main: LockedAsset;
  extras: LockedAsset[];
}

let lockOverride: ToolsLock | undefined;

export function _setToolsLockForTests(lock: ToolsLock | undefined): void {
  lockOverride = lock;
}

export function sha256Digest(data: Buffer): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

export function parseToolsLock(contents: string): ToolsLock {
  const parsed: unknown = JSON.parse(contents);
  if (!isToolsLock(parsed)) throw new Error("tools.lock.json does not match its schema");
  return parsed;
}

async function loadToolsLock(toolId: string): Promise<ToolsLock> {
  if (lockOverride) return lockOverride;
  try {
    return parseToolsLock(await fs.readFile(TOOLS_LOCK_PATH, "utf8"));
  } catch (err) {
    throw new Error(
      `${toolId}: the tools lock is unusable (${errorMessage(err)}); run ${UPDATE_SCRIPT}`,
      { cause: err },
    );
  }
}

export function resolveArchiveUrl(
  spec: ArchiveSpec,
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  return spec.url(platform, arch, spec.version);
}

function mavenJarUrl(spec: MavenJarSpec): string {
  const base = (spec.repoBaseUrl ?? MAVEN_CENTRAL_BASE).replace(/\/+$/, "");
  const classifier = spec.classifier ? `-${spec.classifier}` : "";
  const jarFile = `${spec.artifactId}-${spec.version}${classifier}.jar`;
  return `${base}/${spec.groupId.replace(/\./g, "/")}/${spec.artifactId}/${spec.version}/${jarFile}`;
}

export function catalogVersion(tool: ToolDefinition): string | undefined {
  return tool.github?.releaseTag ?? tool.maven?.version ?? tool.archive?.version;
}

export function assetQueries(
  tool: ToolDefinition,
  platform: string,
  arch: string,
): AssetQuery[] | undefined {
  if (tool.github) {
    const match = tool.github.assetMatch(platform, arch);
    if (!match) return undefined;
    const extras = tool.github.extraAssets?.(platform, arch) ?? [];
    return [match, ...extras].map((name) => ({ match: name }));
  }
  const url = tool.maven
    ? mavenJarUrl(tool.maven)
    : tool.archive && resolveArchiveUrl(tool.archive, platform, arch);
  return url ? [{ match: path.posix.basename(new URL(url).pathname), url }] : undefined;
}

export function derivedAsset(
  tool: ToolDefinition,
  version: string,
  query: AssetQuery,
): AssetLocation | undefined {
  if (query.url) return { name: query.match, url: query.url };
  const derived = deriveHashiCorpReleaseAsset(tool, version, query.match);
  return derived && { name: derived.name, url: derived.browser_download_url };
}

export function selectAsset(
  tool: ToolDefinition,
  version: string,
  query: AssetQuery,
  names: readonly string[],
): AssetLocation | undefined {
  const derived = derivedAsset(tool, version, query);
  if (derived) return names.includes(derived.name) ? derived : undefined;
  const name = pickReleaseAsset(
    names.map((candidate) => ({ name: candidate })),
    query.match,
  )?.name;
  if (!name || !tool.github) return undefined;
  const segments = [version, name].map(encodeURIComponent).join("/");
  return { name, url: `https://github.com/${tool.github.repo}/releases/download/${segments}` };
}

function lockedAsset(tool: ToolDefinition, locked: LockedTool, query: AssetQuery): LockedAsset {
  const asset = selectAsset(tool, locked.version, query, Object.keys(locked.assets));
  const sha256 = asset && locked.assets[asset.name];
  if (sha256) return { ...asset, sha256 };
  if (Object.values(locked.unpublished ?? {}).includes(query.match)) {
    throw new Error(
      `${tool.id}: release ${locked.version} publishes no asset for "${query.match}"`,
    );
  }
  throw new Error(
    `${tool.id}: tools.lock.json has no sha256 for "${query.match}"; run ${UPDATE_SCRIPT}`,
  );
}

export function lockedInstallFrom(
  lock: ToolsLock,
  tool: ToolDefinition,
  platform: string,
  arch: string,
): LockedInstall | undefined {
  const queries = assetQueries(tool, platform, arch);
  if (!queries) return undefined;
  const locked = Object.hasOwn(lock.tools, tool.id) ? lock.tools[tool.id] : undefined;
  if (!locked) {
    throw new Error(`${tool.id}: tools.lock.json has no entry for this tool; run ${UPDATE_SCRIPT}`);
  }
  const pinned = catalogVersion(tool);
  if (pinned !== undefined && pinned !== locked.version) {
    throw new Error(
      `${tool.id}: tools.lock.json locks ${locked.version} but the catalog pins ${pinned}; run ${UPDATE_SCRIPT}`,
    );
  }
  const [main, ...extras] = queries.map((query) => lockedAsset(tool, locked, query));
  return main && { version: locked.version, main, extras };
}

export async function resolveLockedInstall(
  tool: ToolDefinition,
): Promise<LockedInstall | undefined> {
  const lock = await loadToolsLock(tool.id);
  return lockedInstallFrom(lock, tool, process.platform, process.arch);
}

export async function downloadLockedAsset(
  tool: ToolDefinition,
  asset: LockedAsset,
): Promise<Buffer> {
  logSessionStart(`${tool.installStrategy}-install ${tool.id}: downloading ${asset.url}`);
  let data: Buffer;
  try {
    data = await httpsGet(asset.url);
  } catch (err) {
    throw new Error(`${tool.id}: download failed: ${errorMessage(err)}`, { cause: err });
  }
  const actual = sha256Digest(data);
  if (actual !== asset.sha256) {
    throw new Error(
      `${tool.id}: refused ${asset.name}: its sha256 is ${actual}, tools.lock.json expects ${asset.sha256}; the download was discarded`,
    );
  }
  return data;
}
