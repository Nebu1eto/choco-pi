import { devNull } from "node:os";
import { isProjectExecutionAllowed } from "./project-trust.ts";
import { safeSpawnAsync, type SafeSpawnOptions, type SpawnResult } from "./safe-spawn.ts";

export function runReadOnlyGit(args: string[], options: SafeSpawnOptions): Promise<SpawnResult> {
  const inertRepositoryConfig = isProjectExecutionAllowed()
    ? []
    : ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`];
  return safeSpawnAsync("git", [...inertRepositoryConfig, ...args], {
    ...options,
    withoutProjectTrust: true,
  });
}
