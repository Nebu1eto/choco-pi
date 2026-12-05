import { isExcludedDirName, isTestFile } from "./file-utils.ts";
import { collectSourceFiles, collectSourceFilesAsync, isBuildArtifact } from "./source-filter.ts";
import type { LspBoundaryValue } from "./runtime-guards.ts";

export function parseAstGrepJson(raw: string): LspBoundaryValue[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: LspBoundaryValue = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return trimmed.split("\n").flatMap((l) => {
    try {
      const parsed: LspBoundaryValue = JSON.parse(l);
      return [parsed];
    } catch {
      return [];
    }
  });
}

export async function shouldIgnoreFile(filePath: string, isTsProject: boolean): Promise<boolean> {
  const relPath = filePath.replace(/\\/g, "/");
  if (isTsProject && (await isBuildArtifact(filePath))) return true;

  const isJs = relPath.endsWith(".js") || relPath.endsWith(".mjs") || relPath.endsWith(".cjs");
  if (isTsProject && isJs) return true;

  if (isTestFile(filePath)) return true;

  const pathParts = relPath.split("/").filter(Boolean);
  for (const segment of pathParts.slice(0, -1)) {
    if (isExcludedDirName(segment)) return true;
  }

  return false;
}

export function getSourceFiles(dir: string, _isTsProject?: boolean): Promise<string[]> {
  return collectSourceFiles(dir);
}

export function getSourceFilesAsync(dir: string, _isTsProject?: boolean): Promise<string[]> {
  return collectSourceFilesAsync(dir);
}
