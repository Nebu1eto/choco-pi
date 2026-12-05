import { type LspBoundaryValue } from "./runtime-guards.ts";

import { promises as fsPromises } from "node:fs";

export async function readJsonCacheAsync<T>(
  path: string,

  validate: (parsed: LspBoundaryValue) => T | undefined,

  onError?: (err: LspBoundaryValue) => void,
): Promise<T | undefined> {
  try {
    const raw = await fsPromises.readFile(path, "utf-8");
    const parsed: LspBoundaryValue = JSON.parse(raw);
    return validate(parsed);
  } catch (err) {
    try {
      onError?.(err);
    } catch {}
    return undefined;
  }
}
