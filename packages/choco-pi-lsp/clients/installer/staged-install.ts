import fs from "node:fs/promises";
import path from "node:path";
import { compile, obj, str, type Static } from "@earendil-works/pi-schema";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { safeSpawnAsync } from "../safe-spawn.ts";
import { logSessionStart } from "../sessionstart-logger.ts";
import { TOOLS_DIR } from "./install-lock.ts";
import { GITHUB_BIN_DIR } from "./installer-env.ts";
import type { ToolDefinition } from "./tool-catalog.ts";
import type { LockedInstall } from "./tools-lock.ts";

const REPLACEMENT_PROBE_TIMEOUT_MS = 30_000;
const InstalledReleaseSchema = obj({ version: str(), sha256: str() }, { open: true });
const isInstalledRelease = compile(InstalledReleaseSchema).check;

export type InstalledRelease = Static<typeof InstalledReleaseSchema>;

function installedReleasePath(toolId: string): string {
  return path.join(TOOLS_DIR, ".releases", `${toolId}.json`);
}

export async function readInstalledRelease(toolId: string): Promise<InstalledRelease | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(installedReleasePath(toolId), "utf8"));
    return isInstalledRelease(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function matchesLock(
  installed: InstalledRelease | undefined,
  locked: LockedInstall,
): boolean {
  return installed?.version === locked.version && installed.sha256 === locked.main.sha256;
}

export async function recordInstalledRelease(toolId: string, locked: LockedInstall): Promise<void> {
  const release: InstalledRelease = { version: locked.version, sha256: locked.main.sha256 };
  try {
    await fs.mkdir(path.dirname(installedReleasePath(toolId)), { recursive: true });
    await writeFileAtomicAsync(installedReleasePath(toolId), JSON.stringify(release), {
      bestEffort: false,
    });
  } catch (err) {
    logSessionStart(`auto-install ${toolId}: could not record its version: ${errorMessage(err)}`);
  }
}

async function runs(command: string, args: string[]): Promise<boolean> {
  const result = await safeSpawnAsync(command, args, {
    timeout: REPLACEMENT_PROBE_TIMEOUT_MS,
    ignoreAmbientSignal: true,
    lifetimeCoupled: true,
  });
  return !result.error && result.status === 0;
}

export async function assertReplacementRuns(
  tool: ToolDefinition,
  installedBinary: string,
  stagedBinary: string,
): Promise<void> {
  if (!(await runs(installedBinary, tool.checkArgs))) return;
  if (await runs(stagedBinary, tool.checkArgs)) return;
  throw new Error(`${tool.id}: the locked release does not run here; kept the installed copy`);
}

export async function withStagedFiles(
  toolId: string,
  install: (stagingDir: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const stagingDir = path.join(GITHUB_BIN_DIR, `_tmp_install_${toolId}`);
  await fs.rm(stagingDir, { recursive: true, force: true });
  await fs.mkdir(stagingDir, { recursive: true });
  try {
    return await install(stagingDir);
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function commitStagedFiles(
  tool: ToolDefinition,
  locked: LockedInstall,
  stagingDir: string,
  files: { main: string; support: readonly string[] },
): Promise<string> {
  const destination = path.join(GITHUB_BIN_DIR, files.main);
  await assertReplacementRuns(tool, destination, path.join(stagingDir, files.main));
  for (const name of [...files.support, files.main]) {
    await fs.rename(path.join(stagingDir, name), path.join(GITHUB_BIN_DIR, name));
  }
  await recordInstalledRelease(tool.id, locked);
  return destination;
}
