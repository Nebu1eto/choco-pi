import { readFile } from "node:fs/promises";
export async function readFileContentAsync(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}
