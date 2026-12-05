import { findLocalToolConfigAsync } from "./path-utils.ts";

export const LOCAL_TYPOS_CONFIG_NAMES = ["typos.toml", "_typos.toml", ".typos.toml"] as const;

export function findLocalTyposConfigAsync(startDir: string): Promise<string | undefined> {
  return findLocalToolConfigAsync(startDir, LOCAL_TYPOS_CONFIG_NAMES);
}
