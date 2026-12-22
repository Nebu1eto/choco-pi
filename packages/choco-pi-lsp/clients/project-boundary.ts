import { realpath } from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { pathExists } from "./path-exists.ts";

export interface OutsideCommand {
  readonly command: string;
  readonly searchPath: string;
}

const PROJECT_BIN_SUFFIX = path.join("node_modules", ".bin");

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  if (relative === ".." || relative.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(relative);
}

async function canonicalPath(candidate: string): Promise<string | undefined> {
  try {
    return await realpath(candidate);
  } catch {
    return undefined;
  }
}

async function projectBoundary(projectDir: string): Promise<string> {
  let directory = (await canonicalPath(projectDir)) ?? path.resolve(projectDir);
  let boundary = directory;
  for (;;) {
    if (await pathExists(path.join(directory, ".git"))) boundary = directory;
    const parent = path.dirname(directory);
    if (parent === directory) return boundary;
    directory = parent;
  }
}

async function outsideDirectory(entry: string, boundary: string): Promise<string | undefined> {
  if (!path.isAbsolute(entry) || path.normalize(entry).endsWith(PROJECT_BIN_SUFFIX)) {
    return undefined;
  }
  const canonical = await canonicalPath(entry);
  if (canonical === undefined) return undefined;
  return isWithin(boundary, canonical) || isWithin(boundary, path.resolve(entry))
    ? undefined
    : entry;
}

function executableNames(command: string): string[] {
  if (process.platform !== "win32" || path.extname(command) !== "") return [command];
  return [".exe", ".cmd", ".bat", ".com"].map((extension) => `${command}${extension}`);
}

async function firstOutsideFile(
  candidates: readonly string[],
  boundary: string,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    const canonical = await canonicalPath(candidate);
    if (canonical !== undefined && !isWithin(boundary, canonical)) return candidate;
  }
  return undefined;
}

export async function resolveCommandOutsideProject(
  command: string,
  searchPath: string,
  projectDir: string,
): Promise<OutsideCommand | undefined> {
  const boundary = await projectBoundary(projectDir);
  const entries = await mapBounded(searchPath.split(path.delimiter), FS_FAN_OUT_LIMIT, (entry) =>
    outsideDirectory(entry, boundary),
  );
  const directories = entries.filter((entry): entry is string => entry !== undefined);
  const candidates = path.isAbsolute(command)
    ? [command]
    : directories.flatMap((directory) =>
        executableNames(command).map((name) => path.join(directory, name)),
      );
  const resolved =
    path.isAbsolute(command) || path.basename(command) === command
      ? await firstOutsideFile(candidates, boundary)
      : undefined;
  if (resolved === undefined) return undefined;
  return { command: resolved, searchPath: directories.join(path.delimiter) };
}
