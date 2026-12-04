import { type LspBoundaryValue } from "./runtime-guards.ts";

import * as fs from "node:fs";
import { promises as fsPromises } from "node:fs";

export function readJsonCache<T>(
  path: string,

  validate: (parsed: LspBoundaryValue) => T | undefined,

  onError?: (err: LspBoundaryValue) => void,
): T | undefined {
  try {
    const parsed: LspBoundaryValue = JSON.parse(fs.readFileSync(path, "utf-8"));
    return validate(parsed);
  } catch (err) {
    try {
      onError?.(err);
    } catch {}
    return undefined;
  }
}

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
