import * as path from "node:path";
import { filterBounded, FS_FAN_OUT_LIMIT } from "../bounded-map.ts";
import { pathExists } from "../path-exists.ts";
import { walkUpDirs } from "../path-utils.ts";

export function filterExistingPaths(paths: readonly string[]): Promise<string[]> {
  return filterBounded(paths, FS_FAN_OUT_LIMIT, pathExists);
}

export async function findFirstExistingPath(
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return undefined;
}

export function findNearestAncestorEntry(
  startDir: string,
  entryName: string,
): Promise<string | undefined> {
  return findFirstExistingPath(
    Array.from(walkUpDirs(startDir), (dir) => path.join(dir, entryName)),
  );
}
