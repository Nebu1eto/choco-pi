import { stat } from "node:fs/promises";
import * as path from "node:path";
import { isPathIgnoredByProject } from "./file-utils.ts";
import { isExternalOrVendorFile } from "./path-utils.ts";
import type { ReadRecord } from "./read-guard.ts";
import { isFiniteNumber } from "./runtime-guards.ts";

export interface SearchReadLocation {
  file: string;
  startLine: number;
  endLine?: number;
}

interface RegisterOpts {
  projectRoot: string;
  turnIndex: number;
  writeIndex: number;
  contextMargin?: number;
  isCurrent: () => boolean;
}

const DEFAULT_CONTEXT_MARGIN = 2;

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export async function registerSearchReads(
  readGuard: { recordReadAsync: (record: ReadRecord) => Promise<void> },
  locations: SearchReadLocation[],
  opts: RegisterOpts,
): Promise<number> {
  const margin = opts.contextMargin ?? DEFAULT_CONTEXT_MARGIN;
  const seen = new Set<string>();
  let recorded = 0;

  for (const loc of locations) {
    if (!loc?.file || !Number.isFinite(loc.startLine)) continue;
    const abs = path.isAbsolute(loc.file) ? loc.file : path.resolve(opts.projectRoot, loc.file);
    if (isExternalOrVendorFile(abs, opts.projectRoot)) continue;
    if (await isPathIgnoredByProject(abs, opts.projectRoot, false)) continue;
    if (!(await isRegularFile(abs))) continue;
    if (!opts.isCurrent()) return recorded;

    const start = Math.max(1, Math.floor(loc.startLine) - margin);

    const endLine = isFiniteNumber(loc.endLine) ? loc.endLine : loc.startLine;
    const end = Math.max(start, Math.floor(endLine) + margin);
    const limit = end - start + 1;

    const key = `${abs}:${start}:${limit}`;
    if (seen.has(key)) continue;
    seen.add(key);

    await readGuard.recordReadAsync({
      filePath: abs,
      requestedOffset: start,
      requestedLimit: limit,
      effectiveOffset: start,
      effectiveLimit: limit,
      expandedByLsp: false,
      turnIndex: opts.turnIndex,
      writeIndex: opts.writeIndex,
      timestamp: Date.now(),
    });
    recorded++;
    if (!opts.isCurrent()) return recorded;
  }

  return recorded;
}
