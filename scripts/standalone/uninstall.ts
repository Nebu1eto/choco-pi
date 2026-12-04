import { lstat, readlink, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { InstallManifest } from "./install-manifest.ts";
import {
  PROVENANCE_NAME,
  provenancePath,
  readProvenance,
  resolveOwnedEntry,
} from "./provenance.ts";
import { exists, samePath } from "./provision.ts";

export type UninstallLog = { info(line: string): void; warn(line: string): void };

export type UninstallOptions = {
  home: string;
  launcher: string;
  manifest: InstallManifest | null;
  purge: boolean;
  log: UninstallLog;
};

export async function isOurLink(link: string, launcher: string): Promise<boolean> {
  try {
    if (!(await lstat(link)).isSymbolicLink()) return false;
    return path.resolve(path.dirname(link), await readlink(link)) === launcher;
  } catch {
    return false;
  }
}

function isInsideOrSame(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function removeWithoutFollowing(target: string): Promise<void> {
  if ((await lstat(target)).isSymbolicLink()) await unlink(target);
  else await rm(target, { recursive: true, force: true });
}

type ProvenanceJournal = Awaited<ReturnType<typeof readProvenance>>;

const USER_STATE_ENTRIES = ["agent", "lsp"];

class Uninstallation {
  readonly removed: string[] = [];
  readonly kept: string[] = [];
  private readonly installHome: string;
  private readonly binLink: string | null;
  private readonly purge: boolean;
  private readonly log: UninstallLog;

  constructor(installHome: string, binLink: string | null, options: UninstallOptions) {
    this.installHome = installHome;
    this.binLink = binLink;
    this.purge = options.purge;
    this.log = options.log;
  }

  get manifestFile(): string {
    return path.join(this.installHome, "install.json");
  }

  async noteRejectedEntries(journal: ProvenanceJournal): Promise<void> {
    for (const { entry, problem } of journal.rejected) {
      if (await exists(entry))
        this.kept.push(`${entry} (${PROVENANCE_NAME} entry refused: ${problem})`);
      else this.log.warn(`ignoring ${PROVENANCE_NAME} entry ${JSON.stringify(entry)}: ${problem}`);
    }
  }

  userStateTargets(): string[] {
    if (!this.purge) return [];
    const targets = USER_STATE_ENTRIES.map((entry) => path.join(this.installHome, entry));
    const piHome = path.join(homedir(), ".pi");
    for (const target of targets) {
      if (isInsideOrSame(piHome, target))
        throw new Error(`refusing to remove ${target}: it is under ${piHome}`);
    }
    return targets;
  }

  async removeBinLink(owned: readonly string[], launchers: readonly string[]): Promise<void> {
    const binLink = this.binLink;
    if (binLink === null || !owned.includes(binLink)) return;
    for (const launcher of launchers) {
      if (!(await isOurLink(binLink, launcher))) continue;
      await rm(binLink, { force: true });
      this.removed.push(binLink);
      return;
    }
    if (await exists(binLink)) this.kept.push(`${binLink} (not a link to this launcher)`);
  }

  async removeOwnedEntries(owned: readonly string[]): Promise<void> {
    const ordered = owned
      .filter((entry) => entry !== this.binLink && entry !== this.manifestFile)
      .toSorted((left, right) => right.length - left.length);
    for (const target of ordered) await this.removeOwnedEntry(target);
  }

  private async removeOwnedEntry(target: string): Promise<void> {
    const resolution = await resolveOwnedEntry(this.installHome, target);
    if (resolution.kind === "missing") return;
    if (resolution.kind === "refused") {
      if (await exists(target)) this.kept.push(`${target} (not removed: ${resolution.problem})`);
      return;
    }
    if (!(await exists(resolution.path))) return;
    await removeWithoutFollowing(resolution.path);
    this.removed.push(target);
  }

  async removeUserState(targets: readonly string[]): Promise<void> {
    for (const target of targets) {
      if (!(await exists(target))) continue;
      await removeWithoutFollowing(target);
      this.removed.push(target);
    }
  }

  async removeRecords(): Promise<void> {
    for (const file of [this.manifestFile, provenancePath(this.installHome)]) {
      if (!(await exists(file))) continue;
      await rm(file, { force: true });
      this.removed.push(file);
    }
  }

  async removeEmptyDirectories(): Promise<void> {
    const directories = [path.join(this.installHome, "runtime")];
    if (this.purge) directories.push(this.installHome);
    for (const directory of directories) {
      try {
        await rmdir(directory);
        this.removed.push(directory);
      } catch {
        continue;
      }
    }
  }

  async noteKeptUserState(): Promise<void> {
    if (this.purge) return;
    for (const entry of USER_STATE_ENTRIES) {
      const target = path.join(this.installHome, entry);
      if (await exists(target)) this.kept.push(target);
    }
  }

  report(): void {
    for (const target of this.removed) this.log.info(`removed: ${target}`);
    for (const target of this.kept) this.log.info(`kept: ${target}`);
  }
}

export async function uninstall(options: UninstallOptions): Promise<void> {
  const { home, launcher, manifest, log } = options;
  if (manifest !== null && !(await samePath(manifest.home, home)))
    throw new Error(`install.json belongs to ${manifest.home}, not ${home}`);
  const installHome = manifest?.home ?? (await realpath(home));
  const binLink = manifest?.bin_link ?? null;
  const journal = await readProvenance(installHome, binLink);
  const run = new Uninstallation(installHome, binLink, options);
  await run.noteRejectedEntries(journal);
  if (manifest === null && journal.accepted.length === 0) {
    for (const target of run.kept) log.info(`kept: ${target}`);
    throw new Error(`${home}/install.json is missing; nothing is recorded to uninstall`);
  }
  const owned = [...new Set([...(manifest?.created ?? []), ...journal.accepted])];
  const userState = run.userStateTargets();
  const installedLauncher = path.join(
    manifest?.app ?? path.join(installHome, "app"),
    "bin",
    "choco-pi",
  );
  await run.removeBinLink(owned, [installedLauncher, launcher]);
  await run.removeOwnedEntries(owned);
  await run.removeUserState(userState);
  await run.removeRecords();
  await run.removeEmptyDirectories();
  await run.noteKeptUserState();
  run.report();
}
