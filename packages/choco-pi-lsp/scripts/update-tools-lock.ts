import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { arr, compile, nullable, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { errorCode, errorMessage } from "@choco-pi/shared/value-guards";
import { writeFileAtomicAsync } from "../clients/atomic-write.ts";
import { githubApiAuthHeaders, httpsGet } from "../clients/installer/download.ts";
import { pickReleaseAsset } from "../clients/installer/github-assets.ts";
import { TOOLS, type ToolDefinition } from "../clients/installer/tool-catalog.ts";
import {
  assetQueries,
  catalogVersion,
  derivedAsset,
  lockedInstallFrom,
  parseToolsLock,
  sha256Digest,
  TOOLS_LOCK_PATH,
  type AssetLocation,
  type AssetQuery,
  type LockedTool,
  type ToolsLock,
} from "../clients/installer/tools-lock.ts";

export const LOCK_TARGETS = ["darwin", "linux", "win32"].flatMap((platform) =>
  ["arm64", "x64"].map((arch) => ({ platform, arch, label: `${platform}-${arch}` })),
);

const ReleaseSchema = obj(
  {
    tag_name: str(),
    assets: arr(
      obj(
        { name: str(), browser_download_url: str(), digest: opt(nullable(str())) },
        { open: true },
      ),
    ),
  },
  { open: true },
);
const isRelease = compile(ReleaseSchema).check;
type Release = Static<typeof ReleaseSchema>;

export interface LockUpdateOptions {
  latest: boolean;
  toolIds: readonly string[];
  report: (line: string) => void;
}

function sortedRecord<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));
}

async function fetchRelease(repo: string, selector: string): Promise<Release> {
  const url = `https://api.github.com/repos/${repo}/releases/${selector}`;
  const parsed: unknown = JSON.parse(
    (await httpsGet(url, 5, githubApiAuthHeaders())).toString("utf8"),
  );
  if (!isRelease(parsed)) throw new Error(`unexpected release metadata from ${url}`);
  return parsed;
}

function releaseOf(url: string): { repo: string; tag: string } | undefined {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\//.exec(url);
  return match?.[1] && match[2] ? { repo: match[1], tag: match[2] } : undefined;
}

async function fetchToolRelease(
  tool: ToolDefinition,
  locked: LockedTool | undefined,
  latest: boolean,
): Promise<Release | undefined> {
  if (tool.github) {
    const tag = catalogVersion(tool) ?? (latest ? undefined : locked?.version);
    const selector = tag ? `tags/${encodeURIComponent(tag)}` : "latest";
    return fetchRelease(tool.github.repo, selector);
  }
  const urls = LOCK_TARGETS.flatMap(
    ({ platform, arch }) => assetQueries(tool, platform, arch) ?? [],
  );
  const source = urls[0]?.url ? releaseOf(urls[0].url) : undefined;
  return source && fetchRelease(source.repo, `tags/${encodeURIComponent(source.tag)}`);
}

async function digestOf(asset: AssetLocation, release: Release | undefined): Promise<string> {
  const digest = release?.assets.find((candidate) => candidate.name === asset.name)?.digest;
  return digest ?? sha256Digest(await httpsGet(asset.url));
}

function publishedAsset(
  tool: ToolDefinition,
  version: string,
  query: AssetQuery,
  release: Release | undefined,
): AssetLocation | undefined {
  const derived = derivedAsset(tool, version, query);
  if (derived) return derived;
  const picked = release && pickReleaseAsset(release.assets, query.match);
  return picked && { name: picked.name, url: picked.browser_download_url };
}

function assertNotReplaced(tool: ToolDefinition, previous: LockedTool, next: LockedTool): void {
  if (previous.version !== next.version) return;
  for (const [name, sha256] of Object.entries(next.assets)) {
    const known = previous.assets[name];
    if (known !== undefined && known !== sha256) {
      throw new Error(
        `${name} of ${next.version} changed from ${known} to ${sha256}; if that is expected, delete the "${tool.id}" entry and run again`,
      );
    }
  }
}

