import { EXCLUDED_DIRS } from "./excluded-dirs.ts";

function literalExcludedDirNames(): string[] {
  return EXCLUDED_DIRS.filter((name) => !name.includes("*") && !name.includes("?"));
}

export function getScratchTreeDirNames(): string[] {
  return literalExcludedDirNames();
}
