import * as path from "node:path";
import { BoundedLruCache } from "./bounded-cache.ts";
import { resolvePackagePath } from "./package-root.ts";
import { currentProjectDir } from "./project-trust.ts";
import { safeSpawnAsync } from "./safe-spawn.ts";

const PROBE_TIMEOUT_MS = 5_000;
const locatedBinaries = new BoundedLruCache<string, string>(32);

export interface AstGrepInvocation {
  readonly cmd: string;
  readonly args: string[];
  readonly isolated: boolean;
}

async function managedCandidates(): Promise<string[]> {
  const [{ getManagedToolsDir }, { resolvePlatformPackageBinary }, { TOOLS }] = await Promise.all([
    import("./installer/install-lock.ts"),
    import("./installer/tool-resolution.ts"),
    import("./installer/tool-catalog.ts"),
  ]);
  const extension = process.platform === "win32" ? ".cmd" : "";
  const managed = path.join(getManagedToolsDir(), "node_modules", ".bin", `ast-grep${extension}`);
  const definition = TOOLS.find((tool) => tool.id === "ast-grep");
  const platformBinary = definition ? await resolvePlatformPackageBinary(definition) : undefined;
  return platformBinary ? [platformBinary, managed] : [managed];
}

async function isAstGrep(command: string): Promise<boolean> {
  const { error, status, stdout } = await safeSpawnAsync(command, ["--version"], {
    timeout: PROBE_TIMEOUT_MS,
    withoutProjectTrust: true,
  });
  return !error && status === 0 && /\bast[- ]grep\b/i.test(stdout);
}

async function locateBinary(): Promise<string | undefined> {
  const key = `${currentProjectDir()}\0${process.env.PATH ?? ""}`;
  const located = locatedBinaries.get(key);
  if (located) return located;
  for (const candidate of [...(await managedCandidates()), "ast-grep", "sg"]) {
    if (!(await isAstGrep(candidate))) continue;
    locatedBinaries.set(key, candidate);
    return candidate;
  }
  return undefined;
}

export async function isIsolatedAstGrepAvailable(): Promise<boolean> {
  return (await locateBinary()) !== undefined;
}

export async function isolatedAstGrepInvocation(
  subcommandArgs: readonly string[],
): Promise<AstGrepInvocation> {
  const cmd = (await locateBinary()) ?? "ast-grep";
  if (subcommandArgs.includes("--config")) {
    return { cmd, args: [...subcommandArgs], isolated: true };
  }
  const [subcommand, ...rest] = subcommandArgs;
  const config = resolvePackagePath(import.meta.url, "config", "ast-grep", "isolated-sgconfig.yml");
  return { cmd, args: [subcommand, "--config", config, ...rest], isolated: true };
}