function assertResolvable(tool: ToolDefinition, entry: LockedTool, expected: Map<string, string>) {
  const lock: ToolsLock = { schema_version: 1, tools: { [tool.id]: entry } };
  for (const { platform, arch, label } of LOCK_TARGETS) {
    const name = expected.get(label);
    if (name === undefined) continue;
    const resolved = lockedInstallFrom(lock, tool, platform, arch)?.main.name;
    if (resolved !== name) {
      throw new Error(`${label} selects ${name} from the release but ${resolved} from the lock`);
    }
  }
}

async function lockTool(
  tool: ToolDefinition,
  previous: LockedTool | undefined,
  { latest, report }: LockUpdateOptions,
): Promise<LockedTool> {
  const release = await fetchToolRelease(tool, previous, latest);
  const version = tool.github ? release?.tag_name : catalogVersion(tool);
  if (!version) throw new Error("no version to lock");
  const assets = new Map<string, string>();
  const unpublished = new Map<string, string>();
  const mainAssets = new Map<string, string>();
  for (const { platform, arch, label } of LOCK_TARGETS) {
    const queries = assetQueries(tool, platform, arch);
    if (!queries) {
      report(`${tool.id}: ${label} is not in the selection table`);
      continue;
    }
    const published = queries.map((query) => publishedAsset(tool, version, query, release));
    const missing = queries.find((_query, index) => published[index] === undefined);
    if (missing) {
      unpublished.set(label, missing.match);
      report(`${tool.id}: ${version} has no asset for ${label} ("${missing.match}")`);
      continue;
    }
    for (const asset of published) {
      if (asset && !assets.has(asset.name)) assets.set(asset.name, await digestOf(asset, release));
    }
    if (published[0]) mainAssets.set(label, published[0].name);
  }
  const entry: LockedTool = {
    version,
    assets: sortedRecord(assets),
    ...(unpublished.size > 0 && { unpublished: sortedRecord(unpublished) }),
  };
  if (previous) assertNotReplaced(tool, previous, entry);
  assertResolvable(tool, entry, mainAssets);
  return entry;
}

export async function updateToolsLock(
  current: ToolsLock,
  options: LockUpdateOptions,
): Promise<ToolsLock> {
  const releaseTools = TOOLS.filter((tool) => tool.github ?? tool.maven ?? tool.archive);
  const unknownId = options.toolIds.find((id) => !releaseTools.some((tool) => tool.id === id));
  if (unknownId) throw new Error(`${unknownId} is not a downloaded tool`);
  const tools = new Map<string, LockedTool>();
  for (const tool of releaseTools) {
    const previous = current.tools[tool.id];
    if (previous && options.toolIds.length > 0 && !options.toolIds.includes(tool.id)) {
      tools.set(tool.id, previous);
      continue;
    }
    try {
      tools.set(tool.id, await lockTool(tool, previous, options));
    } catch (err) {
      throw new Error(`${tool.id}: ${errorMessage(err)}`, { cause: err });
    }
  }
  const next: ToolsLock = { schema_version: 1, tools: sortedRecord(tools) };
  return parseToolsLock(JSON.stringify(next));
}

async function readCurrentLock(): Promise<ToolsLock> {
  try {
    return parseToolsLock(await readFile(TOOLS_LOCK_PATH, "utf8"));
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { schema_version: 1, tools: {} };
    throw err;
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { latest: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const lock = await updateToolsLock(await readCurrentLock(), {
    latest: values.latest,
    toolIds: positionals,
    report: (line) => process.stdout.write(`${line}\n`),
  });
  await writeFileAtomicAsync(TOOLS_LOCK_PATH, `${JSON.stringify(lock, null, 2)}\n`, {
    bestEffort: false,
  });
  process.stdout.write(`${TOOLS_LOCK_PATH}: ${Object.keys(lock.tools).length} tools locked\n`);
}

if (import.meta.main) await main();
