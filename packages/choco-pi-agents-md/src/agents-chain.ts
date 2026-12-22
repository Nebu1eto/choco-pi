import path from "node:path";
import { isInsideRoot, pathExists } from "./paths.ts";

export async function findAgentsFiles(
  filePath: string,
  rootDir: string,
  cwdAgentsPath: string,
): Promise<string[]> {
  if (!rootDir) return [];
  const agentsFiles: string[] = [];
  let dir = path.dirname(filePath);
  while (isInsideRoot(rootDir, dir)) {
    const candidate = path.join(dir, "AGENTS.md");
    if (candidate !== cwdAgentsPath && (await pathExists(candidate))) agentsFiles.push(candidate);
    if (dir === rootDir) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return agentsFiles.reverse();
}
