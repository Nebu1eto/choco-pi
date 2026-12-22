import { collectSourceFiles, collectSourceFilesAsync } from "./source-filter.ts";
export function getSourceFiles(dir: string, _isTsProject?: boolean): Promise<string[]> {
  return collectSourceFiles(dir);
}

export function getSourceFilesAsync(dir: string, _isTsProject?: boolean): Promise<string[]> {
  return collectSourceFilesAsync(dir);
}
