import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { foldAgentBrowserFilesystemIdentity } from "../../argv-grammar.ts";
import { parseWaitCommandTokens } from "../../argv-descriptor.ts";

const SCREENSHOT_BOOLEAN_FLAGS = new Set(["--annotate", "--full", "-f"]);
const SCREENSHOT_VALUE_FLAGS = new Set([
  "--screenshot-dir",
  "--screenshot-format",
  "--screenshot-quality",
]);
const SCREENSHOT_IMAGE_EXTENSIONS = [".jpeg", ".jpg", ".png", ".webp"];

function isSingleScreenshotPathToken(token: string): boolean {
  const explicitlyRelative = token.startsWith("./") || token.startsWith("../");
  if (
    token.startsWith("#") ||
    token.startsWith("@") ||
    (token.startsWith(".") && !explicitlyRelative && !token.includes("/"))
  )
    return false;
  return (
    explicitlyRelative ||
    token.includes("/") ||
    SCREENSHOT_IMAGE_EXTENSIONS.some((extension) => token.endsWith(extension))
  );
}

function getScreenshotPositionalIndices(commandTokens: string[]): number[] {
  if (commandTokens[0] !== "screenshot") return [];
  const positionalIndices: number[] = [];
  for (let index = 1; index < commandTokens.length; index += 1) {
    const token = commandTokens[index];
    if (SCREENSHOT_VALUE_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (SCREENSHOT_BOOLEAN_FLAGS.has(token)) continue;
    positionalIndices.push(index);
  }

  return positionalIndices;
}

export function getScreenshotPathTokenIndex(commandTokens: string[]): number | undefined {
  const positionalIndices = getScreenshotPositionalIndices(commandTokens);
  if (positionalIndices.length === 0) return undefined;
  const candidateIndex =
    positionalIndices.length >= 2 ? positionalIndices[1] : positionalIndices[0];
  const candidate = commandTokens[candidateIndex];
  if (positionalIndices.length >= 2 || isSingleScreenshotPathToken(candidate)) {
    return candidateIndex;
  }
  return undefined;
}

const DIFF_SCREENSHOT_VALUE_FLAGS = new Set([
  "-b",
  "--baseline",
  "-o",
  "--output",
  "-s",
  "--selector",
  "-t",
  "--threshold",
]);

function getDiffScreenshotOutputPath(commandTokens: string[]): string | undefined {
  let outputPath: string | undefined;
  for (let index = 2; index < commandTokens.length; index += 1) {
    const token = commandTokens[index];
    if (!DIFF_SCREENSHOT_VALUE_FLAGS.has(token)) continue;
    const value = commandTokens[index + 1];
    if (value === undefined) return undefined;
    if (token === "-o" || token === "--output") outputPath = value;
    index += 1;
  }
  return outputPath;
}

function foldArtifactPath(path: string, platform: NodeJS.Platform): string {
  return foldAgentBrowserFilesystemIdentity(path, platform);
}

const MAX_ARTIFACT_SYMLINK_HOPS = 32;

async function readInodeIdentity(canonicalPath: string): Promise<string | undefined> {
  try {
    const stats = await stat(canonicalPath, { bigint: true });
    return stats.ino > 0n ? `inode:${stats.dev}:${stats.ino}` : undefined;
  } catch {
    return undefined;
  }
}

async function identifyExistingArtifactPath(
  cursor: string,
  suffix: string[],
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  try {
    const canonicalPath = join(await realpath(cursor), ...suffix);
    return (await readInodeIdentity(canonicalPath)) ?? foldArtifactPath(canonicalPath, platform);
  } catch {
    return undefined;
  }
}

async function readSymlinkTarget(path: string): Promise<string | undefined> {
  try {
    return (await lstat(path)).isSymbolicLink()
      ? resolve(dirname(path), await readlink(path))
      : undefined;
  } catch {
    return undefined;
  }
}

function recordSymlinkHop(symlinkPath: string, absolutePath: string, seenSymlinks: Set<string>) {
  if (seenSymlinks.has(symlinkPath))
    throw new Error(`Artifact destination contains a symlink loop: ${absolutePath}`);
  if (seenSymlinks.size >= MAX_ARTIFACT_SYMLINK_HOPS)
    throw new Error(`Artifact destination has too many symlink hops: ${absolutePath}`);
  seenSymlinks.add(symlinkPath);
}

async function canonicalizeArtifactPath(
  absolutePath: string,
  platform: NodeJS.Platform,
  seenSymlinks: Set<string>,
): Promise<string> {
  let cursor = absolutePath;
  const suffix: string[] = [];
  while (true) {
    const identity = await identifyExistingArtifactPath(cursor, suffix, platform);
    if (identity !== undefined) return identity;
    const symlinkTarget = await readSymlinkTarget(cursor);
    if (symlinkTarget) {
      recordSymlinkHop(cursor, absolutePath, seenSymlinks);
      return canonicalizeArtifactPath(join(symlinkTarget, ...suffix), platform, seenSymlinks);
    }
    const parent = dirname(cursor);
    if (parent === cursor) return foldArtifactPath(absolutePath, platform);
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
}

export function canonicalizeExplicitArtifactDestination(
  cwd: string,
  destination: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  return canonicalizeArtifactPath(resolve(cwd, destination), platform, new Set());
}

type ArtifactDestinationReader = (commandTokens: string[]) => string | undefined;

function readTokenWhenSubcommand(
  subcommands: readonly string[],
  tokenIndex: number,
): ArtifactDestinationReader {
  return (commandTokens) =>
    subcommands.includes(commandTokens[1]) ? commandTokens[tokenIndex] : undefined;
}

function readScreenshotDestination(commandTokens: string[]): string | undefined {
  const index = getScreenshotPathTokenIndex(commandTokens);
  return index === undefined ? undefined : commandTokens[index];
}

function readDiffScreenshotDestination(commandTokens: string[]): string | undefined {
  return commandTokens[1] === "screenshot" ? getDiffScreenshotOutputPath(commandTokens) : undefined;
}

function readHarStopDestination(commandTokens: string[]): string | undefined {
  return commandTokens[1] === "har" && commandTokens[2] === "stop" ? commandTokens[3] : undefined;
}

const ARTIFACT_DESTINATION_READERS = new Map<string, ArtifactDestinationReader>([
  ["screenshot", readScreenshotDestination],
  ["download", (commandTokens) => commandTokens[2]],
  ["pdf", (commandTokens) => commandTokens[1]],
  ["wait", (commandTokens) => parseWaitCommandTokens(commandTokens).downloadPath],
  ["state", readTokenWhenSubcommand(["save"], 2)],
  ["diff", readDiffScreenshotDestination],
  ["network", readHarStopDestination],
  ["trace", readTokenWhenSubcommand(["stop"], 2)],
  ["profiler", readTokenWhenSubcommand(["stop"], 2)],
  ["record", readTokenWhenSubcommand(["start", "restart"], 2)],
]);

export function getExplicitArtifactDestination(commandTokens: string[]): string | undefined {
  return ARTIFACT_DESTINATION_READERS.get(commandTokens[0])?.(commandTokens);
}
